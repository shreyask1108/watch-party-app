package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.entry;

import com.watchparty.party.events.Event;
import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import org.junit.jupiter.api.Test;

/** Spec 003 §4 preview and §9 rotation. */
class InviteIT extends IntegrationTest {
  @Test
  void previewIsUnauthenticatedAndShowsTheParty() {
    Api.Party p = api.create(api.login(RAVI), 20, "bbb");
    api.join(api.login(KABIR), p, "d");
    redis.opsForHash().put("party:{" + p.id() + "}:state", "status", "PLAYING");

    Api.Res r = api.get("/v1/invites/" + p.inviteToken(), null);
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body().get("partyId").asText()).isEqualTo(Long.toString(p.id()));
    assertThat(r.body().get("title").asText()).isEqualTo("Friday night");
    assertThat(r.body().get("hostDisplayName").asText()).isEqualTo("Ravi");
    assertThat(r.body().get("content").get("title").asText()).isEqualTo("Big Buck Bunny");
    assertThat(r.body().get("content").get("posterUrl").asText()).startsWith("https://");
    assertThat(r.body().get("participantCount").asInt()).isOne();
    assertThat(r.body().get("capacity").asInt()).isEqualTo(20);
    assertThat(r.body().get("status").asText()).isEqualTo("PLAYING");
  }

  /** §4, §12 "invite opened": the first funnel stage, anonymous. */
  @Test
  void previewEmitsInviteOpenedWithNoUser() {
    Api.Party p = api.create(api.login(RAVI), 20, null);
    events().clear();
    api.get("/v1/invites/" + p.inviteToken(), null);
    assertThat(events().ofType("invite_opened")).singleElement().satisfies(e -> {
      assertThat(e.topic()).isEqualTo(Event.PARTICIPANT);
      assertThat(e.userId()).isNull();
      assertThat(e.partyId()).isEqualTo(p.id());
      assertThat(e.props()).containsOnly(entry("inviteToken", p.inviteToken()));
    });

    api.get("/v1/invites/AAAAAAAAAAAAAAAAAAAAAA", null);
    assertThat(events().ofType("invite_opened")).hasSize(1); // a 404 is not an open
  }

  @Test
  void lobbyPreviewHasNullContent() {
    Api.Party p = api.create(api.login(RAVI), 20, null);
    Api.Res r = api.get("/v1/invites/" + p.inviteToken(), null);
    assertThat(r.body().get("content").isNull()).isTrue();
    assertThat(r.body().get("status").asText()).isEqualTo("LOBBY");
  }

  @Test
  void unknownTokenIsAGeneric404() {
    Api.Res unknown = api.get("/v1/invites/AAAAAAAAAAAAAAAAAAAAAA", null);
    Api.Res malformed = api.get("/v1/invites/nope", null);
    assertThat(unknown.status()).isEqualTo(404);
    assertThat(unknown.code()).isEqualTo("NOT_FOUND");
    assertThat(malformed.body()).isEqualTo(unknown.body());
  }

  /** Spec §12 "revoked token". */
  @Test
  void rotationRevokesTheOldLinkForJoinAndPreview() {
    String ravi = api.login(RAVI);
    Api.Party p = api.create(ravi, 20, null);
    String kabir = api.login(KABIR);
    assertThat(api.join(kabir, p, "d").status()).isEqualTo(200);

    Api.Res rotated = api.post("/v1/parties/" + p.id() + "/invite/rotate", ravi, null);
    assertThat(rotated.status()).isEqualTo(200);
    String url = rotated.body().get("inviteUrl").asText();
    String fresh = url.substring(url.lastIndexOf('/') + 1);
    assertThat(fresh).isNotEqualTo(p.inviteToken()).hasSize(22);

    Api.Res oldJoin = api.join(api.registerNew(), p, "d");
    assertThat(oldJoin.status()).isEqualTo(403);
    assertThat(oldJoin.code()).isEqualTo("INVALID_INVITE");
    assertThat(api.get("/v1/invites/" + p.inviteToken(), null).status()).isEqualTo(404);
    assertThat(redis.hasKey("invite:" + p.inviteToken())).isFalse();

    assertThat(api.join(api.registerNew(), p.id(), fresh, "d", null, false).status()).isEqualTo(200);
    assertThat(members(p.id())).isEqualTo(2); // already-joined participant unaffected
  }

  @Test
  void aStaleRedisInviteKeyCannotReviveARevokedLink() {
    String ravi = api.login(RAVI);
    Api.Party p = api.create(ravi, 20, null);
    api.post("/v1/parties/" + p.id() + "/invite/rotate", ravi, null);
    redis.opsForValue().set("invite:" + p.inviteToken(), Long.toString(p.id())); // failed DEL
    assertThat(api.join(api.login(KABIR), p, "d").code()).isEqualTo("INVALID_INVITE");
  }

  @Test
  void onlyTheHostCanRotate() {
    Api.Party p = api.create(api.login(RAVI), 20, null);
    Api.Res r = api.post("/v1/parties/" + p.id() + "/invite/rotate", api.login(ASHA), null);
    assertThat(r.status()).isEqualTo(403);
    assertThat(r.code()).isEqualTo("NOT_HOST");
  }

  @Test
  void previewIsRateLimitedTo30PerMinutePerIp() {
    Api.Party p = api.create(api.login(RAVI), 20, null);
    for (int i = 0; i < 30; i++) {
      assertThat(api.get("/v1/invites/" + p.inviteToken(), null).status()).isEqualTo(200);
    }
    Api.Res r = api.get("/v1/invites/" + p.inviteToken(), null);
    assertThat(r.status()).isEqualTo(429);
    assertThat(r.code()).isEqualTo("RATE_LIMITED");
  }

  /** §4: no trusted proxy configured, so a spoofed X-Forwarded-For buys nothing. */
  @Test
  void spoofedForwardedForFromAnUntrustedPeerIsIgnored() {
    Api.Party p = api.create(api.login(RAVI), 20, null);
    for (int i = 0; i < 30; i++) {
      assertThat(api.send("GET", "/v1/invites/" + p.inviteToken(), null, null,
          java.util.Map.of("X-Forwarded-For", "198.51.100." + i)).status()).isEqualTo(200);
    }
    assertThat(api.send("GET", "/v1/invites/" + p.inviteToken(), null, null,
        java.util.Map.of("X-Forwarded-For", "198.51.100.200")).code()).isEqualTo("RATE_LIMITED");
  }
}
