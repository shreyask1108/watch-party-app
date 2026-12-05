// Package admin is the admin metrics API (specs/technical/004-analytics.md
// §8): ADMIN only, checked before any query; every request past the check is
// audited; aggregates only.
package admin

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/time/rate"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/auth"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/ingest"
)

// Limits (004 §8.1, §8.2).
const (
	RequestsPerMinute = 60
	CacheTTL          = 60 * time.Second
	MaxRangeDays      = 90
	DefaultRangeDays  = 7
)

// Config wires the API.
type Config struct {
	Pool     *pgxpool.Pool
	Verifier *auth.Verifier
	Log      *slog.Logger
	// Now is wall-clock time; tests replace it.
	Now func() time.Time
}

// API serves /v1/admin/metrics/*.
type API struct {
	cfg Config

	mu       sync.Mutex
	limiters map[string]*rate.Limiter
	cache    map[string]cached
}

type cached struct {
	body    []byte
	expires time.Time
}

func New(cfg Config) *API {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Log == nil {
		cfg.Log = slog.Default()
	}
	return &API{cfg: cfg, limiters: map[string]*rate.Limiter{}, cache: map[string]cached{}}
}

// endpoint computes one response from validated parameters.
type endpoint func(ctx context.Context, r Range, q url.Values) (any, error)

// Register adds the admin routes to mux. Anything else under /v1/admin/ gets
// the same access check before its 404.
func (a *API) Register(mux *http.ServeMux) {
	for name, fn := range map[string]endpoint{
		"overview":   a.overview,
		"timeseries": a.timeseries,
		"funnel":     a.funnel,
		"conversion": a.conversion,
		"feedback":   a.feedback,
	} {
		mux.Handle("GET /v1/admin/metrics/"+name, a.wrap("/v1/admin/metrics/"+name, fn))
	}
	mux.Handle("/v1/admin/", a.wrap("", nil))
}

// apiError is a refusal with 003 §11's shape.
type apiError struct {
	status  int
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *apiError) Error() string { return e.Code + ": " + e.Message }

func invalid(msg string) error { return &apiError{http.StatusBadRequest, "VALIDATION_FAILED", msg} }

// wrap runs the 004 §8.1 sequence: authenticate, require ADMIN before any
// query, audit, rate-limit, validate, then serve (from cache if fresh).
func (a *API) wrap(path string, fn endpoint) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		user, valid := a.cfg.Verifier.Verify(strings.TrimSpace(token))
		if !ok || !valid {
			writeError(w, &apiError{http.StatusUnauthorized, "UNAUTHORIZED", "Sign in to continue."})
			return
		}
		if user.Role != "ADMIN" {
			writeError(w, &apiError{http.StatusForbidden, "FORBIDDEN", "Admins only."})
			return
		}
		if fn == nil {
			writeError(w, &apiError{http.StatusNotFound, "NOT_FOUND", "No such metric."})
			return
		}
		q := r.URL.Query()
		if err := a.audit(r.Context(), user.Id, path, q); err != nil {
			a.cfg.Log.Error("audit write failed", "err", err)
			writeError(w, &apiError{http.StatusServiceUnavailable, "UNAVAILABLE", "Try again shortly."})
			return
		}
		if !a.limiter(user.Id).Allow() {
			writeError(w, &apiError{http.StatusTooManyRequests, "RATE_LIMITED", "Too many requests. Try again in a minute."})
			return
		}
		rng, err := parseRange(q, a.cfg.Now())
		if err != nil {
			writeError(w, err)
			return
		}
		key := path + "?" + canonical(q, rng)
		if body, ok := a.cached(key); ok {
			writeJSON(w, body)
			return
		}
		res, err := fn(r.Context(), rng, q)
		if err != nil {
			writeError(w, err)
			return
		}
		body, err := json.Marshal(res)
		if err != nil {
			writeError(w, err)
			return
		}
		a.store(key, body)
		writeJSON(w, body)
	})
}

