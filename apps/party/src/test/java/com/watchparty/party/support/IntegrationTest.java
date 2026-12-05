package com.watchparty.party.support;

import com.watchparty.party.events.EventPublisher;
import org.junit.jupiter.api.BeforeEach;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Primary;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

/**
 * Black-box integration tests over real HTTP against real Postgres and Redis (Testcontainers).
 * Each test starts from empty tables and an empty Redis.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@Import(IntegrationTest.Events.class)
public abstract class IntegrationTest {
  public static final String ASHA = "asha@example.test"; // subscriber
  public static final String RAVI = "ravi@example.test"; // subscriber
  public static final String KABIR = "kabir@example.test"; // non-subscriber
  public static final String TEEN = "teen@example.test"; // age 15
  public static final String ADMIN = "admin@example.test"; // ADMIN

  @TestConfiguration
  static class Events {
    @Bean
    @Primary
    EventPublisher recordingEventPublisher() {
      return new RecordingEventPublisher();
    }
  }

  @DynamicPropertySource
  static void properties(DynamicPropertyRegistry r) {
    Containers.postgres(r);
    r.add("spring.data.redis.url", Containers::redisUrl);
  }

  @LocalServerPort protected int port;
  @Autowired protected JdbcTemplate jdbc;
  @Autowired protected StringRedisTemplate redis;
  @Autowired protected EventPublisher eventPublisher;
  protected Api api;

  protected RecordingEventPublisher events() {
    return (RecordingEventPublisher) eventPublisher;
  }

  @BeforeEach
  void reset() {
    jdbc.execute("TRUNCATE feedback, participants, parties");
    redis.execute(
        (org.springframework.data.redis.core.RedisCallback<Void>)
            c -> {
              c.serverCommands().flushAll();
              return null;
            });
    events().clear();
    api = new Api(port);
  }

  protected long members(long partyId) {
    return redis.opsForHash().size("party:{" + partyId + "}:members");
  }
}
