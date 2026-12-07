package com.watchparty.party.party;

import com.watchparty.party.live.LiveParty;
import java.util.Map;
import java.util.Optional;

/**
 * Status and content for display: Redis when present, else the Postgres row. Postgres only knows
 * LOBBY, READY, and ENDED; PLAYING and the rest live in Redis.
 */
record LiveView(String status, String contentId) {
  static final String ENDED = "ENDED";

  static LiveView of(PartyRow row, LiveParty live) {
    if (row.isEnded()) {
      return new LiveView(ENDED, row.contentId());
    }
    return fromState(row, live.state(row.id()));
  }

  static LiveView fromState(PartyRow row, Optional<Map<String, String>> state) {
    if (row.isEnded()) {
      return new LiveView(ENDED, row.contentId());
    }
    return state
        .map(
            s -> {
              String c = s.getOrDefault("content_id", "");
              return new LiveView(
                  s.getOrDefault("status", row.status()), c.isEmpty() ? row.contentId() : c);
            })
        .orElse(new LiveView(row.status(), row.contentId()));
  }

  boolean isEnded() {
    return ENDED.equals(status);
  }
}
