package com.watchparty.party.party;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.AuthUser;
import com.watchparty.party.events.Event;
import com.watchparty.party.events.EventPublisher;
import com.watchparty.party.ids.SnowflakeIds;
import com.watchparty.party.ids.Tokens;
import com.watchparty.party.live.Idempotency;
import com.watchparty.party.live.LiveParty;
import com.watchparty.party.ports.CatalogPort;
import com.watchparty.party.ports.EntitlementPort;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.IdentityPort;
import com.watchparty.party.ports.Title;
import java.time.Clock;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

/** {@code POST /v1/parties}: every step of specs/technical/003-party-service.md §3, in order. */
@Service
public class CreatePartyService {
  private static final Logger log = LoggerFactory.getLogger(CreatePartyService.class);

  private final Idempotency idempotency;
  private final EntitlementPort entitlement;
  private final IdentityPort identity;
  private final CatalogPort catalog;
  private final PartyRepository parties;
  private final LiveParty live;
  private final SnowflakeIds ids;
  private final PublicUrls urls;
  private final EventPublisher events;
  private final TransactionTemplate tx;
  private final ObjectMapper json;
  private final Clock clock;

  public CreatePartyService(
      Idempotency idempotency,
      EntitlementPort entitlement,
      IdentityPort identity,
      CatalogPort catalog,
      PartyRepository parties,
      LiveParty live,
      SnowflakeIds ids,
      PublicUrls urls,
      EventPublisher events,
      TransactionTemplate tx,
      ObjectMapper json,
      Clock clock) {
    this.idempotency = idempotency;
    this.entitlement = entitlement;
    this.identity = identity;
    this.catalog = catalog;
    this.parties = parties;
    this.live = live;
    this.ids = ids;
    this.urls = urls;
    this.events = events;
    this.tx = tx;
    this.json = json;
    this.clock = clock;
  }

  public record Request(String contentId, int capacity, String title) {}

  public record Response(String partyId, String inviteUrl, String status) {}

  public Response create(AuthUser caller, String idempotencyKey, Request req) {
    // 1. Staff accounts don't take part in parties.
    if (caller.isAdmin()) {
      throw new ApiException(ErrorCode.ADMIN_ACCOUNT, "Admin accounts can't host parties.");
    }
    // 2. Idempotency.
    switch (idempotency.claim(idempotencyKey, caller.userId())) {
      case Idempotency.Outcome.Replay r -> {
        return read(r.response());
      }
      case Idempotency.Outcome.InProgress p ->
          throw new ApiException(
              ErrorCode.IDEMPOTENCY_IN_PROGRESS, "This request is already being processed.");
      case Idempotency.Outcome.OtherUser o ->
          throw new ApiException(
              ErrorCode.IDEMPOTENCY_KEY_REUSED, "This request key has already been used.");
      case Idempotency.Outcome.Claimed c -> {}
    }
    Response response;
    try {
      response = createClaimed(caller.userId(), req);
    } catch (RuntimeException e) {
      try {
        idempotency.release(idempotencyKey, caller.userId());
      } catch (RuntimeException releaseFailure) {
        e.addSuppressed(releaseFailure); // the 30s TTL frees the key anyway
      }
      throw e;
    }
    // 10. Replace the marker with the response.
    try {
      idempotency.store(idempotencyKey, caller.userId(), write(response));
    } catch (RuntimeException e) {
      log.warn("party {} created but idempotent response not stored: {}", response.partyId(), e.toString());
    }
    // 11.
    Map<String, Object> props = new HashMap<>();
    props.put("contentId", req.contentId());
    props.put("capacity", req.capacity());
    events.publish(
        new Event(Event.LIFECYCLE, "party_created", Long.valueOf(response.partyId()), caller.userId(), props));
    // 12.
    return response;
  }

  private Response createClaimed(String userId, Request req) {
    // 3. Hosting requires a subscription.
    if (!entitlement.isSubscriber(userId)) {
      events.publish(
          new Event(
              Event.LIFECYCLE,
              "create_party_blocked",
              null,
              userId,
              Map.of("reason", ErrorCode.SUBSCRIPTION_REQUIRED.name())));
      throw new ApiException(
          ErrorCode.SUBSCRIPTION_REQUIRED, PartyRules.message(ErrorCode.SUBSCRIPTION_REQUIRED));
    }
    // 4. Host limits (re-checked under a per-host lock at step 8).
    checkHostLimits(userId);
    // 5. Content rules.
    Optional<Title> title = Optional.empty();
    if (req.contentId() != null) {
      Identity host = identity.find(userId).orElseThrow(PartyErrors::unauthorized);
      title = catalog.get(req.contentId());
      PartyRules.selectable(title, host)
          .ifPresent(
              code -> {
                throw new ApiException(code, PartyRules.message(code));
              });
    }
    // 6. Capacity: reject, never clamp.
    if (!PartyRules.capacityValid(req.capacity())) {
      throw new ApiException(
          ErrorCode.INVALID_CAPACITY,
          "Capacity must be between "
              + PartyRules.MIN_CAPACITY
              + " and "
              + PartyRules.MAX_CAPACITY
              + ".");
    }
    // 7. Ids.
    long partyId = ids.next();
    String token = Tokens.random128();
    String status = req.contentId() == null ? "LOBBY" : "READY";
    PartyRow row =
        new PartyRow(
            partyId, userId, req.title(), req.contentId(), req.capacity(), status, token, null,
            null, null, null);
    // 8. Postgres first.
    tx.executeWithoutResult(
        s -> {
          parties.lockHost(userId);
          checkHostLimits(userId);
          parties.insert(row);
        });
    // 9. After commit, seed Redis. A failure here costs latency, not the party: the first join
    // rehydrates from Postgres (§5.1).
    try {
      live.seedState(
          new LiveParty.Seed(
              partyId, userId, req.capacity(), req.contentId(),
              title.map(Title::durationMs).orElse(0L)));
      live.setInvite(token, partyId);
    } catch (RuntimeException e) {
      log.warn("party {} created; Redis seed failed, join will rehydrate: {}", partyId, e.toString());
    }
    return new Response(Long.toString(partyId), urls.invite(token), status);
  }

  private void checkHostLimits(String userId) {
    int active = parties.countActive(userId);
    int today = parties.countCreatedSince(userId, PartyRules.startOfToday(clock.instant()));
    if (!PartyRules.hostWithinLimits(active, today)) {
      throw new ApiException(
          ErrorCode.HOST_LIMIT,
          "You can host up to "
              + PartyRules.MAX_ACTIVE_HOSTED
              + " parties at once and "
              + PartyRules.MAX_CREATED_PER_DAY
              + " per day.");
    }
  }

  private String write(Response r) {
    try {
      return json.writeValueAsString(r);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException(e);
    }
  }

  private Response read(String stored) {
    try {
      return json.readValue(stored, Response.class);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException(e);
    }
  }
}
