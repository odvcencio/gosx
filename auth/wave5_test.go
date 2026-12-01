package auth

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"m31labs.dev/gosx/session"
)

func TestMagicLinksSendFailureDeletesOrphanTokenAndStoreCapsMemory(t *testing.T) {
	store := NewMemoryMagicLinkStore()
	now := time.Unix(1_700_000_000, 0)
	store.now = func() time.Time { return now }

	for i := 0; i < defaultMagicLinkStoreCapacity+25; i++ {
		if err := store.Save(MagicLinkToken{
			Token:     "tok-" + strconv.Itoa(i),
			ExpiresAt: now.Add(time.Duration(i+1) * time.Second),
		}); err != nil {
			t.Fatalf("Save %d: %v", i, err)
		}
	}
	if len(store.tokens) > defaultMagicLinkStoreCapacity {
		t.Fatalf("store grew to %d > cap %d", len(store.tokens), defaultMagicLinkStoreCapacity)
	}

	sessions := session.MustNew("auth-wave5-test-secret", session.Options{})
	authn := New(sessions, Options{LoginPath: "/login"})
	links := NewMagicLinks(authn, MagicLinkOptions{
		BaseURL: "https://app.example.com",
		Store:   store,
		Now:     func() time.Time { return now },
		Sender: MagicLinkSenderFunc(func(context.Context, MagicLinkDelivery) error {
			return errors.New("smtp unavailable")
		}),
	})
	req := httptest.NewRequest(http.MethodPost, "/login", nil)
	if _, err := links.Send(req, "ada@example.com", "/"); err == nil {
		t.Fatal("expected Send error")
	}
	for _, tok := range store.tokens {
		if tok.Email == "ada@example.com" {
			t.Fatalf("failed Send left orphan token in store: %+v", tok)
		}
	}
}

func TestOAuthDefaultClientHasTimeout(t *testing.T) {
	sessions := session.MustNew("auth-wave5-oauth-secret", session.Options{})
	authn := New(sessions, Options{LoginPath: "/login"})
	oauth := NewOAuth(authn, OAuthOptions{})
	if oauth.httpClient == nil || oauth.httpClient == http.DefaultClient || oauth.httpClient.Timeout <= 0 {
		t.Fatalf("expected dedicated HTTP client with positive timeout, got %+v", oauth.httpClient)
	}
}
