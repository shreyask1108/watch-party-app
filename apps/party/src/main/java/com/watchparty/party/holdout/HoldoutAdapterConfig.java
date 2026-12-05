package com.watchparty.party.holdout;

import com.watchparty.party.ports.HoldoutPort;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnExpression;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/**
 * The production {@link HoldoutPort}: the salted hash alone. With {@code ADAPTERS=mock} the mock
 * adapter takes over, using seeded {@code inHoldout} flags first (003-party-service.md §10).
 */
@Configuration
@ConditionalOnExpression("'${party.adapters}' != 'mock'")
class HoldoutAdapterConfig {
  @Bean
  HoldoutPort holdoutPort(
      @Value("${party.holdout.salt}") String salt, @Value("${party.holdout.pct}") int pct) {
    return new SaltedHashHoldout(salt, pct);
  }
}
