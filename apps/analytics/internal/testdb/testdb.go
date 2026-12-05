// Package testdb gives tests a fresh database per test, bootstrapped as infra
// does (an analytics role that owns the analytics schema; 004 §7), migrated,
// and connected as that role. Test-only.
package testdb

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	tcpostgres "github.com/testcontainers/testcontainers-go/modules/postgres"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/store"
)

var (
	superURL string
	next     atomic.Int64
)

// Main starts Postgres for a package's tests: call it from TestMain.
func Main(m *testing.M) {
	ctx := context.Background()
	c, err := tcpostgres.Run(ctx, "postgres:16-alpine",
		tcpostgres.WithDatabase("watchparty"), tcpostgres.WithUsername("watchparty"), tcpostgres.WithPassword("watchparty"),
		tcpostgres.BasicWaitStrategies(),
	)
	if err == nil {
		superURL, err = c.ConnectionString(ctx, "sslmode=disable")
	}
	if err == nil {
		err = exec(ctx, superURL, Bootstrap...)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "postgres:", err)
		os.Exit(1)
	}
	code := m.Run()
	_ = c.Terminate(ctx)
	os.Exit(code)
}

// Bootstrap is cluster-wide setup, as infra/postgres/analytics-init.sql: the
// analytics role, and a party-service role with no grants on the schema.
var Bootstrap = []string{
	`CREATE ROLE analytics LOGIN PASSWORD 'analytics'`,
	`CREATE ROLE party LOGIN PASSWORD 'party'`,
}

// PerDatabase is run as the superuser in each database (also infra's).
var PerDatabase = []string{
	`CREATE SCHEMA IF NOT EXISTS analytics AUTHORIZATION analytics`,
	`REVOKE ALL ON SCHEMA analytics FROM PUBLIC`,
}

func exec(ctx context.Context, dsn string, stmts ...string) error {
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)
	for _, s := range stmts {
		if _, err := conn.Exec(ctx, s); err != nil {
			return fmt.Errorf("%s: %w", s, err)
		}
	}
	return nil
}

// DB is one test's database.
type DB struct {
	Pool *pgxpool.Pool
	// URL connects as the analytics role; SuperURL and PartyURL as the others.
	URL, SuperURL, PartyURL string
}

// New creates, bootstraps and migrates a fresh database.
func New(t *testing.T) DB {
	t.Helper()
	ctx := context.Background()
	name := fmt.Sprintf("t%d_%d", time.Now().UnixNano()%1_000_000, next.Add(1))
	if err := exec(ctx, superURL, `CREATE DATABASE `+name); err != nil {
		t.Fatal(err)
	}
	db := DB{SuperURL: withDB(superURL, name, "", "")}
	db.URL = withDB(superURL, name, "analytics", "analytics")
	db.PartyURL = withDB(superURL, name, "party", "party")
	if err := exec(ctx, db.SuperURL, PerDatabase...); err != nil {
		t.Fatal(err)
	}
	pool, err := store.Open(ctx, db.URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	db.Pool = pool
	return db
}

func withDB(dsn, name, user, pass string) string {
	u, _ := url.Parse(dsn)
	u.Path = "/" + name
	if user != "" {
		u.User = url.UserPassword(user, pass)
	}
	return u.String()
}
