package com.watchparty.party.support;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.watchparty.party.events.EventPublisher;
import java.io.IOException;
import java.nio.file.Path;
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
import org.springframework.test.context.TestPropertySource;

/**
 * Black-box integration tests over real HTTP against real Postgres and Redis (Testcontainers).
 * Each test starts from empty tables and an empty Redis.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@Import(IntegrationTest.Events.class)
// Registered users get the salted hash; 0% keeps their joins deterministic, while seeded users
// flagged inHoldout (Meera, Dev) are still held out (003 §10). The end date is independent of the
// real date; subclasses may override either (TestPropertySource merges, the subclass wins).
@TestPropertySource(properties = {"party.holdout.pct=0", "party.holdout.ends-at=2999-01-01"})
public abstract class IntegrationTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  public static final String ASHA = "asha@example.test"; // subscriber
  public static final String RAVI = "ravi@example.test"; // subscriber
  public static final String KABIR = "kabir@example.test"; // non-subscriber
  public static final String TEEN = "teen@example.test"; // age 15
  public static final String ADMIN = "admin@example.test"; // ADMIN
  public static final String MEERA = "meera@example.test"; // non-subscriber, seeded inHoldout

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
    jdbc.execute("TRUNCATE feedback, participants, parties, identity_mock.subscriptions");
    redis.execute(
        (org.springframework.data.redis.core.RedisCallback<Void>)
            c -> {
              c.serverCommands().flushAll();
              return null;
            });
    events().clear();
    api = new Api(port);
  }

  protected static JsonNode json(Object raw) {
    try {
      return JSON.readTree(raw.toString());
    } catch (JsonProcessingException e) {
      throw new AssertionError(e);
    }
  }

  protected static String posterOf(String contentId) {
    try {
      for (JsonNode t : JSON.readTree(Path.of("../../adapters/mock/catalog.json").toFile())) {
        if (t.get("id").asText().equals(contentId)) {
          return t.get("posterUrl").asText();
        }
      }
    } catch (IOException e) {
      throw new AssertionError(e);
    }
    throw new AssertionError("no title " + contentId);
  }

  protected long members(long partyId) {
    return redis.opsForHash().size("party:{" + partyId + "}:members");
  }
}
