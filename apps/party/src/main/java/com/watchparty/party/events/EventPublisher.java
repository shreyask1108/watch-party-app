package com.watchparty.party.events;

/**
 * Fire-and-forget event production (004-analytics.md §1). Implementations must return
 * immediately and never throw: a broker outage must not delay or fail a request.
 */
public interface EventPublisher {
  void publish(Event event);
}
