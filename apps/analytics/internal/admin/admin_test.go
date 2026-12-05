package admin_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/admin"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/attribution"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/auth"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/httpapi"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/ingest"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

const secret = "dev-only-secret-change-me-0123456789abcdef"

var ev = testdb.Ev

func token(t *testing.T, uid, role string) string {
	t.Helper()
	s, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": uid, "role": role, "exp": time.Now().Add(time.Hour).Unix(),
	}).SignedString([]byte(secret))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

type env struct {
	t   *testing.T
	db  testdb.DB
	srv *httptest.Server
	now atomic.Int64
}

func start(t *testing.T) *env {
	t.Helper()
	e := &env{t: t, db: testdb.New(t)}
	e.now.Store(time.Now().UnixMilli())
	v, err := auth.NewVerifier(secret)
	if err != nil {
		t.Fatal(err)
	}
	api := admin.New(admin.Config{Pool: e.db.Pool, Verifier: v, Now: func() time.Time { return time.UnixMilli(e.now.Load()) }})
	e.srv = httptest.NewServer(httpapi.NewMux(api.Register))
	t.Cleanup(e.srv.Close)
	return e
}

func (e *env) get(tok, path string) (int, string) {
	e.t.Helper()
	req, _ := http.NewRequest(http.MethodGet, e.srv.URL+path, nil)
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(body)
}

func (e *env) audits() int64 { return e.db.Int(e.t, `SELECT count(*) FROM analytics.admin_audit`) }

var endpoints = []string{
	"/v1/admin/metrics/overview",
	"/v1/admin/metrics/timeseries?metric=parties",
	"/v1/admin/metrics/funnel?funnel=participant",
	"/v1/admin/metrics/conversion?window=7d",
	"/v1/admin/metrics/feedback",
}

// 004 §11 "admin only" (AC-18): USER → 403 on every endpoint, before any
// query or audit; no token → 401; ADMIN → 200.
func TestAdminOnly(t *testing.T) {
	e := start(t)
	user, host := token(t, "u_kabir", "USER"), token(t, "u_asha", "USER")
	for _, p := range append(endpoints, "/v1/admin/metrics/nope", "/v1/admin/other") {
		if code, body := e.get("", p); code != 401 || !strings.Contains(body, `"code":"UNAUTHORIZED"`) {
			t.Errorf("%s without token: %d %s", p, code, body)
		}
		if code, _ := e.get("garbage", p); code != 401 {
			t.Errorf("%s with a bad token: %d", p, code)
		}
		for _, tok := range []string{user, host} {
			if code, body := e.get(tok, p); code != 403 || !strings.Contains(body, `"code":"FORBIDDEN"`) {
				t.Errorf("%s as USER: %d %s", p, code, body)
			}
		}
	}
	if n := e.audits(); n != 0 {
		t.Fatalf("refused callers were audited: %d", n)
	}
	adminTok := token(t, "u_admin", "ADMIN")
	for _, p := range endpoints {
		if code, body := e.get(adminTok, p); code != 200 {
			t.Errorf("%s as ADMIN: %d %s", p, code, body)
		}
	}
}

// 004 §11 "audit" and "range limit".
func TestAuditAndRange(t *testing.T) {
	e := start(t)
	tok := token(t, "u_admin", "ADMIN")
	cases := []struct {
		path string
		code int
	}{
		{"/v1/admin/metrics/overview?from=2026-09-01&to=2026-11-29", 200}, // 90 days
		{"/v1/admin/metrics/overview?from=2026-09-01&to=2026-11-30", 422}, // 91 days
		{"/v1/admin/metrics/overview?from=2026-11-30&to=2026-11-01", 422},
		{"/v1/admin/metrics/overview?from=30-11-2026", 400},
		{"/v1/admin/metrics/timeseries?metric=nope", 400},
		{"/v1/admin/metrics/timeseries?metric=parties&granularity=month", 400},
		{"/v1/admin/metrics/funnel?funnel=nope", 400},
		{"/v1/admin/metrics/conversion?window=1y", 400},
		{"/v1/admin/metrics/feedback?limit=500", 400},
		{"/v1/admin/metrics/feedback?cursor=@@", 400},
	}
	for i, c := range cases {
		code, body := e.get(tok, c.path)
		if code != c.code {
			t.Errorf("%s = %d %s, want %d", c.path, code, body, c.code)
		}
		if code == 422 && !strings.Contains(body, `"code":"INVALID_RANGE"`) || code == 400 && !strings.Contains(body, `"code":"VALIDATION_FAILED"`) {
			t.Errorf("%s body %s", c.path, body)
		}
		if n := e.audits(); n != int64(i+1) {
			t.Fatalf("after %d requests, %d audit rows", i+1, n)
		}
	}
	var admin, endpoint, from string
	_ = e.db.Pool.QueryRow(context.Background(), `SELECT admin_id, endpoint, params->>'from' FROM analytics.admin_audit ORDER BY id LIMIT 1`).Scan(&admin, &endpoint, &from)
	if admin != "u_admin" || endpoint != "/v1/admin/metrics/overview" || from != "2026-09-01" {
		t.Fatalf("audit row = %s %s %s", admin, endpoint, from)
	}
}

