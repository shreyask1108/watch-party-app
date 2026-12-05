-- Database users for the stack (specs/technical/003-party-service.md §8,
-- 004-analytics.md §7). Run once per `docker compose up` as the superuser;
-- idempotent. Neither service ever connects as the superuser.
--   psql -v party_password=... -v analytics_password=... -f init.sql
--
-- party: owns the party service's schemas (public, identity_mock) and may
-- create schemas, because its Flyway migrations do (V3 creates
-- identity_mock). No superuser, and no grants on the analytics schema.
-- analytics: owns the analytics schema, created here; nothing else.

SELECT 'CREATE ROLE party LOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'party')\gexec
ALTER ROLE party WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
  PASSWORD :'party_password';

SELECT 'CREATE ROLE analytics LOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'analytics')\gexec
ALTER ROLE analytics WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
  PASSWORD :'analytics_password';

-- party
SELECT format('GRANT CREATE ON DATABASE %I TO party', current_database())\gexec
ALTER SCHEMA public OWNER TO party;
-- A database first migrated as the superuser (before this script existed):
-- hand the party service's objects over to its own role.
DO $$
DECLARE r record;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'identity_mock') THEN
    ALTER SCHEMA identity_mock OWNER TO party;
  END IF;
  FOR r IN
    SELECT n.nspname, c.relname,
           CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW'
                          WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END AS kind
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'identity_mock')
      AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
      AND NOT c.relispartition
      AND pg_get_userbyid(c.relowner) <> 'party'
      -- sequences owned by a column move with their table
      AND NOT (c.relkind = 'S' AND EXISTS (
        SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i')))
  LOOP
    EXECUTE format('ALTER %s %I.%I OWNER TO party', r.kind, r.nspname, r.relname);
  END LOOP;
END $$;

-- analytics
CREATE SCHEMA IF NOT EXISTS analytics AUTHORIZATION analytics;
ALTER SCHEMA analytics OWNER TO analytics;
REVOKE ALL ON SCHEMA analytics FROM PUBLIC;
