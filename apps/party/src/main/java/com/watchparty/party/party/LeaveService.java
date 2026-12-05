package com.watchparty.party.party;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.AuthUser;
import com.watchparty.party.events.Event;
import com.watchparty.party.events.EventPublisher;
import com.watchparty.party.live.LiveParty;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.IdentityPort;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import org.springframework.stereotype.Service;

/** {@code DELETE /v1/parties/{id}/participants/me} (§9b). Idempotent. */
@Service
public class LeaveService {
  private final PartyRepository parties;
  private final ParticipantRepository participants;
  private final LiveParty live;
  private final IdentityPort identity;
  private final EventPublisher events;

  public LeaveService(
      PartyRepository parties,
      ParticipantRepository participants,
      LiveParty live,
      IdentityPort identity,
      EventPublisher events) {
    this.parties = parties;
    this.participants = participants;
    this.live = live;
    this.identity = identity;
    this.events = events;
  }

  public void leave(AuthUser caller, long partyId) {
    Optional<PartyRow> row = parties.find(partyId);
    if (row.isEmpty()) {
      return;
    }
    // 1. The host ends the party instead.
    if (row.get().hostUserId().equals(caller.userId())) {
      throw new ApiException(
          ErrorCode.HOST_CANNOT_LEAVE, "As host, end the party instead of leaving it.");
    }
    // 2.
    if (!live.releaseSeat(partyId, caller.userId())) {
      return;
    }
    // 3. Receivers of LEFT use only userId; the other fields are defaults.
    Map<String, Object> participant = new LinkedHashMap<>();
    participant.put("userId", caller.userId());
    participant.put(
        "displayName", identity.find(caller.userId()).map(Identity::displayName).orElse(""));
    participant.put("isHost", false);
    participant.put("muted", false);
    participant.put("presence", "CONNECTED");
    participant.put("ready", false);
    live.publish(
        partyId, null, Map.of("type", "PRESENCE", "event", "LEFT", "participant", participant));
    live.publish(
        partyId,
        Map.of("userId", caller.userId()),
        Map.of("type", "FORCE_DISCONNECT", "reason", "LEFT"));
    // 4.
    participants.markLeft(partyId, caller.userId());
    events.publish(
        new Event(
            Event.PARTICIPANT, "participant_left", partyId, caller.userId(), Map.of("reason", "LEFT")));
  }
}
