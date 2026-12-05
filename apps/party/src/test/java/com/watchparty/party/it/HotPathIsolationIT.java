package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.events.EventPublisher;
import com.watchparty.party.events.KafkaEventPublisher;
import com.watchparty.party.support.Api;
import com.watchparty.party.support.Containers;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.TestPropertySource;

/**
 * 004-analytics.md §1 and §11 "hot-path isolation": with the real Kafka producer and no broker,
 * every event-emitting request still succeeds promptly.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@TestPropertySource(properties = {"party.holdout.pct=0", "party.holdout.ends-at=2999-01-01"})
class HotPathIsolationIT {
  /** Far below the producer's 1s max.block.ms per send, which a blocking path would hit. */
  private static final long PROMPT_MS = 900;

  @DynamicPropertySource
  static void properties(DynamicPropertyRegistry r) {
    Containers.postgres(r); // party.kafka.brokers = 127.0.0.1:1, nothing listening
    r.add("spring.data.redis.url", Containers::redisUrl);
  }

  @LocalServerPort int port;
  @Autowired JdbcTemplate jdbc;
  @Autowired EventPublisher publisher;

  private record Timed(Api.Res res, long ms) {}

  private static Timed timed(java.util.function.Supplier<Api.Res> call) {
    long start = System.nanoTime();
    Api.Res res = call.get();
    return new Timed(res, (System.nanoTime() - start) / 1_000_000);
  }

  @Test
  void createJoinAndFinalizeSucceedWithTheBrokerDown() {
    assertThat(publisher).isInstanceOf(KafkaEventPublisher.class);
    jdbc.execute("TRUNCATE feedback, participants, parties, identity_mock.subscriptions");
    Api api = new Api(port);
    String asha = api.login("asha@example.test");
    String kabir = api.login("kabir@example.test");
    api.create(asha, 5, null); // warm-up: first request pays class loading, not Kafka

    Timed created = timed(() -> api.createRaw(asha, Map.of("capacity", 5, "contentId", "bbb"),
        java.util.UUID.randomUUID().toString()));
    assertThat(created.res().status()).isEqualTo(201);
    String url = created.res().body().get("inviteUrl").asText();
    long pid = Long.parseLong(created.res().body().get("partyId").asText());
    String invite = url.substring(url.lastIndexOf('/') + 1);

    Timed preview = timed(() -> api.get("/v1/invites/" + invite, null));
    Timed joined = timed(() -> api.join(kabir, pid, invite, "d", null, false));
    Timed blocked = timed(() -> api.createRaw(kabir, Map.of("capacity", 5), java.util.UUID.randomUUID().toString()));
    Timed finalized = timed(() -> api.post("/internal/parties/" + pid + "/finalize", null,
        Map.of("reason", "HOST_ENDED", "peakParticipants", 1, "participants", List.of())));

    assertThat(preview.res().status()).isEqualTo(200);
    assertThat(joined.res().status()).isEqualTo(200);
    assertThat(blocked.res().code()).isEqualTo("SUBSCRIPTION_REQUIRED");
    assertThat(finalized.res().status()).isEqualTo(204);
    for (Timed t : List.of(created, preview, joined, blocked, finalized)) {
      assertThat(t.ms()).as(t.res().toString()).isLessThan(PROMPT_MS);
    }
  }
}
