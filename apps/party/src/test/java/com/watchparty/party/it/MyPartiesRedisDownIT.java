package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.watchparty.party.support.Api;
import com.watchparty.party.support.Containers;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

/** Spec 003 §12 "my parties, Redis down": a separate context whose Redis is unreachable. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class MyPartiesRedisDownIT {
  @DynamicPropertySource
  static void properties(DynamicPropertyRegistry r) {
    Containers.postgres(r);
    r.add("spring.data.redis.url", () -> "redis://127.0.0.1:1");
    r.add("spring.data.redis.timeout", () -> "200ms");
    r.add("spring.data.redis.connect-timeout", () -> "200ms");
  }

  @LocalServerPort int port;
  @Autowired JdbcTemplate jdbc;

  @Test
  void listIsReturnedWithNullParticipantCounts() {
    jdbc.execute("TRUNCATE feedback, participants, parties");
    jdbc.update(
        "INSERT INTO parties (id, host_user_id, title, content_id, capacity, status, invite_token)"
            + " VALUES (1, 'u_asha', 'Movie night', 'bbb', 10, 'READY', 'tokA')");
    Api api = new Api(port);
    Api.Res r = api.get("/v1/me/parties", api.login("asha@example.test"));
    assertThat(r.status()).isEqualTo(200);
    JsonNode open = r.body().get("open");
    assertThat(open).hasSize(1);
    assertThat(open.get(0).has("participantCount")).isTrue();
    assertThat(open.get(0).get("participantCount").isNull()).isTrue();
    assertThat(open.get(0).get("status").asText()).isEqualTo("READY");
    assertThat(open.get(0).get("content").get("title").asText()).isEqualTo("Big Buck Bunny");
  }

  @Test
  void otherRedisDependentEndpointsFailWith503NotAHang() {
    Api api = new Api(port);
    Api.Res r = api.get("/v1/invites/AAAAAAAAAAAAAAAAAAAAAA", null);
    assertThat(r.status()).isEqualTo(503);
    assertThat(r.code()).isEqualTo("UNAVAILABLE");
  }
}
