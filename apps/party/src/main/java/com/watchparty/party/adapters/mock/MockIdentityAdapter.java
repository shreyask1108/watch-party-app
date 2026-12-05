package com.watchparty.party.adapters.mock;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.JwtCodec;
import com.watchparty.party.auth.Role;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.IdentityPort;
import java.security.SecureRandom;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Locale;
import java.util.Optional;
import org.springframework.jdbc.core.simple.JdbcClient;

/**
 * Email-only identity stub, persisted in the {@code identity_mock} schema (003-party-service.md §1,
 * §8a). Seeded accounts from {@code users.json} are upserted at startup; registrations are always
 * {@code USER}, region {@code IN}, age 18.
 */
class MockIdentityAdapter implements IdentityPort {
  static final String DEFAULT_REGION = "IN";
  static final int DEFAULT_AGE = 18;
  private static final String COLUMNS = "user_id, display_name, role, region, age";

  private final JdbcClient db;
  private final JwtCodec jwt;
  private final SecureRandom random = new SecureRandom();

  MockIdentityAdapter(SeedData seed, JwtCodec jwt, JdbcClient db) {
    this.jwt = jwt;
    this.db = db;
    for (SeedData.SeedUser u : seed.users()) {
      db.sql(
              "INSERT INTO identity_mock.users (user_id, email, display_name, role, region, age)"
                  + " VALUES (?, ?, ?, ?, ?, ?)"
                  + " ON CONFLICT (user_id) DO UPDATE SET email = EXCLUDED.email,"
                  + " display_name = EXCLUDED.display_name, role = EXCLUDED.role,"
                  + " region = EXCLUDED.region, age = EXCLUDED.age")
          .params(
              u.userId(), normalize(u.email()), u.displayName(), u.role().name(), u.region(), u.age())
          .update();
    }
  }

  @Override
  public Session register(String email, String displayName) {
    String key = normalize(email);
    Identity identity =
        new Identity(
            "u_" + Long.toString(random.nextLong() & Long.MAX_VALUE, 36),
            displayName == null ? displayNameFor(key) : displayName,
            Role.USER,
            DEFAULT_REGION,
            DEFAULT_AGE);
    int inserted =
        db.sql(
                "INSERT INTO identity_mock.users (user_id, email, display_name, role, region, age)"
                    + " VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (email) DO NOTHING")
            .params(
                identity.userId(),
                key,
                identity.displayName(),
                identity.role().name(),
                identity.region(),
                identity.age())
            .update();
    if (inserted == 0) {
      throw new ApiException(ErrorCode.ACCOUNT_EXISTS, "An account with this email already exists.");
    }
    return session(identity);
  }

  @Override
  public Session login(String email) {
    Identity identity =
        db.sql("SELECT " + COLUMNS + " FROM identity_mock.users WHERE email = ?")
            .param(normalize(email))
            .query(MockIdentityAdapter::row)
            .optional()
            .orElseThrow(
                () ->
                    new ApiException(
                        ErrorCode.ACCOUNT_NOT_FOUND, "No account found for this email."));
    return session(identity);
  }

  @Override
  public Optional<Identity> find(String userId) {
    return db.sql("SELECT " + COLUMNS + " FROM identity_mock.users WHERE user_id = ?")
        .param(userId)
        .query(MockIdentityAdapter::row)
        .optional();
  }

  private static Identity row(ResultSet rs, int n) throws SQLException {
    return new Identity(
        rs.getString("user_id"),
        rs.getString("display_name"),
        Role.valueOf(rs.getString("role")),
        rs.getString("region"),
        rs.getInt("age"));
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
