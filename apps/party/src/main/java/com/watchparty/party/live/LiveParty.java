package com.watchparty.party.live;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.watchparty.party.ids.Tokens;
import com.watchparty.party.ports.Title;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.core.RedisCallback;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.stereotype.Component;

/**
 * The party service's view of live party state in Redis (000-architecture.md §5–§6). Scripts run
 * via {@code EVALSHA}, falling back to {@code EVAL} on a cold script cache.
 */
@Component
public class LiveParty {
  static final Duration PARTY_TTL = Duration.ofHours(6);
  static final Duration INVITE_TTL = Duration.ofHours(24);
  static final Duration TICKET_TTL = Duration.ofSeconds(60);
  static final Duration REHYDRATE_GUARD = Duration.ofMillis(5_000);

  /**
   * A party nobody enters is closed by realtime's idle sweeper after this long
   * (002-realtime-service.md §8): it would otherwise hold one of the host's active-party slots
   * forever.
   */
  public static final Duration EMPTY_PARTY_CLOSE = Duration.ofMinutes(10);

  private static final RedisScript<List<Object>> CLAIM_SEAT = script("claim_seat.lua", list());
  private static final RedisScript<Long> RELEASE_SEAT = script("release_seat.lua", Long.class);
  private static final RedisScript<Long> SEED_STATE = script("seed_state.lua", Long.class);

  private final StringRedisTemplate redis;
  private final ObjectMapper json;

  public LiveParty(StringRedisTemplate redis, ObjectMapper json) {
    this.redis = redis;
    this.json = json;
  }

  /** Initial state written on create and on rehydration (§3 step 9, §5.1). */
  public record Seed(long partyId, String hostUserId, int capacity, Optional<Title> content) {
    String status() {
      return content.isEmpty() ? "LOBBY" : "READY";
    }
  }

  /**
   * The state hash's {@code content} field: metadata only, never a playback URL
   * (002-realtime-service.md §1.3).
   */
  record ContentMeta(String id, String title, long durationMs, String posterUrl) {}

  /**
   * Writes state if absent. Returns true if this call wrote it. First schedules the empty-party
   * check on {@code idle:deadlines}, as a separate command before the state write
   * (000-architecture.md §6); NX, so an existing deadline is left alone. The sweeper re-checks
   * the party, so the entry is harmless once someone is in the room.
   */
  public boolean seedState(Seed seed) {
    redis
        .opsForZSet()
        .addIfAbsent(
            RedisKeys.IDLE_DEADLINES,
            Long.toString(seed.partyId()),
            redisNowMs() + EMPTY_PARTY_CLOSE.toMillis());
    Map<String, String> fields = new LinkedHashMap<>();
    Optional<Title> t = seed.content();
    fields.put("status", seed.status());
    fields.put("content_id", t.map(Title::id).orElse(""));
    fields.put("duration_ms", Long.toString(t.map(Title::durationMs).orElse(0L)));
    fields.put(
        "content",
        t.map(c -> toJson(new ContentMeta(c.id(), c.title(), c.durationMs(), c.posterUrl())))
            .orElse(""));
    fields.put("position_ms", "0");
    fields.put("anchor_at", "0");
    fields.put("seq", "0");
    fields.put("host_user_id", seed.hostUserId());
    fields.put("capacity", Integer.toString(seed.capacity()));
    fields.put("host_absent_since", "");
    fields.put("grace_deadline", "");
    fields.put("position_at_host_disconnect", "");
    fields.put("peak_participants", "0");
    List<String> args = new ArrayList<>();
    args.add(Long.toString(PARTY_TTL.toSeconds()));
    fields.forEach(
        (k, v) -> {
          args.add(k);
          args.add(v);
        });
    Long written =
        redis.execute(SEED_STATE, List.of(RedisKeys.state(seed.partyId())), args.toArray());
    return written != null && written == 1;
  }

  /** Redis TIME in epoch ms: the clock every realtime deadline is written in. */
  private long redisNowMs() {
    Long now = redis.execute((RedisCallback<Long>) c -> c.serverCommands().time());
    return now != null ? now : System.currentTimeMillis();
  }

  /** Live state fields, or empty if the state key is missing. */
  public Optional<Map<String, String>> state(long pid) {
    Map<Object, Object> raw = redis.opsForHash().entries(RedisKeys.state(pid));
    if (raw.isEmpty()) {
      return Optional.empty();
    }
    Map<String, String> state = new LinkedHashMap<>();
    raw.forEach((k, v) -> state.put(k.toString(), v.toString()));
    return Optional.of(state);
  }

  public Optional<String> status(long pid) {
    Object s = redis.opsForHash().get(RedisKeys.state(pid), "status");
    return Optional.ofNullable(s).map(Object::toString);
  }

  public long memberCount(long pid) {
    Long n = redis.opsForHash().size(RedisKeys.members(pid));
    return n == null ? 0 : n;
  }

