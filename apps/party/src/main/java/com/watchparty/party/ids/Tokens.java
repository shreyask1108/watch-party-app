package com.watchparty.party.ids;

import java.math.BigInteger;
import java.security.SecureRandom;

/**
 * 128-bit CSPRNG tokens, base62, fixed width (003-party-service.md §3 step 7). 62^22 > 2^128, so
 * every value fits in 22 characters; shorter encodings are left-padded so length leaks nothing.
 */
public final class Tokens {
  public static final int LENGTH = 22;
  private static final char[] ALPHABET =
      "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz".toCharArray();
  private static final BigInteger BASE = BigInteger.valueOf(62);
  private static final SecureRandom RANDOM = new SecureRandom();

  private Tokens() {}

  public static String random128() {
    byte[] bytes = new byte[16];
    RANDOM.nextBytes(bytes);
    BigInteger n = new BigInteger(1, bytes);
    char[] out = new char[LENGTH];
    for (int i = LENGTH - 1; i >= 0; i--) {
      BigInteger[] qr = n.divideAndRemainder(BASE);
      out[i] = ALPHABET[qr[1].intValue()];
      n = qr[0];
    }
    return new String(out);
  }

  /** True for strings this class could have produced; anything else is rejected before lookup. */
  public static boolean isWellFormed(String token) {
    if (token == null || token.length() != LENGTH) {
      return false;
    }
    for (int i = 0; i < LENGTH; i++) {
      char c = token.charAt(i);
      if (!(c >= '0' && c <= '9' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z')) {
        return false;
      }
    }
    return true;
  }
}
