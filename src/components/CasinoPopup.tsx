import {ComponentProps, useCallback, useEffect, useRef, useState} from "react";

import Popup from "@/components/Popup";
import FancyButton from "@/components/FancyButton";
import RiggedWheel from "@/components/RiggedWheel";

import useRemainingMs from "@/hooks/useRemainingMs";

import {socket} from "@/socket";
import type {Cooldown, RideOfferInfo, WheelSegment} from "@/types";
import {play_sound} from "@/lib/sfx";

interface CasinoPopupProps extends ComponentProps<typeof Popup> {
    // a spin costs a pixel, either your ready one or a held gift
    can_wager: boolean;

    // owned by the dock so the button's ring and this popup always agree, null when a spin is allowed
    casino_cooldown: Cooldown | null;
}

interface CasinoWheelMessage {
    segments: WheelSegment[];
    pot: number;
    ride_offer: RideOfferInfo | null;
}

// remaining_ms is pinned to when it arrived so the countdown can run locally
interface HeldRideOffer extends RideOfferInfo {
    received_at: number;
}

interface SpinStartedMessage {
    segment_id: string;
    tease_segment_id: string | null;
}

const REJECTION_MESSAGES: Record<string, string> = {
    disabled: "The casino is closed",
    readonly: "The canvas is read only right now",
    unauthenticated: "Sign in to spin",
    banned: "You can't spin",
    spin_timeout: "The wheel needs a rest, try again soon",
    burst_gap: "Slow down a little",
    no_pixel: "You need a pixel to bet, wait for yours or get gifted one",
};

const RIDE_REJECTION_MESSAGES: Record<string, string> = {
    disabled: "Double or nothing is turned off",
    readonly: "The canvas is read only right now",
    unauthenticated: "Sign in to play",
    banned: "You can't play",
    no_offer: "Too slow, the offer's gone",
    spent: "You already spent those winnings",
};



const format_remaining = (remaining_ms: number): string => {
    const total_seconds = Math.max(0, Math.ceil(remaining_ms / 1000));
    const minutes = Math.floor(total_seconds / 60);
    const seconds = total_seconds % 60;

    return `${minutes}:${seconds.toString().padStart(2, "0")}`;
};

