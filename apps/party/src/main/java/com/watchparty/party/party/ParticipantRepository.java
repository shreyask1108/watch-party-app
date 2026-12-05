package com.watchparty.party.party;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class ParticipantRepository {
  private final JdbcClient db;

  public ParticipantRepository(JdbcClient db) {
    this.db = db;
  }

  /** Inserts the row, or clears {@code left_at} on a rejoin (§5 step 6). True if newly inserted. */
  public boolean upsertJoin(long partyId, String userId, boolean wasSubscriber) {
    return db.sql(
            "INSERT INTO participants (party_id, user_id, was_subscriber) VALUES (?, ?, ?)"
                + " ON CONFLICT (party_id, user_id) DO UPDATE SET left_at = NULL"
                + " RETURNING (xmax = 0)")
        .params(partyId, userId, wasSubscriber)
        .query(Boolean.class)
        .single();
  }

  public boolean exists(long partyId, String userId) {
    return db.sql("SELECT EXISTS (SELECT 1 FROM participants WHERE party_id = ? AND user_id = ?)")
        .params(partyId, userId)
        .query(Boolean.class)
        .single();
  }

  /** An open seat in a party that has not ended and is showing {@code contentId} (§9d). */
  public boolean hasOpenSeatWatching(String userId, String contentId) {
    return db.sql(
            "SELECT EXISTS (SELECT 1 FROM participants p JOIN parties x ON x.id = p.party_id"
                + " WHERE p.user_id = ? AND p.left_at IS NULL"
                + " AND x.ended_at IS NULL AND x.content_id = ?)")
        .params(userId, contentId)
        .query(Boolean.class)
        .single();
  }

  /** True if this call set {@code left_at}. */
  public boolean markLeft(long partyId, String userId) {
    return db.sql(
            "UPDATE participants SET left_at = now()"
                + " WHERE party_id = ? AND user_id = ? AND left_at IS NULL")
        .params(partyId, userId)
        .update()
        == 1;
  }

  public void setWatched(long partyId, String userId, long watchedMs) {
    db.sql("UPDATE participants SET watched_ms = ? WHERE party_id = ? AND user_id = ?")
        .params(watchedMs, partyId, userId)
        .update();
  }

  public void markAllLeft(long partyId) {
    db.sql("UPDATE participants SET left_at = now() WHERE party_id = ? AND left_at IS NULL")
        .param(partyId)
        .update();
  }

  /** §7: retries are idempotent; the latest submission wins. */
  public void upsertFeedback(long partyId, String userId, int rating, String comment) {
    db.sql(
            "INSERT INTO feedback (party_id, user_id, rating, comment) VALUES (?, ?, ?, ?)"
                + " ON CONFLICT (party_id, user_id) DO UPDATE"
                + " SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, created_at = now()")
        .params(partyId, userId, rating, comment)
        .update();
  }
}
