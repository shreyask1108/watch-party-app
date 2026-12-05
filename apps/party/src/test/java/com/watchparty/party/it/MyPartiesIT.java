package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Spec 003 §9a: my parties (AC-16). */
class MyPartiesIT extends IntegrationTest {
  @Test
  void hostSeesOwnOpenAndRecentlyEndedPartiesOnly() {
    String asha = api.login(ASHA);
    Api.Party first = api.create(asha, 10, null);
    Api.Party second = api.create(asha, 20, "bbb");
    Api.Party ended = api.create(asha, 5, null);
    api.post("/internal/parties/" + ended.id() + "/finalize", null,
        Map.of("reason", "HOST_ENDED", "peakParticipants", 4, "participants", List.of()));
    Api.Party ravis = api.create(api.login(RAVI), 5, null);
    api.join(api.login(KABIR), second, "d");
    redis.opsForHash().put("party:{" + second.id() + "}:state", "status", "PLAYING");

    Api.Res r = api.get("/v1/me/parties", asha);
    assertThat(r.status()).isEqualTo(200);
    JsonNode open = r.body().get("open");
    assertThat(open).hasSize(2);
    JsonNode newest = open.get(0);
    assertThat(newest.get("partyId").asText()).isEqualTo(Long.toString(second.id()));
    assertThat(newest.get("status").asText()).isEqualTo("PLAYING");
    assertThat(newest.get("content").get("id").asText()).isEqualTo("bbb");
    assertThat(newest.get("content").get("title").asText()).isEqualTo("Big Buck Bunny");
    assertThat(newest.get("participantCount").asInt()).isOne();
    assertThat(newest.get("capacity").asInt()).isEqualTo(20);
    assertThat(newest.get("inviteUrl").asText()).endsWith("/wp/" + second.inviteToken());
    assertThat(newest.get("createdAt").asText()).isNotBlank();
    assertThat(open.get(1).get("partyId").asText()).isEqualTo(Long.toString(first.id()));
    assertThat(open.get(1).get("content").isNull()).isTrue();

    JsonNode recent = r.body().get("recent");
    assertThat(recent).hasSize(1);
    assertThat(recent.get(0).get("partyId").asText()).isEqualTo(Long.toString(ended.id()));
    assertThat(recent.get(0).get("endReason").asText()).isEqualTo("HOST_ENDED");
    assertThat(recent.get(0).get("peakParticipants").asInt()).isEqualTo(4);
    assertThat(recent.get(0).has("inviteUrl")).isFalse();

    assertThat(r.body().toString()).doesNotContain(Long.toString(ravis.id()));
  }

  @Test
  void recentIsCappedAt10WithinSevenDays() {
    String asha = api.login(ASHA);
    for (int i = 0; i < 12; i++) {
      jdbc.update(
          "INSERT INTO parties (id, host_user_id, capacity, status, invite_token, ended_at, end_reason)"
              + " VALUES (?, 'u_asha', 5, 'ENDED', ?, now() - (? * interval '1 hour'), 'IDLE')",
          1000 + i, "tok" + i, i);
    }
    jdbc.update(
        "INSERT INTO parties (id, host_user_id, capacity, status, invite_token, ended_at)"
            + " VALUES (2000, 'u_asha', 5, 'ENDED', 'old', now() - interval '8 days')");
    JsonNode recent = api.get("/v1/me/parties", asha).body().get("recent");
    assertThat(recent).hasSize(10);
    assertThat(recent.get(0).get("partyId").asText()).isEqualTo("1000");
  }

  /** §9a: today's creates, ended ones included, for the daily-cap hero count. */
  @Test
  void createdTodayCountsEveryPartyCreatedToday() {
    String ravi = api.login(RAVI);
    assertThat(api.get("/v1/me/parties", ravi).body().get("createdToday").asInt()).isZero();
    Api.Party ended = api.create(ravi, 5, null);
    api.create(ravi, 5, null);
    jdbc.update("UPDATE parties SET ended_at = now(), status = 'ENDED' WHERE id = ?", ended.id());
    JsonNode body = api.get("/v1/me/parties", ravi).body();
    assertThat(body.get("open")).hasSize(1);
    assertThat(body.get("createdToday").asInt()).isEqualTo(2);
  }

  @Test
  void participantsHaveNoList() {
    String asha = api.login(ASHA);
    String kabir = api.login(KABIR);
    api.join(kabir, api.create(asha, 5, null), "d");
    JsonNode body = api.get("/v1/me/parties", kabir).body();
    assertThat(body.get("open")).isEmpty();
    assertThat(body.get("recent")).isEmpty();
  }
}
