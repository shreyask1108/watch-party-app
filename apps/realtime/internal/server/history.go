package server

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// MaxHistoryPage is "load more"'s page size cap (002 §5).
const MaxHistoryPage = 50

var digits = regexp.MustCompile(`^[0-9]{1,20}$`)

// ServeChatHistory is GET /v1/parties/{id}/chat?before=&limit= (002 §5):
// members only, oldest first. Errors use the party service's shape (003 §11).
func (n *Node) ServeChatHistory(w http.ResponseWriter, r *http.Request) {
	header := r.Header.Get("Authorization")
	token, ok := strings.CutPrefix(header, "Bearer ")
	if !ok || n.cfg.Auth == nil {
		apiError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Please sign in again.")
		return
	}
	user, ok := n.cfg.Auth.Verify(token)
	if !ok {
		apiError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Please sign in again.")
		return
	}
	pid := r.PathValue("id")
	before := r.URL.Query().Get("before")
	limit := MaxHistoryPage
	if raw := r.URL.Query().Get("limit"); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 || v > MaxHistoryPage {
			apiError(w, http.StatusBadRequest, "VALIDATION_FAILED", "The request is invalid.")
			return
		}
		limit = v
	}
	if !digits.MatchString(pid) || (before != "" && !digits.MatchString(before)) {
		apiError(w, http.StatusBadRequest, "VALIDATION_FAILED", "The request is invalid.")
		return
	}
	member, err := n.store.IsMember(r.Context(), pid, user.Id)
	if err != nil {
		apiError(w, http.StatusServiceUnavailable, "UNAVAILABLE", "Please try again.")
		return
	}
	if !member {
		apiError(w, http.StatusForbidden, "NOT_PARTICIPANT", "You're not in this party.")
		return
	}
	msgs, err := n.store.ChatBefore(r.Context(), pid, before, limit)
	if err != nil {
		apiError(w, http.StatusServiceUnavailable, "UNAVAILABLE", "Please try again.")
		return
	}
	writeJSON(w, http.StatusOK, struct {
		Messages []protocol.ChatMessage `json:"messages"`
	}{msgs})
}

func apiError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]string{"code": code, "message": message})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
