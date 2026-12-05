package com.watchparty.party.adapters.mock;

import com.watchparty.party.ports.HoldoutPort;
import java.util.Map;
import java.util.stream.Collectors;

/**
 * Seeded users take their arm from {@code users.json}'s {@code inHoldout}, so the conversion demo
 * is reproducible; everyone else gets the production salted hash (003-party-service.md §10).
 */
class MockHoldoutAdapter implements HoldoutPort {
  private final Map<String, Boolean> seeded;
  private final HoldoutPort fallback;

  MockHoldoutAdapter(SeedData seed, HoldoutPort fallback) {
    this.seeded =
        seed.users().stream()
            .collect(
                Collectors.toUnmodifiableMap(
                    SeedData.SeedUser::userId, SeedData.SeedUser::inHoldout));
    this.fallback = fallback;
  }

  @Override
  public boolean inHoldout(String userId) {
    Boolean flag = seeded.get(userId);
    return flag != null ? flag : fallback.inHoldout(userId);
  }
}
