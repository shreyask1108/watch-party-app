package com.watchparty.party.adapters.mock;

import com.watchparty.party.auth.JwtCodec;
import com.watchparty.party.ports.CatalogPort;
import com.watchparty.party.ports.EntitlementPort;
import com.watchparty.party.ports.IdentityPort;
import com.watchparty.party.ports.Title;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/**
 * Mock implementations of the external ports, selected by {@code ADAPTERS=mock}
 * (000-architecture.md §9). Stubbing happens here, at the boundary, never inside logic.
 */
@Configuration
@ConditionalOnProperty(name = "party.adapters", havingValue = "mock")
class MockAdaptersConfig {
  @Bean
  SeedData seedData(@Value("${party.mock-data-dir}") String dir) {
    return SeedData.load(Path.of(dir));
  }

  @Bean
  IdentityPort identityPort(SeedData seed, JwtCodec jwt) {
    return new MockIdentityAdapter(seed, jwt);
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

  /** Seeded subscription flags; registered accounts are non-subscribers. */
  @Bean
  EntitlementPort entitlementPort(SeedData seed) {
    Map<String, Boolean> subscribed =
        seed.users().stream()
            .collect(
                Collectors.toUnmodifiableMap(
                    SeedData.SeedUser::userId, SeedData.SeedUser::isSubscriber));
    return userId -> subscribed.getOrDefault(userId, false);
  }
}
