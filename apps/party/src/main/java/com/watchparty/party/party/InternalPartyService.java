package com.watchparty.party.party;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.ports.CatalogPort;
import com.watchparty.party.ports.EntitlementPort;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.IdentityPort;
import com.watchparty.party.ports.Title;
import java.util.List;
import java.util.Optional;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Content validation (§6) and finalize (§6a), called by the realtime service. */
@Service
public class InternalPartyService {
  private final PartyRepository parties;
  private final ParticipantRepository participants;
  private final EntitlementPort entitlement;
  private final IdentityPort identity;
  private final CatalogPort catalog;

  public InternalPartyService(
      PartyRepository parties,
      ParticipantRepository participants,
      EntitlementPort entitlement,
      IdentityPort identity,
      CatalogPort catalog) {
    this.parties = parties;
    this.participants = participants;
    this.entitlement = entitlement;
    this.identity = identity;
    this.catalog = catalog;
  }

  /** Shape of {@code Content} in 002-realtime-service.md §1.3. */
  public record Content(
      String id, String title, long durationMs, String posterUrl, String playbackUrl) {}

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
        true, new Content(t.id(), t.title(), t.durationMs(), t.posterUrl(), t.playbackUrl()), null);
  }

  private static Validation rejected(ErrorCode code) {
    return new Validation(false, null, code.name());
  }

  public record Watched(String userId, long watchedMs) {}

  /** Idempotent: a second call for an ended party changes nothing. */
  @Transactional
  public void finalizeParty(long partyId, String reason, int peak, List<Watched> watched) {
    PartyRow row = parties.findForUpdate(partyId).orElseThrow(PartyErrors::notFound);
    if (row.endedAt() != null) {
      return;
    }
    parties.markEnded(partyId, reason, peak);
    for (Watched w : watched) {
      participants.setWatched(partyId, w.userId(), w.watchedMs());
    }
    participants.markAllLeft(partyId);
  }
}
