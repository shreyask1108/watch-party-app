package com.watchparty.party.party;

import com.watchparty.party.ports.HoldoutPort;
import java.time.Clock;
import java.time.Instant;
import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Experiment {@code party_invite_holdout} (004-analytics.md §5 "Causation"). The arm comes from
 * {@link HoldoutPort}; this adds the end date, after which nobody is assigned.
 *
 * <p>{@code HOLDOUT_ENDS_AT} is either a date ({@code 2027-03-05}), meaning the start of that day
 * in Asia/Kolkata, the same calendar as the host limits, or an ISO-8601 instant used as given.
 */
@Component
public class HoldoutExperiment {
  public static final String NAME = "party_invite_holdout";

  public enum Arm {
    PARTY,
    HOLDOUT
  }

  private final HoldoutPort holdout;
  private final Clock clock;
  private final Instant endsAt;

  public HoldoutExperiment(
      HoldoutPort holdout, Clock clock, @Value("${party.holdout.ends-at}") String endsAt) {
    this.holdout = holdout;
    this.clock = clock;
    this.endsAt = parseEndsAt(endsAt);
  }

  static Instant parseEndsAt(String value) {
    String v = value.strip();
    try {
      return Instant.parse(v);
    } catch (DateTimeParseException notAnInstant) {
      try {
        return LocalDate.parse(v).atStartOfDay(PartyRules.HOST_LIMIT_ZONE).toInstant();
      } catch (DateTimeParseException e) {
        throw new IllegalArgumentException(
            "party.holdout.ends-at must be a date (YYYY-MM-DD) or an ISO-8601 instant: " + value, e);
      }
    }
  }

  /** True while the experiment still assigns users: now is before the end date. */
  public boolean running() {
    return clock.instant().isBefore(endsAt);
  }

  public Arm arm(String userId) {
    return holdout.inHoldout(userId) ? Arm.HOLDOUT : Arm.PARTY;
  }

  Instant endsAt() {
    return endsAt;
  }
}
