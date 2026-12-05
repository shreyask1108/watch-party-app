package com.watchparty.party.ports;

/** Subscription and rights service boundary (000-architecture.md §9). */
public interface EntitlementPort {
  boolean isSubscriber(String userId);
}
