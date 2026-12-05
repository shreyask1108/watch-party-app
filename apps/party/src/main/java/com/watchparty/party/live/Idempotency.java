package com.watchparty.party.live;

import java.time.Duration;
import java.util.List;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.stereotype.Component;

/**
 * Create-party idempotency (003-party-service.md §3 steps 2 and 10). {@code idem:{key}} holds
 * {@code "{user_id}|PENDING"} while a request is in flight (30s), then {@code
 * "{user_id}|{response}"} for 24h.
 */
@Component
public class Idempotency {
  static final Duration IN_FLIGHT = Duration.ofSeconds(30);
  static final Duration STORED = Duration.ofHours(24);
  private static final String PENDING = "PENDING";

  /** Deletes the key only if it still holds this caller's marker. */
  private static final RedisScript<Long> RELEASE =
      new DefaultRedisScript<>(
          "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end"
              + " return 0",
          Long.class);

  private final StringRedisTemplate redis;

  public Idempotency(StringRedisTemplate redis) {
    this.redis = redis;
  }

  public sealed interface Outcome {
    /** The marker is ours; proceed with the request. */
    record Claimed() implements Outcome {}

    /** This user already completed a request with this key. */
    record Replay(String response) implements Outcome {}

    /** This user's request with this key is still running. */
    record InProgress() implements Outcome {}

    /** Another user owns this key. */
    record OtherUser() implements Outcome {}
  }

  public Outcome claim(String key, String userId) {
    String k = RedisKeys.idempotency(key);
    String marker = userId + "|" + PENDING;
    if (Boolean.TRUE.equals(redis.opsForValue().setIfAbsent(k, marker, IN_FLIGHT))) {
      return new Outcome.Claimed();
    }
    String existing = redis.opsForValue().get(k);
    if (existing == null) {
      // Expired between SETNX and GET: one more attempt, then report in progress.
      return Boolean.TRUE.equals(redis.opsForValue().setIfAbsent(k, marker, IN_FLIGHT))
          ? new Outcome.Claimed()
          : new Outcome.InProgress();
    }
    int bar = existing.indexOf('|');
    if (!existing.substring(0, bar).equals(userId)) {
      return new Outcome.OtherUser();
    }
    String rest = existing.substring(bar + 1);
    return PENDING.equals(rest) ? new Outcome.InProgress() : new Outcome.Replay(rest);
  }

  public void store(String key, String userId, String response) {
    redis.opsForValue().set(RedisKeys.idempotency(key), userId + "|" + response, STORED);
  }

  /** Called on any error before {@link #store}, so the client can retry with the same key. */
  public void release(String key, String userId) {
    redis.execute(RELEASE, List.of(RedisKeys.idempotency(key)), userId + "|" + PENDING);
  }
}
