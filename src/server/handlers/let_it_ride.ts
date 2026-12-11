import type {SocketHandlerFunction} from "@/server/types";

import {get_config} from "@/server/config";

import {is_user_banned} from "@/server/banlist";
import {activity_check_in} from "@/server/afk";
import {let_it_ride} from "@/server/casino";

// stake the last win on double or nothing, the offer itself is checked and claimed by the casino
export const handler: SocketHandlerFunction = ({socket, io, pool, connected_users}) => {
    if (!get_config("casino_enabled") || !get_config("casino_ride_enabled")) {
        socket.emit("ride_rejected", {reason: "disabled"});
        return;
    }

    if (get_config("readonly")) {
        socket.emit("ride_rejected", {reason: "readonly"});
        return;
    }

    const user = socket.user;
    if (!user || !user.sub || !user.name) {
        socket.emit("ride_rejected", {reason: "unauthenticated"});
        return;
    }

    const user_id = user.sub;
    if (is_user_banned(user_id)) {
        socket.emit("ride_rejected", {reason: "banned"});
        return;
    }

    activity_check_in(user_id);

    const spinner = {
        user_id,
        name: user.name,
        avatar_url: user.picture || null,
    };

    const result = let_it_ride({io, pool, spinner, connected_users});

    if (result !== "started") {
        socket.emit("ride_rejected", {reason: result});
        return;
    }

    console.log(`${user.name} (id: ${user_id}) went double or nothing`);
}
