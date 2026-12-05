package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Spec 003 §9d: each viewer fetches their own playback URL. */
class PlaybackIT extends IntegrationTest {
  private Api.Res playback(String token, String contentId) {
    return api.get("/v1/content/" + contentId + "/playback", token);
  }

  private void select(Api.Party p, String contentId) {
    assertThat(api.post("/internal/content/validate", null,
        Map.of("partyId", Long.toString(p.id()), "contentId", contentId, "hostUserId", "u_asha"))
        .body().get("ok").asBoolean()).isTrue();
  }

  @Test
  void memberOfAPartyShowingTheTitleGetsAUrl() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    String kabir = api.login(KABIR);
    api.join(kabir, p, "d");
    Api.Res r = playback(kabir, "bbb");
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body().get("playbackUrl").asText()).startsWith("https://").endsWith(".m3u8");
    Instant expires = Instant.parse(r.body().get("expiresAt").asText());
    assertThat(expires).isBetween(Instant.now().plus(Duration.ofMinutes(59)),
        Instant.now().plus(Duration.ofMinutes(61)));
  }

  @Test
  void nonMemberOtherTitleLeftOrUnknownIsNotParticipant() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    String kabir = api.login(KABIR);
    String stranger = api.registerNew();
    api.join(kabir, p, "d");
    assertThat(playback(stranger, "bbb").code()).isEqualTo("NOT_PARTICIPANT");
    assertThat(playback(kabir, "sintel").code()).isEqualTo("NOT_PARTICIPANT");
    assertThat(playback(kabir, "missing").code()).isEqualTo("NOT_PARTICIPANT");

    // After the host switches titles, only the new one is available.
    select(p, "sintel");
    assertThat(playback(kabir, "bbb").code()).isEqualTo("NOT_PARTICIPANT");
    assertThat(playback(kabir, "sintel").status()).isEqualTo(200);

    api.delete("/v1/parties/" + p.id() + "/participants/me", kabir);
    Api.Res left = playback(kabir, "sintel");
    assertThat(left.status()).isEqualTo(403);
    assertThat(left.code()).isEqualTo("NOT_PARTICIPANT");
  }

  @Test
  void endedPartyIsNotParticipant() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    String kabir = api.login(KABIR);
    api.join(kabir, p, "d");
    jdbc.update("UPDATE parties SET ended_at = now(), status = 'ENDED' WHERE id = ?", p.id());
    assertThat(playback(kabir, "bbb").code()).isEqualTo("NOT_PARTICIPANT");
  }

  @Test
  void ageRulesApplyToTheViewer() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    String teen = api.login(TEEN);
    api.join(teen, p, "d");
    select(p, "tears-of-steel"); // minAge 18
    Api.Res r = playback(teen, "tears-of-steel");
    assertThat(r.status()).isEqualTo(403);
    assertThat(r.code()).isEqualTo("AGE_RESTRICTED");
  }

  @Test
  void unauthenticatedIs401() {
    assertThat(playback(null, "bbb").code()).isEqualTo("UNAUTHORIZED");
  }
}
