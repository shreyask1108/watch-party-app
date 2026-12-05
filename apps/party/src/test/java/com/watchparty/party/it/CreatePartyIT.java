package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.RedisCallback;

/** Spec 003 §3 and §12: create party. */
class CreatePartyIT extends IntegrationTest {
  private static Map<String, Object> body(Integer capacity, String contentId) {
    Map<String, Object> b = new HashMap<>();
    b.put("capacity", capacity);
    b.put("contentId", contentId);
    b.put("title", "Friday night");
    return b;
  }

  @Test
  void createsInPostgresAndSeedsRedis() {
    String asha = api.login(ASHA);
    Api.Res r = api.createRaw(asha, body(20, "bbb"), "k1");
    assertThat(r.status()).isEqualTo(201);
    assertThat(r.body().get("status").asText()).isEqualTo("READY");
    String url = r.body().get("inviteUrl").asText();
    assertThat(url).matches("http://localhost:5173/wp/[0-9A-Za-z]{22}");
    long pid = Long.parseLong(r.body().get("partyId").asText());

    Map<String, Object> row = jdbc.queryForMap("SELECT * FROM parties WHERE id = ?", pid);
    assertThat(row).containsEntry("host_user_id", "u_asha").containsEntry("content_id", "bbb")
        .containsEntry("status", "READY").containsEntry("title", "Friday night");

    Map<Object, Object> state = redis.opsForHash().entries("party:{" + pid + "}:state");
    assertThat(state).containsEntry("status", "READY").containsEntry("seq", "0")
        .containsEntry("host_user_id", "u_asha").containsEntry("capacity", "20")
        .containsEntry("duration_ms", "634584").containsEntry("content_id", "bbb")
        .containsEntry("peak_participants", "0");
    // Metadata only: a playback URL never goes into shared state (002 §1.3).
    assertThat(json(state.get("content"))).isEqualTo(json(
        "{\"id\":\"bbb\",\"title\":\"Big Buck Bunny\",\"durationMs\":634584,"
            + "\"posterUrl\":\"" + posterOf("bbb") + "\"}"));
    assertThat(redis.getExpire("party:{" + pid + "}:state")).isPositive();
    String token = url.substring(url.lastIndexOf('/') + 1);
    assertThat(redis.opsForValue().get("invite:" + token)).isEqualTo(Long.toString(pid));
    // Realtime's idle sweeper closes it if nobody enters within 10 minutes (002 §8).
    long redisNow = redis.execute((RedisCallback<Long>) c -> c.serverCommands().time());
    assertThat(redis.opsForZSet().score("idle:deadlines", Long.toString(pid)))
        .isBetween(redisNow + 590_000.0, redisNow + 600_000.0);

    assertThat(events().ofType("party_created")).singleElement()
        .satisfies(e -> assertThat(e.props()).containsEntry("contentId", "bbb").containsEntry("capacity", 20));
  }

  @Test
  void withoutContentStartsInLobby() {
    Api.Res r = api.createRaw(api.login(ASHA), body(5, null), "k");
    assertThat(r.status()).isEqualTo(201);
    assertThat(r.body().get("status").asText()).isEqualTo("LOBBY");
    long pid = Long.parseLong(r.body().get("partyId").asText());
    assertThat(redis.opsForHash().get("party:{" + pid + "}:state", "content")).isEqualTo("");
  }

  /** AC-12. */
  @Test
  void nonSubscriberIsBlockedAndTheBlockIsInstrumented() {
    Api.Res r = api.createRaw(api.login(KABIR), body(20, null), "k");
    assertThat(r.status()).isEqualTo(403);
    assertThat(r.code()).isEqualTo("SUBSCRIPTION_REQUIRED");
    assertThat(r.body().get("message").asText()).isNotBlank();
    assertThat(events().ofType("create_party_blocked")).singleElement()
        .satisfies(e -> {
          assertThat(e.userId()).isEqualTo("u_kabir");
          assertThat(e.props()).containsEntry("reason", "SUBSCRIPTION_REQUIRED");
        });
    assertThat(jdbc.queryForObject("SELECT count(*) FROM parties", Integer.class)).isZero();
  }

  @Test
  void idempotentCreateReturnsTheSameResponseAndOneParty() {
    String asha = api.login(ASHA);
    Api.Res first = api.createRaw(asha, body(20, "bbb"), "same-key");
    Api.Res second = api.createRaw(asha, body(20, "bbb"), "same-key");
    assertThat(first.status()).isEqualTo(201);
    assertThat(second.status()).isEqualTo(201);
    assertThat(second.body()).isEqualTo(first.body());
    assertThat(jdbc.queryForObject("SELECT count(*) FROM parties", Integer.class)).isOne();
  }

  @Test
  void sameKeyFromAnotherUserIs422() {
    api.createRaw(api.login(ASHA), body(20, null), "shared");
    Api.Res r = api.createRaw(api.login(RAVI), body(20, null), "shared");
    assertThat(r.status()).isEqualTo(422);
    assertThat(r.code()).isEqualTo("IDEMPOTENCY_KEY_REUSED");
  }

