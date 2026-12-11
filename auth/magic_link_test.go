package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/session"
)

func TestMagicLinkCallbackSignsIn(t *testing.T) {
	sessions := session.MustNew("magic-link-test-secret", session.Options{})
	authn := New(sessions, Options{LoginPath: "/login"})

	var delivered MagicLinkDelivery
	magic := authn.MagicLinks(MagicLinkOptions{
		BaseURL:     "https://app.example",
		SuccessPath: "/welcome",
		Sender: MagicLinkSenderFunc(func(ctx context.Context, delivery MagicLinkDelivery) error {
			delivered = delivery
			return nil
		}),
	})

	requestHandler := sessions.Middleware(magic.RequestHandler())
	callbackHandler := sessions.Middleware(authn.Middleware(magic.CallbackHandler()))
	protected := sessions.Middleware(authn.Middleware(authn.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := Current(r)
		if !ok || user.Email != "ada@example.com" {
			t.Fatalf("expected signed-in magic-link user, got %#v ok=%v", user, ok)
		}
		w.WriteHeader(http.StatusOK)
	}))))

	body := bytes.NewBufferString(`{"email":"ada@example.com","next":"/admin"}`)
	req := httptest.NewRequest(http.MethodPost, "/auth/magic-link/request", body)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	res := httptest.NewRecorder()
	requestHandler.ServeHTTP(res, req)
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", res.Code)
	}
	if delivered.Token == "" || delivered.URL == "" {
		t.Fatalf("expected delivery payload, got %#v", delivered)
	}

	callbackReq := httptest.NewRequest(http.MethodGet, "/auth/magic-link?token="+delivered.Token, nil)
	callbackRes := httptest.NewRecorder()
	callbackHandler.ServeHTTP(callbackRes, callbackReq)
	if callbackRes.Code != http.StatusSeeOther {
		t.Fatalf("expected 303, got %d", callbackRes.Code)
	}
	if location := callbackRes.Header().Get("Location"); location != "/admin" {
		t.Fatalf("expected redirect to /admin, got %q", location)
	}

	var sessionCookie *http.Cookie
	for _, cookie := range callbackRes.Result().Cookies() {
		if cookie.Name != "" {
			sessionCookie = cookie
			break
		}
	}
	if sessionCookie == nil {
		t.Fatal("expected auth session cookie after callback")
	}

	protectedReq := httptest.NewRequest(http.MethodGet, "/settings", nil)
	protectedReq.AddCookie(sessionCookie)
	protectedRes := httptest.NewRecorder()
	protected.ServeHTTP(protectedRes, protectedReq)
	if protectedRes.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", protectedRes.Code)
	}
}

func TestMagicLinkSanitizesRedirectTarget(t *testing.T) {
	sessions := session.MustNew("magic-link-sanitize-secret", session.Options{})
	authn := New(sessions, Options{})
	magic := authn.MagicLinks(MagicLinkOptions{
		BaseURL:     "https://app.example",
		SuccessPath: "/safe",
	})

	var delivery MagicLinkDelivery
	issue := sessions.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var err error
		delivery, err = magic.Issue(r, "ada@example.com", "https://evil.example")
		if err != nil {
			t.Fatal(err)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	req := httptest.NewRequest(http.MethodPost, "/issue", nil)
	res := httptest.NewRecorder()
	issue.ServeHTTP(res, req)
	if res.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d", res.Code)
	}
	if delivery.Next != "" {
		t.Fatalf("expected unsafe next to be dropped, got %q", delivery.Next)
	}

	callback := sessions.Middleware(magic.CallbackHandler())
	callbackReq := httptest.NewRequest(http.MethodGet, "/auth/magic-link?token="+delivery.Token, nil)
	callbackRes := httptest.NewRecorder()
	callback.ServeHTTP(callbackRes, callbackReq)
	if callbackRes.Header().Get("Location") != "/safe" {
		t.Fatalf("expected fallback redirect, got %q", callbackRes.Header().Get("Location"))
	}
}

