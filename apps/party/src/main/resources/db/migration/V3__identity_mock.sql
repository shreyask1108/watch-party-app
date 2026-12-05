-- specs/technical/003-party-service.md §8a. Owned by the mock identity adapter,
-- standing in for the identity service's own database. Nothing in the party
-- schema references it; it is the only place email lives.

CREATE SCHEMA identity_mock;

CREATE TABLE identity_mock.users (
  user_id       TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,   -- normalized: trimmed, lower-case
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('USER', 'ADMIN')),
  region        TEXT NOT NULL,
  age           SMALLINT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
