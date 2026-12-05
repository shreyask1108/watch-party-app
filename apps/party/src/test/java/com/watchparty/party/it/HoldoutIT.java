package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.events.Event;
import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import org.junit.jupiter.api.Test;

/** Spec 003 §5 step 4a and §12 "holdout"; 004 §5 "Causation". */
class HoldoutIT extends IntegrationTest {
  private int participantRows(long pid, String userId) {
    return jdbc.queryForObject(
        "SELECT count(*) FROM participants WHERE party_id = ? AND user_id = ?", Integer.class, pid, userId);
  }

  @Test
  void holdoutUsersFirstJoinGetsTheContentLinkNoSeatAndAnExposure() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    events().clear();

    Api.Res r = api.join(api.login(MEERA), p, "d");
    assertThat(r.status()).isEqualTo(403);
    assertThat(r.code()).isEqualTo("HOLDOUT");
    assertThat(r.body().get("message").asText()).isNotBlank();
    assertThat(r.body().get("content").get("id").asText()).isEqualTo("bbb");
    assertThat(r.body().get("content").get("title").asText()).isEqualTo("Big Buck Bunny");
    assertThat(r.body().get("content").get("posterUrl").asText()).isEqualTo(posterOf("bbb"));
    assertThat(r.body().get("contentUrl").asText()).isEqualTo("http://localhost:5173/content/bbb");

    assertThat(members(p.id())).isZero();
    assertThat(participantRows(p.id(), "u_meera")).isZero();
    assertThat(events().ofType("participant_joined")).isEmpty();
    assertThat(events().ofType("experiment_exposure")).singleElement().satisfies(e -> {
      assertThat(e.topic()).isEqualTo(Event.PARTICIPANT);
      assertThat(e.partyId()).isEqualTo(p.id());
      assertThat(e.userId()).isEqualTo("u_meera");
      assertThat(e.props()).containsEntry("experiment", "party_invite_holdout")
          .containsEntry("arm", "HOLDOUT").containsEntry("inviteToken", p.inviteToken());
    });

    // Assignment is deterministic: another attempt is held out again, and exposed again.
    assertThat(api.join(api.login(MEERA), p, "d").code()).isEqualTo("HOLDOUT");
    assertThat(events().ofType("experiment_exposure")).hasSize(2);
  }

  @Test
  void withNoTitleSelectedTheLinkIsNull() {
    Api.Party p = api.create(api.login(ASHA), 5, null);
    Api.Res r = api.join(api.login(MEERA), p, "d");
    assertThat(r.code()).isEqualTo("HOLDOUT");
    assertThat(r.body().has("content")).isTrue();
    assertThat(r.body().get("content").isNull()).isTrue();
    assertThat(r.body().get("contentUrl").isNull()).isTrue();
  }

  @Test
  void partyArmJoinsWithAnExposure() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    events().clear();
    Api.Res r = api.join(api.login(KABIR), p, "d");
    assertThat(r.status()).isEqualTo(200);
    assertThat(events().ofType("experiment_exposure")).singleElement().satisfies(e -> {
      assertThat(e.userId()).isEqualTo("u_kabir");
      assertThat(e.props()).containsEntry("arm", "PARTY").containsEntry("inviteToken", p.inviteToken());
    });
    assertThat(events().ofType("participant_joined")).hasSize(1);
  }

  @Test
  void subscribersAndRejoinsAreNeverExposed() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    String kabir = api.login(KABIR);
    api.join(kabir, p, "d");
    events().clear();

    assertThat(api.join(api.login(RAVI), p, "d").status()).isEqualTo(200); // subscriber
    assertThat(api.join(kabir, p, "d").status()).isEqualTo(200); // rejoin
    api.delete("/v1/parties/" + p.id() + "/participants/me", kabir);
    assertThat(api.join(kabir, p, "d").status()).isEqualTo(200); // rejoin after leaving
    assertThat(events().ofType("experiment_exposure")).isEmpty();
  }

  /** A holdout user who already has a participants row is not a first join: never re-assigned. */
  @Test
  void aHoldoutUserWithAnExistingRowJoinsNormally() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    jdbc.update("INSERT INTO participants (party_id, user_id, was_subscriber) VALUES (?, 'u_meera', false)", p.id());
    events().clear();
    Api.Res r = api.join(api.login(MEERA), p, "d");
    assertThat(r.status()).isEqualTo(200);
    assertThat(events().ofType("experiment_exposure")).isEmpty();
    assertThat(members(p.id())).isOne();
  }
}
