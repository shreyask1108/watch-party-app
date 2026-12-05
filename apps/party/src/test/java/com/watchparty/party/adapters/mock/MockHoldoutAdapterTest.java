package com.watchparty.party.adapters.mock;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.holdout.SaltedHashHoldout;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;

/** 003 §10: seeded users take users.json's inHoldout; everyone else gets the salted hash. */
class MockHoldoutAdapterTest {
  private static final SeedData SEED = SeedData.load(Path.of("../../adapters/mock"));

  @Test
  void seededFlagsWinOverTheHash() {
    MockHoldoutAdapter nobodyByHash = new MockHoldoutAdapter(SEED, new SaltedHashHoldout("s", 0));
    MockHoldoutAdapter everyoneByHash = new MockHoldoutAdapter(SEED, new SaltedHashHoldout("s", 100));
    assertThat(nobodyByHash.inHoldout("u_meera")).isTrue();
    assertThat(nobodyByHash.inHoldout("u_dev")).isTrue();
    assertThat(everyoneByHash.inHoldout("u_kabir")).isFalse();
  }

  @Test
  void unseededUsersGetTheHash() {
    assertThat(new MockHoldoutAdapter(SEED, new SaltedHashHoldout("s", 0)).inHoldout("u_new")).isFalse();
    assertThat(new MockHoldoutAdapter(SEED, new SaltedHashHoldout("s", 100)).inHoldout("u_new")).isTrue();
  }
}
