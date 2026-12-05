package com.watchparty.party.adapters.mock;

import com.watchparty.party.auth.JwtCodec;
import com.watchparty.party.holdout.SaltedHashHoldout;
import com.watchparty.party.ports.CatalogPort;
import com.watchparty.party.ports.HoldoutPort;
import com.watchparty.party.ports.IdentityPort;
import com.watchparty.party.ports.PlaybackPort;
import com.watchparty.party.ports.Title;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.simple.JdbcClient;

/**
 * Mock implementations of the external ports, selected by {@code ADAPTERS=mock}
 * (000-architecture.md §9). Stubbing happens here, at the boundary, never inside logic.
 */
@Configuration
@ConditionalOnProperty(name = "party.adapters", havingValue = "mock")
class MockAdaptersConfig {
  static final Duration PLAYBACK_TTL = Duration.ofHours(1);

  @Bean
  SeedData seedData(@Value("${party.mock-data-dir}") String dir) {
    return SeedData.load(Path.of(dir));
  }

  @Bean
  IdentityPort identityPort(SeedData seed, JwtCodec jwt, JdbcClient db) {
    return new MockIdentityAdapter(seed, jwt, db);
  }

  @Bean
  CatalogPort catalogPort(SeedData seed) {
    List<Title> titles = List.copyOf(seed.catalog());
    Map<String, Title> byId =
        titles.stream().collect(Collectors.toUnmodifiableMap(Title::id, Function.identity()));
    return new CatalogPort() {
      @Override
      public Optional<Title> get(String contentId) {
        return Optional.ofNullable(byId.get(contentId));
      }

      @Override
      public List<Title> list() {
        return titles;
      }
    };
  }

  /** The catalog's URL, unsigned, valid for an hour. */
  @Bean
  PlaybackPort playbackPort(Clock clock) {
    return (userId, title) ->
        new PlaybackPort.Playback(title.playbackUrl(), clock.instant().plus(PLAYBACK_TTL));
  }

  /** Seeded subscription flags, plus subscriptions started through §9e. */
  @Bean
  MockEntitlementAdapter entitlementPort(SeedData seed, JdbcClient db) {
    return new MockEntitlementAdapter(seed, db);
  }

  /** Seeded {@code inHoldout} flags; the production salted hash for everyone else. */
  @Bean
  HoldoutPort holdoutPort(
      SeedData seed,
      @Value("${party.holdout.salt}") String salt,
      @Value("${party.holdout.pct}") int pct) {
    return new MockHoldoutAdapter(seed, new SaltedHashHoldout(salt, pct));
  }
}
