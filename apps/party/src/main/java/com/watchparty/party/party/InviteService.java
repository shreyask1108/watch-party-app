package com.watchparty.party.party;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.AuthUser;
import com.watchparty.party.events.Event;
import com.watchparty.party.events.EventPublisher;
import com.watchparty.party.ids.Tokens;
import com.watchparty.party.live.InviteRateLimit;
import com.watchparty.party.live.LiveParty;
import com.watchparty.party.ports.CatalogPort;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.IdentityPort;
import java.util.Map;
import org.springframework.stereotype.Service;

/** Invite preview (§4) and rotation (§9). */
@Service
public class InviteService {
  private final Invites invites;
  private final InviteRateLimit rateLimit;
  private final LiveParty live;
  private final PartyRepository parties;
  private final IdentityPort identity;
  private final CatalogPort catalog;
  private final PublicUrls urls;
  private final EventPublisher events;

  public InviteService(
      Invites invites,
      InviteRateLimit rateLimit,
      LiveParty live,
      PartyRepository parties,
      IdentityPort identity,
      CatalogPort catalog,
      PublicUrls urls,
      EventPublisher events) {
    this.invites = invites;
    this.rateLimit = rateLimit;
    this.live = live;
    this.parties = parties;
    this.identity = identity;
    this.catalog = catalog;
    this.urls = urls;
    this.events = events;
  }

  public record PreviewContent(String title, String posterUrl) {}

  public record Preview(
      String partyId,
      String title,
      String hostDisplayName,
      PreviewContent content,
      long participantCount,
      int capacity,
      String status) {}

  /** Unauthenticated. Unknown and revoked tokens look identical: never reveal a party existed. */
  public Preview preview(String token, String clientIp) {
    if (!rateLimit.allow(clientIp)) {
      throw new ApiException(ErrorCode.RATE_LIMITED, "Too many requests. Please wait a minute.");
    }
    PartyRow row =
        invites.resolve(token)
            .orElseThrow(
                () -> new ApiException(ErrorCode.NOT_FOUND, "This invite link isn't valid."));
    LiveView view = LiveView.of(row, live);
    PreviewContent content =
        view.contentId() == null
            ? null
            : catalog
                .get(view.contentId())
                .map(t -> new PreviewContent(t.title(), t.posterUrl()))
                .orElse(null);
    String host = identity.find(row.hostUserId()).map(Identity::displayName).orElse(null);
    Preview preview =
        new Preview(
            Long.toString(row.id()),
            row.title(),
            host,
            content,
            view.isEnded() ? 0 : live.memberCount(row.id()),
            row.capacity(),
            view.status());
    // First stage of the participant funnel; the viewer is anonymous (004-analytics.md §3).
    events.publish(
        new Event(Event.PARTICIPANT, "invite_opened", row.id(), null, Map.of("inviteToken", token)));
    return preview;
  }

  public record Rotated(String inviteUrl) {}

  /** Host only. Connected participants are unaffected; the old link stops working at once. */
  public Rotated rotate(AuthUser caller, long partyId) {
    PartyRow row = parties.find(partyId).orElseThrow(PartyErrors::notFound);
    if (!row.hostUserId().equals(caller.userId())) {
      throw new ApiException(ErrorCode.NOT_HOST, "Only the host can do that.");
    }
    if (row.isEnded()) {
      throw PartyErrors.ended();
    }
    String token = Tokens.random128();
    parties.updateInviteToken(partyId, token); // authoritative: the old token is now dead
    live.deleteInvite(row.inviteToken());
    live.setInvite(token, partyId);
    return new Rotated(urls.invite(token));
  }
}
