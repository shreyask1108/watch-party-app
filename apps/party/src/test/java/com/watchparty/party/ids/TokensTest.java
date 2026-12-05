package com.watchparty.party.ids;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.HashSet;
import java.util.Set;
import org.junit.jupiter.api.Test;

/** Spec 003 §12: token format — 22-char base62, unique across 10K generations. */
class TokensTest {
  @Test
  void twentyTwoCharBase62UniqueAcross10k() {
    Set<String> seen = new HashSet<>();
    for (int i = 0; i < 10_000; i++) {
      String t = Tokens.random128();
      assertThat(t).hasSize(22).matches("[0-9A-Za-z]{22}");
      assertThat(Tokens.isWellFormed(t)).isTrue();
      seen.add(t);
    }
    assertThat(seen).hasSize(10_000);
  }

  @Test
  void rejectsMalformedTokens() {
    assertThat(Tokens.isWellFormed(null)).isFalse();
    assertThat(Tokens.isWellFormed("short")).isFalse();
    assertThat(Tokens.isWellFormed("AAAAAAAAAAAAAAAAAAAAA-")).isFalse();
  }
}
