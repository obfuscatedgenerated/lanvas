import "dotenv/config";
import {Client} from "pg";

import {createCanvas} from "@napi-rs/canvas";

import * as fs from "fs";
import * as path from "path";
import {fileURLToPath} from "url";
import {spawn, ChildProcessWithoutNullStreams} from "child_process";
import {once} from "events";

import ProgressBar from "progress";

import {CONFIG} from "@/config_registry";

import snowflake_api from "@/snowflake";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const output_dir = path.join(dirname, "..", "timelapse");

if (!fs.existsSync(output_dir)) {
    fs.mkdirSync(output_dir);
}

// TODO command line args for output dir, pixel size, fps, etc

const PIXEL_SIZE = 10; // upscale factor for the output video
const FRAMES_PER_SECOND = 60; // each new pixel gets one frame, so this is pixels shown per second
const LAST_FRAME_HOLD_TIME = 3; // seconds to hold on the last frame

const PAGE_SIZE = 5000; // number of pixels to process in each db query

// height (in output px) of the strip at the bottom that the timestamp is drawn over
const TIMESTAMP_STRIP_HEIGHT = 40;

// vp9 settings: cpu-used 4 + row-mt is many times faster than the default (cpu-used 0) with little visible difference for flat pixel art
const VP9_ARGS = [
    "-c:v", "libvpx-vp9",
    "-pix_fmt", "yuv420p",
    "-crf", "32",
    "-b:v", "0",
    "-deadline", "good",
    "-cpu-used", "4",
    "-row-mt", "1",
];

const client = new Client({
    host: process.env.PGHOST,
    port: process.env.PGPORT ? parseInt(process.env.PGPORT, 10) : 5432,
    user: process.env.PGUSER,
    password: process.env.PGPASSWORD,
    database: process.env.PGDATABASE,
});

let grid_width: number = CONFIG.grid_width.default;
let grid_height: number = CONFIG.grid_height.default;
let last_snowflake = "0";

const ffmpeg = async (args: string[], print_stdout = false, print_stderr = false) => {
    let stdout_data = "";
    let stderr_data = "";

    return new Promise<{stderr: string, stdout: string}>((resolve, reject) => {
        const ffmpeg = spawn("ffmpeg", args);

        ffmpeg.on("error", reject);

        ffmpeg.stdout.on("data", (data) => {
            stdout_data += data.toString();

            if (print_stdout) {
                process.stdout.write(data);
            }
        });

        ffmpeg.stderr.on("data", (data) => {
            stderr_data += data.toString();

            if (print_stderr) {
                process.stderr.write(data);
            }
        });

        ffmpeg.on("close", (code) => {
            if (code === 0) {
                resolve({stdout: stdout_data, stderr: stderr_data});
            } else {
                reject(new Error(`ffmpeg exited with code ${code}. Stderr: ${stderr_data}`));
            }
        });
    });
}

// spawns an ffmpeg that reads raw rgba frames from stdin and encodes them to a webm
const spawn_raw_encoder = (input_width: number, input_height: number, filters: string[], output_path: string) => {
    const encoder = spawn("ffmpeg", [
        "-y",
        "-f", "rawvideo",
        "-pix_fmt", "rgba",
        "-s", `${input_width}x${input_height}`,
        "-r", `${FRAMES_PER_SECOND}`,
        "-i", "-",
        "-vf", [...filters, `tpad=stop_mode=clone:stop_duration=${LAST_FRAME_HOLD_TIME}`].join(","),
        ...VP9_ARGS,
        output_path,
    ]);

    let stderr_data = "";
    encoder.stderr.on("data", (data) => {
        stderr_data += data.toString();
    });

    const finished = new Promise<void>((resolve, reject) => {
        encoder.on("error", reject);
        encoder.on("close", (code) => {
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`ffmpeg exited with code ${code} while writing ${output_path}. Stderr: ${stderr_data}`));
            }
        });
    });

    // surfaced through the finished promise instead
    encoder.stdin.on("error", () => {});

    return {encoder, finished};
}

const write_frame = async (encoder: ChildProcessWithoutNullStreams, frame: Buffer) => {
    if (!encoder.stdin.write(frame)) {
        await once(encoder.stdin, "drain");
    }
}

