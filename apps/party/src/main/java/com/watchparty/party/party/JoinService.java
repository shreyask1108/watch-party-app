package com.watchparty.party.party;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.AuthUser;
import com.watchparty.party.events.Event;
import com.watchparty.party.events.EventPublisher;
import com.watchparty.party.live.LiveParty;
import com.watchparty.party.ports.CatalogPort;
import com.watchparty.party.ports.EntitlementPort;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.IdentityPort;
import com.watchparty.party.ports.Title;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

/**
 * {@code POST /v1/parties/{id}/join}, the first join with an invite (specs/technical/003-party-service.md
 * §5), and {@code POST /v1/parties/{id}/reconnect}, every later connection, checked against
 * membership instead (§5.3).
 */
@Service
public class JoinService {
  /** {@code claim_seat.lua}'s result when a forced hand-off took the seat from another device. */
  private static final String HANDOFF = "HANDOFF";

  private final Invites invites;
  private final PartyRepository parties;
  private final Rehydrator rehydrator;
  private final LiveParty live;
  private final ParticipantRepository participants;
  private final IdentityPort identity;
  private final EntitlementPort entitlement;
  private final CatalogPort catalog;
  private final PublicUrls urls;
  private final EventPublisher events;
  private final HoldoutExperiment holdout;

  public JoinService(
      Invites invites,
      PartyRepository parties,
      Rehydrator rehydrator,
      LiveParty live,
      ParticipantRepository participants,
      IdentityPort identity,
      EntitlementPort entitlement,
      CatalogPort catalog,
      PublicUrls urls,
      EventPublisher events,
      HoldoutExperiment holdout) {
    this.invites = invites;
    this.parties = parties;
    this.rehydrator = rehydrator;
    this.live = live;
    this.participants = participants;
    this.identity = identity;
    this.entitlement = entitlement;
    this.catalog = catalog;
    this.urls = urls;
    this.events = events;
    this.holdout = holdout;
  }

  public record Request(
      String inviteToken, String deviceId, String deviceLabel, boolean forceHandoff) {}

  public record ReconnectRequest(String deviceId, String deviceLabel, boolean forceHandoff) {}

  /** {@code title} and the current {@code inviteUrl} are for the room's header and copy button. */
  public record Response(String wsUrl, String ticket, String title, String inviteUrl) {}

  public Response join(AuthUser caller, long partyId, Request req) {
    // 1.
    if (caller.isAdmin()) {
      throw new ApiException(ErrorCode.ADMIN_ACCOUNT, "Admin accounts can't join parties.");
    }
    // 2. The token must be this party's current token.
    PartyRow row =
        invites.resolve(req.inviteToken())
            .filter(r -> r.id() == partyId)
            .orElseThrow(PartyErrors::invalidInvite);
    // 3. Redis status if present; otherwise the row, which finalize marks ENDED.
    if (row.isEnded()) {
      throw PartyErrors.ended();
    }
    Optional<Map<String, String>> state = live.state(partyId);
    if (state.isEmpty()) {
      rehydrator.ensureState(row); // §5.1
      state = live.state(partyId);
    }
    if (state.map(s -> "ENDED".equals(s.get("status"))).orElse(false)) {
      throw PartyErrors.ended();
    }
    // 4. Region and age against the current content.
    Identity user = identity.find(caller.userId()).orElseThrow(PartyErrors::unauthorized);
    String contentId =
        state.map(s -> s.get("content_id")).filter(c -> !c.isEmpty()).orElse(row.contentId());
    Optional<Title> title = contentId == null ? Optional.empty() : catalog.get(contentId);
    title
        .flatMap(t -> PartyRules.viewable(t, user))
        .ifPresent(
            code -> {
              throw new ApiException(code, HttpStatus.FORBIDDEN, PartyRules.message(code));
            });
    // 4a. Holdout (004 §5): only a non-subscriber's first join, while the experiment runs.
    boolean subscriber = entitlement.isSubscriber(caller.userId());
    if (!subscriber
        && holdout.running()
        && !participants.exists(partyId, caller.userId())) {
      HoldoutExperiment.Arm arm = holdout.arm(caller.userId());
      Map<String, Object> exposure = new HashMap<>();
      exposure.put("experiment", HoldoutExperiment.NAME);
      exposure.put("arm", arm.name());
      exposure.put("inviteToken", req.inviteToken());
      events.publish(
          new Event(Event.PARTICIPANT, "experiment_exposure", partyId, caller.userId(), exposure));
      if (arm == HoldoutExperiment.Arm.HOLDOUT) {
        throw heldOut(title);
      }
    }
    // 5. Atomic seat claim.
    String label = req.deviceLabel() == null ? "" : req.deviceLabel();
    LiveParty.Claim claim =
        live.claimSeat(partyId, caller.userId(), req.deviceId(), label, req.forceHandoff());
    if (claim instanceof LiveParty.Claim.NoState) {
      rehydrator.ensureState(row); // state expired between steps 3 and 5
      claim = live.claimSeat(partyId, caller.userId(), req.deviceId(), label, req.forceHandoff());
    }
    switch (claim) {
      case LiveParty.Claim.Ok ok -> {}
      case LiveParty.Claim.Full f ->
          throw new ApiException(ErrorCode.PARTY_FULL, "This party is full.");
      case LiveParty.Claim.DeviceConflict d -> throw deviceConflict(d);
      case LiveParty.Claim.Ended e -> throw PartyErrors.ended();
      case LiveParty.Claim.NoState n ->
          throw new ApiException(ErrorCode.UNAVAILABLE, "Please try again.");
      case LiveParty.Claim.NotMember n -> throw new IllegalStateException("join never checks membership");
      case LiveParty.Claim.Kicked k -> throw kicked();
    }
    String kind = ((LiveParty.Claim.Ok) claim).kind();
    boolean newSeat = "NEW".equals(kind);
    // 6. Durable participant record. Give back a seat we just took if this fails.
    boolean rejoin;
    try {
      rejoin = !participants.upsertJoin(partyId, caller.userId(), subscriber);
    } catch (RuntimeException e) {
      if (newSeat) {
        try {
          live.releaseSeat(partyId, caller.userId());
        } catch (RuntimeException releaseFailure) {
          e.addSuppressed(releaseFailure);
        }
      }
      throw e;
    }
    // 7.
    String ticket = live.issueTicket(partyId, caller.userId(), req.deviceId(), user.displayName());
    // 8.
    Map<String, Object> props = new HashMap<>();
    props.put("inviteToken", req.inviteToken());
    props.put("isSubscriber", subscriber);
    props.put("rejoin", rejoin);
    events.publish(new Event(Event.PARTICIPANT, "participant_joined", partyId, caller.userId(), props));
    if (HANDOFF.equals(kind)) {
      events.publish(handoff(partyId, caller.userId()));
    }
    // 9.
    return response(row, ticket);
  }

