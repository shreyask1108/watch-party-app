package com.watchparty.party.party;

import java.time.Instant;

/** A {@code parties} row. {@code status} here is only LOBBY, READY, or ENDED; live status is in Redis. */
public record PartyRow(
    long id,
    String hostUserId,
    String title,
    String contentId,
    int capacity,
    String status,
    String inviteToken,
    Instant createdAt,
    Instant endedAt,
    String endReason,
    Integer peakParticipants) {
  public boolean isEnded() {
    return endedAt != null || "ENDED".equals(status);
  }
}