const main = async () => {
    // test for ffmpeg with libvpx before doing any work
    try {
        const version = await ffmpeg(["-version"]);
        if (!version.stdout.includes("--enable-libvpx")) {
            console.error("ffmpeg is not compiled with libvpx support, cannot generate webm videos. Please install a version of ffmpeg with libvpx support.");
            return;
        }
    } catch (_e) {
        console.error("ffmpeg not found. Please install ffmpeg to enable video generation.");
        return;
    }

    await client.connect();

    // get width and size from config
    const res_config = await client.query("SELECT key, value FROM config WHERE key IN ($1, $2)", ["grid_width", "grid_height"]);

    for (const row of res_config.rows) {
        const {key, value} = row;
        if (key === "grid_width") {
            grid_width = parseInt(value, 10);
        } else if (key === "grid_height") {
            grid_height = parseInt(value, 10);
        }
    }

    console.log(`Grid size is set to ${grid_width}x${grid_height}. If grid size has changed over time, images may be truncated or have blank space.`);
    // TODO: log changes to grid size over time to reconstruct accurately?

    const output_width = grid_width * PIXEL_SIZE;
    const output_height = grid_height * PIXEL_SIZE;

    // normal video is rendered at 1px per grid pixel and upscaled by ffmpeg, so frames are tiny
    const native_canvas = createCanvas(grid_width, grid_height);
    const native_ctx = native_canvas.getContext("2d");

    // timestamped video needs full resolution for legible text
    const timestamped_canvas = createCanvas(output_width, output_height);
    const timestamped_ctx = timestamped_canvas.getContext("2d");

    if (!native_ctx || !timestamped_ctx) {
        throw new Error("Failed to get canvas context");
    }

    native_ctx.imageSmoothingEnabled = false;
    timestamped_ctx.imageSmoothingEnabled = false;

    native_ctx.fillStyle = "#FFFFFF";
    native_ctx.fillRect(0, 0, grid_width, grid_height);
    timestamped_ctx.fillStyle = "#FFFFFF";
    timestamped_ctx.fillRect(0, 0, output_width, output_height);

    // the region under the timestamp that gets restored from the native canvas each frame
    const strip_rows = Math.min(grid_height, Math.ceil(TIMESTAMP_STRIP_HEIGHT / PIXEL_SIZE));
    const strip_native_y = grid_height - strip_rows;

    const normal_video_path = path.join(output_dir, "timelapse_normal.webm");
    const timestamped_video_path = path.join(output_dir, "timelapse_timestamped.webm");

    const normal_output = spawn_raw_encoder(grid_width, grid_height, [`scale=${output_width}:${output_height}:flags=neighbor`], normal_video_path);
    const timestamped_output = spawn_raw_encoder(output_width, output_height, [], timestamped_video_path);

    // count total pixels for progress logging
    const count_res = await client.query("SELECT COUNT(*) FROM pixels");
    const total_pixels = parseInt(count_res.rows[0].count, 10);

    const progress_bar = new ProgressBar("Rendering timelapse [:bar] :current/:total (:percent) :etas", {
        total: total_pixels,
        width: 40,
    });

    let processed_rows = 0;
    let last_timestamp_str = "";

    // step through each pixel placed in order of snowflake, a page at a time
    while (true) {
        const pixel_res = await client.query(`
            SELECT
                x,
                y,
                color,
                snowflake
            FROM pixels
            WHERE snowflake > $1
            ORDER BY snowflake ASC
            LIMIT $2
        `, [last_snowflake, PAGE_SIZE]);

        const page_rows: {x: number, y: number, color: string, snowflake: string}[] = pixel_res.rows;

        if (page_rows.length === 0) {
            break;
        }

        for (const {x, y, color, snowflake} of page_rows) {
            last_snowflake = snowflake;

            native_ctx.fillStyle = color;
            native_ctx.fillRect(x, y, 1, 1);

            timestamped_ctx.fillStyle = color;
            timestamped_ctx.fillRect(x * PIXEL_SIZE, y * PIXEL_SIZE, PIXEL_SIZE, PIXEL_SIZE);

            // restore the strip under the old timestamp, then draw the new one
            timestamped_ctx.drawImage(
                native_canvas,
                0, strip_native_y, grid_width, strip_rows,
                0, strip_native_y * PIXEL_SIZE, output_width, strip_rows * PIXEL_SIZE,
            );

            const timestamp_num = Number(snowflake_api.deconstruct(snowflake).timestamp);
            const timestamp_str = new Date(timestamp_num).toLocaleString();
            last_timestamp_str = timestamp_str;

            timestamped_ctx.font = "20px sans-serif";
            timestamped_ctx.fillStyle = "rgba(0, 0, 0, 0.5)";
            timestamped_ctx.fillText(timestamp_str, 10, output_height - 10);

            const native_data = native_ctx.getImageData(0, 0, grid_width, grid_height).data;
            const timestamped_data = timestamped_ctx.getImageData(0, 0, output_width, output_height).data;

            await Promise.all([
                write_frame(normal_output.encoder, Buffer.from(native_data.buffer, native_data.byteOffset, native_data.byteLength)),
                write_frame(timestamped_output.encoder, Buffer.from(timestamped_data.buffer, timestamped_data.byteOffset, timestamped_data.byteLength)),
            ]);

            progress_bar.tick();
            processed_rows++;
        }
    }

    normal_output.encoder.stdin.end();
    timestamped_output.encoder.stdin.end();

    console.log(`Rendered ${processed_rows} pixels (last timestamp ${last_timestamp_str}). Waiting for encoders to finish...`);

    await Promise.all([normal_output.finished, timestamped_output.finished]);

    console.log("Normal timelapse video generated at:", normal_video_path);
    console.log("Timestamped timelapse video generated at:", timestamped_video_path);
    console.log("Timelapse generation complete.");
}

main().catch(err => {
    console.error("Error generating timelapse:", err);
}).finally(() => {
    client.end();
});