package com.watchparty.party.party;

import com.watchparty.party.live.LiveParty;
import com.watchparty.party.ports.CatalogPort;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

/**
 * {@code GET /v1/me/parties} (§9a): the host's open parties and recently ended ones, and every
 * party the caller took part in that still awaits their rating.
 */
@Service
public class MyPartiesService {
  private static final Logger log = LoggerFactory.getLogger(MyPartiesService.class);
  static final Duration RECENT_WINDOW = Duration.ofDays(7);
  static final int RECENT_LIMIT = 10;
  /**
   * How long a response waits for finalize to record a party that has already ended live (§9a).
   * Realtime announces the end first and finalizes right after (002 §9), typically within
   * milliseconds, so this bounds a rare wait rather than adding one.
   */
  static final Duration FINALIZE_WAIT = Duration.ofMillis(500);
  private static final long FINALIZE_POLL_MS = 20;

  private final PartyRepository parties;
  private final ParticipantRepository participants;
  private final LiveParty live;
  private final CatalogPort catalog;
  private final PublicUrls urls;
  private final Clock clock;

  public MyPartiesService(
      PartyRepository parties,
      ParticipantRepository participants,
      LiveParty live,
      CatalogPort catalog,
      PublicUrls urls,
      Clock clock) {
    this.parties = parties;
    this.participants = participants;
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

  /** {@code feedbackOpen}: within §7's hour after the end; {@code rated}: the caller rated it. */
  public record Recent(
      String partyId,
      String title,
      Instant endedAt,
      String endReason,
      Integer peakParticipants,
      boolean feedbackOpen,
      boolean rated) {}

  /** A party the caller took part in, ended within the hour and not yet rated by them. */
  public record FeedbackDue(
      String partyId,
      String title,
      ContentSummary content,
      Instant endedAt,
      Instant feedbackClosesAt) {}

  /** {@code createdToday} uses the HOST_LIMIT calendar day, so Home can show both caps (§9a). */
  public record MyParties(
      List<Open> open, int createdToday, List<Recent> recent, List<FeedbackDue> feedbackDue) {}

  public MyParties list(String userId) {
    // A party that has ended live is never open, even before finalize records it (§9a). If one
    // is found, give finalize a moment so the same response lists it under recent instead.
    List<Open> listed = parties.openForHost(userId).stream().map(this::open).toList();
    List<Open> open = listed.stream().filter(o -> !LiveView.ENDED.equals(o.status())).toList();
    if (open.size() < listed.size()) {
      awaitRecorded(
          listed.stream()
              .filter(o -> LiveView.ENDED.equals(o.status()))
              .map(o -> Long.parseLong(o.partyId()))
              .toList());
    }
    Instant now = clock.instant();
    List<PartyRow> ended =
        parties.recentlyEndedForHost(userId, now.minus(RECENT_WINDOW), RECENT_LIMIT);
    Set<Long> rated = participants.ratedBy(userId, ended.stream().map(PartyRow::id).toList());
    List<Recent> recent =
        ended.stream()
            .map(
                r ->
                    new Recent(
                        Long.toString(r.id()),
                        r.title(),
                        r.endedAt(),
                        r.endReason(),
                        r.peakParticipants(),
                        !now.isAfter(feedbackClosesAt(r)),
                        rated.contains(r.id())))
            .toList();
    // Same window as FeedbackService: open while now <= endedAt + 1h.
    List<FeedbackDue> feedbackDue =
        parties.endedUnratedForParticipant(userId, now.minus(FeedbackService.AFTER_END)).stream()
            .map(
                r ->
                    new FeedbackDue(
                        Long.toString(r.id()),
                        r.title(),
                        content(r.contentId()),
                        r.endedAt(),
                        feedbackClosesAt(r)))
            .toList();
    int createdToday = parties.countCreatedSince(userId, PartyRules.startOfToday(now));
    return new MyParties(open, createdToday, recent, feedbackDue);
  }

  /** Polls until Postgres records every party in {@code ids} as ended, or FINALIZE_WAIT passes. */
  private void awaitRecorded(List<Long> ids) {
    long deadline = System.nanoTime() + FINALIZE_WAIT.toNanos();
    while (parties.countStillOpen(ids) > 0) {
      if (System.nanoTime() >= deadline) {
        log.info("finalize not recorded within {} for parties {}", FINALIZE_WAIT, ids);
        return;
      }
      try {
        Thread.sleep(FINALIZE_POLL_MS);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        return;
      }
    }
  }

  private static Instant feedbackClosesAt(PartyRow row) {
    return row.endedAt().plus(FeedbackService.AFTER_END);
  }

  private ContentSummary content(String contentId) {
    return contentId == null
        ? null
        : catalog
            .get(contentId)
            .map(t -> new ContentSummary(t.id(), t.title(), t.posterUrl()))
            .orElse(null);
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
    ContentSummary content = content(view.contentId());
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