  @Test
  void concurrentDuplicatesCreateOnePartyAndTheRestSeeInProgressOrReplay() throws Exception {
    String asha = api.login(ASHA);
    ExecutorService pool = Executors.newFixedThreadPool(8);
    List<Callable<Api.Res>> calls = new ArrayList<>();
    for (int i = 0; i < 8; i++) {
      calls.add(() -> api.createRaw(asha, body(20, null), "race"));
    }
    List<Api.Res> results = new ArrayList<>();
    for (Future<Api.Res> f : pool.invokeAll(calls)) {
      results.add(f.get());
    }
    pool.shutdown();
    assertThat(results).allSatisfy(r -> assertThat(r.status()).isIn(201, 409));
    assertThat(results).filteredOn(r -> r.status() == 409)
        .allSatisfy(r -> assertThat(r.code()).isEqualTo("IDEMPOTENCY_IN_PROGRESS"));
    assertThat(jdbc.queryForObject("SELECT count(*) FROM parties", Integer.class)).isOne();
  }

  @Test
  void aFailedRequestFreesItsKeyForARetry() {
    String asha = api.login(ASHA);
    assertThat(api.createRaw(asha, body(101, null), "retry").code()).isEqualTo("INVALID_CAPACITY");
    assertThat(redis.hasKey("idem:retry")).isFalse();
    assertThat(api.createRaw(asha, body(100, null), "retry").status()).isEqualTo(201);
  }

  @Test
  void missingIdempotencyKeyIs400() {
    Api.Res r = api.post("/v1/parties", api.login(ASHA), body(20, null));
    assertThat(r.status()).isEqualTo(400);
    assertThat(r.code()).isEqualTo("IDEMPOTENCY_KEY_REQUIRED");
  }

  @Test
  void capacityOutsideBoundsIsRejectedNeverClamped() {
    String asha = api.login(ASHA);
    for (int bad : new int[] {1, 101}) {
      Api.Res r = api.createRaw(asha, body(bad, null), UUID.randomUUID().toString());
      assertThat(r.status()).isEqualTo(422);
      assertThat(r.code()).isEqualTo("INVALID_CAPACITY");
    }
    assertThat(jdbc.queryForObject("SELECT count(*) FROM parties", Integer.class)).isZero();
  }

  /** Spec §12 content validation, on create: specific reasons. */
  @Test
  void contentRulesRejectWithSpecificReasons() {
    String asha = api.login(ASHA);
    Map<String, String> cases = Map.of(
        "elephants-dream", "CONTENT_NOT_PARTY_ENABLED",
        "dark-truths", "REGION_RESTRICTED",
        "no-such-title", "CONTENT_NOT_FOUND");
    cases.forEach((content, code) -> {
      Api.Res r = api.createRaw(asha, body(20, content), UUID.randomUUID().toString());
      assertThat(r.status()).as(content).isEqualTo(422);
      assertThat(r.code()).as(content).isEqualTo(code);
    });
  }

  @Test
  void fourthConcurrentPartyHitsTheHostLimit() {
    String asha = api.login(ASHA);
    for (int i = 0; i < 3; i++) {
      api.create(asha, 5, null);
    }
    Api.Res r = api.createRaw(asha, body(5, null), "fourth");
    assertThat(r.status()).isEqualTo(429);
    assertThat(r.code()).isEqualTo("HOST_LIMIT");
  }

  @Test
  void eleventhPartyTodayHitsTheHostLimitEvenIfOthersEnded() {
    String asha = api.login(ASHA);
    for (int i = 0; i < 10; i++) {
      long pid = api.create(asha, 5, null).id();
      jdbc.update("UPDATE parties SET ended_at = now(), status = 'ENDED' WHERE id = ?", pid);
    }
    assertThat(api.createRaw(asha, body(5, null), "eleventh").code()).isEqualTo("HOST_LIMIT");
  }

  /** Spec §12 "admin cannot participate" (create half). */
  @Test
  void adminCannotCreate() {
    Api.Res r = api.createRaw(api.login(ADMIN), body(20, null), "k");
    assertThat(r.status()).isEqualTo(403);
    assertThat(r.code()).isEqualTo("ADMIN_ACCOUNT");
  }

  @Test
  void unauthenticatedIs401WithTheErrorEnvelope() {
    Api.Res r = api.createRaw(null, body(20, null), "k");
    assertThat(r.status()).isEqualTo(401);
    assertThat(r.code()).isEqualTo("UNAUTHORIZED");
    assertThat(api.createRaw("garbage", body(20, null), "k").status()).isEqualTo(401);
  }

  @Test
  void survivesRedisSeedFailureBecauseJoinRehydrates() {
    // Simulated by deleting the seed right after create: Postgres alone must be enough.
    String asha = api.login(ASHA);
    Api.Party p = api.create(asha, 5, "bbb");
    redis.delete(List.of("party:{" + p.id() + "}:state", "invite:" + p.inviteToken()));
    assertThat(api.join(api.login(KABIR), p, "dev1").status()).isEqualTo(200);
    String state = "party:{" + p.id() + "}:state";
    assertThat(json(redis.opsForHash().get(state, "content")).get("title").asText())
        .isEqualTo("Big Buck Bunny");
    assertThat(redis.opsForHash().get(state, "peak_participants")).isEqualTo("1");
  }
}
