package com.watchparty.party.adapters.mock;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.AuthUser;
import com.watchparty.party.events.Event;
import com.watchparty.party.events.EventPublisher;
import java.util.Map;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * {@code POST /v1/me/subscription} (003-party-service.md §9e). Exists only with the mock adapters:
 * it stands in for the external subscription service so a demo can show a conversion.
 */
@RestController
@ConditionalOnProperty(name = "party.adapters", havingValue = "mock")
class MockSubscriptionController {
  private final MockEntitlementAdapter entitlement;
  private final EventPublisher events;

  MockSubscriptionController(MockEntitlementAdapter entitlement, EventPublisher events) {
    this.entitlement = entitlement;
    this.events = events;
  }

  record Subscription(boolean isSubscriber) {}

  @PostMapping("/v1/me/subscription")
  Subscription subscribe(AuthUser caller) {
    if (caller.isAdmin()) {
      throw new ApiException(ErrorCode.ADMIN_ACCOUNT, "Admin accounts can't subscribe.");
    }
    if (entitlement.subscribe(caller.userId())) {
      // As the subscription service would: the only conversion event (004-analytics.md §1).
      events.publish(
          new Event(Event.SUBSCRIPTION, "subscription_started", null, caller.userId(), Map.of()));
    }
    return new Subscription(true);
  }
}
