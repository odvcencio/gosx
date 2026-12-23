package pagegen_test

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/pagegen"
	"m31labs.dev/gosx/route"
)

// A generated page refuses what the interpreter refuses, with the same answer.
func TestCompiledPagesRefuseWhatTheInterpreterRefuses(t *testing.T) {
	handler := fixtureHandler(t)
	for _, env := range []string{"development", "production"} {
		for _, path := range []string{"/refusedcall", "/refusedbuiltin", "/refusedname", "/refusedparam", "/refusedself", "/refusedimport"} {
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
				if gotCode != http.StatusInternalServerError || gotCode != wantCode || got != want {
					t.Fatalf("status %d/%d\ncompiled:    %q\ninterpreted: %q", gotCode, wantCode, got, want)
				}
				if strings.Contains(got, "<p>guarded</p>") {
					t.Errorf("the refused page shows the guarded markup: %q", got)
				}
			})
		}
	}
}

// A page whose own function is refused gets no generated code, even when its
// markup is constant.
func TestRefusedPageIsNotCompiled(t *testing.T) {
	const page = "package app\n\nfunc Page() Node {\n\tif data.active {\n\t\treturn <p>guarded</p>\n\t}\n\treturn <p>Sign in</p>\n}\n"
	root := t.TempDir()
	writeFiles(t, root, map[string]string{"page.gsx": page})
	files, reports, err := pagegen.Generate("p", []pagegen.Source{{Path: filepath.Join(root, "page.gsx"), Name: "page.gsx", Data: []byte(page)}})
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 0 {
		t.Errorf("generated %d files for a refused page", len(files))
	}
	if len(reports) != 1 || !strings.Contains(reports[0].Reason, "early return") {
		t.Errorf("reports = %+v, want the reason the page is refused", reports)
	}
}
