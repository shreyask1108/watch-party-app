package auth

import (
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const secret = "dev-only-secret-change-me-0123456789abcdef"

func sign(t *testing.T, method jwt.SigningMethod, key any, c jwt.MapClaims) string {
	t.Helper()
	s, err := jwt.NewWithClaims(method, c).SignedString(key)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestVerify(t *testing.T) {
	v, err := NewVerifier(secret)
	if err != nil {
		t.Fatal(err)
	}
	exp := time.Now().Add(time.Hour).Unix()
	good := sign(t, jwt.SigningMethodHS256, []byte(secret), jwt.MapClaims{"sub": "u_asha", "role": "USER", "exp": exp})
	if u, ok := v.Verify(good); !ok || u.Id != "u_asha" || u.Role != "USER" {
		t.Fatalf("good token: %+v %v", u, ok)
	}
	for name, tok := range map[string]string{
		"wrong key": sign(t, jwt.SigningMethodHS256, []byte("another-secret-of-at-least-32-bytes!!"), jwt.MapClaims{"sub": "u", "role": "USER", "exp": exp}),
		"expired":   sign(t, jwt.SigningMethodHS256, []byte(secret), jwt.MapClaims{"sub": "u", "role": "USER", "exp": time.Now().Add(-time.Hour).Unix()}),
		"no exp":    sign(t, jwt.SigningMethodHS256, []byte(secret), jwt.MapClaims{"sub": "u", "role": "USER"}),
		"no role":   sign(t, jwt.SigningMethodHS256, []byte(secret), jwt.MapClaims{"sub": "u", "exp": exp}),
		"HS512":     sign(t, jwt.SigningMethodHS512, []byte(secret), jwt.MapClaims{"sub": "u", "role": "USER", "exp": exp}),
		"none alg":  sign(t, jwt.SigningMethodNone, jwt.UnsafeAllowNoneSignatureType, jwt.MapClaims{"sub": "u", "role": "USER", "exp": exp}),
		"garbage":   "not.a.jwt",
	} {
		if _, ok := v.Verify(tok); ok {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, err := NewVerifier("short"); err == nil {
		t.Error("short secret accepted")
	}
}
