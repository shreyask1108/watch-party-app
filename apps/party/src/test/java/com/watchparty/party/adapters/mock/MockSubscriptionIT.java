package com.watchparty.party.adapters.mock;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.auth.JwtCodec;
import com.watchparty.party.events.Event;
import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;

/** Spec 003 §9e, §8a and §12 "mock subscription". */
class MockSubscriptionIT extends IntegrationTest {
  @Autowired SeedData seed;
  @Autowired JwtCodec jwt;
  @Autowired JdbcClient db;

  private String userId(String token) {
    return api.get("/v1/me", token).body().get("userId").asText();
  }

  @Test
  void subscribingFlipsIsSubscriberSoCreateSucceedsAndEmitsOnce() {
    String token = api.registerNew();
    String userId = userId(token);
    assertThat(api.get("/v1/me", token).body().get("isSubscriber").asBoolean()).isFalse();
    assertThat(api.createRaw(token, Map.of("capacity", 5), UUID.randomUUID().toString()).code())
        .isEqualTo("SUBSCRIPTION_REQUIRED");
    events().clear();

    Api.Res r = api.post("/v1/me/subscription", token, null);
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body()).hasSize(1);
    assertThat(r.body().get("isSubscriber").asBoolean()).isTrue();
    assertThat(events().ofType("subscription_started")).singleElement().satisfies(e -> {
      assertThat(e.topic()).isEqualTo("subscription.events").isEqualTo(Event.SUBSCRIPTION);
      assertThat(e.partyId()).isNull();
      assertThat(e.userId()).isEqualTo(userId);
      assertThat(e.props()).isEmpty();
    });

    assertThat(api.get("/v1/me", token).body().get("isSubscriber").asBoolean()).isTrue();
    assertThat(api.createRaw(token, Map.of("capacity", 5), UUID.randomUUID().toString()).status())
        .isEqualTo(201);

    // A repeat changes nothing and emits nothing.
    Api.Res again = api.post("/v1/me/subscription", token, null);
    assertThat(again.status()).isEqualTo(200);
    assertThat(again.body().get("isSubscriber").asBoolean()).isTrue();
    assertThat(events().ofType("subscription_started")).hasSize(1);
  }

  @Test
  void aSubscriptionSurvivesARestartAndReseeding() {
    String token = api.registerNew();
    String userId = userId(token);
    api.post("/v1/me/subscription", token, null);

    // A fresh adapter (and a re-run of identity seeding) never removes the row.
    new MockIdentityAdapter(seed, jwt, db);
    assertThat(new MockEntitlementAdapter(seed, db).isSubscriber(userId)).isTrue();
    assertThat(jdbc.queryForObject(
        "SELECT count(*) FROM identity_mock.subscriptions WHERE user_id = ?", Integer.class, userId))
        .isOne();
  }

  @Test
  void seededSubscribersStayWithoutANewConversion() {
    String asha = api.login(ASHA);
    Api.Res r = api.post("/v1/me/subscription", asha, null);
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body().get("isSubscriber").asBoolean()).isTrue();
    assertThat(events().ofType("subscription_started")).isEmpty();
  }

  @Test
  void adminIsRefusedAndAuthIsRequired() {
    Api.Res admin = api.post("/v1/me/subscription", api.login(ADMIN), null);
    assertThat(admin.status()).isEqualTo(403);
    assertThat(admin.code()).isEqualTo("ADMIN_ACCOUNT");
    assertThat(api.post("/v1/me/subscription", null, null).code()).isEqualTo("UNAUTHORIZED");
    assertThat(events().ofType("subscription_started")).isEmpty();
  }
}
