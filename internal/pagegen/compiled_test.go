package pagegen_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/pagegen"
	"m31labs.dev/gosx/route"
)

var fixtureRoutes = []string{"/static", "/rows", "/typed", "/untyped", "/kitchen", "/owntag", "/ownlink", "/ownslot"}

func TestCompiledPagesMatchInterpretedPages(t *testing.T) {
	handler := fixtureHandler(t)
	for _, path := range fixtureRoutes {
		t.Run(strings.TrimPrefix(path, "/"), func(t *testing.T) {
			t.Setenv("GOSX_COMPILED_PAGES", "off")
			want := get(t, handler, path)
			t.Setenv("GOSX_COMPILED_PAGES", "")
			before := route.CompiledPageRenders()
			got := get(t, handler, path)
			// The page and its layout.
			if served := route.CompiledPageRenders() - before; served != 2 {
				t.Fatalf("generated functions served %d renders, want 2", served)
			}
			if got != want {
				t.Fatalf("compiled and interpreted pages differ\ncompiled:\n%s\ninterpreted:\n%s", got, want)
			}
		})
	}
}

// A generated function must never serve a file it was not generated from.
func TestStaleSourceHashIsInterpreted(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("testdata", "app", "static", "page.gsx"))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	file := filepath.Join(dir, "page.gsx")
	render := func(source []byte) (string, int64) {
		t.Helper()
		if err := os.WriteFile(file, source, 0o644); err != nil {
			t.Fatal(err)
		}
		before := route.CompiledPageRenders()
		node, err := route.DefaultFileRenderer(&route.RouteContext{}, route.FilePage{FilePath: file})
		if err != nil {
			t.Fatal(err)
		}
		return gosx.RenderHTML(node), route.CompiledPageRenders() - before
	}
	if _, served := render(data); served != 1 {
		t.Fatalf("unchanged source: %d compiled renders, want 1", served)
	}
	edited := []byte(strings.Replace(string(data), "Written for the tests.", "Edited after the build.", 1))
	html, served := render(edited)
	if served != 0 {
		t.Fatalf("edited source: %d compiled renders, want 0", served)
	}
	if !strings.Contains(html, "Edited after the build.") {
		t.Fatalf("edited source served stale markup: %s", html)
	}
}

func TestGenerateReportsWhatStaysInterpreted(t *testing.T) {
	sources := []pagegen.Source{
		{Path: "broken/page.gsx", Name: "broken/page.gsx", Data: []byte("package app\nfunc Page( {")},
		{Path: "scene/page.gsx", Name: "scene/page.gsx", Data: []byte("package app\n\nfunc Page() Node {\n\treturn <Scene3D />\n}\n")},
		{Path: "mixed/page.gsx", Name: "mixed/page.gsx", Data: []byte("package app\n\nfunc Page() Node {\n\treturn <main><CodeBlock /></main>\n}\n")},
	}
	files, reports, err := pagegen.Generate("pages", sources)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 {
		t.Fatalf("generated %d files, want 1", len(files))
	}
	if !strings.HasPrefix(reports[0].Reason, "does not compile") {
		t.Errorf("broken: reason %q", reports[0].Reason)
	}
	if !strings.Contains(reports[1].Reason, "<Scene3D>") {
		t.Errorf("scene: reason %q", reports[1].Reason)
	}
	if reports[2].Reason != "" || reports[2].Interpreted["CodeBlock"] != 1 {
		t.Errorf("mixed: %+v", reports[2])
	}
}

// Typed props compile to struct fields, untyped data goes through the runtime.
func TestGeneratedCodeReadsTypedPropsFromAStruct(t *testing.T) {
	files, _ := generateFixtures(t)
	var all strings.Builder
	for _, data := range files {
		all.Write(data)
	}
	for _, want := range []string{"w.Text(p.Title)", "w.Value(p.Count)", `w.Select(w.Select(w.Ident("data"), "user"), "name")`} {
		if !strings.Contains(all.String(), want) {
			t.Errorf("generated code lacks %s", want)
		}
	}
}

// Only markup that reads nothing from the request may be rendered once.
func TestOnlyFixedMarkupIsConstant(t *testing.T) {
	files, _ := generateFixtures(t)
	var constant []string
	for _, data := range files {
		if strings.Contains(string(data), "Constant:") {
			_, rest, _ := strings.Cut(string(data), "Source:     \"")
			name, _, _ := strings.Cut(rest, "\"")
			constant = append(constant, name)
		}
	}
	if strings.Join(constant, ",") != "static/page.gsx" {
		t.Fatalf("constant pages = %v, want only static/page.gsx", constant)
	}
}
