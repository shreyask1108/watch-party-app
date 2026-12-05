package com.watchparty.party.events;

import java.util.Map;

/**
 * An analytics event before it is enveloped (004-analytics.md §2). {@code partyId} and {@code
 * userId} are nullable; props carry pseudonymous metadata only.
 */
public record Event(String topic, String type, Long partyId, String userId, Map<String, Object> props) {
  public static final String LIFECYCLE = "party.lifecycle";
  public static final String PARTICIPANT = "party.participant";
  public static final String INTERACTION = "party.interaction";
  /** The subscription service's topic; mocked by {@code POST /v1/me/subscription} (003 §9e). */
  public static final String SUBSCRIPTION = "subscription.events";
}