// 60 requests a minute per admin, then 429 (still audited).
func TestRateLimit(t *testing.T) {
	e := start(t)
	a, b := token(t, "u_admin", "ADMIN"), token(t, "u_admin2", "ADMIN")
	for i := 0; i < admin.RequestsPerMinute; i++ {
		if code, body := e.get(a, "/v1/admin/metrics/overview"); code != 200 {
			t.Fatalf("request %d: %d %s", i+1, code, body)
		}
	}
	if code, body := e.get(a, "/v1/admin/metrics/overview"); code != 429 || !strings.Contains(body, `"code":"RATE_LIMITED"`) {
		t.Fatalf("61st: %d %s", code, body)
	}
	if code, _ := e.get(b, "/v1/admin/metrics/overview"); code != 200 {
		t.Fatal("another admin was limited")
	}
	if n := e.audits(); n != admin.RequestsPerMinute+2 {
		t.Fatalf("audit rows = %d", n)
	}
}

// Responses are cached 60s per parameter set.
func TestCache(t *testing.T) {
	e := start(t)
	tok := token(t, "u_admin", "ADMIN")
	_, first := e.get(tok, "/v1/admin/metrics/overview")
	e.db.Write(t, ev("party_created", time.Now().Add(-time.Hour), 1, "u_asha", `{}`))
	if _, again := e.get(tok, "/v1/admin/metrics/overview"); again != first {
		t.Fatalf("not cached: %s vs %s", again, first)
	}
	e.now.Add((admin.CacheTTL + time.Second).Milliseconds())
	if _, later := e.get(tok, "/v1/admin/metrics/overview"); !strings.Contains(later, `"parties":1`) {
		t.Fatalf("stale after TTL: %s", later)
	}
}

func exposures(n int, arm string, at time.Time, prefix string) []ingest.Event {
	var out []ingest.Event
	for i := 0; i < n; i++ {
		out = append(out, ev("experiment_exposure", at, 1, fmt.Sprintf("%s%d", prefix, i), `{"arm":"`+arm+`"}`))
	}
	return out
}

// 004 §11 "small sample": a holdout of 40 → insufficientSample.
func TestSmallSample(t *testing.T) {
	e := start(t)
	at := time.Now().Add(-48 * time.Hour)
	e.db.Write(t, append(exposures(200, "PARTY", at, "p"), exposures(40, "HOLDOUT", at, "h")...)...)
	var c admin.Conversion
	_, body := e.get(token(t, "u_admin", "ADMIN"), "/v1/admin/metrics/conversion")
	_ = json.Unmarshal([]byte(body), &c)
	if !c.InsufficientSample || c.Exposed.Users != 200 || c.Holdout.Users != 40 || c.LiftPct != nil {
		t.Fatalf("conversion = %s", body)
	}
}

// Lift over control, intention to treat: the exposed arm's denominator is
// every PARTY exposure; converted needs a party touch in the window.
func TestConversionLift(t *testing.T) {
	e := start(t)
	at := time.Now().Add(-6 * 24 * time.Hour)
	events := append(exposures(100, "PARTY", at, "p"), exposures(100, "HOLDOUT", at, "h")...)
	for i := 0; i < 10; i++ { // 10 PARTY users join then subscribe
		uid := fmt.Sprintf("p%d", i)
		events = append(events,
			ev("participant_joined", at.Add(time.Minute), 5, uid, `{"isSubscriber":false}`),
			ev("subscription_started", at.Add(48*time.Hour), 0, uid, `{}`))
	}
	events = append(events, ev("subscription_started", at.Add(48*time.Hour), 0, "p50", `{}`)) // exposed, never joined
	for i := 0; i < 5; i++ {
		events = append(events, ev("subscription_started", at.Add(24*time.Hour), 0, fmt.Sprintf("h%d", i), `{}`))
	}
	e.db.Write(t, events...)
	if err := attribution.Run(context.Background(), e.db.Pool, time.Time{}); err != nil {
		t.Fatal(err)
	}
	var c admin.Conversion
	_, body := e.get(token(t, "u_admin", "ADMIN"), "/v1/admin/metrics/conversion?window=7d")
	_ = json.Unmarshal([]byte(body), &c)
	if c.Exposed != (admin.Arm{Users: 100, Converted: 10, Rate: 0.1}) || c.Holdout != (admin.Arm{Users: 100, Converted: 5, Rate: 0.05}) ||
		c.LiftPct == nil || *c.LiftPct < 99.99 || *c.LiftPct > 100.01 || c.InsufficientSample {
		t.Fatalf("conversion = %s", body)
	}
}

