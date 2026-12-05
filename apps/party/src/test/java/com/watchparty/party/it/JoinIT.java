package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import io.lettuce.core.RedisClient;
import io.lettuce.core.pubsub.RedisPubSubAdapter;
import io.lettuce.core.pubsub.StatefulRedisPubSubConnection;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

/** Spec 003 §5 and §12: join, seat claim, rejoin, hand-off, rehydration. */
class JoinIT extends IntegrationTest {
  @Test
  void joinIssuesASingleUseTicketAndRecordsTheParticipant() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    Api.Res r = api.join(api.login(KABIR), p, "kabir-laptop");
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body().get("wsUrl").asText()).isEqualTo("ws://localhost:8081/ws");
    String ticket = r.body().get("ticket").asText();
    // displayName rides in the ticket so realtime never calls identity (002 §2).
    assertThat(json(redis.opsForValue().get("wsticket:" + ticket))).isEqualTo(json(
        "{\"pid\":\"" + p.id() + "\",\"userId\":\"u_kabir\",\"deviceId\":\"kabir-laptop\","
            + "\"displayName\":\"Kabir\"}"));
    assertThat(redis.getExpire("wsticket:" + ticket)).isBetween(1L, 60L);
    assertThat(redis.opsForHash().get("party:{" + p.id() + "}:members", "u_kabir"))
        .isEqualTo("kabir-laptop|JOINING|");
    assertThat(jdbc.queryForObject(
            "SELECT was_subscriber FROM participants WHERE party_id = ? AND user_id = 'u_kabir'",
            Boolean.class, p.id())).isFalse();
    assertThat(events().ofType("participant_joined")).singleElement()
        .satisfies(e -> assertThat(e.props()).containsEntry("isSubscriber", false)
            .containsEntry("rejoin", false).containsEntry("inviteToken", p.inviteToken()));
  }

  /** AC-9. */
  @Test
  void capacity100AdmitsExactly100() {
    Api.Party p = api.create(api.login(ASHA), 100, null);
    for (int i = 0; i < 100; i++) {
      assertThat(api.join(api.registerNew(), p, "d").status()).as("join %d", i).isEqualTo(200);
    }
    Api.Res r = api.join(api.registerNew(), p, "d");
    assertThat(r.status()).isEqualTo(409);
    assertThat(r.code()).isEqualTo("PARTY_FULL");
    assertThat(r.body().get("message").asText()).isNotBlank();
    assertThat(members(p.id())).isEqualTo(100);
  }

  /** AC-10. */
  @Test
  void twentyConcurrentJoinsForTheLastSeatAdmitExactlyOne() throws Exception {
    Api.Party p = api.create(api.login(ASHA), 2, null);
    assertThat(api.join(api.registerNew(), p, "d").status()).isEqualTo(200);
    List<String> tokens = new ArrayList<>();
    for (int i = 0; i < 20; i++) {
      tokens.add(api.registerNew());
    }
    CountDownLatch go = new CountDownLatch(1);
    ExecutorService pool = Executors.newFixedThreadPool(20);
    List<Callable<Api.Res>> calls = new ArrayList<>();
    for (String t : tokens) {
      calls.add(() -> {
        go.await();
        return api.join(t, p, "d");
      });
    }
    List<Future<Api.Res>> futures = new ArrayList<>();
    for (Callable<Api.Res> c : calls) {
      futures.add(pool.submit(c));
    }
    go.countDown();
    List<Api.Res> results = new ArrayList<>();
    for (Future<Api.Res> f : futures) {
      results.add(f.get(30, TimeUnit.SECONDS));
    }
    pool.shutdown();
    assertThat(results).filteredOn(r -> r.status() == 200).hasSize(1);
    assertThat(results).filteredOn(r -> r.status() == 409)
        .hasSize(19).allSatisfy(r -> assertThat(r.code()).isEqualTo("PARTY_FULL"));
    assertThat(members(p.id())).isEqualTo(2);
    assertThat(jdbc.queryForObject(
        "SELECT count(*) FROM participants WHERE party_id = ?", Integer.class, p.id())).isEqualTo(2);
  }

  /** Peak is raised where seats are added; leave and rejoin don't move it (003 §5.2). */
  @Test
  void peakParticipantsCountsSeatsNotConnections() {
    Api.Party p = api.create(api.login(ASHA), 5, null);
    String kabir = api.login(KABIR);
    api.join(kabir, p, "d");
    api.join(api.registerNew(), p, "d");
    api.join(api.registerNew(), p, "d");
    api.delete("/v1/parties/" + p.id() + "/participants/me", kabir);
    api.join(kabir, p, "d");
    api.join(kabir, p, "d");
    assertThat(members(p.id())).isEqualTo(3);
    assertThat(redis.opsForHash().get("party:{" + p.id() + "}:state", "peak_participants"))
        .isEqualTo("3");
  }

  @Test
  void rejoinOnTheSameDeviceKeepsTheSeat() {
    Api.Party p = api.create(api.login(ASHA), 5, null);
    String kabir = api.login(KABIR);
    assertThat(api.join(kabir, p, "dev1").status()).isEqualTo(200);
    jdbc.update("UPDATE participants SET left_at = now() WHERE party_id = ?", p.id());
    assertThat(api.join(kabir, p, "dev1").status()).isEqualTo(200);
    assertThat(members(p.id())).isOne();
    assertThat(jdbc.queryForObject(
        "SELECT left_at IS NULL FROM participants WHERE party_id = ?", Boolean.class, p.id())).isTrue();
    assertThat(events().ofType("participant_joined")).extracting(e -> e.props().get("rejoin"))
        .containsExactly(false, true);
  }

  @Test
  void reconnectingSeatHoldMovesToTheNewDeviceWithoutAPrompt() {
    Api.Party p = api.create(api.login(ASHA), 5, null);
    String kabir = api.login(KABIR);
    api.join(kabir, p, "dev1");
    redis.opsForHash().put("party:{" + p.id() + "}:members", "u_kabir", "dev1|RECONNECTING|");
    Api.Res r = api.join(kabir, p.id(), p.inviteToken(), "dev2", null, false);
    assertThat(r.status()).isEqualTo(200);
    assertThat(redis.opsForHash().get("party:{" + p.id() + "}:members", "u_kabir"))
        .isEqualTo("dev2|RECONNECTING|");
    assertThat(members(p.id())).isOne();
  }

  /** AC-13. */
  @Test
  void secondDevicePromptsThenHandsOffWithoutChangingTheCount() throws Exception {
    Api.Party p = api.create(api.login(ASHA), 5, null);
    String kabir = api.login(KABIR);
    api.join(kabir, p.id(), p.inviteToken(), "phone", "Pixel 8", false);
    api.join(api.registerNew(), p, "x");
    assertThat(members(p.id())).isEqualTo(2);

    Api.Res conflict = api.join(kabir, p.id(), p.inviteToken(), "laptop", "Chrome on Mac", false);
    assertThat(conflict.status()).isEqualTo(409);
    assertThat(conflict.code()).isEqualTo("DEVICE_CONFLICT");
    assertThat(conflict.body().get("deviceLabel").asText()).isEqualTo("Pixel 8");

    RedisClient client = RedisClient.create(redisUrl());
    try (StatefulRedisPubSubConnection<String, String> sub = client.connectPubSub()) {
      BlockingQueue<String> received = new LinkedBlockingQueue<>();
      sub.addListener(new RedisPubSubAdapter<>() {
        @Override
        public void message(String channel, String message) {
          received.add(message);
        }
      });
      sub.sync().subscribe("party:{" + p.id() + "}");

      long before = System.currentTimeMillis();
      Api.Res ok = api.join(kabir, p.id(), p.inviteToken(), "laptop", "Chrome on Mac", true);
      assertThat(ok.status()).isEqualTo(200);
      assertThat(members(p.id())).isEqualTo(2);
      assertThat(redis.opsForHash().get("party:{" + p.id() + "}:members", "u_kabir"))
          .isEqualTo("laptop|HANDOFF_PENDING|Chrome on Mac");
      long deadline = Long.parseLong((String) redis.opsForHash()
          .get("party:{" + p.id() + "}:state", "expected_reconnect:u_kabir"));
      assertThat(deadline).isBetween(before + 55_000, System.currentTimeMillis() + 65_000);

      String msg = received.poll(5, TimeUnit.SECONDS);
      assertThat(msg).isNotNull();
      assertThat(new com.fasterxml.jackson.databind.ObjectMapper().readTree(msg)).isEqualTo(
          new com.fasterxml.jackson.databind.ObjectMapper().readTree(
              "{\"target\":{\"userId\":\"u_kabir\",\"deviceId\":\"phone\"},"
                  + "\"message\":{\"type\":\"FORCE_DISCONNECT\",\"reason\":\"HANDOFF\"}}"));
    } finally {
      client.shutdown();
    }
  }

  @Test
  void deviceConflictWithoutALabelReturnsNull() {
    Api.Party p = api.create(api.login(ASHA), 5, null);
    String kabir = api.login(KABIR);
    api.join(kabir, p, "a");
    Api.Res r = api.join(kabir, p, "b");
    assertThat(r.code()).isEqualTo("DEVICE_CONFLICT");
    assertThat(r.body().get("deviceLabel").isNull()).isTrue();
  }

  @Test
  void endedPartyIs410FromPostgresOrRedis() {
    String asha = api.login(ASHA);
    Api.Party finalized = api.create(asha, 5, null);
    api.post("/internal/parties/" + finalized.id() + "/finalize", null,
        Map.of("reason", "HOST_ENDED", "peakParticipants", 1, "participants", List.of()));
    redis.delete("party:{" + finalized.id() + "}:state"); // TTL'd away: Postgres decides
    Api.Res r = api.join(api.login(KABIR), finalized, "d");
    assertThat(r.status()).isEqualTo(410);
    assertThat(r.code()).isEqualTo("PARTY_ENDED");
    assertThat(redis.hasKey("party:{" + finalized.id() + "}:state")).isFalse(); // not rehydrated

    Api.Party endedLive = api.create(asha, 5, null);
    redis.opsForHash().put("party:{" + endedLive.id() + "}:state", "status", "ENDED");
    assertThat(api.join(api.login(KABIR), endedLive, "d").code()).isEqualTo("PARTY_ENDED");
  }

  @Test
  void redisRehydratesFromPostgresOnJoin() {
    Api.Party p = api.create(api.login(ASHA), 7, "bbb");
    String key = "party:{" + p.id() + "}:state";
    redis.delete(key);
    assertThat(api.join(api.login(KABIR), p, "d").status()).isEqualTo(200);
    Map<Object, Object> state = redis.opsForHash().entries(key);
    assertThat(state).containsEntry("status", "READY").containsEntry("seq", "0")
        .containsEntry("capacity", "7").containsEntry("host_user_id", "u_asha")
        .containsEntry("content_id", "bbb").containsEntry("duration_ms", "634584");
    assertThat(members(p.id())).isOne();
  }

  @Test
  void ageRestrictedTitleBlocksAMinorAtJoin() {
    Api.Party p = api.create(api.login(ASHA), 5, "tears-of-steel");
    Api.Res r = api.join(api.login(TEEN), p, "d");
    assertThat(r.status()).isEqualTo(403);
    assertThat(r.code()).isEqualTo("AGE_RESTRICTED");
    assertThat(members(p.id())).isZero();
  }

  @Test
  void wrongTokenForThisPartyIsInvalidInvite() {
    String asha = api.login(ASHA);
    Api.Party a = api.create(asha, 5, null);
    Api.Party b = api.create(asha, 5, null);
    Api.Res r = api.join(api.login(KABIR), a.id(), b.inviteToken(), "d", null, false);
    assertThat(r.status()).isEqualTo(403);
    assertThat(r.code()).isEqualTo("INVALID_INVITE");
  }

  /** Spec §12 "admin cannot participate" (join half). */
  @Test
  void adminCannotJoin() {
    Api.Party p = api.create(api.login(ASHA), 5, null);
    Api.Res r = api.join(api.login(ADMIN), p, "d");
    assertThat(r.status()).isEqualTo(403);
    assertThat(r.code()).isEqualTo("ADMIN_ACCOUNT");
    assertThat(members(p.id())).isZero();
  }

  @Test
  void deviceIdsThatWouldCorruptRedisValuesAreRejected() {
    Api.Party p = api.create(api.login(ASHA), 5, null);
    String kabir = api.login(KABIR);
    assertThat(api.join(kabir, p, "a:b").code()).isEqualTo("VALIDATION_FAILED");
    assertThat(api.join(kabir, p.id(), p.inviteToken(), "a", "x|y", false).code())
        .isEqualTo("VALIDATION_FAILED");
  }

  private static String redisUrl() {
    return com.watchparty.party.support.Containers.redisUrl();
  }
}