export const CasinoPopup = ({can_wager, casino_cooldown, ...popup_props}: CasinoPopupProps) => {
    const [segments, setSegments] = useState<WheelSegment[]>([]);
    const [pot, setPot] = useState<number | null>(null);

    const [result_id, setResultId] = useState<string | null>(null);
    const [tease_id, setTeaseId] = useState<string | null>(null);
    const [spin_key, setSpinKey] = useState(0);
    const [spinning, setSpinning] = useState(false);

    // the server's announcement can arrive before the wheel stops (the rigged creep runs longer), so it waits here
    const [pending_result, setPendingResult] = useState<string | null>(null);
    const [shown_result, setShownResult] = useState<string | null>(null);
    const [rejection, setRejection] = useState<string | null>(null);

    const [ride_offer, setRideOffer] = useState<HeldRideOffer | null>(null);
    const [riding, setRiding] = useState(false);

    // once an offer shows up the wheel becomes the double or bust wheel until the popup closes, so a bust stays on screen
    const [ride_segments, setRideSegments] = useState<WheelSegment[] | null>(null);

    // the close timers read these rather than state so a fresh offer can stop them
    const ride_offer_ref = useRef<HeldRideOffer | null>(null);
    const on_close_ref = useRef(popup_props.on_close);

    useEffect(() => {
        ride_offer_ref.current = ride_offer;
    }, [ride_offer]);

    useEffect(() => {
        on_close_ref.current = popup_props.on_close;
    }, [popup_props.on_close]);

    const cooldown_remaining_ms = useRemainingMs(casino_cooldown?.start_time ?? null, casino_cooldown?.duration ?? null);
    const ride_remaining_ms = useRemainingMs(ride_offer?.received_at ?? null, ride_offer?.remaining_ms ?? null);

    useEffect(() => {
        if (!popup_props.open) {
            return;
        }

        const handle_wheel = ({segments: new_segments, pot: new_pot, ride_offer: open_offer}: CasinoWheelMessage) => {
            setSegments(new_segments);
            setPot(new_pot);

            if (open_offer) {
                handle_ride_offer(open_offer);
            }
        };

        const handle_ride_offer = (offer: RideOfferInfo) => {
            setRideOffer({...offer, received_at: Date.now()});
            setRideSegments(offer.segments);
        };

        const handle_ride_started = ({segment_id}: {segment_id: string}) => {
            setShownResult(null);
            setPendingResult(null);

            setResultId(segment_id);
            setTeaseId(null);
            setSpinning(true);
            setSpinKey((previous) => previous + 1);
        };

        // revealed once the wheel stops like a spin, a win's follow up offer arrives straight after and keeps the popup open
        const handle_ride_result = ({won, message}: {won: boolean, message: string}) => {
            setRiding(false);
            setPendingResult(message);

            ride_offer_ref.current = null;
            setRideOffer(null);

            play_sound(won ? "jackpot" : "explode");
        };

        const handle_ride_rejected = ({reason}: {reason: string}) => {
            setRiding(false);
            setRideOffer(null);
            setRejection(RIDE_REJECTION_MESSAGES[reason] ?? `Couldn't go double or nothing: ${reason}`);
        };

        const handle_spin_started = ({segment_id, tease_segment_id}: SpinStartedMessage) => {
            setRejection(null);
            setShownResult(null);
            setPendingResult(null);

            setResultId(segment_id);
            setTeaseId(tease_segment_id);
            setSpinning(true);
            setSpinKey((previous) => previous + 1);
        };

        const handle_spin_rejected = ({reason}: {reason: string}) => {
            setRejection(REJECTION_MESSAGES[reason] ?? `Couldn't spin: ${reason}`);
        };

        // only our own result, everyone's results go through the feed instead
        const handle_own_result = ({message, outcome_id}: {message: string, outcome_id: string}) => {
            setPendingResult(message);

            if (outcome_id === "clowned") {
                play_sound("clown");
            }
        }

        socket.on("casino_wheel", handle_wheel);
        socket.on("casino_pot", setPot);
        socket.on("spin_started", handle_spin_started);
        socket.on("spin_rejected", handle_spin_rejected);
        socket.on("casino_own_result", handle_own_result);
        socket.on("ride_offer", handle_ride_offer);
        socket.on("ride_started", handle_ride_started);
        socket.on("ride_result", handle_ride_result);
        socket.on("ride_rejected", handle_ride_rejected);

        socket.emit("request_casino_wheel");

        return () => {
            socket.off("casino_wheel", handle_wheel);
            socket.off("casino_pot", setPot);
            socket.off("spin_started", handle_spin_started);
            socket.off("spin_rejected", handle_spin_rejected);
            socket.off("casino_own_result", handle_own_result);
            socket.off("ride_offer", handle_ride_offer);
            socket.off("ride_started", handle_ride_started);
            socket.off("ride_result", handle_ride_result);
            socket.off("ride_rejected", handle_ride_rejected);

            // the server still has any open offer, reopening fetches it again
            setRideOffer(null);
            setRiding(false);
            setRideSegments(null);
        };
    }, [popup_props.open]);

    // an offer left alone just lapses, so the popup goes away like after a normal spin
    useEffect(() => {
        if (!ride_offer || riding) {
            return;
        }

        const timeout = setTimeout(() => {
            setRideOffer(null);
            on_close_ref.current();
        }, ride_offer.remaining_ms);

        return () => clearTimeout(timeout);
    }, [ride_offer, riding]);

    // reveal the announcement once the wheel has actually stopped
    useEffect(() => {
        if (!spinning && pending_result) {
            setShownResult(pending_result);
            setPendingResult(null);
        }
    }, [spinning, pending_result]);

    const on_spin_end = useCallback(() => {
        setSpinning(false)

        setTimeout(() => {
            // a win's ride offer keeps the popup open
            if (!ride_offer_ref.current) {
                on_close_ref.current();
            }
        }, 1000);
    }, []);

    const spin = () => {
        setRejection(null);
        socket.emit("spin_wheel");
    };

    const let_it_ride = () => {
        setRejection(null);
        setRiding(true);
        socket.emit("let_it_ride");
    };

    const cash_out = () => {
        setRideOffer(null);
        popup_props.on_close();
    };

    const waiting_for_spin = cooldown_remaining_ms > 0;
    const spin_disabled = spinning || waiting_for_spin || !can_wager || segments.length === 0;

    const button_label = spinning
        ? "Spinning..."
        : waiting_for_spin
            ? `Next spin in ${format_remaining(cooldown_remaining_ms)}`
            : "Bet a pixel and spin!";

    return (
        <Popup {...popup_props} className="bg-transparent p-6 max-w-3xl w-11/12 max-h-4/5 overflow-y-auto">
            <div className="flex flex-col items-center justify-center gap-6">
                {pot !== null && (
                    <p className="text-lg font-semibold text-yellow-300">🎰 Jackpot: {pot} pixels</p>
                )}

                {segments.length > 0
                    ? (
                        <RiggedWheel
                            segments={ride_segments ?? segments}
                            result_id={result_id}
                            tease_id={tease_id}
                            spin_key={spin_key}
                            on_spin_end={on_spin_end}
                            size={350}
                        />
                    )
                    : <p className="text-neutral-400">Loading the wheel...</p>
                }

                <p className="min-h-6 text-center" aria-live="polite">
                    {riding
                        ? ""
                        : shown_result ?? rejection ?? (!can_wager && !spinning && !ride_offer ? "You need a pixel to bet, wait for yours or ask someone nicely for a gift :)" : "")
                    }
                </p>

                {ride_offer && !riding && (
                    <p className="text-center text-yellow-200">
                        Double or nothing? {Math.round(ride_offer.win_chance * 100)}% chance to turn {ride_offer.stake} into {ride_offer.stake * 2} pixels, otherwise it all goes in the pot.
                        {ride_offer.doubles > 0 && ` (round ${ride_offer.doubles + 1} of ${ride_offer.max_doubles})`}
                    </p>
                )}

                {ride_offer || riding
                    ? (
                        <div className="flex flex-wrap items-center justify-center gap-4">
                            <FancyButton
                                className="ml-0 disabled:opacity-50 disabled:cursor-not-allowed text-lg"
                                disabled={riding}
                                onClick={let_it_ride}
                            >
                                {riding ? "Spinning..." : `🎲 Double or nothing (${Math.ceil(ride_remaining_ms / 1000)}s)`}
                            </FancyButton>

                            {!riding && (
                                <button
                                    className="text-neutral-300 underline hover:text-white cursor-pointer"
                                    onClick={cash_out}
                                >
                                    Cash out
                                </button>
                            )}
                        </div>
                    )
                    : (
                        <FancyButton
                            className="ml-0 disabled:opacity-50 disabled:cursor-not-allowed text-lg"
                            disabled={spin_disabled}
                            onClick={spin}
                        >
                            {button_label}
                        </FancyButton>
                    )
                }
            </div>
        </Popup>
    );
};