package pagegen_test

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/pagegen"
	"m31labs.dev/gosx/route"
)

// A generated page that fails reports what the interpreter reports.
func TestCompiledPagesReportTheSameErrors(t *testing.T) {
	handler := fixtureHandler(t)
	for _, env := range []string{"development", "production"} {
		for path, expression := range map[string]string{"/errpanic": "expression: &lt;BoomChart&gt;", "/errcall": "expression: &lt;Card&gt;"} {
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
				if !strings.Contains(got, expression) {
					t.Errorf("want %q in %q", expression, got)
				}
			})
		}
	}
}

func writeFiles(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for name, body := range files {
		path := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// Identical pages beside different Go types are different programs.
func TestIdenticalPagesWithDifferentTypesEachGetTheirOwnCode(t *testing.T) {
	const page = "package app\n\ncomponent Page(props: PageProps) {\n\treturn <p>{props.V}</p>\n}\n"
	root := t.TempDir()
	writeFiles(t, root, map[string]string{
		"a/page.gsx": page, "a/props.go": "package app\n\ntype PageProps struct{ V string }\n",
		"b/page.gsx": page, "b/props.go": "package app\n\ntype PageProps struct{ V int }\n",
	})
	var sources []pagegen.Source
	var digests []string
	for _, name := range []string{"a/page.gsx", "b/page.gsx"} {
		path := filepath.Join(root, filepath.FromSlash(name))
		prog, _, err := route.CompilePageSource(path, []byte(page))
		if err != nil {
			t.Fatal(err)
		}
		digests = append(digests, route.CompiledProgramDigest(prog))
		sources = append(sources, pagegen.Source{Path: path, Name: name, Data: []byte(page)})
	}
	if digests[0] == digests[1] {
		t.Fatal("the two programs have one digest; the test proves nothing")
	}
	files, _, err := pagegen.Generate("p", sources)
	if err != nil {
		t.Fatal(err)
	}
	for i, source := range sources {
		found := false
		for _, data := range files {
			text := string(data)
			found = found || strings.Contains(text, source.Name) && strings.Contains(text, digests[i])
		}
		if !found {
			t.Errorf("%s is not registered with its own digest", source.Name)
		}
	}
}

func TestNestedErrorPagesAreCompiled(t *testing.T) {
	root := t.TempDir()
	const page = "package app\n\nfunc Page() Node {\n\treturn <p>x</p>\n}\n"
	writeFiles(t, root, map[string]string{"page.gsx": page, "error.gsx": page, "docs/page.gsx": page, "docs/error.gsx": page})
	routes, err := route.ScanDir(root)
	if err != nil {
		t.Fatal(err)
	}
	if files := route.CompiledPageFiles(routes); !slices.Contains(files, filepath.Join(root, "docs", "error.gsx")) {
		t.Fatalf("docs/error.gsx is missing from %v", files)
	}
}