// identity patterns no admin response may contain (AC-19).
var identity = regexp.MustCompile(`(?i)"(user_?id|email|display_?name|author\w*|name|text)"|u_[a-z]+|@`)

// 004 §11 "no identities" (AC-19): every endpoint, every variant, scanned.
func TestNoIdentitiesInAnyResponse(t *testing.T) {
	e := start(t)
	b := time.Now().Add(-3 * 24 * time.Hour)
	e.db.Write(t,
		ev("party_created", b, 1, "u_asha", `{"contentId":"bbb"}`),
		ev("experiment_exposure", b, 1, "u_kabir", `{"arm":"PARTY"}`),
		ev("experiment_exposure", b, 1, "u_meera", `{"arm":"HOLDOUT"}`),
		ev("invite_opened", b, 1, "", `{}`),
		ev("participant_joined", b, 1, "u_asha", `{"isSubscriber":true}`),
		ev("participant_joined", b, 1, "u_kabir", `{"isSubscriber":false}`),
		ev("chat_sent", b, 1, "u_kabir", `{}`),
		ev("party_ended", b.Add(time.Hour), 1, "", `{"reason":"HOST_ENDED","peakParticipants":2}`),
		ev("watch_time", b.Add(time.Hour), 1, "u_kabir", `{"watchedMs":60000,"contentDurationMs":120000}`),
		ev("feedback_submitted", b.Add(time.Hour), 1, "u_kabir", `{"rating":3,"comment":"fun but laggy"}`),
		ev("create_party_blocked", b, 0, "u_kabir", `{}`),
		ev("cta_clicked", b, 0, "u_kabir", `{"surface":"CREATE_BLOCKED"}`),
		ev("subscription_started", b.Add(2*time.Hour), 0, "u_kabir", `{}`),
	)
	_ = attribution.Run(context.Background(), e.db.Pool, time.Time{})
	var key string
	_ = e.db.Pool.QueryRow(context.Background(), `SELECT author_key FROM analytics.feedback`).Scan(&key)
	tok := token(t, "u_admin", "ADMIN")
	paths := []string{"/v1/admin/metrics/overview", "/v1/admin/metrics/feedback", "/v1/admin/metrics/feedback?rating=3&limit=1"}
	for _, m := range []string{"parties", "participants", "completion_rate", "rating_mean", "non_subscriber_watch_pct"} {
		for _, g := range []string{"day", "week"} {
			paths = append(paths, "/v1/admin/metrics/timeseries?metric="+m+"&granularity="+g)
		}
	}
	for _, f := range []string{"participant", "blocked_creator"} {
		paths = append(paths, "/v1/admin/metrics/funnel?funnel="+f)
	}
	for _, w := range []string{"24h", "7d", "30d"} {
		paths = append(paths, "/v1/admin/metrics/conversion?window="+w)
	}
	for _, p := range paths {
		code, body := e.get(tok, p)
		if code != 200 {
			t.Fatalf("%s: %d %s", p, code, body)
		}
		if m := identity.FindString(body); m != "" || strings.Contains(body, key) {
			t.Errorf("%s leaks %q: %s", p, m, body)
		}
	}
	// The feedback comment itself is served, detached.
	if _, body := e.get(tok, "/v1/admin/metrics/feedback"); !strings.Contains(body, "fun but laggy") || !strings.Contains(body, `"partyId":"1"`) {
		t.Fatalf("feedback = %s", body)
	}
}

