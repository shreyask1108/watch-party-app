package com.watchparty.party.party;

import com.watchparty.party.live.LiveParty;
import com.watchparty.party.ports.CatalogPort;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

/** {@code GET /v1/me/parties} (§9a): the host's open parties and recently ended ones. */
@Service
public class MyPartiesService {
  private static final Logger log = LoggerFactory.getLogger(MyPartiesService.class);
  static final Duration RECENT_WINDOW = Duration.ofDays(7);
  static final int RECENT_LIMIT = 10;

  private final PartyRepository parties;
  private final LiveParty live;
  private final CatalogPort catalog;
  private final PublicUrls urls;
  private final Clock clock;

  public MyPartiesService(
      PartyRepository parties, LiveParty live, CatalogPort catalog, PublicUrls urls, Clock clock) {
    this.parties = parties;
    this.live = live;
    this.catalog = catalog;
    this.urls = urls;
    this.clock = clock;
  }

  public record ContentSummary(String id, String title, String posterUrl) {}

  /** {@code participantCount} is null when Redis can't be read. */
  public record Open(
      String partyId,
      String title,
      String status,
      ContentSummary content,
      Long participantCount,
      int capacity,
      String inviteUrl,
      Instant createdAt) {}

  public record Recent(
      String partyId, String title, Instant endedAt, String endReason, Integer peakParticipants) {}

  /** {@code createdToday} uses the HOST_LIMIT calendar day, so Home can show both caps (§9a). */
  public record MyParties(List<Open> open, int createdToday, List<Recent> recent) {}

  public MyParties list(String hostUserId) {
    List<Open> open = parties.openForHost(hostUserId).stream().map(this::open).toList();
    List<Recent> recent =
        parties
            .recentlyEndedForHost(hostUserId, clock.instant().minus(RECENT_WINDOW), RECENT_LIMIT)
            .stream()
            .map(
                r ->
                    new Recent(
                        Long.toString(r.id()),
                        r.title(),
                        r.endedAt(),
                        r.endReason(),
                        r.peakParticipants()))
            .toList();
    int createdToday =
        parties.countCreatedSince(hostUserId, PartyRules.startOfToday(clock.instant()));
    return new MyParties(open, createdToday, recent);
  }

  private Open open(PartyRow row) {
    Optional<Map<String, String>> state = Optional.empty();
    Long count = null;
    try {
      state = live.state(row.id());
      count = live.memberCount(row.id());
    } catch (RuntimeException e) {
      // Degrade, don't fail: the list is still useful without live counts.
      log.warn("live state unavailable for party {}: {}", row.id(), e.toString());
    }
    LiveView view = LiveView.fromState(row, state);
    ContentSummary content =
        view.contentId() == null
            ? null
            : catalog
                .get(view.contentId())
                .map(t -> new ContentSummary(t.id(), t.title(), t.posterUrl()))
                .orElse(null);
    return new Open(
        Long.toString(row.id()),
        row.title(),
        view.status(),
        content,
        count,
        row.capacity(),
        urls.invite(row.inviteToken()),
        row.createdAt());
  }
}
