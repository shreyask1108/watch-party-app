package com.watchparty.party.live;

import java.time.Duration;
import java.util.List;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.stereotype.Component;

/** Invite preview limit: 30 per 60s window per IP (003-party-service.md §4). */
@Component
public class InviteRateLimit {
  static final int LIMIT = 30;
  static final Duration WINDOW = Duration.ofSeconds(60);

  private static final RedisScript<Long> INCR =
      new DefaultRedisScript<>(
          "local n = redis.call('INCR', KEYS[1])"
              + " if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return n",
          Long.class);

  private final StringRedisTemplate redis;

  public InviteRateLimit(StringRedisTemplate redis) {
    this.redis = redis;
  }

  public boolean allow(String ip) {
    Long n =
        redis.execute(
            INCR, List.of(RedisKeys.inviteRateLimit(ip)), Long.toString(WINDOW.toSeconds()));
    return n != null && n <= LIMIT;
  }
}