// Plan 009 "done when", at the API: a non-subscriber joins and subscribes →
// attributed conversion, funnel counts, lift against the holdout.
func TestOverviewFunnelAndTimeseries(t *testing.T) {
	e := start(t)
	b := time.Now().Add(-2 * 24 * time.Hour)
	e.db.Write(t,
		ev("party_created", b, 1, "u_asha", `{"contentId":"bbb"}`),
		ev("content_selected", b, 1, "u_asha", `{"contentId":"bbb"}`),
		ev("invite_opened", b, 1, "", `{}`),
		ev("experiment_exposure", b, 1, "u_kabir", `{"arm":"PARTY"}`),
		ev("participant_joined", b, 1, "u_asha", `{"isSubscriber":true}`),
		ev("participant_joined", b, 1, "u_kabir", `{"isSubscriber":false}`),
		ev("chat_sent", b, 1, "u_kabir", `{}`),
		ev("reactions", b, 1, "", `{"counts":{"heart":3}}`),
		ev("content_ended", b.Add(30*time.Minute), 1, "", `{}`),
		ev("party_ended", b.Add(40*time.Minute), 1, "", `{"reason":"HOST_ENDED","peakParticipants":2}`),
		ev("watch_time", b.Add(40*time.Minute), 1, "u_asha", `{"watchedMs":120000,"contentDurationMs":240000}`),
		ev("watch_time", b.Add(40*time.Minute), 1, "u_kabir", `{"watchedMs":120000,"contentDurationMs":240000}`),
		ev("feedback_submitted", b.Add(41*time.Minute), 1, "u_kabir", `{"rating":4}`),
		ev("subscription_started", b.Add(time.Hour), 0, "u_kabir", `{}`),
	)
	_ = attribution.Run(context.Background(), e.db.Pool, time.Time{})
	tok := token(t, "u_admin", "ADMIN")

	var o admin.Overview
	_, body := e.get(tok, "/v1/admin/metrics/overview")
	_ = json.Unmarshal([]byte(body), &o)
	if o.Parties != 1 || o.Participants != 2 || o.UniqueJoiners != 2 || *o.ParticipantsPerParty.P50 != 2 ||
		*o.WatchPct.All != 0.5 || *o.CompletionRate != 1 || o.EndReasons["HOST_ENDED"] != 1 ||
		*o.Rating.Mean != 4 || o.Rating.Distribution["4"] != 1 || *o.InteractionsPerParticipantMinute != 1 {
		t.Fatalf("overview = %s", body)
	}
	var f admin.Funnel
	_, body = e.get(tok, "/v1/admin/metrics/funnel?funnel=participant")
	_ = json.Unmarshal([]byte(body), &f)
	if len(f.Stages) != 3 || f.Stages[0].Users != 1 || f.Stages[1].Users != 2 || f.Stages[2].Users != 1 || *f.Stages[2].FromPrevious != 0.5 {
		t.Fatalf("funnel = %s", body)
	}
	var c admin.Conversion
	_, body = e.get(tok, "/v1/admin/metrics/conversion?window=24h")
	_ = json.Unmarshal([]byte(body), &c)
	if c.Exposed.Converted != 1 {
		t.Fatalf("conversion = %s", body)
	}
	var ts admin.Timeseries
	_, body = e.get(tok, "/v1/admin/metrics/timeseries?metric=parties")
	_ = json.Unmarshal([]byte(body), &ts)
	var total float64
	for _, p := range ts.Points {
		total += *p.Value
	}
	if len(ts.Points) != admin.DefaultRangeDays || total != 1 {
		t.Fatalf("timeseries = %s", body)
	}
}

func TestFeedbackPaging(t *testing.T) {
	e := start(t)
	b := time.Now().Add(-24 * time.Hour)
	var events []ingest.Event
	for i := 0; i < 5; i++ {
		events = append(events, ev("feedback_submitted", b.Add(time.Duration(i)*time.Minute), int64(i+1), "u_x", fmt.Sprintf(`{"rating":%d}`, i%5+1)))
	}
	e.db.Write(t, events...)
	tok := token(t, "u_admin", "ADMIN")
	var seen []string
	path := "/v1/admin/metrics/feedback?limit=2"
	for pages := 0; ; pages++ {
		var page admin.FeedbackPage
		_, body := e.get(tok, path)
		if err := json.Unmarshal([]byte(body), &page); err != nil || pages > 3 {
			t.Fatalf("page %d: %s", pages, body)
		}
		for _, it := range page.Items {
			seen = append(seen, it.PartyId)
		}
		if page.NextCursor == nil {
			break
		}
		path = "/v1/admin/metrics/feedback?limit=2&cursor=" + *page.NextCursor
	}
	if strings.Join(seen, ",") != "5,4,3,2,1" {
		t.Fatalf("order = %v", seen)
	}
	var page admin.FeedbackPage
	_, body := e.get(tok, "/v1/admin/metrics/feedback?rating=3")
	_ = json.Unmarshal([]byte(body), &page)
	if len(page.Items) != 1 || page.Items[0].Rating != 3 {
		t.Fatalf("rating filter = %s", body)
	}
}
