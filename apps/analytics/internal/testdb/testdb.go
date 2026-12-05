// Package testdb gives tests a fresh database per test, bootstrapped by
// running infra/postgres/init.sql with psql, exactly as compose does (the
// party and analytics roles; 003 §8, 004 §7), migrated, and connected as the
// analytics role. Test-only.
package testdb

import (
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	tcexec "github.com/testcontainers/testcontainers-go/exec"
	tcpostgres "github.com/testcontainers/testcontainers-go/modules/postgres"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/store"
)

var (
	superURL  string
	container *tcpostgres.PostgresContainer
	next      atomic.Int64
)

// InitSQL is the stack's database bootstrap.
func InitSQL() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "infra", "postgres", "init.sql")
}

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
		container = c
		err = c.CopyFileToContainer(ctx, InitSQL(), "/init.sql", 0o644)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "postgres:", err)
		os.Exit(1)
	}
	code := m.Run()
	_ = c.Terminate(ctx)
	os.Exit(code)
}

// initDatabase runs init.sql in one database, as compose's db-init does.
func initDatabase(ctx context.Context, name string) error {
	code, out, err := container.Exec(ctx, []string{"psql", "-U", "watchparty", "-d", name,
		"-v", "ON_ERROR_STOP=1", "-v", "party_password=party", "-v", "analytics_password=analytics",
		"-f", "/init.sql"}, tcexec.Multiplexed())
	if err != nil {
		return err
	}
	if code != 0 {
		msg, _ := io.ReadAll(out)
		return fmt.Errorf("init.sql exited %d: %s", code, msg)
	}
	return nil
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

// Reinit runs init.sql again in db's database (it is idempotent).
func (db DB) Reinit(t *testing.T) {
	t.Helper()
	if err := db.TryReinit(); err != nil {
		t.Fatal(err)
	}
}

// TryReinit runs init.sql again and returns its failure, if any.
func (db DB) TryReinit() error { return initDatabase(context.Background(), db.Name) }

// DB is one test's database.
type DB struct {
	Pool *pgxpool.Pool
	Name string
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
	db := DB{Name: name, SuperURL: withDB(superURL, name, "", "")}
	db.URL = withDB(superURL, name, "analytics", "analytics")
	db.PartyURL = withDB(superURL, name, "party", "party")
	if err := initDatabase(ctx, name); err != nil {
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
