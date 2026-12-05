// Command analytics runs the analytics event consumer, the attribution and
// partition jobs, and the admin metrics API (specs/technical/004-analytics.md).
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/admin"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/attribution"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/auth"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/httpapi"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/ingest"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/store"
)

// Job intervals (004 §7.2).
const (
	attributionEvery = 5 * time.Minute
	partitionsEvery  = 24 * time.Hour
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// The analytics role, which owns the analytics schema (004 §7).
	pool, err := store.Open(ctx, envOr("DATABASE_URL", "postgres://analytics:analytics@localhost:5432/watchparty"))
	if err != nil {
		log.Error("database", "err", err)
		os.Exit(1)
	}
	defer pool.Close()
	verifier, err := auth.NewVerifier(envOr("JWT_SECRET", "dev-only-secret-change-me-0123456789abcdef"))
	if err != nil {
		log.Error("jwt", "err", err)
		os.Exit(1)
	}
	authorKey := envOr("FEEDBACK_AUTHOR_KEY", "dev-only-feedback-author-key-change-me")
	reg := prometheus.NewRegistry()
	reg.MustRegister(collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))
	writer := ingest.NewWriter(pool, ingest.NewApplier(authorKey), nil, ingest.NewMetrics(reg), log)

	if len(os.Args) > 1 && os.Args[1] == "rebuild" {
		// Replay the raw log into fresh derived tables (004 §7.1).
		if err := ingest.Rebuild(ctx, pool, ingest.NewApplier(authorKey)); err == nil {
			err = attribution.Run(ctx, pool, time.Time{})
		}
		if err != nil {
			log.Error("rebuild", "err", err)
			os.Exit(1)
		}
		log.Info("rebuilt derived tables")
		return
	}

	var wg sync.WaitGroup
	every := func(name string, d time.Duration, f func(context.Context) error) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				if err := f(ctx); err != nil && ctx.Err() == nil {
					log.Warn(name+" failed", "err", err)
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(d):
				}
			}
		}()
	}
	partitions := func(ctx context.Context) error {
		dropped, err := store.ManagePartitions(ctx, pool, time.Now())
		if len(dropped) > 0 {
			writer.Forget()
			log.Info("dropped partitions", "partitions", dropped)
		}
		return err
	}
	if err := partitions(ctx); err != nil {
		log.Error("partitions", "err", err)
		os.Exit(1)
	}
	every("partition manager", partitionsEvery, partitions)
	every("attribution", attributionEvery, func(ctx context.Context) error {
		return attribution.Run(ctx, pool, time.Now().Add(-attribution.Lookback))
	})

	if brokers := os.Getenv("KAFKA_BROKERS"); brokers != "" {
		consumer, err := ingest.NewConsumer(strings.Split(brokers, ","), writer, log)
		if err != nil {
			log.Error("kafka", "err", err)
			os.Exit(1)
		}
		defer consumer.Close()
		wg.Add(1)
		go func() { defer wg.Done(); consumer.Run(ctx) }()
	} else {
		log.Warn("KAFKA_BROKERS not set: not consuming events")
	}

	api := admin.New(admin.Config{Pool: pool, Verifier: verifier, Log: log})
	addr := ":" + envOr("PORT", "8082")
	srv := &http.Server{
		Addr: addr,
		Handler: httpapi.NewMux(api.Register, func(mux *http.ServeMux) {
			mux.Handle("GET /metrics", promhttp.HandlerFor(reg, promhttp.HandlerOpts{}))
		}),
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		log.Info("listening", "addr", addr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("server failed", "err", err)
			os.Exit(1)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Error("shutdown failed", "err", err)
	}
	wg.Wait()
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
