package com.watchparty.party.party;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.AuthUser;
import com.watchparty.party.ports.CatalogPort;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.IdentityPort;
import com.watchparty.party.ports.PlaybackPort;
import com.watchparty.party.ports.Title;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

/**
 * {@code GET /v1/content/{id}/playback} (§9d): each viewer fetches their own URL, so none is ever
 * stored in shared state or broadcast.
 */
@RestController
class PlaybackController {
  private final ParticipantRepository participants;
  private final IdentityPort identity;
  private final CatalogPort catalog;
  private final PlaybackPort playback;

  PlaybackController(
      ParticipantRepository participants,
      IdentityPort identity,
      CatalogPort catalog,
      PlaybackPort playback) {
    this.participants = participants;
    this.identity = identity;
    this.catalog = catalog;
    this.playback = playback;
  }

  @GetMapping("/v1/content/{id}/playback")
  PlaybackPort.Playback playback(AuthUser caller, @PathVariable String id) {
    // Also covers an unknown id: no live party can be showing it.
    if (!participants.hasOpenSeatWatching(caller.userId(), id)) {
      throw notParticipant();
    }
    Title title = catalog.get(id).orElseThrow(PlaybackController::notParticipant);
    Identity user = identity.find(caller.userId()).orElseThrow(PartyErrors::unauthorized);
    PartyRules.viewable(title, user)
        .ifPresent(
            code -> {
              throw new ApiException(code, HttpStatus.FORBIDDEN, PartyRules.message(code));
            });
    return playback.issue(caller.userId(), title);
  }

  private static ApiException notParticipant() {
    return new ApiException(
        ErrorCode.NOT_PARTICIPANT, "Join a party showing this title to watch it.");
  }
}
