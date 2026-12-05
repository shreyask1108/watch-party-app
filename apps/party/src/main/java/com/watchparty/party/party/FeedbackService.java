package com.watchparty.party.party;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.AuthUser;
import com.watchparty.party.events.Event;
import com.watchparty.party.events.EventPublisher;
import com.watchparty.party.live.LiveParty;
import java.time.Clock;
import java.time.Duration;
import java.util.HashMap;
import java.util.Map;
import org.springframework.stereotype.Service;

/** {@code POST /v1/parties/{id}/feedback} (§7). */
@Service
public class FeedbackService {
  static final Duration AFTER_END = Duration.ofHours(1);

  private final PartyRepository parties;
  private final ParticipantRepository participants;
  private final LiveParty live;
  private final EventPublisher events;
  private final Clock clock;

  public FeedbackService(
      PartyRepository parties,
      ParticipantRepository participants,
      LiveParty live,
      EventPublisher events,
      Clock clock) {
    this.parties = parties;
    this.participants = participants;
    this.live = live;
    this.events = events;
    this.clock = clock;
  }

  public void submit(AuthUser caller, long partyId, int rating, String comment) {
    PartyRow row = parties.find(partyId).orElseThrow(PartyErrors::notFound);
    if (!participants.exists(partyId, caller.userId())) {
      throw new ApiException(ErrorCode.NOT_PARTICIPANT, "Only party members can leave feedback.");
    }
    if (!open(row)) {
      throw new ApiException(ErrorCode.FEEDBACK_CLOSED, "Feedback for this party is closed.");
    }
    String text = comment == null || comment.isBlank() ? null : comment.strip();
    participants.upsertFeedback(partyId, caller.userId(), rating, text);
    // Free text addressed to Hotstar (004-analytics.md §3), not chat.
    Map<String, Object> props = new HashMap<>();
    props.put("rating", rating);
    props.put("comment", text);
    events.publish(
        new Event(
            Event.INTERACTION,
            "feedback_submitted",
            partyId,
            caller.userId(),
            props));
  }

  /** CONTENT_ENDED, or within 1h of ENDED. */
  private boolean open(PartyRow row) {
    if (row.endedAt() != null) {
      return !clock.instant().isAfter(row.endedAt().plus(AFTER_END));
    }
    String status = live.status(row.id()).orElse(row.status());
    // ENDED in Redis but not yet finalized: the party ended moments ago.
    return "CONTENT_ENDED".equals(status) || "ENDED".equals(status);
  }
}
