package com.watchparty.party.party;

import com.watchparty.party.ids.Tokens;
import com.watchparty.party.live.LiveParty;
import java.util.Optional;
import org.springframework.stereotype.Component;

/**
 * Invite token → party. Redis {@code invite:{token}} is the fast path; Postgres is authoritative.
 * A token only resolves if it is still the row's current token, so a stale Redis key left behind by
 * a failed rotation can never revive a revoked link.
 */
@Component
class Invites {
  private final LiveParty live;
  private final PartyRepository parties;

  Invites(LiveParty live, PartyRepository parties) {
    this.live = live;
    this.parties = parties;
  }

  Optional<PartyRow> resolve(String token) {
    if (!Tokens.isWellFormed(token)) {
      return Optional.empty();
    }
    Optional<PartyRow> row = live.resolveInvite(token).flatMap(parties::find);
    if (row.isEmpty()) {
      row = parties.findByInviteToken(token);
      row.ifPresent(r -> live.setInvite(token, r.id()));
    }
    return row.filter(r -> r.inviteToken().equals(token));
  }
}
