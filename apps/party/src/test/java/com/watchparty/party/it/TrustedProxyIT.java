package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.test.context.TestPropertySource;

/**
 * Spec 003 §4: behind a trusted proxy the client is the rightmost X-Forwarded-For entry. The test
 * client connects over loopback, so "localhost" plays the nginx container (and exercises hostname
 * resolution).
 */
@TestPropertySource(properties = "party.trusted-proxies=localhost")
class TrustedProxyIT extends IntegrationTest {
  private int preview(Api.Party p, String forwardedFor) {
    Map<String, String> headers = forwardedFor == null ? Map.of() : Map.of("X-Forwarded-For", forwardedFor);
    return api.send("GET", "/v1/invites/" + p.inviteToken(), null, null, headers).status();
  }

  @Test
  void eachForwardedClientHasItsOwnLimit() {
    Api.Party p = api.create(api.login(RAVI), 20, null);
    for (int i = 0; i < 30; i++) {
      assertThat(preview(p, "203.0.113.1")).isEqualTo(200);
    }
    assertThat(preview(p, "203.0.113.1")).isEqualTo(429);
    assertThat(preview(p, "203.0.113.2")).isEqualTo(200);
    // Rightmost hop is what the proxy saw; anything left of it is client-supplied.
    assertThat(preview(p, "203.0.113.1, 203.0.113.3")).isEqualTo(200);
    assertThat(preview(p, "203.0.113.3, 203.0.113.1")).isEqualTo(429);
  }
}