func TestMagicLinkRejectsExpiredToken(t *testing.T) {
	now := time.Date(2026, 3, 26, 14, 0, 0, 0, time.UTC)
	sessions := session.MustNew("magic-link-expired-secret", session.Options{})
	authn := New(sessions, Options{})
	magic := authn.MagicLinks(MagicLinkOptions{
		BaseURL: "https://app.example",
		TTL:     time.Minute,
		Now:     func() time.Time { return now },
		Store:   NewMemoryMagicLinkStore(),
	})

	var token string
	issue := sessions.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		delivery, err := magic.Issue(r, "ada@example.com", "/")
		if err != nil {
			t.Fatal(err)
		}
		token = delivery.Token
		w.WriteHeader(http.StatusNoContent)
	}))
	issue.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/issue", nil))

	magic.now = func() time.Time { return now.Add(2 * time.Minute) }
	consume := sessions.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _, err := magic.Consume(r, token)
		if err != ErrMagicLinkExpired {
			t.Fatalf("expected ErrMagicLinkExpired, got %v", err)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	res := httptest.NewRecorder()
	consume.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/consume", nil))
	if res.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d", res.Code)
	}
}

func TestMagicLinkRequestHandlerRejectsInvalidJSON(t *testing.T) {
	sessions := session.MustNew("magic-link-json-secret", session.Options{})
	authn := New(sessions, Options{})
	magic := authn.MagicLinks(MagicLinkOptions{})

	req := httptest.NewRequest(http.MethodPost, "/auth/magic-link/request", strings.NewReader("{"))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	res := httptest.NewRecorder()
	sessions.Middleware(magic.RequestHandler()).ServeHTTP(res, req)
	if res.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d", res.Code)
	}
	var payload map[string]any
	if err := json.Unmarshal(res.Body.Bytes(), &payload); err != nil {
		t.Fatalf("expected json error payload: %v", err)
	}
	if payload["error"] == nil {
		t.Fatalf("expected error payload, got %#v", payload)
	}
}

func TestMagicLinkRequestWithoutSenderFailsClosed(t *testing.T) {
	for _, contentType := range []string{"application/json", "application/x-www-form-urlencoded"} {
		t.Run(contentType, func(t *testing.T) {
			sessions := session.MustNew("magic-link-no-sender-secret", session.Options{})
			authn := New(sessions, Options{})
			store := NewMemoryMagicLinkStore()
			magic := authn.MagicLinks(MagicLinkOptions{BaseURL: "https://app.example", Store: store})
			body := `{"email":"ada@app.example"}`
			if contentType != "application/json" {
				body = "email=ada%40app.example"
			}
			req := httptest.NewRequest(http.MethodPost, "/request", strings.NewReader(body))
			req.Header.Set("Content-Type", contentType)
			res := httptest.NewRecorder()
			sessions.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				magic.RequestHandler().ServeHTTP(w, r)
				if flashes := session.Current(r).Flashes(magic.flashKey); len(flashes) != 0 {
					t.Fatalf("failed request stored delivery flash: %+v", flashes)
				}
			})).ServeHTTP(res, req)
			if res.Code != http.StatusInternalServerError {
				t.Fatalf("request status = %d, want 500", res.Code)
			}
			if strings.Contains(res.Body.String(), "url") || strings.Contains(res.Body.String(), "token") || strings.Contains(res.Body.String(), "https://") {
				t.Fatalf("request exposed delivery details: %s", res.Body.String())
			}
			if len(store.tokens) != 0 {
				t.Fatal("unconfigured sender issued a usable token")
			}
			delivery, err := magic.Send(httptest.NewRequest(http.MethodPost, "/send", nil), "ada@app.example", "")
			if !errors.Is(err, ErrMagicLinkSenderRequired) || delivery.URL != "" || delivery.Token != "" {
				t.Fatalf("Send = %+v, %v; want no delivery and ErrMagicLinkSenderRequired", delivery, err)
			}
		})
	}
}

