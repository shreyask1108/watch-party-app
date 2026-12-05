package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.entry;

import com.watchparty.party.events.Event;
import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Spec 003 §6 content validation and §6a finalize. */
class InternalIT extends IntegrationTest {
  private Api.Res validate(long pid, String contentId, String host) {
    return api.post("/internal/content/validate", null,
        Map.of("partyId", Long.toString(pid), "contentId", contentId, "hostUserId", host));
  }

  @Test
  void validTitleReturnsContentAndUpdatesTheRow() {
    Api.Party p = api.create(api.login(ASHA), 5, null);
    Api.Res r = validate(p.id(), "sintel", "u_asha");
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body().get("ok").asBoolean()).isTrue();
    assertThat(r.body().get("content").get("id").asText()).isEqualTo("sintel");
    assertThat(r.body().get("content").get("durationMs").asLong()).isEqualTo(887983);
    assertThat(r.body().get("content").get("posterUrl").asText()).startsWith("https://");
    assertThat(r.body().get("content").has("playbackUrl")).isFalse();
    assertThat(r.body().has("reason")).isFalse();
    Map<String, Object> row = jdbc.queryForMap("SELECT content_id, status FROM parties WHERE id = ?", p.id());
    assertThat(row).containsEntry("content_id", "sintel").containsEntry("status", "READY");

