package com.watchparty.party.party;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import org.junit.jupiter.api.Test;

/** 004-analytics.md §5 "End date": nobody is assigned from HOLDOUT_ENDS_AT on. */
class HoldoutExperimentTest {
  private static HoldoutExperiment at(String now, String endsAt, boolean held) {
    return new HoldoutExperiment(
        userId -> held, Clock.fixed(Instant.parse(now), ZoneOffset.UTC), endsAt);
  }

  @Test
  void aDateMeansTheStartOfThatDayInIndia() {
    assertThat(HoldoutExperiment.parseEndsAt("2027-03-05"))
        .isEqualTo(Instant.parse("2027-03-04T18:30:00Z"));
    assertThat(HoldoutExperiment.parseEndsAt("2027-03-05T00:00:00Z"))
        .isEqualTo(Instant.parse("2027-03-05T00:00:00Z"));
    assertThatThrownBy(() -> HoldoutExperiment.parseEndsAt("March"))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void runsUntilTheEndDateExclusive() {
    assertThat(at("2027-03-04T18:29:59Z", "2027-03-05", false).running()).isTrue();
    assertThat(at("2027-03-04T18:30:00Z", "2027-03-05", false).running()).isFalse();
    assertThat(at("2027-06-01T00:00:00Z", "2027-03-05", false).running()).isFalse();
  }

  @Test
  void armComesFromThePort() {
    assertThat(at("2026-12-05T00:00:00Z", "2027-03-05", true).arm("u")).isEqualTo(HoldoutExperiment.Arm.HOLDOUT);
    assertThat(at("2026-12-05T00:00:00Z", "2027-03-05", false).arm("u")).isEqualTo(HoldoutExperiment.Arm.PARTY);
  }
}
