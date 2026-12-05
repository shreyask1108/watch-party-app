// Every sync threshold, in one place (spec 001 §7, §8, §10). Tests and
// tuning reference these, never literals.

// §4 Clock synchronization
export const CLOCK_SYNC_SAMPLES = 5;
export const CLOCK_SYNC_SAMPLE_GAP_MS = 100;
export const CLOCK_RESYNC_INTERVAL_MS = 30_000;
/** A re-sync sample replaces the offset only if its RTT ≤ this × best RTT. */
export const CLOCK_RESYNC_RTT_FACTOR = 1.5;
/** A PING with no PONG after this long is a lost sample. */
export const CLOCK_PING_TIMEOUT_MS = 2_000;

// §7 Correction loop
export const CORRECTION_INTERVAL_MS = 1_000;
export const DEAD_ZONE_MS = 150;
export const HARD_SEEK_MS = 2_000;
export const RATE_NORMAL = 1.0;
export const RATE_SLOW = 0.95;
export const RATE_FAST = 1.05;
export const SYNC_TARGET_MS = 500;

// §8 Join acquisition
export const STARTUP_ESTIMATE_MS = 1_500;
export const SAFE_BUFFER_MS = 3_000;
/** How often to re-check buffer level while waiting on it. */
export const BUFFER_POLL_MS = 250;

// §10 Death-spiral protection
export const STALL_WINDOW_MS = 60_000;
export const STALLS_FOR_QUALITY_FLOOR = 3;
export const QUALITY_FLOOR_MS = 120_000;
export const QUALITY_FLOOR_HEIGHT_PX = 480;
export const GIVE_UP_AFTER_MS = 30_000;
export const GIVE_UP_RETRY_MS = 30_000;

// Product spec §7: participants are capped regardless of the host's tier.
export const PARTICIPANT_MAX_HEIGHT_PX = 720;

// §11 Host optimistic UI
export const COMMAND_PENDING_TIMEOUT_MS = 3_000;

// §12 Visibility and sleep
export const LOOP_GAP_RESYNC_MS = 5_000;
