package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"

	"m31labs.dev/gosx/session"
)

func TestOAuthCallbackSignsIn(t *testing.T) {
	var exchangedVerifier string
	var exchangedCode string
	providerServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			if err := r.ParseForm(); err != nil {
				t.Fatal(err)
			}
			exchangedVerifier = r.Form.Get("code_verifier")
			exchangedCode = r.Form.Get("code")
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{"access_token":"token_123","token_type":"Bearer"}`))
		case "/userinfo":
			if got := r.Header.Get("Authorization"); got != "Bearer token_123" {
				t.Fatalf("unexpected auth header %q", got)
			}
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{"sub":"user-123","email_verified":true,"email":"ada@example.com","name":"Ada"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer providerServer.Close()

	sessions := session.MustNew("oauth-test-secret", session.Options{})
	authn := New(sessions, Options{LoginPath: "/login"})
	oauth := authn.OAuth(OAuthOptions{
		HTTPClient: providerServer.Client(),
		Providers: []OAuthProvider{
			{
				Name:         "demo",
				ClientID:     "client-id",
				ClientSecret: "client-secret",
				AuthorizeURL: providerServer.URL + "/authorize",
				TokenURL:     providerServer.URL + "/token",
				RedirectURL:  "http://localhost/auth/oauth/demo/callback",
				UserInfoURL:  providerServer.URL + "/userinfo",
				Scopes:       []string{"openid", "email", "profile"},
			},
		},
	})

	beginHandler := sessions.Middleware(oauth.BeginHandler("demo"))
	callbackHandler := sessions.Middleware(authn.Middleware(oauth.CallbackHandler("demo")))
	protected := sessions.Middleware(authn.Middleware(authn.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := Current(r)
		if !ok || user.Email != "ada@example.com" {
			t.Fatalf("expected oauth user in session, got %#v ok=%v", user, ok)
		}
		w.WriteHeader(http.StatusOK)
	}))))

	beginReq := httptest.NewRequest(http.MethodGet, "/auth/oauth/demo?next=/admin", nil)
	beginRes := httptest.NewRecorder()
	beginHandler.ServeHTTP(beginRes, beginReq)
	if beginRes.Code != http.StatusTemporaryRedirect {
		t.Fatalf("expected 307, got %d", beginRes.Code)
	}
	location := beginRes.Header().Get("Location")
	if !strings.HasPrefix(location, providerServer.URL+"/authorize?") {
		t.Fatalf("unexpected authorize location %q", location)
	}
	parsed, err := url.Parse(location)
	if err != nil {
		t.Fatal(err)
	}
	state := parsed.Query().Get("state")
	if state == "" {
		t.Fatal("expected oauth state in authorize url")
	}
	if parsed.Query().Get("code_challenge") == "" {
		t.Fatal("expected pkce challenge in authorize url")
	}
	beginCookie := firstCookie(beginRes)
	if beginCookie == nil {
		t.Fatal("expected oauth session cookie")
	}

	callbackReq := httptest.NewRequest(http.MethodGet, "/auth/oauth/demo/callback?code=oauth-code&state="+url.QueryEscape(state), nil)
	callbackReq.AddCookie(beginCookie)
	callbackRes := httptest.NewRecorder()
	callbackHandler.ServeHTTP(callbackRes, callbackReq)
	if callbackRes.Code != http.StatusSeeOther {
		t.Fatalf("expected 303, got %d: %s", callbackRes.Code, callbackRes.Body.String())
	}
	if location := callbackRes.Header().Get("Location"); location != "/admin" {
		t.Fatalf("expected redirect to /admin, got %q", location)
	}
	if exchangedCode != "oauth-code" {
		t.Fatalf("expected code exchange, got %q", exchangedCode)
	}
	if exchangedVerifier == "" {
		t.Fatal("expected code verifier during token exchange")
	}

	authCookie := firstCookie(callbackRes)
	if authCookie == nil {
		t.Fatal("expected auth cookie")
	}
	protectedReq := httptest.NewRequest(http.MethodGet, "/protected", nil)
	protectedReq.AddCookie(authCookie)
	protectedRes := httptest.NewRecorder()
	protected.ServeHTTP(protectedRes, protectedReq)
	if protectedRes.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", protectedRes.Code)
	}
}

func TestOAuthCallbackRejectsInvalidState(t *testing.T) {
	sessions := session.MustNew("oauth-state-secret", session.Options{})
	authn := New(sessions, Options{})
	oauth := authn.OAuth(OAuthOptions{
		Providers: []OAuthProvider{
			{
				Name:         "demo",
				ClientID:     "client-id",
				ClientSecret: "client-secret",
				AuthorizeURL: "https://provider.example/authorize",
				TokenURL:     "https://provider.example/token",
				RedirectURL:  "http://localhost/auth/oauth/demo/callback",
				UserInfoURL:  "https://provider.example/userinfo",
			},
		},
	})

	var target string
	begin := sessions.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var err error
		target, err = oauth.Begin(r, "demo", "/")
		if err != nil {
			t.Fatal(err)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	beginRes := httptest.NewRecorder()
	begin.ServeHTTP(beginRes, httptest.NewRequest(http.MethodGet, "/begin", nil))
	if target == "" {
		t.Fatal("expected oauth begin target")
	}
	beginCookie := firstCookie(beginRes)
	if beginCookie == nil {
		t.Fatal("expected oauth begin cookie")
	}

	req := httptest.NewRequest(http.MethodGet, "/auth/oauth/demo/callback?code=x&state=wrong", nil)
	req.AddCookie(beginCookie)
	res := httptest.NewRecorder()
	sessions.Middleware(oauth.CallbackHandler("demo")).ServeHTTP(res, req)
	if res.Code != http.StatusSeeOther {
		t.Fatalf("expected 303 failure redirect, got %d", res.Code)
	}
}

func TestOAuthMismatchedProviderDoesNotConsumePendingState(t *testing.T) {
	sessions, oauth, closeServer := newOAuthStateTestFlow(t)
	defer closeServer()

	cookie, state := beginOAuthTestFlow(t, sessions, oauth, "demo", "/after", nil)
	mismatch := callbackOAuthTestFlow(t, sessions, oauth, "other", state, cookie)
	if mismatch.Code != http.StatusSeeOther || mismatch.Header().Get("Location") == "/after" {
		t.Fatalf("mismatched provider callback unexpectedly succeeded: %d %q", mismatch.Code, mismatch.Header().Get("Location"))
	}

	valid := callbackOAuthTestFlow(t, sessions, oauth, "demo", state, cookie)
	if valid.Code != http.StatusSeeOther || valid.Header().Get("Location") != "/after" {
		t.Fatalf("valid callback after mismatch failed: %d %q", valid.Code, valid.Header().Get("Location"))
	}
}

func TestOAuthParallelLoginFlowsKeepIndependentStates(t *testing.T) {
	sessions, oauth, closeServer := newOAuthStateTestFlow(t)
	defer closeServer()

	cookie, firstState := beginOAuthTestFlow(t, sessions, oauth, "demo", "/first", nil)
	cookie, secondState := beginOAuthTestFlow(t, sessions, oauth, "demo", "/second", cookie)
	if firstState == secondState {
		t.Fatal("parallel login flows received the same state")
	}

	results := make([]*httptest.ResponseRecorder, 2)
	states := []string{firstState, secondState}
	wantTargets := []string{"/first", "/second"}
	var wg sync.WaitGroup
	for i := range states {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i] = callbackOAuthTestFlow(t, sessions, oauth, "demo", states[i], cookie)
		}(i)
	}
	wg.Wait()
	for i, result := range results {
		if result.Code != http.StatusSeeOther || result.Header().Get("Location") != wantTargets[i] {
			t.Errorf("callback %d got status %d location %q, want %q", i, result.Code, result.Header().Get("Location"), wantTargets[i])
		}
	}
}

func newOAuthStateTestFlow(t *testing.T) (*session.Manager, *OAuth, func()) {
	t.Helper()
	providerServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/token" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"test-token","token_type":"Bearer"}`))
	}))
	sessions := session.MustNew("oauth-state-map-secret", session.Options{})
	authn := New(sessions, Options{})
	providers := make([]OAuthProvider, 0, 2)
	for _, name := range []string{"demo", "other"} {
		providers = append(providers, OAuthProvider{
			Name:         name,
			ClientID:     "client-id",
			ClientSecret: "client-secret",
			AuthorizeURL: providerServer.URL + "/authorize",
			TokenURL:     providerServer.URL + "/token",
			RedirectURL:  "http://localhost/auth/oauth/" + name + "/callback",
			Resolver: OAuthUserResolverFunc(func(_ context.Context, provider OAuthProvider, _ *http.Client, _ OAuthToken) (User, error) {
				return User{ID: provider.Name, Email: provider.Name + "@example.com", EmailVerified: true}, nil
			}),
		})
	}
	oauth := authn.OAuth(OAuthOptions{HTTPClient: providerServer.Client(), Providers: providers})
	return sessions, oauth, providerServer.Close
}

func beginOAuthTestFlow(t *testing.T, sessions *session.Manager, oauth *OAuth, provider, next string, cookie *http.Cookie) (*http.Cookie, string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/auth/oauth/"+provider+"?next="+url.QueryEscape(next), nil)
	if cookie != nil {
		req.AddCookie(cookie)
	}
	res := httptest.NewRecorder()
	sessions.Middleware(oauth.BeginHandler(provider)).ServeHTTP(res, req)
	if res.Code != http.StatusTemporaryRedirect {
		t.Fatalf("begin %s returned %d: %s", provider, res.Code, res.Body.String())
	}
	parsed, err := url.Parse(res.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	state := parsed.Query().Get("state")
	if state == "" {
		t.Fatal("begin returned empty state")
	}
	return firstCookie(res), state
}

func callbackOAuthTestFlow(t *testing.T, sessions *session.Manager, oauth *OAuth, provider, state string, cookie *http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/auth/oauth/"+provider+"/callback?code=test-code&state="+url.QueryEscape(state), nil)
	if cookie != nil {
		req.AddCookie(cookie)
	}
	res := httptest.NewRecorder()
	sessions.Middleware(oauth.CallbackHandler(provider)).ServeHTTP(res, req)
	return res
}
