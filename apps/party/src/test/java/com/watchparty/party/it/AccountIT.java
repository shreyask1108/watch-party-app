package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Spec 003 §1 mock auth, {@code GET /v1/me}, {@code GET /v1/catalog}. */
class AccountIT extends IntegrationTest {
  @Test
  void registerThenLoginIssuesTokensForTheSameUser() {
    Api.Res reg = api.post("/v1/auth/register", null, Map.of("email", "Neha@Example.test"));
    assertThat(reg.status()).isEqualTo(201);
    assertThat(reg.body().get("userId").asText()).startsWith("u_");
    assertThat(reg.body().get("displayName").asText()).isEqualTo("Neha");
    Api.Res login = api.post("/v1/auth/login", null, Map.of("email", "neha@example.test"));
    assertThat(login.body().get("userId")).isEqualTo(reg.body().get("userId"));
    assertThat(api.post("/v1/auth/register", null, Map.of("email", "neha@example.test")).code())
        .isEqualTo("ACCOUNT_EXISTS");
    assertThat(api.post("/v1/auth/login", null, Map.of("email", "nobody@example.test")).code())
        .isEqualTo("ACCOUNT_NOT_FOUND");
    assertThat(api.post("/v1/auth/login", null, Map.of("email", "not-an-email")).code())
        .isEqualTo("VALIDATION_FAILED");
  }

  /** §1: register takes an optional display name, 1–40 characters after trimming. */
  @Test
  void registerUsesTheGivenDisplayName() {
    String email = "u" + java.util.UUID.randomUUID() + "@example.test";
    Api.Res reg = api.post("/v1/auth/register", null,
        Map.of("email", email, "displayName", "  Priya S  "));
    assertThat(reg.status()).isEqualTo(201);
    assertThat(reg.body().get("displayName").asText()).isEqualTo("Priya S");
    assertThat(api.post("/v1/auth/login", null, Map.of("email", email)).body()
        .get("displayName").asText()).isEqualTo("Priya S");
    assertThat(api.get("/v1/me", reg.body().get("token").asText()).body()
        .get("displayName").asText()).isEqualTo("Priya S");

    for (String bad : new String[] {"   ", "x".repeat(41)}) {
      Api.Res r = api.post("/v1/auth/register", null,
          Map.of("email", "u" + java.util.UUID.randomUUID() + "@example.test", "displayName", bad));
      assertThat(r.status()).as(bad).isEqualTo(400);
      assertThat(r.code()).as(bad).isEqualTo("VALIDATION_FAILED");
    }
    // 40 code points is the limit, counted as characters, not UTF-16 units.
    assertThat(api.post("/v1/auth/register", null,
        Map.of("email", "u" + java.util.UUID.randomUUID() + "@example.test",
            "displayName", "😀".repeat(40))).status()).isEqualTo(201);
  }

  @Test
  void meReportsSubscriptionAndRole() {
    JsonNode asha = api.get("/v1/me", api.login(ASHA)).body();
    assertThat(asha.get("userId").asText()).isEqualTo("u_asha");
    assertThat(asha.get("displayName").asText()).isEqualTo("Asha");
    assertThat(asha.get("isSubscriber").asBoolean()).isTrue();
    assertThat(asha.get("role").asText()).isEqualTo("USER");
    JsonNode admin = api.get("/v1/me", api.login(ADMIN)).body();
    assertThat(admin.get("role").asText()).isEqualTo("ADMIN");
    JsonNode fresh = api.get("/v1/me", api.registerNew()).body();
    assertThat(fresh.get("isSubscriber").asBoolean()).isFalse();
    assertThat(fresh.get("role").asText()).isEqualTo("USER");
  }

  @Test
  void catalogListsOnlyTitlesTheCallerCouldPick() {
    List<String> adult = ids(api.get("/v1/catalog", api.login(ASHA)).body());
    assertThat(adult).contains("bbb", "sintel", "tears-of-steel")
        .doesNotContain("elephants-dream", "dark-truths");
    List<String> teen = ids(api.get("/v1/catalog", api.login(TEEN)).body());
    assertThat(teen).contains("bbb", "sintel").doesNotContain("tears-of-steel"); // 13+ ok, 18+ not
    JsonNode page = api.get("/v1/catalog", api.login(ASHA)).body();
    assertThat(page.get("nextCursor").isNull()).isTrue();
    JsonNode bbb = page.get("items").get(0);
    assertThat(bbb.get("id").asText()).isEqualTo("bbb");
    assertThat(bbb.get("title").asText()).isEqualTo("Big Buck Bunny");
    assertThat(bbb.get("durationMs").asLong()).isEqualTo(634584);
    assertThat(bbb.get("posterUrl").asText()).startsWith("https://");
    assertThat(bbb.has("playbackUrl")).isFalse();
    assertThat(api.get("/v1/catalog?cursor=nope", api.login(ASHA)).code())
        .isEqualTo("VALIDATION_FAILED");
    assertThat(api.get("/v1/catalog", null).status()).isEqualTo(401);
  }

  private static List<String> ids(JsonNode page) {
    List<String> ids = new ArrayList<>();
    page.get("items").forEach(i -> ids.add(i.get("id").asText()));
    return ids;
  }
}
