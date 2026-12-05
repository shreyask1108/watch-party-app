package com.watchparty.party.adapters.mock;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.auth.JwtCodec;
import com.watchparty.party.ports.IdentityPort;
import com.watchparty.party.support.IntegrationTest;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;

/** Spec 003 §1, §8a: mock accounts persist in {@code identity_mock}, the only place email lives. */
class MockIdentityAdapterIT extends IntegrationTest {
  @Autowired SeedData seed;
  @Autowired JwtCodec jwt;
  @Autowired JdbcClient db;

  @Test
  void registrationSurvivesARestartOfTheAdapter() {
    String email = "u" + UUID.randomUUID() + "@example.test";
    IdentityPort.Session registered = new MockIdentityAdapter(seed, jwt, db).register(email, null);

    IdentityPort restarted = new MockIdentityAdapter(seed, jwt, db);
    IdentityPort.Session again = restarted.login(" " + email.toUpperCase() + " ");
    assertThat(again.userId()).isEqualTo(registered.userId());
    assertThat(restarted.find(registered.userId())).hasValueSatisfying(i ->
        assertThat(i.region()).isEqualTo("IN"));
  }

  @Test
  void seedUsersAreUpsertedAndEmailLivesOnlyInTheMockSchema() {
    assertThat(jdbc.queryForObject(
        "SELECT email FROM identity_mock.users WHERE user_id = 'u_asha'", String.class))
        .isEqualTo("asha@example.test");
    assertThat(jdbc.queryForObject(
        "SELECT count(*) FROM information_schema.columns WHERE column_name = 'email'"
            + " AND table_schema <> 'identity_mock'", Integer.class)).isZero();
  }
}
