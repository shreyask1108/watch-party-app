package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.watchparty.party.support.Api;
import com.watchparty.party.support.Containers;
import com.watchparty.party.support.IntegrationTest;
import io.lettuce.core.RedisClient;
import io.lettuce.core.pubsub.RedisPubSubAdapter;
import io.lettuce.core.pubsub.StatefulRedisPubSubConnection;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

/** Spec 003 §9b: leave. */
class LeaveIT extends IntegrationTest {
  /** AC-17. */
  @Test
  void leavingAFullPartyFreesTheSeatForSomeoneNew() throws Exception {
    Api.Party p = api.create(api.login(ASHA), 2, null);
    String kabir = api.login(KABIR);
    api.join(kabir, p, "d");
    api.join(api.registerNew(), p, "d");
    assertThat(api.join(api.registerNew(), p, "d").code()).isEqualTo("PARTY_FULL");
    redis.opsForZSet().add("seat:reconnect", p.id() + ":u_kabir", 1);
    String profiles = "party:{" + p.id() + "}:profiles";
    redis.opsForHash().put(profiles, "u_kabir",
        "{\"displayName\":\"Kabir\",\"muted\":true,\"ready\":true}");

    RedisClient client = RedisClient.create(Containers.redisUrl());
    try (StatefulRedisPubSubConnection<String, String> sub = client.connectPubSub()) {
      BlockingQueue<String> received = new LinkedBlockingQueue<>();
      sub.addListener(new RedisPubSubAdapter<>() {
        @Override
        public void message(String channel, String message) {
          received.add(message);
        }
      });
      sub.sync().subscribe("party:{" + p.id() + "}");

      assertThat(api.delete("/v1/parties/" + p.id() + "/participants/me", kabir).status())
          .isEqualTo(204);

      ObjectMapper json = new ObjectMapper();
      List<JsonNode> msgs = new ArrayList<>();
      for (int i = 0; i < 2; i++) {
        String m = received.poll(5, TimeUnit.SECONDS);
        assertThat(m).isNotNull();
        msgs.add(json.readTree(m));
      }
      JsonNode presence = msgs.get(0);
      assertThat(presence.has("target")).isFalse();
      assertThat(presence.at("/message/type").asText()).isEqualTo("PRESENCE");
      assertThat(presence.at("/message/event").asText()).isEqualTo("LEFT");
      assertThat(presence.at("/message/participant/userId").asText()).isEqualTo("u_kabir");
      assertThat(presence.at("/message/participant/displayName").asText()).isEqualTo("Kabir");
      JsonNode force = msgs.get(1);
      assertThat(force).isEqualTo(json.readTree(
          "{\"target\":{\"userId\":\"u_kabir\"},"
              + "\"message\":{\"type\":\"FORCE_DISCONNECT\",\"reason\":\"LEFT\"}}"));
    } finally {
      client.shutdown();
    }

    assertThat(members(p.id())).isOne();
    // The profile stays: ready resets, muted survives so rejoining can't unmute (003 §9b).
    assertThat(json(redis.opsForHash().get(profiles, "u_kabir"))).isEqualTo(json(
        "{\"displayName\":\"Kabir\",\"muted\":true,\"ready\":false}"));
    assertThat(redis.opsForZSet().score("seat:reconnect", p.id() + ":u_kabir")).isNull();
    assertThat(jdbc.queryForObject(
        "SELECT left_at IS NOT NULL FROM participants WHERE party_id = ? AND user_id = 'u_kabir'",
        Boolean.class, p.id())).isTrue();
    assertThat(events().ofType("participant_left")).singleElement()
        .satisfies(e -> assertThat(e.props()).containsEntry("reason", "LEFT"));
    assertThat(api.join(api.registerNew(), p, "d").status()).isEqualTo(200);
  }

  @Test
  void leaveIsIdempotent() {
    Api.Party p = api.create(api.login(ASHA), 5, null);
    String kabir = api.login(KABIR);
    assertThat(api.delete("/v1/parties/" + p.id() + "/participants/me", kabir).status()).isEqualTo(204);
    assertThat(api.delete("/v1/parties/999/participants/me", kabir).status()).isEqualTo(204);
    assertThat(events().ofType("participant_left")).isEmpty();
  }

  @Test
  void hostCannotLeave() {
    String asha = api.login(ASHA);
    Api.Party p = api.create(asha, 5, null);
    api.join(asha, p, "d");
    Api.Res r = api.delete("/v1/parties/" + p.id() + "/participants/me", asha);
    assertThat(r.status()).isEqualTo(409);
    assertThat(r.code()).isEqualTo("HOST_CANNOT_LEAVE");
    assertThat(members(p.id())).isOne();
  }
}
