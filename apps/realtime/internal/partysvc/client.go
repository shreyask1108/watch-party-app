// Package partysvc calls the party service's internal endpoints
// (specs/technical/003-party-service.md §2 "Internal", §6, §6a).
package partysvc

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"time"

	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// Client is safe for concurrent use.
type Client struct {
	base string
	http *http.Client
}

func New(baseURL string) *Client {
	return &Client{base: baseURL, http: &http.Client{Timeout: 5 * time.Second}}
}

// Validation is the validate response: Content on success, else a §11 reason code.
type Validation struct {
	Ok      bool              `json:"ok"`
	Content *protocol.Content `json:"content"`
	Reason  string            `json:"reason"`
}

// ValidateContent re-checks entitlement and party_enabled at selection time (003 §6).
func (c *Client) ValidateContent(ctx context.Context, partyId, contentId, hostUserId string) (Validation, error) {
	var v Validation
	err := c.post(ctx, "/internal/content/validate", map[string]string{
		"partyId": partyId, "contentId": contentId, "hostUserId": hostUserId,
	}, http.StatusOK, &v)
	if err == nil && v.Ok && v.Content == nil {
		err = fmt.Errorf("validate: ok without content")
	}
	return v, err
}

// Watched is one participant's watch time.
type Watched struct {
	UserId    string `json:"userId"`
	WatchedMs int64  `json:"watchedMs"`
}

// Finalize records the party's outcome durably (003 §6a). Idempotent on the server.
func (c *Client) Finalize(ctx context.Context, partyId string, reason protocol.EndReason, peak int64, watched []Watched) error {
	if watched == nil {
		watched = []Watched{}
	}
	return c.post(ctx, "/internal/parties/"+partyId+"/finalize", map[string]any{
		"reason": reason, "peakParticipants": peak, "participants": watched,
	}, http.StatusNoContent, nil)
}

// Removed records a host kick durably (003 §6b). Idempotent on the server.
func (c *Client) Removed(ctx context.Context, partyId, userId string) error {
	return c.post(ctx, "/internal/parties/"+partyId+"/participants/"+url.PathEscape(userId)+"/removed",
		nil, http.StatusNoContent, nil)
}

func (c *Client) post(ctx context.Context, path string, body any, want int, out any) error {
	payload := []byte("{}")
	if body != nil {
		var err error
		if payload, err = json.Marshal(body); err != nil {
			return err
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+path, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != want {
		return fmt.Errorf("POST %s: status %d", path, res.StatusCode)
	}
	if out == nil {
		return nil
	}
	return json.NewDecoder(res.Body).Decode(out)
}
