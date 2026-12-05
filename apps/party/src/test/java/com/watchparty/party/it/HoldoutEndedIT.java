package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.support.Api;
import com.watchparty.party.support.IntegrationTest;
import org.junit.jupiter.api.Test;
import org.springframework.test.context.TestPropertySource;

/** Spec 003 §12 "holdout": after HOLDOUT_ENDS_AT nobody is assigned (004 §5 "End date"). */
@TestPropertySource(properties = "party.holdout.ends-at=2000-01-01")
class HoldoutEndedIT extends IntegrationTest {
  @Test
  void formerHoldoutUsersJoinWithNoExposure() {
    Api.Party p = api.create(api.login(ASHA), 5, "bbb");
    events().clear();
    assertThat(api.join(api.login(MEERA), p, "d").status()).isEqualTo(200);
    assertThat(api.join(api.login(KABIR), p, "d").status()).isEqualTo(200);
    assertThat(events().ofType("experiment_exposure")).isEmpty();
    assertThat(events().ofType("participant_joined")).hasSize(2);
  }
}
