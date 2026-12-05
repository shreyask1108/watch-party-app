package com.watchparty.party.party;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class PartyRepository {
  private static final String COLUMNS =
      "id, host_user_id, title, content_id, capacity, status, invite_token, created_at,"
          + " ended_at, end_reason, peak_participants";

  private final JdbcClient db;

  public PartyRepository(JdbcClient db) {
    this.db = db;
  }

  public void insert(PartyRow p) {
    db.sql(
            "INSERT INTO parties (id, host_user_id, title, content_id, capacity, status,"
                + " invite_token) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .params(
            p.id(), p.hostUserId(), p.title(), p.contentId(), p.capacity(), p.status(),
            p.inviteToken())
        .update();
  }

  public Optional<PartyRow> find(long id) {
    return db.sql("SELECT " + COLUMNS + " FROM parties WHERE id = ?")
        .param(id)
        .query(PartyRepository::row)
        .optional();
  }

  /** Row lock for the rest of the transaction. */
  public Optional<PartyRow> findForUpdate(long id) {
    return db.sql("SELECT " + COLUMNS + " FROM parties WHERE id = ? FOR UPDATE")
        .param(id)
        .query(PartyRepository::row)
        .optional();
  }

  public Optional<PartyRow> findByInviteToken(String token) {
    return db.sql("SELECT " + COLUMNS + " FROM parties WHERE invite_token = ?")
        .param(token)
        .query(PartyRepository::row)
        .optional();
  }

  /** Serializes host-limit checks and inserts for one host (§3 step 4) until commit. */
  public void lockHost(String hostUserId) {
    db.sql("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))").param(hostUserId).query().singleRow();
  }

  public int countActive(String hostUserId) {
    return db.sql("SELECT count(*) FROM parties WHERE host_user_id = ? AND ended_at IS NULL")
        .param(hostUserId)
        .query(Integer.class)
        .single();
  }

  public int countCreatedSince(String hostUserId, Instant since) {
    return db.sql("SELECT count(*) FROM parties WHERE host_user_id = ? AND created_at >= ?")
        .params(hostUserId, Timestamp.from(since))
        .query(Integer.class)
        .single();
  }

  public List<PartyRow> openForHost(String hostUserId) {
    return db.sql(
            "SELECT " + COLUMNS + " FROM parties WHERE host_user_id = ? AND ended_at IS NULL"
                + " ORDER BY created_at DESC, id DESC")
        .param(hostUserId)
        .query(PartyRepository::row)
        .list();
  }

  public List<PartyRow> recentlyEndedForHost(String hostUserId, Instant since, int limit) {
    return db.sql(
            "SELECT " + COLUMNS + " FROM parties WHERE host_user_id = ? AND ended_at >= ?"
                + " ORDER BY ended_at DESC, id DESC LIMIT ?")
        .params(hostUserId, Timestamp.from(since), limit)
        .query(PartyRepository::row)
        .list();
  }

  public void updateInviteToken(long id, String token) {
    db.sql("UPDATE parties SET invite_token = ? WHERE id = ?").params(token, id).update();
  }

  /** §6: record the selected title; LOBBY becomes READY. */
  public int updateContent(long id, String contentId) {
    return db.sql(
            "UPDATE parties SET content_id = ?,"
                + " status = CASE WHEN status = 'LOBBY' THEN 'READY' ELSE status END"
                + " WHERE id = ? AND ended_at IS NULL")
        .params(contentId, id)
        .update();
  }

  public void markEnded(long id, String reason, int peakParticipants) {
    db.sql(
            "UPDATE parties SET status = 'ENDED', ended_at = COALESCE(ended_at, now()),"
                + " end_reason = ?, peak_participants = ? WHERE id = ?")
        .params(reason, peakParticipants, id)
        .update();
  }

  private static PartyRow row(ResultSet rs, int n) throws SQLException {
    int peak = rs.getInt("peak_participants");
    return new PartyRow(
        rs.getLong("id"),
        rs.getString("host_user_id"),
        rs.getString("title"),
        rs.getString("content_id"),
        rs.getInt("capacity"),
        rs.getString("status"),
        rs.getString("invite_token"),
        instant(rs.getTimestamp("created_at")),
        instant(rs.getTimestamp("ended_at")),
        rs.getString("end_reason"),
        rs.wasNull() ? null : peak);
  }

  private static Instant instant(Timestamp t) {
    return t == null ? null : t.toInstant();
  }
}
