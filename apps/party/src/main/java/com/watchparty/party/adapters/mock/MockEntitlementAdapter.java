package com.watchparty.party.adapters.mock;

import com.watchparty.party.ports.EntitlementPort;
import java.util.Map;
import java.util.stream.Collectors;
import org.springframework.jdbc.core.simple.JdbcClient;

/**
 * Stands in for the subscription service (003-party-service.md §8a, §9e): a user is a subscriber
 * if {@code users.json} says so or they have an {@code identity_mock.subscriptions} row. Seeding
 * never touches that table, so a subscription started in a demo survives restarts.
 */
class MockEntitlementAdapter implements EntitlementPort {
  private final Map<String, Boolean> seeded;
  private final JdbcClient db;

  MockEntitlementAdapter(SeedData seed, JdbcClient db) {
    this.seeded =
        seed.users().stream()
            .collect(
                Collectors.toUnmodifiableMap(
                    SeedData.SeedUser::userId, SeedData.SeedUser::isSubscriber));
    this.db = db;
  }

  @Override
  public boolean isSubscriber(String userId) {
    if (seeded.getOrDefault(userId, false)) {
      return true;
    }
    return db.sql("SELECT EXISTS (SELECT 1 FROM identity_mock.subscriptions WHERE user_id = ?)")
        .param(userId)
        .query(Boolean.class)
        .single();
  }

  /**
   * Starts the user's subscription. True only if this call started it: false for a seeded
   * subscriber or a repeat, so the caller emits {@code subscription_started} at most once.
   */
  boolean subscribe(String userId) {
    if (seeded.getOrDefault(userId, false)) {
      return false;
    }
    return db.sql(
                "INSERT INTO identity_mock.subscriptions (user_id) VALUES (?)"
                    + " ON CONFLICT (user_id) DO NOTHING")
            .param(userId)
            .update()
        == 1;
  }
}
