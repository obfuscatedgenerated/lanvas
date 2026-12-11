export interface Author {
    name: string;
    user_id: string;
    avatar_url: string | null;
}

export interface OnlineUser extends Author {
    is_active: boolean;
}

export interface Cooldown {
    start_time: number;
    duration: number;
}

export interface Comment {
    comment: string;
    x: number;
    y: number;
    author: Author;
}

export interface HeldGift {
    id: string;
    from: Author;
    amount: number;
    expires: number;
}

export interface GiftInfo {
    balance: number;
    next_expiry: number | null;
    gifts: HeldGift[];

    // relative rather than a timestamp, so client clock drift doesn't matter
    burst_remaining_ms: number;
    burst_gap_ms: number;
}

export interface GiftLogEntry {
    id: string;
    timestamp: number;
    from: {user_id: string; name: string | null};
    to: {user_id: string; name: string | null};
    amount: number;
    used: number;
}

export interface WheelSegment {
    id: string;
    label: string;
    color: string;
    weight?: number; // relative slice size, defaults to 1
}

// a standing double or nothing offer on the spinner's last win
export interface RideOfferInfo {
    stake: number;
    doubles: number;
    max_doubles: number;
    win_chance: number;
    remaining_ms: number;

    // the two slice double or bust wheel, sized from the real odds
    segments: WheelSegment[];
}

export interface LeaderboardEntry {
    name: string;
    avatar_url: string | null;
    value: number;
}

export type Feature = "gifting" | "casino";

export interface Leaderboard {
    key: string;
    title: string;
    unit: string;
    entries: LeaderboardEntry[];
    feature: Feature | null;
}

