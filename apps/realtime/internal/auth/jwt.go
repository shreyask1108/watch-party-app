// Package auth verifies the party service's access tokens
// (specs/technical/003-party-service.md §1): HS256, `sub` = user id, `role`.
package auth

import (
	"errors"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// MinSecretBytes matches the party service's HS256 key requirement.
const MinSecretBytes = 32

// User is a verified caller.
type User struct {
	Id   string
	Role string
}

// Verifier checks tokens with the secret shared with the party service.
type Verifier struct {
	secret []byte
}

func NewVerifier(secret string) (*Verifier, error) {
	if len(secret) < MinSecretBytes {
		return nil, errors.New("JWT_SECRET must be at least 32 bytes for HS256")
	}
	return &Verifier{secret: []byte(secret)}, nil
}

type claims struct {
	Role string `json:"role"`
	jwt.RegisteredClaims
}

// Verify pins the algorithm and checks signature, expiry (30s leeway, as the
// party service), subject, and role. Any failure is just "not authenticated".
func (v *Verifier) Verify(token string) (User, bool) {
	var c claims
	parsed, err := jwt.ParseWithClaims(token, &c, func(*jwt.Token) (any, error) { return v.secret, nil },
		jwt.WithValidMethods([]string{"HS256"}),
		jwt.WithExpirationRequired(),
		jwt.WithLeeway(30*time.Second),
	)
	if err != nil || !parsed.Valid || c.Subject == "" || c.Role == "" {
		return User{}, false
	}
	return User{Id: c.Subject, Role: c.Role}, true
}
