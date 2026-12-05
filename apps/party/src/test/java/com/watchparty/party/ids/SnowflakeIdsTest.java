package com.watchparty.party.ids;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import org.junit.jupiter.api.Test;

class SnowflakeIdsTest {
  @Test
  void strictlyIncreasingEvenWithinOneMillisecond() {
    Clock frozen = Clock.fixed(Instant.parse("2026-12-05T00:00:00Z"), ZoneOffset.UTC);
    SnowflakeIds ids = new SnowflakeIds(7, frozen);
    long prev = ids.next();
    for (int i = 0; i < 10_000; i++) { // > 4096: overflows the per-ms sequence
      long next = ids.next();
      assertThat(next).isGreaterThan(prev);
      prev = next;
    }
  }

  @Test
  void encodesWorkerId() {
    SnowflakeIds ids = new SnowflakeIds(513, Clock.systemUTC());
    assertThat((ids.next() >> 12) & 0x3FF).isEqualTo(513);
  }

  @Test
  void workerIdMustFitTenBits() {
    assertThatThrownBy(() -> new SnowflakeIds(1024, Clock.systemUTC()))
        .isInstanceOf(IllegalArgumentException.class);
  }
}
