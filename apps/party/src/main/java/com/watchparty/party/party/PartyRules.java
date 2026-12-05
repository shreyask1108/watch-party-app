package com.watchparty.party.party;

import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.Title;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.Optional;

/** Pure business rules from specs/technical/003-party-service.md §3. */
public final class PartyRules {
  public static final int MIN_CAPACITY = 2;
  public static final int MAX_CAPACITY = 100;
  public static final int MAX_ACTIVE_HOSTED = 3;
  public static final int MAX_CREATED_PER_DAY = 10;
  /** "Today" for the daily host limit is a calendar day in India. */
  public static final ZoneId HOST_LIMIT_ZONE = ZoneId.of("Asia/Kolkata");

  private PartyRules() {}

  /** Step 6: reject, never clamp. */
  public static boolean capacityValid(int capacity) {
    return capacity >= MIN_CAPACITY && capacity <= MAX_CAPACITY;
  }

  /** Step 4: true if one more party is allowed. */
  public static boolean hostWithinLimits(int activeHosted, int createdToday) {
    return activeHosted < MAX_ACTIVE_HOSTED && createdToday < MAX_CREATED_PER_DAY;
  }

  public static Instant startOfToday(Instant now) {
    return LocalDate.ofInstant(now, HOST_LIMIT_ZONE).atStartOfDay(HOST_LIMIT_ZONE).toInstant();
  }

  /** Step 5 and §6: title rules for a host selecting content. */
  public static Optional<ErrorCode> selectable(Optional<Title> title, Identity user) {
    if (title.isEmpty()) {
      return Optional.of(ErrorCode.CONTENT_NOT_FOUND);
    }
    Title t = title.get();
    if (!t.isVod()) {
      return Optional.of(ErrorCode.CONTENT_NOT_VOD);
    }
    if (!t.partyEnabled()) {
      return Optional.of(ErrorCode.CONTENT_NOT_PARTY_ENABLED);
    }
    return viewable(t, user);
  }

  /** Region and age rules, enforced per participant (§5 step 4). */
  public static Optional<ErrorCode> viewable(Title t, Identity user) {
    if (!t.regions().contains(user.region())) {
      return Optional.of(ErrorCode.REGION_RESTRICTED);
    }
    if (user.age() < t.minAge()) {
      return Optional.of(ErrorCode.AGE_RESTRICTED);
    }
    return Optional.empty();
  }

  public static String message(ErrorCode code) {
    return switch (code) {
      case CONTENT_NOT_FOUND -> "That title isn't available.";
      case CONTENT_NOT_VOD -> "Only on-demand titles can be watched in a party.";
      case CONTENT_NOT_PARTY_ENABLED -> "This title can't be watched in a party.";
      case REGION_RESTRICTED -> "This title isn't available in your region.";
      case AGE_RESTRICTED -> "This title is age-restricted.";
      case SUBSCRIPTION_REQUIRED -> "You need an active subscription to host a watch party.";
      default -> code.name();
    };
  }
}
