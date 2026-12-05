// Command realtime runs the realtime WebSocket service (specs/technical/002-realtime-service.md).
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/auth"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/events"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/httpapi"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/partysvc"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/server"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/snowflake"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
)

func main() {
	addr := ":" + envOr("PORT", "8081")
	opts, err := redis.ParseURL(envOr("REDIS_URL", "redis://localhost:6379"))
	if err != nil {
		slog.Error("bad REDIS_URL", "err", err)
		os.Exit(1)
	}
	// Fail fast: a Redis blip must cost a quick UNAVAILABLE, not a hung socket.
	opts.DialTimeout, opts.ReadTimeout, opts.WriteTimeout = time.Second, time.Second, time.Second
	rdb := redis.NewClient(opts)
	defer rdb.Close()

	// Shared with the party service, which issues the tokens. Dev default only.
	verifier, err := auth.NewVerifier(envOr("JWT_SECRET", "dev-only-secret-change-me-0123456789abcdef"))
	if err != nil {
		slog.Error("bad JWT_SECRET", "err", err)
		os.Exit(1)
	}

	var publisher events.Publisher = events.Nop{}
	if brokers := os.Getenv("KAFKA_BROKERS"); brokers != "" {
		k, err := events.NewKafka(strings.Split(brokers, ","), slog.Default())
		if err != nil {
			slog.Error("kafka client", "err", err)
			os.Exit(1)
		}
		defer k.Close()
		publisher = k
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// A worker id no other live node holds, so chat msgIds never collide (002 §5).
	host, _ := os.Hostname()
	lease, err := snowflake.Acquire(ctx, rdb, fmt.Sprintf("%s-%d", host, os.Getpid()), func(err error) {
		slog.Error("snowflake lease", "err", err)
	})
	if err != nil {
		slog.Error("snowflake worker lease", "err", err)
		os.Exit(1)
	}

	node := server.New(server.Config{
		Store:  store.New(rdb),
		Party:  partysvc.New(envOr("PARTY_INTERNAL_URL", "http://localhost:8080")),
		Ids:    snowflake.NewGenerator(lease.Worker),
		Events: publisher,
		Auth:   verifier,
	})
	node.Start()

	srv := &http.Server{
		Addr:              addr,
		Handler:           httpapi.NewMux(node),
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		slog.Info("listening", "addr", addr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("server failed", "err", err)
			os.Exit(1)
		}
	}()

	<-ctx.Done()
	// Graceful drain (002 §11): readyz fails, sockets get RECONNECT_HINT and
	// up to 35s to move, the rest close 1012, sweeper locks are released.
	slog.Info("draining")
	node.Drain(context.Background())
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		slog.Error("shutdown failed", "err", err)
	}
	node.Close()
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
