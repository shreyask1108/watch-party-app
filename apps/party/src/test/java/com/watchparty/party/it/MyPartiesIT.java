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

  /**
   * §9a: realtime announces an end (STATE ENDED, PARTY_ENDED) before finalize records it in
   * Postgres (002 §9), and the host's Home loads in that gap. A party that has ended live is
   * never listed as open.
   */
  @Test
  void aPartyEndedLiveButNotYetRecordedIsNotOpen() {
    String asha = api.login(ASHA);
    Api.Party stillOpen = api.create(asha, 5, null);
    Api.Party ending = api.create(asha, 5, "bbb");
    redis.opsForHash().put("party:{" + ending.id() + "}:state", "status", "ENDED");

    JsonNode body = api.get("/v1/me/parties", asha).body();
    assertThat(body.get("open")).hasSize(1);
    assertThat(body.get("open").get(0).get("partyId").asText())
        .isEqualTo(Long.toString(stillOpen.id()));
    // Never recorded within the wait: in neither list rather than wrongly open.
    assertThat(body.get("recent")).isEmpty();
  }

  /** §9a: when finalize lands within the wait, the same response lists it as recently ended. */
  @Test
  void aPartyEndedLiveIsRecentOnceFinalizeLandsWithinTheWait() throws Exception {
    String asha = api.login(ASHA);
    String kabir = api.login(KABIR);
    Api.Party ending = api.create(asha, 5, "bbb");
    api.join(asha, ending, "host");
    api.join(kabir, ending, "d");
    redis.opsForHash().put("party:{" + ending.id() + "}:state", "status", "ENDED");

    java.util.concurrent.CompletableFuture<Void> finalize =
        java.util.concurrent.CompletableFuture.runAsync(
            () -> {
              try {
                Thread.sleep(100);
              } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
              }
              api.post("/internal/parties/" + ending.id() + "/finalize", null,
                  Map.of("reason", "HOST_ENDED", "peakParticipants", 2, "participants", List.of()));
            });

    JsonNode body = api.get("/v1/me/parties", asha).body();
    finalize.get();
    assertThat(body.get("open")).isEmpty();
    assertThat(body.get("recent")).hasSize(1);
    assertThat(body.get("recent").get(0).get("partyId").asText())
        .isEqualTo(Long.toString(ending.id()));
    assertThat(body.get("recent").get(0).get("endReason").asText()).isEqualTo("HOST_ENDED");
    assertThat(body.get("feedbackDue")).hasSize(1);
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

  /** §9a, §12 "feedback due": server-driven rating card for every role. */
  @Test
  void participantSeesFeedbackDueUntilRatedAndRecentCarriesFeedbackState() {
    String asha = api.login(ASHA);
    String kabir = api.login(KABIR);
    Api.Party p = api.create(asha, 5, "bbb");
    api.join(asha, p, "host");
    api.join(kabir, p, "d");
    Api.Party stillOpen = api.create(asha, 5, null);
    api.join(kabir, stillOpen, "d");
    api.post("/internal/parties/" + p.id() + "/finalize", null,
        Map.of("reason", "HOST_ENDED", "peakParticipants", 2, "participants", List.of()));
    Api.Party notMine = api.create(api.login(RAVI), 5, null);
    api.post("/internal/parties/" + notMine.id() + "/finalize", null,
        Map.of("reason", "HOST_ENDED", "peakParticipants", 0, "participants", List.of()));

    JsonNode due = api.get("/v1/me/parties", kabir).body().get("feedbackDue");
    assertThat(due).hasSize(1);
    JsonNode card = due.get(0);
    assertThat(card.get("partyId").asText()).isEqualTo(Long.toString(p.id()));
    assertThat(card.get("title").asText()).isEqualTo("Friday night");
    assertThat(card.get("content").get("id").asText()).isEqualTo("bbb");
    assertThat(card.get("content").get("title").asText()).isEqualTo("Big Buck Bunny");
    assertThat(card.get("content").get("posterUrl").asText()).isEqualTo(posterOf("bbb"));
    java.time.Instant endedAt = java.time.Instant.parse(card.get("endedAt").asText());
    assertThat(java.time.Instant.parse(card.get("feedbackClosesAt").asText()))
        .isEqualTo(endedAt.plus(java.time.Duration.ofHours(1)));

    // The host sees the same card, and recent carries the feedback state.
    JsonNode host = api.get("/v1/me/parties", asha).body();
    assertThat(host.get("feedbackDue")).hasSize(1);
    assertThat(host.get("recent").get(0).get("feedbackOpen").asBoolean()).isTrue();
    assertThat(host.get("recent").get(0).get("rated").asBoolean()).isFalse();

    // Rating clears the card for that user only.
    assertThat(api.post("/v1/parties/" + p.id() + "/feedback", kabir, Map.of("rating", 4)).status())
        .isEqualTo(204);
    assertThat(api.get("/v1/me/parties", kabir).body().get("feedbackDue")).isEmpty();
    assertThat(api.get("/v1/me/parties", asha).body().get("feedbackDue")).hasSize(1);
    assertThat(api.post("/v1/parties/" + p.id() + "/feedback", asha, Map.of("rating", 5)).status())
        .isEqualTo(204);
    host = api.get("/v1/me/parties", asha).body();
    assertThat(host.get("feedbackDue")).isEmpty();
    assertThat(host.get("recent").get(0).get("rated").asBoolean()).isTrue();
    assertThat(host.get("recent").get(0).get("feedbackOpen").asBoolean()).isTrue();
  }

  @Test
  void feedbackDueAndFeedbackOpenEndAnHourAfterTheEnd() {
    String asha = api.login(ASHA);
    String kabir = api.login(KABIR);
    Api.Party p = api.create(asha, 5, null);
    api.join(kabir, p, "d");
    api.post("/internal/parties/" + p.id() + "/finalize", null,
        Map.of("reason", "IDLE", "peakParticipants", 1, "participants", List.of()));
    JsonNode card = api.get("/v1/me/parties", kabir).body().get("feedbackDue").get(0);
    assertThat(card.get("content").isNull()).isTrue();

    jdbc.update("UPDATE parties SET ended_at = now() - interval '59 minutes' WHERE id = ?", p.id());
    assertThat(api.get("/v1/me/parties", kabir).body().get("feedbackDue")).hasSize(1);
    jdbc.update("UPDATE parties SET ended_at = now() - interval '61 minutes' WHERE id = ?", p.id());
    assertThat(api.get("/v1/me/parties", kabir).body().get("feedbackDue")).isEmpty();
    JsonNode recent = api.get("/v1/me/parties", asha).body().get("recent");
    assertThat(recent.get(0).get("feedbackOpen").asBoolean()).isFalse();
    assertThat(recent.get(0).get("rated").asBoolean()).isFalse();
  }

  @Test
  void participantsHaveNoList() {
    String asha = api.login(ASHA);
    String kabir = api.login(KABIR);
    api.join(kabir, api.create(asha, 5, null), "d");
    JsonNode body = api.get("/v1/me/parties", kabir).body();
    assertThat(body.get("open")).isEmpty();
    assertThat(body.get("recent")).isEmpty();
    assertThat(body.get("feedbackDue")).isEmpty();
  }
}
