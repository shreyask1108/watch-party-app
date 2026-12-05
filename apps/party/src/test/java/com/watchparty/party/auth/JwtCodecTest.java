package com.watchparty.party.auth;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import org.junit.jupiter.api.Test;

class JwtCodecTest {
  private static final String SECRET = "test-secret-test-secret-test-secret!";
  private static final Instant T0 = Instant.parse("2026-12-05T00:00:00Z");

  private static JwtCodec at(Instant now) {
    return new JwtCodec(SECRET, Clock.fixed(now, ZoneOffset.UTC));
  }

  @Test
  void roundTripsSubjectAndRole() {
    String token = at(T0).issue("u_admin", Role.ADMIN);
    assertThat(at(T0).verify(token)).contains(new AuthUser("u_admin", Role.ADMIN));
  }

  @Test
  void rejectsExpiredTokens() {
    String token = at(T0).issue("u_asha", Role.USER);
    assertThat(at(T0.plus(Duration.ofHours(23))).verify(token)).isPresent();
    assertThat(at(T0.plus(Duration.ofHours(25))).verify(token)).isEmpty();
  }

  @Test
  void rejectsTamperedAndForeignTokens() {
    String token = at(T0).issue("u_asha", Role.USER);
    String[] parts = token.split("\\.");
    // Swap in a payload claiming ADMIN; signature no longer matches.
    String forged =
        parts[0]
            + "."
            + java.util.Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(
                    "{\"sub\":\"u_asha\",\"role\":\"ADMIN\",\"exp\":9999999999}".getBytes())
            + "."
            + parts[2];
    assertThat(at(T0).verify(forged)).isEmpty();
    String otherKey =
        new JwtCodec("another-secret-another-secret-12345", Clock.fixed(T0, ZoneOffset.UTC))
            .issue("u_asha", Role.USER);
    assertThat(at(T0).verify(otherKey)).isEmpty();
    assertThat(at(T0).verify("not-a-jwt")).isEmpty();
  }

  @Test
  void rejectsUnsignedAlgNone() {
    String none =
        java.util.Base64.getUrlEncoder().withoutPadding().encodeToString("{\"alg\":\"none\"}".getBytes())
            + "."
            + java.util.Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString("{\"sub\":\"u\",\"role\":\"ADMIN\",\"exp\":9999999999}".getBytes())
            + ".";
    assertThat(at(T0).verify(none)).isEmpty();
  }
}
