package com.watchparty.party.party;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.events.Event;
import com.watchparty.party.events.EventPublisher;
import com.watchparty.party.ports.CatalogPort;
import com.watchparty.party.ports.EntitlementPort;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.IdentityPort;
import com.watchparty.party.ports.Title;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/** Content validation (§6) and finalize (§6a), called by the realtime service. */
@Service
public class InternalPartyService {
  private final PartyRepository parties;
  private final ParticipantRepository participants;
  private final EntitlementPort entitlement;
  private final IdentityPort identity;
  private final CatalogPort catalog;
  private final EventPublisher events;

  public InternalPartyService(
      PartyRepository parties,
      ParticipantRepository participants,
      EntitlementPort entitlement,
      IdentityPort identity,
      CatalogPort catalog,
      EventPublisher events) {
    this.parties = parties;
    this.participants = participants;
    this.entitlement = entitlement;
    this.identity = identity;
    this.catalog = catalog;
    this.events = events;
  }

  /** Shape of {@code Content} in 002-realtime-service.md §1.3: metadata, no playback URL. */
  public record Content(String id, String title, long durationMs, String posterUrl) {}

  /** {@code { ok, content }} or {@code { ok: false, reason }}. */
  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Validation(boolean ok, Content content, String reason) {}

  public Validation validate(long partyId, String contentId, String hostUserId) {
    PartyRow row = parties.find(partyId).orElseThrow(PartyErrors::notFound);
    if (!entitlement.isSubscriber(hostUserId)) {
      return rejected(ErrorCode.SUBSCRIPTION_REQUIRED);
    }
    Optional<Identity> host = identity.find(hostUserId);
    if (host.isEmpty()) {
      return rejected(ErrorCode.SUBSCRIPTION_REQUIRED);
    }
    Optional<Title> title = catalog.get(contentId);
    Optional<ErrorCode> problem = PartyRules.selectable(title, host.get());
    if (problem.isPresent()) {
      return rejected(problem.get());
    }
    // Keep Postgres current so rehydration restores the selected title.
    parties.updateContent(row.id(), contentId);
    Title t = title.get();
    return new Validation(
        true, new Content(t.id(), t.title(), t.durationMs(), t.posterUrl()), null);
  }

  private static Validation rejected(ErrorCode code) {
    return new Validation(false, null, code.name());
  }

  /**
   * §6b: the host kicked {@code userId}; realtime already released the seat. Idempotent: the event
   * goes out only when this call closes the row.
   */
  @Transactional
  public void removed(long partyId, String userId) {
    parties.find(partyId).orElseThrow(PartyErrors::notFound);
    if (participants.markLeft(partyId, userId)) {
      events.publish(
          new Event(Event.PARTICIPANT, "participant_left", partyId, userId, Map.of("reason", "KICKED")));
    }
  }

  public record Watched(String userId, long watchedMs) {}

  /**
   * Idempotent: a second call for an ended party changes nothing. {@code party_ended} and one
   * {@code watch_time} per participants row go out only when this call ends the party, and only
   * after the transaction commits, so retries never double-count (004-analytics.md §3).
   */
  @Transactional
  public void finalizeParty(long partyId, String reason, int peak, List<Watched> watched) {
    PartyRow row = parties.findForUpdate(partyId).orElseThrow(PartyErrors::notFound);
    if (row.endedAt() != null) {
      return;
    }
    Optional<Long> durationMs = parties.markEnded(partyId, reason, peak);
    if (durationMs.isEmpty()) {
      return; // ended by someone else after all: their call emits
    }
    for (Watched w : watched) {
      participants.setWatched(partyId, w.userId(), w.watchedMs());
    }
    participants.markAllLeft(partyId);

    List<Event> ended = new ArrayList<>();
    Map<String, Object> props = new HashMap<>();
    props.put("reason", reason);
    props.put("durationMs", durationMs.get());
    props.put("peakParticipants", peak);
    ended.add(new Event(Event.LIFECYCLE, "party_ended", partyId, null, props));
    Long contentDurationMs =
        row.contentId() == null
            ? null
            : catalog.get(row.contentId()).map(Title::durationMs).orElse(null);
    for (ParticipantRepository.WatchTime w : participants.watchTimes(partyId)) {
      Map<String, Object> wt = new HashMap<>();
      wt.put("watchedMs", w.watchedMs());
      wt.put("contentDurationMs", contentDurationMs);
      ended.add(new Event(Event.PARTICIPANT, "watch_time", partyId, w.userId(), wt));
    }
    afterCommit(() -> ended.forEach(events::publish));
  }

  private static void afterCommit(Runnable action) {
    TransactionSynchronizationManager.registerSynchronization(
        new TransactionSynchronization() {
          @Override
          public void afterCommit() {
            action.run();
          }
        });
  }
}
