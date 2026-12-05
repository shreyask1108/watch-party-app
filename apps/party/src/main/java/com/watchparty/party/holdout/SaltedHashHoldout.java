package com.watchparty.party.holdout;

import com.watchparty.party.ports.HoldoutPort;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/**
 * The production holdout assignment (004-analytics.md §5, 003-party-service.md §10):
 * {@code HOLDOUT} iff {@code hash(salt ‖ user_id) mod 100 < pct}.
 *
 * <p>{@code hash} is SHA-256 over the UTF-8 bytes of the salt immediately followed by the user id;
 * its first 8 bytes, read big-endian as an unsigned 64-bit integer, are taken mod 100. SHA-256 is
 * stable across JVMs, versions and languages (unlike {@code String.hashCode}), so the same salt
 * always yields the same arms.
 */
public final class SaltedHashHoldout implements HoldoutPort {
  private final String salt;
  private final int pct;

  public SaltedHashHoldout(String salt, int pct) {
    if (pct < 0 || pct > 100) {
      throw new IllegalArgumentException("holdout pct must be 0..100, was " + pct);
    }
    if (salt == null || salt.isEmpty()) {
      throw new IllegalArgumentException("holdout salt must not be empty");
    }
    this.salt = salt;
    this.pct = pct;
  }

  @Override
  public boolean inHoldout(String userId) {
    return bucket(userId) < pct;
  }

  /** 0..99. */
  int bucket(String userId) {
    byte[] digest = sha256((salt + userId).getBytes(StandardCharsets.UTF_8));
    long first8 = ByteBuffer.wrap(digest, 0, Long.BYTES).getLong();
    return (int) Long.remainderUnsigned(first8, 100);
  }

  private static byte[] sha256(byte[] input) {
    try {
      return MessageDigest.getInstance("SHA-256").digest(input);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-256 is required on every JVM", e);
    }
  }
}