  /** {@code SET rehydrate:{pid} NX PX 5000}: true if this caller should rebuild state. */
  public boolean acquireRehydrateGuard(long pid) {
    return Boolean.TRUE.equals(
        redis.opsForValue().setIfAbsent(RedisKeys.rehydrate(pid), "1", REHYDRATE_GUARD));
  }

  public boolean stateExists(long pid) {
    return Boolean.TRUE.equals(redis.hasKey(RedisKeys.state(pid)));
  }

  public sealed interface Claim {
    /** {@code kind} is NEW, SAME (rejoin), RECONNECT (seat hold), or HANDOFF. */
    record Ok(String kind) implements Claim {}

    record Full() implements Claim {}

    record DeviceConflict(String deviceLabel) implements Claim {}

    record Ended() implements Claim {}

    record NoState() implements Claim {}

    /** Reconnect only: the caller holds no seat (§5.3). */
    record NotMember() implements Claim {}

    /** The host removed this user (002 §5). */
    record Kicked() implements Claim {}
  }

  public Claim claimSeat(long pid, String userId, String deviceId, String label, boolean force) {
    return claimSeat(pid, userId, deviceId, label, force, false);
  }

  /** {@code reconnectOnly}: keep an existing seat, never add one (§5.3). */
  public Claim claimSeat(
      long pid, String userId, String deviceId, String label, boolean force, boolean reconnectOnly) {
    List<Object> r =
        redis.execute(
            CLAIM_SEAT,
            List.of(RedisKeys.state(pid), RedisKeys.members(pid), RedisKeys.kicked(pid)),
            userId,
            deviceId,
            label,
            force ? "1" : "0",
            RedisKeys.channel(pid),
            Long.toString(PARTY_TTL.toSeconds()),
            reconnectOnly ? "1" : "0");
    String result = String.valueOf(r.get(0));
    return switch (result) {
      case "OK" -> new Claim.Ok(String.valueOf(r.get(1)));
      case "PARTY_FULL" -> new Claim.Full();
      case "DEVICE_CONFLICT" -> {
        String l = r.size() > 1 ? String.valueOf(r.get(1)) : "";
        yield new Claim.DeviceConflict(l.isEmpty() ? null : l);
      }
      case "ENDED" -> new Claim.Ended();
      case "NO_STATE" -> new Claim.NoState();
      case "NOT_MEMBER" -> new Claim.NotMember();
      case "KICKED" -> new Claim.Kicked();
      default -> throw new IllegalStateException("claim_seat returned " + result);
    };
  }

  /**
   * {@code release_seat.lua}, then {@code ZREM seat:reconnect} as a separate command: no script
   * touches both a party key and a timer set (000-architecture.md §6). True if the user held a seat.
   */
  public boolean releaseSeat(long pid, String userId) {
    Long removed =
        redis.execute(
            RELEASE_SEAT, List.of(RedisKeys.members(pid), RedisKeys.profiles(pid)), userId);
    redis.opsForZSet().remove(RedisKeys.SEAT_RECONNECT, RedisKeys.seatReconnectMember(pid, userId));
    return removed != null && removed == 1;
  }

  /** Ticket payload read by the realtime service (002-realtime-service.md §2). */
  record Ticket(String pid, String userId, String deviceId, String displayName) {}

  /** Single-use WebSocket ticket, {@code SET wsticket:{t} <json> EX 60} (§5 step 7). */
  public String issueTicket(long pid, String userId, String deviceId, String displayName) {
    String ticket = Tokens.random128();
    redis
        .opsForValue()
        .set(
            RedisKeys.wsTicket(ticket),
            toJson(new Ticket(Long.toString(pid), userId, deviceId, displayName)),
            TICKET_TTL);
    return ticket;
  }

  public Optional<Long> resolveInvite(String token) {
    String pid = redis.opsForValue().get(RedisKeys.invite(token));
    return Optional.ofNullable(pid).map(Long::valueOf);
  }

  public void setInvite(String token, long pid) {
    redis.opsForValue().set(RedisKeys.invite(token), Long.toString(pid), INVITE_TTL);
  }

  public void deleteInvite(String token) {
    redis.delete(RedisKeys.invite(token));
  }

  /** Publishes on {@code party:{pid}} using the channel envelope (002-realtime-service.md §4). */
  public void publish(long pid, Map<String, Object> target, Map<String, Object> message) {
    Map<String, Object> envelope = new LinkedHashMap<>();
    if (target != null) {
      envelope.put("target", target);
    }
    envelope.put("message", message);
    redis.convertAndSend(RedisKeys.channel(pid), toJson(envelope));
  }

  private String toJson(Object value) {
    try {
      return json.writeValueAsString(value);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException(e);
    }
  }

  private static <T> RedisScript<T> script(String name, Class<T> type) {
    DefaultRedisScript<T> s = new DefaultRedisScript<>();
    s.setLocation(new ClassPathResource("redis/" + name));
    s.setResultType(type);
    return s;
  }

  @SuppressWarnings("unchecked")
  private static Class<List<Object>> list() {
    return (Class<List<Object>>) (Class<?>) List.class;
  }
}