func TestMagicLinkRequestNeverExposesDelivery(t *testing.T) {
	for _, contentType := range []string{"application/json", "application/x-www-form-urlencoded"} {
		for _, fail := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/fail=%v", contentType, fail), func(t *testing.T) {
				sessions := session.MustNew("magic-link-delivery-secret", session.Options{})
				authn := New(sessions, Options{})
				var delivered MagicLinkDelivery
				magic := authn.MagicLinks(MagicLinkOptions{
					BaseURL: "https://app.example",
					Sender: MagicLinkSenderFunc(func(_ context.Context, delivery MagicLinkDelivery) error {
						delivered = delivery
						if fail {
							return fmt.Errorf("delivery failed: %s (token %s)", delivery.URL, delivery.Token)
						}
						return nil
					}),
				})
				body := `{"email":"ada@app.example"}`
				if contentType != "application/json" {
					body = "email=ada%40app.example"
				}
				req := httptest.NewRequest(http.MethodPost, "/request", strings.NewReader(body))
				req.Header.Set("Content-Type", contentType)
				res := httptest.NewRecorder()
				var flashJSON []byte
				sessions.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					magic.RequestHandler().ServeHTTP(w, r)
					flashJSON = mustJSONBytes(t, session.Current(r).Flashes(magic.flashKey))
				})).ServeHTTP(res, req)
				if delivered.URL == "" || delivered.Token == "" {
					t.Fatal("sender did not receive delivery")
				}
				if fail && res.Code < 400 {
					t.Fatalf("delivery failure returned %d", res.Code)
				}
				if !fail && res.Code != http.StatusOK && res.Code != http.StatusSeeOther {
					t.Fatalf("delivery returned %d", res.Code)
				}
				for _, output := range []string{res.Body.String(), string(flashJSON), res.Header().Get("Location")} {
					if strings.Contains(output, delivered.URL) || strings.Contains(output, delivered.Token) || strings.Contains(output, `"url"`) || strings.Contains(output, `"token"`) {
						t.Fatalf("HTTP response or flash exposed delivery: %s", output)
					}
				}
			})
		}
	}
}

func TestMagicLinkNilSenderFuncFailsBeforeIssuingToken(t *testing.T) {
	store := NewMemoryMagicLinkStore()
	magic := NewMagicLinks(nil, MagicLinkOptions{BaseURL: "https://app.example", Store: store, Sender: MagicLinkSenderFunc(nil)})
	delivery, err := magic.Send(httptest.NewRequest(http.MethodPost, "/send", nil), "ada@app.example", "")
	if !errors.Is(err, ErrMagicLinkSenderRequired) || delivery.URL != "" || len(store.tokens) != 0 {
		t.Fatalf("nil sender function issued a token: delivery = %+v, err = %v, tokens = %d", delivery, err, len(store.tokens))
	}
}

func TestMagicLinkRequestRejectsOversizedJSONBody(t *testing.T) {
	sessions := session.MustNew("magic-link-body-limit-secret", session.Options{})
	authn := New(sessions, Options{})
	sent := false
	magic := authn.MagicLinks(MagicLinkOptions{
		BaseURL: "https://app.example",
		Sender: MagicLinkSenderFunc(func(_ context.Context, _ MagicLinkDelivery) error {
			sent = true
			return nil
		}),
	})
	body := `{"email":"` + strings.Repeat("a", 20000) + `@example.com"}`
	req := httptest.NewRequest(http.MethodPost, "/auth/magic-link/request", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.TransferEncoding = []string{"chunked"}
	res := httptest.NewRecorder()
	sessions.Middleware(magic.RequestHandler()).ServeHTTP(res, req)
	if res.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized magic link request status = %d, want 413", res.Code)
	}
	if sent {
		t.Fatal("sender called for oversized request")
	}
}