func (a *API) audit(ctx context.Context, adminId, path string, q url.Values) error {
	params := map[string]string{}
	for k := range q {
		params[k] = q.Get(k)
	}
	if path == "" {
		path = "unknown"
	}
	_, err := a.cfg.Pool.Exec(ctx, `INSERT INTO analytics.admin_audit (admin_id, endpoint, params) VALUES ($1, $2, $3)`,
		adminId, path, params)
	return err
}

// limiter is per admin, per node: 60 a minute.
func (a *API) limiter(adminId string) *rate.Limiter {
	a.mu.Lock()
	defer a.mu.Unlock()
	l, ok := a.limiters[adminId]
	if !ok {
		l = rate.NewLimiter(rate.Every(time.Minute/RequestsPerMinute), RequestsPerMinute)
		a.limiters[adminId] = l
	}
	return l
}

func (a *API) cached(key string) ([]byte, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	c, ok := a.cache[key]
	if !ok || a.cfg.Now().After(c.expires) {
		return nil, false
	}
	return c.body, true
}

func (a *API) store(key string, body []byte) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.cfg.Now()
	for k, c := range a.cache {
		if now.After(c.expires) {
			delete(a.cache, k)
		}
	}
	a.cache[key] = cached{body: body, expires: now.Add(CacheTTL)}
}

// canonical is the cache key's parameter set: sorted, with the resolved range.
func canonical(q url.Values, r Range) string {
	c := url.Values{}
	for k, v := range q {
		c[k] = v
	}
	c.Set("from", r.FromDate())
	c.Set("to", r.ToDate())
	return c.Encode()
}

// Range is an inclusive span of Asia/Kolkata days: [Start, End).
type Range struct {
	Start, End time.Time
}

func (r Range) FromDate() string { return r.Start.In(ingest.IST).Format(time.DateOnly) }
func (r Range) ToDate() string {
	return r.End.Add(-time.Hour).In(ingest.IST).Format(time.DateOnly)
}

// parseRange applies 004 §8.2: default the last 7 days; malformed → 400;
// more than 90 days (or from after to) → 422.
func parseRange(q url.Values, now time.Time) (Range, error) {
	today := now.In(ingest.IST)
	to := time.Date(today.Year(), today.Month(), today.Day(), 0, 0, 0, 0, ingest.IST)
	from := to.AddDate(0, 0, -(DefaultRangeDays - 1))
	parse := func(name string, into *time.Time) error {
		v := q.Get(name)
		if v == "" {
			return nil
		}
		t, err := time.ParseInLocation(time.DateOnly, v, ingest.IST)
		if err != nil {
			return invalid(name + " must be a date, YYYY-MM-DD.")
		}
		*into = t
		return nil
	}
	if err := parse("from", &from); err != nil {
		return Range{}, err
	}
	if err := parse("to", &to); err != nil {
		return Range{}, err
	}
	if q.Get("from") != "" && q.Get("to") == "" {
		to = from.AddDate(0, 0, DefaultRangeDays-1)
	}
	if q.Get("to") != "" && q.Get("from") == "" {
		from = to.AddDate(0, 0, -(DefaultRangeDays - 1))
	}
	end := to.AddDate(0, 0, 1)
	if !from.Before(end) || end.Sub(from) > MaxRangeDays*24*time.Hour+time.Hour {
		return Range{}, &apiError{http.StatusUnprocessableEntity, "INVALID_RANGE", "Choose a range of 1 to 90 days."}
	}
	return Range{Start: from, End: end}, nil
}

func writeJSON(w http.ResponseWriter, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(body)
}

func writeError(w http.ResponseWriter, err error) {
	var e *apiError
	if !errors.As(err, &e) {
		slog.Error("admin query failed", "err", err)
		e = &apiError{http.StatusInternalServerError, "INTERNAL", "Something went wrong."}
	}
	body, _ := json.Marshal(e)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(e.status)
	_, _ = w.Write(body)
}
