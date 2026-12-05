-- specs/technical/003-party-service.md §8, including peak_participants (§9a).
-- No PII columns: user_id is pseudonymous; names, email, region, and age stay
-- with the identity service.

CREATE TABLE parties (
  id                BIGINT PRIMARY KEY,               -- Snowflake
  host_user_id      TEXT        NOT NULL,
  title             TEXT,
  content_id        TEXT,
  capacity          SMALLINT    NOT NULL CHECK (capacity BETWEEN 2 AND 100),
  status            TEXT        NOT NULL,
  invite_token      TEXT        NOT NULL UNIQUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at          TIMESTAMPTZ,
  end_reason        TEXT,
  peak_participants SMALLINT
);
CREATE INDEX parties_host_active ON parties (host_user_id) WHERE ended_at IS NULL;
CREATE INDEX parties_host_created ON parties (host_user_id, created_at);

CREATE TABLE participants (
  party_id        BIGINT      NOT NULL REFERENCES parties(id),
  user_id         TEXT        NOT NULL,
  joined_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  left_at         TIMESTAMPTZ,
  watched_ms      BIGINT      NOT NULL DEFAULT 0,
  was_subscriber  BOOLEAN     NOT NULL,
  PRIMARY KEY (party_id, user_id)
);

CREATE TABLE feedback (
  party_id        BIGINT      NOT NULL REFERENCES parties(id),
  user_id         TEXT        NOT NULL,
  rating          SMALLINT    NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment         TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (party_id, user_id)
);
