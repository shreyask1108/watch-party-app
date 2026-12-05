package com.watchparty.party.events;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** 004-analytics.md §1: production never blocks or fails a request, even with no broker. */
class KafkaEventPublisherTest {
  private static final Clock CLOCK = Clock.fixed(Instant.ofEpochMilli(1_733_380_000_123L), ZoneOffset.UTC);

  @Test
  void neverBlocksTheCallerWhenTheBrokerIsUnreachable() {
    try (KafkaEventPublisher p = new KafkaEventPublisher("127.0.0.1:1", new ObjectMapper(), CLOCK)) {
      long start = System.nanoTime();
      for (int i = 0; i < 200; i++) {
        p.publish(new Event(Event.LIFECYCLE, "party_created", 42L, "u_asha", Map.of("capacity", 20)));
      }
      long elapsedMs = (System.nanoTime() - start) / 1_000_000;
      // max.block.ms alone is 1s per send; 200 synchronous sends would take minutes.
      assertThat(elapsedMs).isLessThan(500);
    }
  }

  @Test
  void dropsInsteadOfBlockingWhenTheQueueIsFull() {
    try (KafkaEventPublisher p = new KafkaEventPublisher("127.0.0.1:1", new ObjectMapper(), CLOCK)) {
      long start = System.nanoTime();
      for (int i = 0; i < KafkaEventPublisher.QUEUE_CAPACITY + 500; i++) {
        p.publish(new Event(Event.LIFECYCLE, "party_created", 42L, "u_asha", Map.of()));
      }
      assertThat((System.nanoTime() - start) / 1_000_000).isLessThan(2_000);
      assertThat(p.dropped()).isPositive();
    }
  }

  @Test
  void envelopeMatchesTheAnalyticsSpec() {
    try (KafkaEventPublisher p = new KafkaEventPublisher("127.0.0.1:1", new ObjectMapper(), CLOCK)) {
      Map<String, Object> e =
          p.envelope(new Event(Event.PARTICIPANT, "participant_joined", 1234567890123456789L, "u_kabir",
              Map.of("rejoin", false)));
      assertThat(e).containsOnlyKeys("event_id", "type", "ts", "party_id", "user_id", "props");
      assertThat(e.get("event_id").toString()).matches("[0-9a-f-]{36}");
      assertThat(e).containsEntry("type", "participant_joined")
          .containsEntry("ts", 1_733_380_000_123L)
          .containsEntry("party_id", "1234567890123456789")
          .containsEntry("user_id", "u_kabir");
    }
  }
}
