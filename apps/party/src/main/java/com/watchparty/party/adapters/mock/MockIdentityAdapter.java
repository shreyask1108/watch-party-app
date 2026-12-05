package com.watchparty.party.adapters.mock;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.JwtCodec;
import com.watchparty.party.auth.Role;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.IdentityPort;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Email-only identity stub. Seeded accounts come from {@code users.json}; registrations are held in
 * memory and are always {@code USER}, region {@code IN}, age 18 (003-party-service.md §1).
 */
class MockIdentityAdapter implements IdentityPort {
  static final String DEFAULT_REGION = "IN";
  static final int DEFAULT_AGE = 18;

  private final JwtCodec jwt;
  private final SecureRandom random = new SecureRandom();
  private final Map<String, Identity> byId = new ConcurrentHashMap<>();
  private final Map<String, String> idByEmail = new ConcurrentHashMap<>();

  MockIdentityAdapter(SeedData seed, JwtCodec jwt) {
    this.jwt = jwt;
    for (SeedData.SeedUser u : seed.users()) {
      byId.put(u.userId(), new Identity(u.userId(), u.displayName(), u.role(), u.region(), u.age()));
      idByEmail.put(normalize(u.email()), u.userId());
    }
  }

  @Override
  public Session register(String email) {
    String key = normalize(email);
    String userId = "u_" + Long.toString(random.nextLong() & Long.MAX_VALUE, 36);
    if (idByEmail.putIfAbsent(key, userId) != null) {
      throw new ApiException(ErrorCode.ACCOUNT_EXISTS, "An account with this email already exists.");
    }
    Identity identity =
        new Identity(userId, displayNameFor(key), Role.USER, DEFAULT_REGION, DEFAULT_AGE);
    byId.put(userId, identity);
    return session(identity);
  }

  @Override
  public Session login(String email) {
    String userId = idByEmail.get(normalize(email));
    Identity identity = userId == null ? null : byId.get(userId);
    if (identity == null) {
      throw new ApiException(ErrorCode.ACCOUNT_NOT_FOUND, "No account found for this email.");
    }
    return session(identity);
  }

  @Override
  public Optional<Identity> find(String userId) {
    return Optional.ofNullable(byId.get(userId));
  }

  private Session session(Identity identity) {
    return new Session(
        jwt.issue(identity.userId(), identity.role()), identity.userId(), identity.displayName());
  }

  private static String normalize(String email) {
    return email.trim().toLowerCase(Locale.ROOT);
  }

  private static String displayNameFor(String email) {
    String local = email.substring(0, email.indexOf('@'));
    return local.isEmpty() ? "Guest" : Character.toUpperCase(local.charAt(0)) + local.substring(1);
  }
}
