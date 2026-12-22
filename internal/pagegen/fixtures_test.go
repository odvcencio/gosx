package pagegen_test

import (
	"bytes"
	"flag"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/pagegen"
	"m31labs.dev/gosx/route"
)

var update = flag.Bool("update", false, "rewrite the generated fixture pages")

// fixturePages are the file-routed pages compiled into this test binary.
var fixturePages = []string{"layout.gsx", "static/page.gsx", "rows/page.gsx", "typed/page.gsx", "untyped/page.gsx", "kitchen/page.gsx", "hostile/page.gsx", "hostiletyped/page.gsx",
	"exprblank/page.gsx", "exprhelper/page.gsx", "exprupper/page.gsx", "exprslice/page.gsx",
	"errpanic/page.gsx", "errcall/page.gsx"}

func generateFixtures(t testing.TB) (map[string][]byte, []pagegen.Report) {
	t.Helper()
	sources := make([]pagegen.Source, 0, len(fixturePages))
	for _, name := range fixturePages {
		path := filepath.Join("testdata", "app", filepath.FromSlash(name))
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		sources = append(sources, pagegen.Source{Path: path, Name: name, Data: data})
	}
	files, reports, err := pagegen.Generate("pagegen_test", sources)
	if err != nil {
		t.Fatal(err)
	}
	return files, reports
}

// The generated files are checked in so the tests and the benchmark link them.
func TestGeneratedFixturesAreCurrent(t *testing.T) {
	files, reports := generateFixtures(t)
	for _, report := range reports {
		if report.Reason != "" {
			t.Errorf("%s stays interpreted: %s", report.Name, report.Reason)
		}
	}
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		target := "gen_" + strings.TrimSuffix(name, ".go") + "_test.go"
		if *update {
			if err := os.WriteFile(target, files[name], 0o644); err != nil {
				t.Fatal(err)
			}
			continue
		}
		current, err := os.ReadFile(target)
		if err != nil || !bytes.Equal(current, files[name]) {
			t.Errorf("%s is stale; run go test ./internal/pagegen -update", target)
		}
	}
}

type typedProps struct {
	Title string
	Note  string
	Count int
	Open  bool
}

type labelled struct{ Label string }

type hostileProps struct{ Value string }

// hostileValue is what the hostile pages render. Tests set it per request.
var hostileValue string

func hostileData(v string) map[string]any {
	return map[string]any{
		"v":      v,
		"list":   []string{v, "plain", v},
		"spread": map[string]any{"data-v": v, "title": v, "href": v, "class": v, "style": v, "onclick": v, v: "key"},
		"node":   gosx.El("u", gosx.Attrs(gosx.Attr("title", v), gosx.Attr("href", v)), gosx.Text(v)),
	}
}

func fixtureData() map[string]any {
	rows := make([]map[string]any, 100)
	for i := range rows {
		rows[i] = map[string]any{
			"name":  "row <" + strconv.Itoa(i) + "> & \"co\"",
			"count": i * 3,
			"tone":  []string{"even", "odd"}[i%2],
			"href":  "/rows?i=" + strconv.Itoa(i) + "&x='y'",
		}
	}
	rows[1]["href"] = "javascript:alert(1)"
	return map[string]any{
		"rows":   rows,
		"user":   map[string]any{"name": "Ada <Lovelace>", "address": map[string]string{"city": "London"}},
		"typed":  labelled{Label: "a & b"},
		"total":  7,
		"active": true,
		"flag":   false,
		"empty":  []string{},
		"lookup": map[string]any{"b": 2, "a": "1<"},
		"here":   "/kitchen",
		"html":   gosx.El("mark", gosx.Text("node")),
		"attrs":  map[string]any{"data-a": "1", "class": "x\"y", "onclick": "bad()", "bad name": "z"},
		"card":   map[string]any{"kind": "spread", "title": "From a spread"},
	}
}

func fixtureHandler(t testing.TB) http.Handler {
	t.Helper()
	data := fixtureData()
	modules := route.NewFileModuleRegistry()
	load := func(source string, value any) {
		if err := modules.Register(route.FileModuleFor(source, route.FileModuleOptions{
			Load: func(*route.RouteContext, route.FilePage) (any, error) { return value, nil },
		})); err != nil {
			t.Fatal(err)
		}
	}
	load("rows/page.gsx", data)
	load("untyped/page.gsx", data)
	load("kitchen/page.gsx", data)
	load("typed/page.gsx", typedProps{Title: "Typed <props>", Note: "it's \"quoted\"", Count: 42})
	for _, source := range []string{"hostile/page.gsx", "hostiletyped/page.gsx"} {
		typed := source == "hostiletyped/page.gsx"
		if err := modules.Register(route.FileModuleFor(source, route.FileModuleOptions{
			Load: func(*route.RouteContext, route.FilePage) (any, error) {
				if typed {
					return hostileProps{Value: hostileValue}, nil
				}
				return hostileData(hostileValue), nil
			},
		})); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"blank", "helper", "upper", "slice"} {
		load("expr"+name+"/page.gsx", map[string]any{
			"name": "ada", "items": []string{"a", "b"}, "tags": []string{"a", "b"}, "none": []string(nil),
			"on": true, "row": map[string]any{"type": "gear"},
		})
	}
	for _, name := range []string{"errpanic", "errcall"} {
		if err := modules.Register(route.FileModuleFor(name+"/page.gsx", route.FileModuleOptions{
			Bindings: func(*route.RouteContext, route.FilePage, any) route.FileTemplateBindings {
				return route.FileTemplateBindings{
					Funcs:      map[string]any{"boom": func(s string) string { panic("boom " + s) }},
					Components: map[string]any{"BoomChart": func(map[string]any) gosx.Node { panic("bound component panicked") }},
				}
			},
		})); err != nil {
			t.Fatal(err)
		}
	}
	router := route.NewRouter()
	if err := router.AddDir(filepath.Join("testdata", "app"), route.FileRoutesOptions{
		Modules: modules,
		// The error text is part of what the two paths must agree on.
		ErrorHandler: func(ctx *route.RouteContext, err error) gosx.Node {
			ctx.SetStatus(500)
			return gosx.Text(err.Error())
		},
	}); err != nil {
		t.Fatal(err)
	}
	return router.Build()
}

func get(t testing.TB, handler http.Handler, path string) string {
	t.Helper()
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("%s: status %d: %s", path, w.Code, w.Body.String())
	}
	return w.Body.String()
}
