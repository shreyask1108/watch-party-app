package com.watchparty.party.ids;

import java.time.Clock;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Snowflake party ids: 41-bit milliseconds since {@link #EPOCH_MS}, 10-bit worker id, 12-bit
 * per-millisecond sequence. Sortable by creation time, unique across up to 1024 instances.
 */
@Component
public class SnowflakeIds {
  static final long EPOCH_MS = 1_764_547_200_000L; // 2025-12-01T00:00:00Z
  private static final int WORKER_BITS = 10;
  private static final int SEQUENCE_BITS = 12;
  private static final long MAX_SEQUENCE = (1L << SEQUENCE_BITS) - 1;

  private final long worker;
  private final Clock clock;
  private long lastMs = -1;
  private long sequence;

  public SnowflakeIds(@Value("${party.worker-id}") long worker, Clock clock) {
    if (worker < 0 || worker >= 1L << WORKER_BITS) {
      throw new IllegalArgumentException("WORKER_ID must be in [0, 1024)");
    }
    this.worker = worker;
    this.clock = clock;
  }

  public synchronized long next() {
    long now = Math.max(clock.millis(), lastMs); // never go backwards if the clock does
    if (now == lastMs) {
      sequence = (sequence + 1) & MAX_SEQUENCE;
      if (sequence == 0) {
        now = lastMs + 1; // 4096 ids this ms: borrow the next one
      }
    } else {
      sequence = 0;
    }
    lastMs = now;
    return ((now - EPOCH_MS) << (WORKER_BITS + SEQUENCE_BITS)) | (worker << SEQUENCE_BITS) | sequence;
  }
}
