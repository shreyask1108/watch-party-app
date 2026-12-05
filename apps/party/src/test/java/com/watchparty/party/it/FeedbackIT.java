package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Spec 003 §7: feedback. */
class FeedbackIT extends IntegrationTest {
  private Api.Party contentEndedPartyWith(String participantToken) {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    api.join(participantToken, p, "d");
    redis.opsForHash().put("party:{" + p.id() + "}:state", "status", "CONTENT_ENDED");
    return p;
  }

  @Test
  void twoSubmissionsLeaveOneRowWithTheLatestValues() {
    String kabir = api.login(KABIR);
    Api.Party p = contentEndedPartyWith(kabir);
    String path = "/v1/parties/" + p.id() + "/feedback";
    assertThat(api.post(path, kabir, Map.of("rating", 2, "comment", "lagged")).status()).isEqualTo(204);
    assertThat(api.post(path, kabir, Map.of("rating", 5)).status()).isEqualTo(204);
    Map<String, Object> row = jdbc.queryForMap("SELECT * FROM feedback WHERE party_id = ?", p.id());
    assertThat(row).containsEntry("rating", 5).containsEntry("comment", null);
    assertThat(jdbc.queryForObject("SELECT count(*) FROM feedback", Integer.class)).isOne();
    assertThat(events().ofType("feedback_submitted")).extracting(e -> e.props().get("comment"))
        .containsExactly("lagged", null);
    assertThat(events().ofType("feedback_submitted")).extracting(e -> e.props().get("rating"))
        .containsExactly(2, 5);
  }

  @Test
  void onlyParticipantsCanSubmit() {
    Api.Party p = contentEndedPartyWith(api.login(KABIR));
    Api.Res r = api.post("/v1/parties/" + p.id() + "/feedback", api.login(RAVI), Map.of("rating", 4));
    assertThat(r.status()).isEqualTo(403);
    assertThat(r.code()).isEqualTo("NOT_PARTICIPANT");
  }

  @Test
  void closedWhileStillWatching() {
    String kabir = api.login(KABIR);
    Api.Party p = contentEndedPartyWith(kabir);
    redis.opsForHash().put("party:{" + p.id() + "}:state", "status", "PLAYING");
    Api.Res r = api.post("/v1/parties/" + p.id() + "/feedback", kabir, Map.of("rating", 4));
    assertThat(r.status()).isEqualTo(409);
    assertThat(r.code()).isEqualTo("FEEDBACK_CLOSED");
  }

  @Test
  void openForAnHourAfterTheEnd() {
    String kabir = api.login(KABIR);
    Api.Party p = contentEndedPartyWith(kabir);
    String path = "/v1/parties/" + p.id() + "/feedback";
    jdbc.update("UPDATE parties SET ended_at = now() - interval '30 minutes', status = 'ENDED' WHERE id = ?", p.id());
    assertThat(api.post(path, kabir, Map.of("rating", 3)).status()).isEqualTo(204);
    jdbc.update("UPDATE parties SET ended_at = now() - interval '61 minutes' WHERE id = ?", p.id());
    assertThat(api.post(path, kabir, Map.of("rating", 3)).code()).isEqualTo("FEEDBACK_CLOSED");
  }

  @Test
  void ratingAndCommentAreValidated() {
    String kabir = api.login(KABIR);
    Api.Party p = contentEndedPartyWith(kabir);
    String path = "/v1/parties/" + p.id() + "/feedback";
    assertThat(api.post(path, kabir, Map.of("rating", 6)).code()).isEqualTo("VALIDATION_FAILED");
    assertThat(api.post(path, kabir, Map.of("rating", 0)).code()).isEqualTo("VALIDATION_FAILED");
    assertThat(api.post(path, kabir, Map.of("rating", 4, "comment", "😀".repeat(1000))).status())
        .isEqualTo(204); // 1000 code points, 2000 UTF-16 units
    assertThat(api.post(path, kabir, Map.of("rating", 4, "comment", "x".repeat(1001))).code())
        .isEqualTo("VALIDATION_FAILED");
  }
}
