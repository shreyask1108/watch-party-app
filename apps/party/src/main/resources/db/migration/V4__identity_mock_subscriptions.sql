-- specs/technical/003-party-service.md §8a, §9e. Subscriptions started through the
-- mock POST /v1/me/subscription, read by the mock EntitlementPort. Stands in for the
-- subscription service's own data; nothing in the party schema references it.

CREATE TABLE identity_mock.subscriptions (
  user_id       TEXT PRIMARY KEY,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
