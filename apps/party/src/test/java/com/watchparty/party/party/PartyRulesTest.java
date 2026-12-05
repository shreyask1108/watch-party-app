package com.watchparty.party.party;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.Role;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.Title;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

/** Spec 003 §12 unit rows: capacity bounds, host limits; plus §3 step 5 content rules. */
class PartyRulesTest {
  @ParameterizedTest
  @CsvSource({"1,false", "2,true", "20,true", "100,true", "101,false", "0,false", "-5,false"})
  void capacityBounds(int capacity, boolean valid) {
    assertThat(PartyRules.capacityValid(capacity)).isEqualTo(valid);
  }

  @ParameterizedTest(name = "active={0} today={1} → allowed={2}")
  @CsvSource({"0,0,true", "2,9,true", "3,3,false", "2,10,false", "0,10,false", "3,0,false"})
  void hostLimits(int active, int today, boolean allowed) {
    // 4th concurrent (3 already active) and 11th daily (10 already today) → HOST_LIMIT
    assertThat(PartyRules.hostWithinLimits(active, today)).isEqualTo(allowed);
  }

  @Test
  void todayIsAnIndianCalendarDay() {
    // 2026-12-05T20:00Z is 01:30 on 12-06 in India: today started 2026-12-05T18:30Z.
    assertThat(PartyRules.startOfToday(Instant.parse("2026-12-05T20:00:00Z")))
        .isEqualTo(Instant.parse("2026-12-05T18:30:00Z"));
  }

  private static final Identity ADULT_IN = new Identity("u", "U", Role.USER, "IN", 30);
  private static final Identity TEEN_IN = new Identity("u", "U", Role.USER, "IN", 15);

  private static Title title(String type, boolean partyEnabled, int minAge, String region) {
    return new Title("t", "T", type, 1000, "https://p", "https://v", partyEnabled, minAge, List.of(region));
  }

  @Test
  void contentRulesGiveASpecificReason() {
    assertThat(PartyRules.selectable(Optional.empty(), ADULT_IN))
        .contains(ErrorCode.CONTENT_NOT_FOUND);
    assertThat(PartyRules.selectable(Optional.of(title("LIVE", true, 0, "IN")), ADULT_IN))
        .contains(ErrorCode.CONTENT_NOT_VOD);
    assertThat(PartyRules.selectable(Optional.of(title("VOD", false, 0, "IN")), ADULT_IN))
        .contains(ErrorCode.CONTENT_NOT_PARTY_ENABLED);
    assertThat(PartyRules.selectable(Optional.of(title("VOD", true, 0, "US")), ADULT_IN))
        .contains(ErrorCode.REGION_RESTRICTED);
    assertThat(PartyRules.selectable(Optional.of(title("VOD", true, 18, "IN")), TEEN_IN))
        .contains(ErrorCode.AGE_RESTRICTED);
    assertThat(PartyRules.selectable(Optional.of(title("VOD", true, 18, "IN")), ADULT_IN)).isEmpty();
  }
}
