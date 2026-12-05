-- 004 §7.1. The analytics role owns this schema; no other service reads or
-- writes it. Every table except events and admin_audit is derived and can be
-- rebuilt by replaying events.

-- Immutable raw log. Never updated. Duplicates impossible by key. One
-- partition per month, created by the partition manager (004 §7.2).
CREATE TABLE analytics.events (
  event_id   UUID        NOT NULL,
  type       TEXT        NOT NULL,
  ts         TIMESTAMPTZ NOT NULL,
  party_id   BIGINT,
  user_id    TEXT,
  props      JSONB       NOT NULL,
  PRIMARY KEY (event_id, ts)
) PARTITION BY RANGE (ts);
CREATE INDEX ON analytics.events (type, ts);
CREATE INDEX ON analytics.events (party_id);

CREATE TABLE analytics.party_summary (
  party_id              BIGINT PRIMARY KEY,
  created_at            TIMESTAMPTZ NOT NULL,
  content_id            TEXT,
  ended_at              TIMESTAMPTZ,
  end_reason            TEXT,
  content_completed     BOOLEAN NOT NULL DEFAULT false,
  peak_participants     INT     NOT NULL DEFAULT 0,
  participants          INT     NOT NULL DEFAULT 0,
  non_subscribers       INT     NOT NULL DEFAULT 0,
  chat_count            INT     NOT NULL DEFAULT 0,
  reaction_count        INT     NOT NULL DEFAULT 0,
  participant_minutes   NUMERIC NOT NULL DEFAULT 0
);

CREATE TABLE analytics.participation (
  party_id        BIGINT  NOT NULL,
  user_id         TEXT    NOT NULL,
  joined_at       TIMESTAMPTZ NOT NULL,
  is_subscriber   BOOLEAN NOT NULL,
  watched_ms      BIGINT  NOT NULL DEFAULT 0,
  watched_pct     REAL,
  in_holdout      BOOLEAN NOT NULL,
  PRIMARY KEY (party_id, user_id)
);

CREATE TABLE analytics.exposures (
  user_id     TEXT        PRIMARY KEY,
  arm         TEXT        NOT NULL CHECK (arm IN ('PARTY','HOLDOUT')),
  exposed_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE analytics.subscriptions (
  user_id        TEXT        PRIMARY KEY,
  subscribed_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE analytics.conversions (
  user_id            TEXT        NOT NULL,
  attribution_window TEXT        NOT NULL CHECK (attribution_window IN ('24h','7d','30d')),
  subscribed_at      TIMESTAMPTZ NOT NULL,
  party_id           BIGINT,
  touch_at           TIMESTAMPTZ,
  in_holdout         BOOLEAN     NOT NULL,
  PRIMARY KEY (user_id, attribution_window)
);

CREATE TABLE analytics.funnel_daily (
  day     DATE NOT NULL,
  funnel  TEXT NOT NULL CHECK (funnel IN ('participant','blocked_creator')),
  stage   TEXT NOT NULL,
  users   INT  NOT NULL,
  PRIMARY KEY (day, funnel, stage)
);

CREATE TABLE analytics.funnel_members (
  day     DATE NOT NULL,
  funnel  TEXT NOT NULL,
  stage   TEXT NOT NULL,
  member  TEXT NOT NULL,
  PRIMARY KEY (day, funnel, stage, member)
);

-- No user_id, by design (004 §7.1): author_key is HMAC(secret, party:user).
CREATE TABLE analytics.feedback (
  party_id    BIGINT   NOT NULL,
  author_key  TEXT     NOT NULL,
  rating      SMALLINT NOT NULL,
  comment     TEXT,
  created_at  TIMESTAMPTZ NOT NULL,
  event_id    UUID     NOT NULL,
  PRIMARY KEY (party_id, author_key)
);

CREATE TABLE analytics.admin_audit (
  id          BIGSERIAL PRIMARY KEY,
  admin_id    TEXT        NOT NULL,
  endpoint    TEXT        NOT NULL,
  params      JSONB       NOT NULL,
  ts          TIMESTAMPTZ NOT NULL DEFAULT now()
);
