package com.watchparty.party.events;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Clock;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
class EventsConfig {
  @Bean(destroyMethod = "close")
  KafkaEventPublisher eventPublisher(
      @Value("${party.kafka.brokers}") String brokers, ObjectMapper json, Clock clock) {
    return new KafkaEventPublisher(brokers, json, clock);
  }
}
