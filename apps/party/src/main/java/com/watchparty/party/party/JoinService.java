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

/** {@code POST /v1/parties/{id}/join} (specs/technical/003-party-service.md §5). */
@Service
public class JoinService {
  private final Invites invites;
  private final Rehydrator rehydrator;
  private final LiveParty live;
  private final ParticipantRepository participants;
  private final IdentityPort identity;
  private final EntitlementPort entitlement;
  private final CatalogPort catalog;
  private final PublicUrls urls;
  private final EventPublisher events;

  public JoinService(
      Invites invites,
      Rehydrator rehydrator,
      LiveParty live,
      ParticipantRepository participants,
      IdentityPort identity,
      EntitlementPort entitlement,
      CatalogPort catalog,
      PublicUrls urls,
      EventPublisher events) {
    this.invites = invites;
    this.rehydrator = rehydrator;
    this.live = live;
    this.participants = participants;
    this.identity = identity;
    this.entitlement = entitlement;
    this.catalog = catalog;
    this.urls = urls;
    this.events = events;
  }

  public record Request(
      String inviteToken, String deviceId, String deviceLabel, boolean forceHandoff) {}

  public record Response(String wsUrl, String ticket) {}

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
    if (contentId != null) {
      Optional<Title> title = catalog.get(contentId);
      title
          .flatMap(t -> PartyRules.viewable(t, user))
          .ifPresent(
              code -> {
                throw new ApiException(code, HttpStatus.FORBIDDEN, PartyRules.message(code));
              });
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
      case LiveParty.Claim.DeviceConflict d -> {
        Map<String, Object> extra = new HashMap<>();
        extra.put("deviceLabel", d.deviceLabel());
        throw new ApiException(
            ErrorCode.DEVICE_CONFLICT, "You're already in this party on another device.", extra);
      }
      case LiveParty.Claim.Ended e -> throw PartyErrors.ended();
      case LiveParty.Claim.NoState n ->
          throw new ApiException(ErrorCode.UNAVAILABLE, "Please try again.");
    }
    boolean newSeat = "NEW".equals(((LiveParty.Claim.Ok) claim).kind());
    // 6. Durable participant record. Give back a seat we just took if this fails.
    boolean subscriber = entitlement.isSubscriber(caller.userId());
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
    // 9.
    return new Response(urls.ws(), ticket);
  }
}