    // Rehydration now restores the selected title, not a stale one.
    redis.delete("party:{" + p.id() + "}:state");
    api.join(api.login(KABIR), p, "d");
    assertThat(redis.opsForHash().get("party:{" + p.id() + "}:state", "content_id")).isEqualTo("sintel");
  }

  /** Spec §12 content validation: specific reasons. */
  @Test
  void rejectedTitlesCarryASpecificReason() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    Map<String, String> cases = Map.of(
        "elephants-dream", "CONTENT_NOT_PARTY_ENABLED",
        "dark-truths", "REGION_RESTRICTED",
        "missing", "CONTENT_NOT_FOUND");
    cases.forEach((content, reason) -> {
      Api.Res r = validate(p.id(), content, "u_asha");
      assertThat(r.body().get("ok").asBoolean()).as(content).isFalse();
      assertThat(r.body().get("reason").asText()).as(content).isEqualTo(reason);
      assertThat(r.body().has("content")).isFalse();
    });
    assertThat(validate(p.id(), "bbb", "u_kabir").body().get("reason").asText())
        .isEqualTo("SUBSCRIPTION_REQUIRED");
    assertThat(jdbc.queryForObject("SELECT content_id FROM parties WHERE id = ?", String.class, p.id()))
        .isEqualTo("bbb");
  }

  @Test
  void finalizeWritesOutcomesAndIsIdempotent() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    api.join(api.login(KABIR), p, "d");
    String path = "/internal/parties/" + p.id() + "/finalize";
    Map<String, Object> body = Map.of("reason", "HOST_ENDED", "peakParticipants", 3,
        "participants", List.of(Map.of("userId", "u_kabir", "watchedMs", 412000)));
    assertThat(api.post(path, null, body).status()).isEqualTo(204);

    Map<String, Object> party = jdbc.queryForMap("SELECT * FROM parties WHERE id = ?", p.id());
    assertThat(party).containsEntry("status", "ENDED").containsEntry("end_reason", "HOST_ENDED")
        .containsEntry("peak_participants", 3);
    assertThat(party.get("ended_at")).isNotNull();
    Map<String, Object> kabir = jdbc.queryForMap("SELECT * FROM participants WHERE party_id = ?", p.id());
    assertThat(kabir).containsEntry("watched_ms", 412000L);
    assertThat(kabir.get("left_at")).isNotNull();

    Object endedAt = party.get("ended_at");
    assertThat(api.post(path, null, Map.of("reason", "IDLE", "peakParticipants", 9,
        "participants", List.of(Map.of("userId", "u_kabir", "watchedMs", 1)))).status()).isEqualTo(204);
    Map<String, Object> again = jdbc.queryForMap("SELECT * FROM parties WHERE id = ?", p.id());
    assertThat(again).containsEntry("end_reason", "HOST_ENDED").containsEntry("ended_at", endedAt);
  }

  /** §6a, §12 "finalize events": once, only when this call ends the party. */
  @Test
  void finalizeEmitsPartyEndedAndOneWatchTimePerParticipantOnce() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    api.join(api.login(ASHA), p, "host");
    api.join(api.login(KABIR), p, "d");
    String kabirLeft = api.registerNew();
    api.join(kabirLeft, p, "d");
    api.delete("/v1/parties/" + p.id() + "/participants/me", kabirLeft); // left early: still counted
    jdbc.update("UPDATE parties SET created_at = now() - interval '42 minutes' WHERE id = ?", p.id());
    events().clear();

    String path = "/internal/parties/" + p.id() + "/finalize";
    assertThat(api.post(path, null, Map.of("reason", "HOST_ENDED", "peakParticipants", 3,
        "participants", List.of(Map.of("userId", "u_kabir", "watchedMs", 412000),
            Map.of("userId", "u_asha", "watchedMs", 500000)))).status()).isEqualTo(204);

    long durationMs = jdbc.queryForObject(
        "SELECT floor(extract(epoch FROM ended_at - created_at) * 1000)::bigint FROM parties WHERE id = ?",
        Long.class, p.id());
    assertThat(durationMs).isBetween(42 * 60_000L, 43 * 60_000L);
    assertThat(events().ofType("party_ended")).singleElement().satisfies(e -> {
      assertThat(e.topic()).isEqualTo(Event.LIFECYCLE);
      assertThat(e.partyId()).isEqualTo(p.id());
      assertThat(e.userId()).isNull();
      assertThat(e.props()).containsOnly(entry("reason", "HOST_ENDED"),
          entry("durationMs", durationMs), entry("peakParticipants", 3));
    });
    List<Event> watch = events().ofType("watch_time");
    assertThat(watch).hasSize(3).allSatisfy(e -> {
      assertThat(e.topic()).isEqualTo(Event.PARTICIPANT);
      assertThat(e.partyId()).isEqualTo(p.id());
      assertThat(e.props()).containsEntry("contentDurationMs", 634584L);
    });
    Map<String, Object> byUser = new java.util.HashMap<>();
    watch.forEach(e -> byUser.put(e.userId(), e.props().get("watchedMs")));
    String leftId = jdbc.queryForObject(
        "SELECT user_id FROM participants WHERE party_id = ? AND user_id NOT IN ('u_asha', 'u_kabir')",
        String.class, p.id());
    assertThat(byUser).containsOnly(entry("u_asha", 500000L), entry("u_kabir", 412000L), entry(leftId, 0L));

    // A retry changes nothing and emits nothing.
    events().clear();
    assertThat(api.post(path, null, Map.of("reason", "IDLE", "peakParticipants", 9,
        "participants", List.of())).status()).isEqualTo(204);
    assertThat(events().all()).isEmpty();
  }

  @Test
  void watchTimeWithoutATitleHasNullContentDuration() {
    Api.Party p = api.create(api.login(ASHA), 5, null);
    api.join(api.login(KABIR), p, "d");
    events().clear();
    api.post("/internal/parties/" + p.id() + "/finalize", null,
        Map.of("reason", "ABANDONED", "peakParticipants", 1, "participants", List.of()));
    assertThat(events().ofType("watch_time")).singleElement().satisfies(e -> {
      assertThat(e.userId()).isEqualTo("u_kabir");
      assertThat(e.props()).containsEntry("watchedMs", 0L).containsEntry("contentDurationMs", null);
    });
    assertThat(events().ofType("party_ended")).singleElement()
        .satisfies(e -> assertThat(e.props()).containsEntry("reason", "ABANDONED"));
  }

  /** Realtime's minimal END_PARTY sends no participants; open rows still close (§6a). */
  @Test
  void finalizeWithNoParticipantsStillClosesEveryOpenRow() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    api.join(api.login(KABIR), p, "d");
    api.join(api.registerNew(), p, "d");
    assertThat(api.post("/internal/parties/" + p.id() + "/finalize", null,
        Map.of("reason", "HOST_ENDED", "peakParticipants", 2, "participants", List.of())).status())
        .isEqualTo(204);
    assertThat(jdbc.queryForObject(
        "SELECT count(*) FROM participants WHERE party_id = ? AND left_at IS NULL",
        Integer.class, p.id())).isZero();
  }

  /** §6b: the durable side of a kick, once. */
  @Test
  void removedClosesTheRowEmitsOnceAndEndsPlaybackAccess() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    String kabir = api.login(KABIR);
    api.join(kabir, p, "d");
    assertThat(api.get("/v1/content/bbb/playback", kabir).status()).isEqualTo(200);
    events().clear();

    String path = "/internal/parties/" + p.id() + "/participants/u_kabir/removed";
    assertThat(api.post(path, null, null).status()).isEqualTo(204);
    assertThat(jdbc.queryForObject(
        "SELECT left_at IS NOT NULL FROM participants WHERE party_id = ? AND user_id = 'u_kabir'",
        Boolean.class, p.id())).isTrue();
    assertThat(events().ofType("participant_left")).singleElement()
        .satisfies(e -> assertThat(e.props()).containsEntry("reason", "KICKED"));
    assertThat(api.get("/v1/content/bbb/playback", kabir).code()).isEqualTo("NOT_PARTICIPANT");

    assertThat(api.post(path, null, null).status()).isEqualTo(204);
    assertThat(events().ofType("participant_left")).hasSize(1);
    assertThat(api.post("/internal/parties/424242/participants/u_kabir/removed", null, null).code())
        .isEqualTo("NOT_FOUND");
  }

  @Test
  void finalizeUnknownPartyIs404AndBadReasonIs400() {
    assertThat(api.post("/internal/parties/42/finalize", null,
        Map.of("reason", "HOST_ENDED", "peakParticipants", 0, "participants", List.of())).code())
        .isEqualTo("NOT_FOUND");
    Api.Party p = api.create(api.login(ASHA), 5, null);
    assertThat(api.post("/internal/parties/" + p.id() + "/finalize", null,
        Map.of("reason", "BORED", "peakParticipants", 0, "participants", List.of())).code())
        .isEqualTo("VALIDATION_FAILED");
  }
}
