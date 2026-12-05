// Command realtime runs the realtime WebSocket service (specs/technical/002-realtime-service.md).
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/httpapi"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/partysvc"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/server"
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

	node := server.New(server.Config{
		Store: store.New(rdb),
		Party: partysvc.New(envOr("PARTY_INTERNAL_URL", "http://localhost:8080")),
	})
	node.Start()

	srv := &http.Server{
		Addr:              addr,
		Handler:           httpapi.NewMux(node),
		ReadHeaderTimeout: 5 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go func() {
		slog.Info("listening", "addr", addr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("server failed", "err", err)
			os.Exit(1)
		}
	}()

	// Graceful drain with RECONNECT_HINT is plan 007.
	<-ctx.Done()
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
