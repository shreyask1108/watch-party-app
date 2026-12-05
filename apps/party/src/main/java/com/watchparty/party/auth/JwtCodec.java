package com.watchparty.party.auth;

import com.nimbusds.jose.JOSEException;
import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.JWSHeader;
import com.nimbusds.jose.crypto.MACSigner;
import com.nimbusds.jose.crypto.MACVerifier;
import com.nimbusds.jwt.JWTClaimsSet;
import com.nimbusds.jwt.SignedJWT;
import java.nio.charset.StandardCharsets;
import java.text.ParseException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Date;
import java.util.Optional;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * HS256 JWTs with {@code sub = user_id} and a {@code role} claim (003-party-service.md §1).
 * Verification is production-shaped: algorithm pinned, signature, expiry, and claims all checked.
 * Only issuance is a stand-in for the identity service.
 */
@Component
public class JwtCodec {
  static final Duration TTL = Duration.ofHours(24);
  private static final Duration SKEW = Duration.ofSeconds(30);

  private final byte[] secret;
  private final Clock clock;

  public JwtCodec(@Value("${party.jwt-secret}") String secret, Clock clock) {
    this.secret = secret.getBytes(StandardCharsets.UTF_8);
    if (this.secret.length < 32) {
      throw new IllegalStateException("JWT_SECRET must be at least 32 bytes for HS256");
    }
    this.clock = clock;
  }

  public String issue(String userId, Role role) {
    Instant now = clock.instant();
    JWTClaimsSet claims =
        new JWTClaimsSet.Builder()
            .subject(userId)
            .claim("role", role.name())
            .issueTime(Date.from(now))
            .expirationTime(Date.from(now.plus(TTL)))
            .build();
    SignedJWT jwt = new SignedJWT(new JWSHeader(JWSAlgorithm.HS256), claims);
    try {
      jwt.sign(new MACSigner(secret));
    } catch (JOSEException e) {
      throw new IllegalStateException(e);
    }
    return jwt.serialize();
  }

  /** The caller, or empty if the token is malformed, forged, expired, or missing claims. */
  public Optional<AuthUser> verify(String token) {
    try {
      SignedJWT jwt = SignedJWT.parse(token);
      if (!JWSAlgorithm.HS256.equals(jwt.getHeader().getAlgorithm())
          || !jwt.verify(new MACVerifier(secret))) {
        return Optional.empty();
      }
      JWTClaimsSet claims = jwt.getJWTClaimsSet();
      Date exp = claims.getExpirationTime();
      if (exp == null || exp.toInstant().plus(SKEW).isBefore(clock.instant())) {
        return Optional.empty();
      }
      String sub = claims.getSubject();
      String role = claims.getStringClaim("role");
      if (sub == null || sub.isBlank() || role == null) {
        return Optional.empty();
      }
      return Optional.of(new AuthUser(sub, Role.valueOf(role)));
    } catch (ParseException | JOSEException | IllegalArgumentException e) {
      return Optional.empty();
    }
  }
}
