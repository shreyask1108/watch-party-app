package com.watchparty.party.live;

/**
 * Redis key layout (specs/technical/000-architecture.md §6). Party-scoped keys embed the party id
 * as a literal hash tag, {@code party:{123}:state}, so they share one cluster slot.
 */
public final class RedisKeys {
  public static final String SEAT_RECONNECT = "seat:reconnect";
  public static final String IDLE_DEADLINES = "idle:deadlines";

  private RedisKeys() {}

  public static String channel(long pid) {
    return "party:{" + pid + "}";
  }

  public static String state(long pid) {
    return channel(pid) + ":state";
  }

  public static String members(long pid) {
    return channel(pid) + ":members";
  }

  public static String profiles(long pid) {
    return channel(pid) + ":profiles";
  }

  public static String kicked(long pid) {
    return channel(pid) + ":kicked";
  }

  public static String rehydrate(long pid) {
    return "rehydrate:{" + pid + "}";
  }

  public static String invite(String token) {
    return "invite:" + token;
  }

  public static String wsTicket(String ticket) {
    return "wsticket:" + ticket;
  }

  public static String idempotency(String key) {
    return "idem:" + key;
  }

  public static String inviteRateLimit(String ip) {
    return "ratelimit:invite:" + ip;
  }

  public static String seatReconnectMember(long pid, String userId) {
    return pid + ":" + userId;
  }
}
