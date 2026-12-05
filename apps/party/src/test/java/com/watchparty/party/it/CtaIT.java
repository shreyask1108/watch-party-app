package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.entry;

import com.watchparty.party.events.Event;
import com.watchparty.party.support.IntegrationTest;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Spec 003 §9f and §12 "cta events"; 004 §1 principle 5 (client-reported is marked). */
class CtaIT extends IntegrationTest {
  private static final String PATH = "/v1/events/cta";

  @Test
  void validReportsAreStampedAsClientReported() {
    String kabir = api.login(KABIR);
    assertThat(api.post(PATH, kabir,
        Map.of("surface", "CONTENT_END", "action", "SHOWN", "partyId", "1234567890123")).status())
        .isEqualTo(204);
    assertThat(api.post(PATH, kabir, Map.of("surface", "CREATE_BLOCKED", "action", "CLICKED")).status())
        .isEqualTo(204);

    assertThat(events().ofType("cta_shown")).singleElement().satisfies(e -> {
      assertThat(e.topic()).isEqualTo(Event.INTERACTION);
      assertThat(e.userId()).isEqualTo("u_kabir");
      assertThat(e.partyId()).isEqualTo(1234567890123L);
      assertThat(e.props()).containsOnly(entry("surface", "CONTENT_END"), entry("clientReported", true));
    });
    assertThat(events().ofType("cta_clicked")).singleElement().satisfies(e -> {
      assertThat(e.partyId()).isNull();
      assertThat(e.props()).containsOnly(entry("surface", "CREATE_BLOCKED"), entry("clientReported", true));
    });
  }

  @Test
  void badBodiesAre400() {
    String kabir = api.login(KABIR);
    Map<String, Object> noParty = new HashMap<>();
    noParty.put("surface", "CONTENT_END");
    noParty.put("action", "SHOWN");
    noParty.put("partyId", null);
    assertThat(api.post(PATH, kabir, noParty).status()).isEqualTo(204); // explicit null is "not given"

    for (Map<String, Object> bad : List.<Map<String, Object>>of(
        Map.of("surface", "HOME", "action", "SHOWN"),
        Map.of("surface", "CONTENT_END", "action", "HOVERED"),
        Map.of("action", "SHOWN"),
        Map.of("surface", "CONTENT_END"),
        Map.of("surface", "CONTENT_END", "action", "SHOWN", "partyId", "abc"),
        Map.of("surface", "CONTENT_END", "action", "SHOWN", "partyId", "-5"),
        Map.of("surface", "CONTENT_END", "action", "SHOWN", "partyId", "99999999999999999999"),
        Map.of("surface", "content_end", "action", "shown"))) {
      assertThat(api.post(PATH, kabir, bad).code()).as(bad.toString()).isEqualTo("VALIDATION_FAILED");
    }
    assertThat(api.post(PATH, kabir, Map.of("surface", "CONTENT_END", "action", "SHOWN",
        "partyId", "9999999999999999999")).code()).isEqualTo("VALIDATION_FAILED"); // > Long.MAX_VALUE
    assertThat(events().ofType("cta_shown")).hasSize(1);
    assertThat(events().ofType("cta_clicked")).isEmpty();
  }

  @Test
  void requiresAUserAccount() {
    Map<String, Object> body = Map.of("surface", "CREATE_BLOCKED", "action", "CLICKED");
    assertThat(api.post(PATH, null, body).code()).isEqualTo("UNAUTHORIZED");
    assertThat(api.post(PATH, api.login(ADMIN), body).code()).isEqualTo("ADMIN_ACCOUNT");
    assertThat(events().all()).isEmpty();
  }
}
