package com.watchparty.party.holdout;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;

/** 004-analytics.md §5: HOLDOUT iff hash(salt ‖ user_id) mod 100 < pct. */
class SaltedHashHoldoutTest {
  @Test
  void assignmentIsDeterministicForAUserAndSalt() {
    SaltedHashHoldout a = new SaltedHashHoldout("salt-1", 50);
    SaltedHashHoldout b = new SaltedHashHoldout("salt-1", 50);
    for (int i = 0; i < 1_000; i++) {
      assertThat(a.inHoldout("u_" + i)).isEqualTo(b.inHoldout("u_" + i));
      assertThat(a.bucket("u_" + i)).isBetween(0, 99);
    }
  }

  @Test
  void bucketIsSha256OfSaltThenUserIdModOneHundred() {
    // First 8 bytes of SHA-256("s" + "u") as an unsigned integer, mod 100, via BigInteger.
    java.math.BigInteger first8 =
        new java.math.BigInteger(1, java.util.Arrays.copyOf(sha256("su"), 8));
    assertThat(new SaltedHashHoldout("s", 10).bucket("u"))
        .isEqualTo(first8.mod(java.math.BigInteger.valueOf(100)).intValue());
  }

  @Test
  void roughlyPctOfUsersAreHeldOut() {
    SaltedHashHoldout tenPct = new SaltedHashHoldout("party-invite-holdout-2026", 10);
    long held = IntStream.range(0, 20_000).filter(i -> tenPct.inHoldout("u_" + i)).count();
    assertThat(held).isBetween(1_700L, 2_300L);
  }

  @Test
  void zeroAndHundredAreNoneAndAll() {
    SaltedHashHoldout none = new SaltedHashHoldout("s", 0);
    SaltedHashHoldout all = new SaltedHashHoldout("s", 100);
    for (int i = 0; i < 500; i++) {
      assertThat(none.inHoldout("u_" + i)).isFalse();
      assertThat(all.inHoldout("u_" + i)).isTrue();
    }
  }

  @Test
  void theSaltChangesTheAssignment() {
    SaltedHashHoldout a = new SaltedHashHoldout("salt-a", 50);
    SaltedHashHoldout b = new SaltedHashHoldout("salt-b", 50);
    long differ = IntStream.range(0, 1_000).filter(i -> a.inHoldout("u_" + i) != b.inHoldout("u_" + i)).count();
    assertThat(differ).isPositive();
  }

  @Test
  void rejectsBadConfig() {
    assertThatThrownBy(() -> new SaltedHashHoldout("s", 101)).isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> new SaltedHashHoldout("s", -1)).isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> new SaltedHashHoldout("", 10)).isInstanceOf(IllegalArgumentException.class);
  }

  private static byte[] sha256(String s) {
    try {
      return java.security.MessageDigest.getInstance("SHA-256")
          .digest(s.getBytes(java.nio.charset.StandardCharsets.UTF_8));
    } catch (java.security.NoSuchAlgorithmException e) {
      throw new AssertionError(e);
    }
  }
}
