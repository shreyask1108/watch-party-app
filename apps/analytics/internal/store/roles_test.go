package store_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/testdb"
)

func connect(t *testing.T, url string) *pgx.Conn {
	t.Helper()
	c, err := pgx.Connect(context.Background(), url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close(context.Background()) })
	return c
}

func denied(t *testing.T, c *pgx.Conn, sql string) {
	t.Helper()
	if _, err := c.Exec(context.Background(), sql); err == nil || !strings.Contains(err.Error(), "permission denied") {
		t.Errorf("%s: %v, want permission denied", sql, err)
	}
}

// 004 §7, 003 §8: the party service's role, as infra/postgres/init.sql
// creates it for compose, is not a superuser and cannot read or write the
// analytics schema, but can run its own migrations.
func TestPartyRoleIsLeastPrivilege(t *testing.T) {
	db := testdb.New(t)
	ctx := context.Background()
	db.Write(t, testdb.Ev("chat_sent", testdbNow(), 1, "u", `{}`))
	party := connect(t, db.PartyURL)

	var super, createdb, createrole bool
	if err := party.QueryRow(ctx, `SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user`).
		Scan(&super, &createdb, &createrole); err != nil {
		t.Fatal(err)
	}
	if super || createdb || createrole {
		t.Fatalf("party role: super=%v createdb=%v createrole=%v", super, createdb, createrole)
	}
	for _, sql := range []string{
		`SELECT count(*) FROM analytics.events`,
		`SELECT * FROM analytics.feedback`,
		`SELECT * FROM analytics.admin_audit`,
		`INSERT INTO analytics.admin_audit (admin_id, endpoint, params) VALUES ('x', 'y', '{}')`,
		`CREATE TABLE analytics.sneaky (x int)`,
	} {
		denied(t, party, sql)
	}
	// What its Flyway migrations do (003 §8): tables in public, and V3's
	// CREATE SCHEMA identity_mock.
	for _, sql := range []string{
		`CREATE TABLE public.parties_probe (id bigint PRIMARY KEY)`,
		`CREATE SCHEMA identity_mock`,
		`CREATE TABLE identity_mock.users_probe (id text PRIMARY KEY)`,
	} {
		if _, err := party.Exec(ctx, sql); err != nil {
			t.Errorf("%s: %v", sql, err)
		}
	}
	// And the analytics role cannot read the party service's tables.
	denied(t, connect(t, db.URL), `SELECT * FROM public.parties_probe`)
}

// A database first migrated as the superuser is handed over to the party
// role when init.sql runs again; analytics stays untouched.
func TestInitHandsOverSuperuserObjects(t *testing.T) {
	db := testdb.New(t)
	ctx := context.Background()
	super := connect(t, db.SuperURL)
	for _, sql := range []string{
		`CREATE TABLE public.parties (id bigserial PRIMARY KEY, title text)`,
		`CREATE SCHEMA identity_mock`,
		`CREATE TABLE identity_mock.users (id text PRIMARY KEY)`,
	} {
		if _, err := super.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	db.Reinit(t)
	var owners []string
	rows, err := super.Query(ctx, `SELECT schemaname || '.' || tablename || '=' || tableowner FROM pg_tables
		WHERE schemaname IN ('public', 'identity_mock', 'analytics') AND tablename IN ('parties', 'users', 'events') ORDER BY 1`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var o string
		_ = rows.Scan(&o)
		owners = append(owners, o)
	}
	rows.Close()
	want := "analytics.events=analytics,identity_mock.users=party,public.parties=party"
	if strings.Join(owners, ",") != want {
		t.Fatalf("owners = %v, want %s", owners, want)
	}
	party := connect(t, db.PartyURL)
	if _, err := party.Exec(ctx, `INSERT INTO public.parties (title) VALUES ('x')`); err != nil {
		t.Fatalf("party role can't use its handed-over table: %v", err)
	}
}

func testdbNow() time.Time { return time.Now() }

// init.sql creates the analytics schema owned by the analytics role, before
// the party role may create schemas, so party can't pre-create, take over or
// drop it; and it refuses to adopt one party did create.
func TestAnalyticsSchemaCannotBeTakenByParty(t *testing.T) {
	db := testdb.New(t)
	ctx := context.Background()
	if n := db.Int(t, `SELECT count(*) FROM pg_namespace WHERE nspname = 'analytics' AND pg_get_userbyid(nspowner) = 'analytics'`); n != 1 {
		t.Fatal("analytics schema not owned by the analytics role")
	}
	party := connect(t, db.PartyURL)
	for _, sql := range []string{`CREATE SCHEMA analytics`, `DROP SCHEMA analytics CASCADE`, `ALTER SCHEMA analytics OWNER TO party`} {
		if _, err := party.Exec(ctx, sql); err == nil {
			t.Errorf("%s: party succeeded", sql)
		}
	}

	// A database where party got there first (the schema dropped and
	// re-created by party): init.sql stops instead of adopting it.
	other := testdb.New(t)
	if _, err := connect(t, other.SuperURL).Exec(ctx, `DROP SCHEMA analytics CASCADE`); err != nil {
		t.Fatal(err)
	}
	p := connect(t, other.PartyURL)
	if _, err := p.Exec(ctx, `CREATE SCHEMA analytics; CREATE TABLE analytics.events (x int)`); err != nil {
		t.Fatal(err)
	}
	err := other.TryReinit()
	if err == nil || !strings.Contains(err.Error(), "refusing to adopt it") {
		t.Fatalf("init.sql adopted a party-created analytics schema: %v", err)
	}
}
