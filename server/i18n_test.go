package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

func TestI18nMiddlewareStripsLocalePrefixForRouting(t *testing.T) {
	app := New()
	app.UseI18n(I18nConfig{
		Locales:       []string{"en", "fr"},
		DefaultLocale: "en",
	})
	app.Page("GET /about", func(ctx *Context) gosx.Node {
		return gosx.Text(RequestLocale(ctx.Request) + " " + ctx.Request.URL.Path)
	})

	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/fr/about", nil))

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", w.Code)
	}
	if !strings.Contains(w.Body.String(), "fr /about") {
		t.Fatalf("expected localized routed path, got %q", w.Body.String())
	}
	if got := w.Header().Get("Content-Language"); got != "fr" {
		t.Fatalf("expected Content-Language fr, got %q", got)
	}
}

func TestI18nMiddlewareFallsBackToAcceptLanguage(t *testing.T) {
	app := New()
	app.UseI18n(I18nConfig{
		Locales:       []string{"en", "fr"},
		DefaultLocale: "en",
	})
	app.Page("GET /about", func(ctx *Context) gosx.Node {
		return gosx.Text(RequestLocale(ctx.Request))
	})

	req := httptest.NewRequest(http.MethodGet, "/about", nil)
	req.Header.Set("Accept-Language", "fr-CA, en;q=0.8")
	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, req)

	if !strings.Contains(w.Body.String(), "fr") {
		t.Fatalf("expected accept-language locale, got %q", w.Body.String())
	}
	if got := w.Header().Values("Vary"); len(got) == 0 {
		t.Fatal("expected Vary header")
	}
}

func TestLocalePathHonorsDefaultPrefixPolicy(t *testing.T) {
	cfg := I18nConfig{Locales: []string{"en", "fr"}, DefaultLocale: "en"}
	if got := LocalePath("en", "/about", cfg); got != "/about" {
		t.Fatalf("expected default locale path without prefix, got %q", got)
	}
	if got := LocalePath("fr", "/about", cfg); got != "/fr/about" {
		t.Fatalf("expected non-default locale path with prefix, got %q", got)
	}
	cfg.PrefixDefault = true
	if got := LocalePath("en", "/", cfg); got != "/en" {
		t.Fatalf("expected default locale root prefix, got %q", got)
	}
}

func TestLocaleFromAcceptLanguageHonorsQualityWeights(t *testing.T) {
	app := New()
	app.UseI18n(I18nConfig{Locales: []string{"en", "fr"}, DefaultLocale: "en"})
	app.Page("GET /about", func(ctx *Context) gosx.Node { return gosx.Text(RequestLocale(ctx.Request)) })
	handler := app.Build()

	req := httptest.NewRequest(http.MethodGet, "/about", nil)
	req.Header.Set("Accept-Language", "fr;q=0.1, en;q=1")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if !strings.Contains(w.Body.String(), "en") || strings.Contains(w.Body.String(), "fr") {
		t.Fatalf("expected en for higher quality weight, got %q", w.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/about", nil)
	req.Header.Set("Accept-Language", "fr;q=0.5, en;q=0.5")
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if !strings.Contains(w.Body.String(), "fr") {
		t.Fatalf("expected fr to win the tie by header order, got %q", w.Body.String())
	}
}

func TestI18nMiddlewarePreservesEncodedSlashInRouteParam(t *testing.T) {
	app := New()
	app.UseI18n(I18nConfig{Locales: []string{"en", "fr"}, DefaultLocale: "en"})
	app.Page("GET /items/{id}", func(ctx *Context) gosx.Node {
		return gosx.Text("id=" + ctx.Request.PathValue("id"))
	})
	handler := app.Build()
	for _, target := range []string{"/items/a%2Fb", "/fr/items/a%2Fb"} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, target, nil))
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "id=a/b") {
			t.Fatalf("GET %s = %d %q, want 200 with id=a/b", target, w.Code, w.Body.String())
		}
	}
}

func TestI18nMiddlewareVariesOnConfiguredHeader(t *testing.T) {
	app := New()
	app.UseI18n(I18nConfig{Locales: []string{"en", "fr"}, DefaultLocale: "en", HeaderName: "X-Locale"})
	app.Page("GET /about", func(ctx *Context) gosx.Node { return gosx.Text(RequestLocale(ctx.Request)) })
	handler := app.Build()
	for _, locale := range []string{"fr", "en"} {
		req := httptest.NewRequest(http.MethodGet, "/about", nil)
		req.Header.Set("Accept-Language", "en")
		req.Header.Set("X-Locale", locale)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if !strings.Contains(w.Body.String(), "\n"+locale+"\n") {
			t.Fatalf("expected %s body, got %q", locale, w.Body.String())
		}
		if vary := strings.Join(w.Header().Values("Vary"), ","); !strings.Contains(vary, "X-Locale") {
			t.Fatalf("expected X-Locale in Vary, got %q", vary)
		}
	}
}

func TestLocaleFromAcceptLanguageRejectsInvalidWeight(t *testing.T) {
	cfg := normalizeI18nConfig(I18nConfig{Locales: []string{"en", "fr"}, DefaultLocale: "en"})
	for _, param := range []string{"q", "q=", "q=bad", "q=NaN", "q=+Inf", "q=1.1", "Q=-0.2", "q=0"} {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.Header.Set("Accept-Language", "fr;"+param+", en;q=0.8")
		if got := localeFromAcceptLanguage(req, cfg); got != "en" {
			t.Errorf("%s selected %q, want en", param, got)
		}
	}
}
