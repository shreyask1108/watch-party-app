package com.watchparty.party.ports;

import java.time.Instant;

/**
 * Playback service boundary (000-architecture.md §9). In production it issues signed, per-user,
 * short-lived URLs, so a URL is never stored in shared state or broadcast.
 */
public interface PlaybackPort {
  Playback issue(String userId, Title title);

  record Playback(String playbackUrl, Instant expiresAt) {}
}
