package pagegen_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"m31labs.dev/gosx/route"
)

// Expressions a page cannot run behave the same when the page is compiled, in
// development (the render fails and names the place) and production (blank).
func TestCompiledPagesMatchOnUnsupportedExpressions(t *testing.T) {
	handler := fixtureHandler(t)
	for _, env := range []string{"development", "production"} {
		for _, path := range []string{"/exprblank", "/exprhelper", "/exprupper", "/exprslice", "/exprimport"} {
			t.Run(env+path, func(t *testing.T) {
				t.Setenv("GOSX_ENV", env)
				serve := func(mode string) (int, string) {
					t.Setenv("GOSX_COMPILED_PAGES", mode)
					w := httptest.NewRecorder()
					handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
					return w.Code, w.Body.String()
				}
				wantCode, want := serve("off")
				before := route.CompiledPageRenders()
				gotCode, got := serve("")
				if route.CompiledPageRenders() == before {
					t.Fatal("the generated path was not used")
				}
				if gotCode != wantCode || got != want {
					t.Fatalf("status %d/%d\ncompiled:    %q\ninterpreted: %q", gotCode, wantCode, got, want)
				}
				if path == "/exprblank" {
					for _, want := range []string{`<p title="gear">a x</p>`, "<p>[a, b]|</p>"} {
						if !strings.Contains(got, want) {
							t.Errorf("want %q in %q", want, got)
						}
					}
				} else if located := strings.Contains(got, "page.gsx:"); located != (env == "development") {
					t.Errorf("status %d, location shown = %v: %q", gotCode, located, got)
				}
			})
		}
	}
}
