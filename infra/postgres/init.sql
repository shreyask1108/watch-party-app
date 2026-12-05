-- The analytics service's own database user and schema (specs/technical/
-- 004-analytics.md §7): the analytics role owns the analytics schema, and
-- nobody else gets grants on it. Run as the superuser; idempotent, so it runs
-- on every `docker compose up`. The service creates its tables itself.
--   psql -v analytics_password=... -f analytics-init.sql
SELECT 'CREATE ROLE analytics LOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'analytics')\gexec
ALTER ROLE analytics WITH LOGIN PASSWORD :'analytics_password';
CREATE SCHEMA IF NOT EXISTS analytics AUTHORIZATION analytics;
ALTER SCHEMA analytics OWNER TO analytics;
REVOKE ALL ON SCHEMA analytics FROM PUBLIC;
