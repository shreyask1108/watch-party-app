package com.watchparty.party.party;

import com.watchparty.party.live.LiveParty;
import com.watchparty.party.ports.CatalogPort;
import com.watchparty.party.ports.Title;
import org.springframework.stereotype.Component;

/**
 * Rebuilds missing Redis state from the Postgres row (003-party-service.md §5.1), status
 * LOBBY|READY and seq 0. Guarded by {@code SET rehydrate:{pid} NX PX 5000} so a burst of joins
 * rebuilds once; the write itself only happens if state is still absent, so it can never clobber
 * live state.
 */
@Component
class Rehydrator {
  static final int WAIT_ATTEMPTS = 20;
  static final long WAIT_STEP_MS = 50;

  private final LiveParty live;
  private final CatalogPort catalog;

  Rehydrator(LiveParty live, CatalogPort catalog) {
    this.live = live;
    this.catalog = catalog;
  }

  void ensureState(PartyRow row) {
    if (live.stateExists(row.id())) {
      return;
    }
    if (!live.acquireRehydrateGuard(row.id())) {
      // Another request is rebuilding. Wait for it, then fall through and write if it failed.
      for (int i = 0; i < WAIT_ATTEMPTS && !live.stateExists(row.id()); i++) {
        sleep();
      }
    }
    long durationMs =
        row.contentId() == null ? 0 : catalog.get(row.contentId()).map(Title::durationMs).orElse(0L);
    live.seedState(
        new LiveParty.Seed(row.id(), row.hostUserId(), row.capacity(), row.contentId(), durationMs));
    live.setInvite(row.inviteToken(), row.id());
  }

  private static void sleep() {
    try {
      Thread.sleep(WAIT_STEP_MS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
  }
}