  /** §5.3: a fresh ticket for a current member. No invite, no seat added, no join event. */
  public Response reconnect(AuthUser caller, long partyId, ReconnectRequest req) {
    // 1.
    if (caller.isAdmin()) {
      throw new ApiException(ErrorCode.ADMIN_ACCOUNT, "Admin accounts can't join parties.");
    }
    // 2.
    PartyRow row = parties.find(partyId).orElseThrow(PartyErrors::notFound);
    if (row.isEnded()) {
      throw PartyErrors.ended();
    }
    // 3. Membership is the seat in Redis (000 §4a). No state means no seat.
    Identity user = identity.find(caller.userId()).orElseThrow(PartyErrors::unauthorized);
    String label = req.deviceLabel() == null ? "" : req.deviceLabel();
    LiveParty.Claim claim =
        live.claimSeat(partyId, caller.userId(), req.deviceId(), label, req.forceHandoff(), true);
    switch (claim) {
      case LiveParty.Claim.Ok ok -> {}
      case LiveParty.Claim.NotMember n -> throw notParticipant();
      case LiveParty.Claim.NoState n -> throw notParticipant();
      case LiveParty.Claim.Ended e -> throw PartyErrors.ended();
      case LiveParty.Claim.DeviceConflict d -> throw deviceConflict(d);
      case LiveParty.Claim.Full f -> throw new IllegalStateException("reconnect never adds a seat");
      case LiveParty.Claim.Kicked k -> throw kicked();
    }
    // 4–5.
    String ticket = live.issueTicket(partyId, caller.userId(), req.deviceId(), user.displayName());
    if (claim instanceof LiveParty.Claim.Ok ok && HANDOFF.equals(ok.kind())) {
      events.publish(handoff(partyId, caller.userId()));
    }
    return response(row, ticket);
  }

  private static Event handoff(long partyId, String userId) {
    return new Event(Event.PARTICIPANT, "handoff", partyId, userId, Map.of());
  }

  /** {@code content} and {@code contentUrl} are both null if no title is selected yet. */
  private ApiException heldOut(Optional<Title> title) {
    Map<String, Object> extra = new HashMap<>();
    extra.put(
        "content",
        title.map(t -> new MyPartiesService.ContentSummary(t.id(), t.title(), t.posterUrl()))
            .orElse(null));
    extra.put("contentUrl", title.map(t -> urls.content(t.id())).orElse(null));
    return new ApiException(
        ErrorCode.HOLDOUT, "This party isn't available to you, but you can watch the title.", extra);
  }

  private Response response(PartyRow row, String ticket) {
    return new Response(urls.ws(), ticket, row.title(), urls.invite(row.inviteToken()));
  }

  private static ApiException kicked() {
    return new ApiException(ErrorCode.KICKED, "You were removed from this party.");
  }

  private static ApiException notParticipant() {
    return new ApiException(
        ErrorCode.NOT_PARTICIPANT, "You're no longer in this party. Open the invite link to join again.");
  }

  private static ApiException deviceConflict(LiveParty.Claim.DeviceConflict d) {
    Map<String, Object> extra = new HashMap<>();
    extra.put("deviceLabel", d.deviceLabel());
    return new ApiException(
        ErrorCode.DEVICE_CONFLICT, "You're already in this party on another device.", extra);
  }
}
