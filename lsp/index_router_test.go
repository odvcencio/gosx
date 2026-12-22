package lsp

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A router with the same shape as route/, so the fixture's names come from
// source the way a real app's do.
const stubRoute = `package route

type RouteContext struct{ Data any }
type FilePage struct{}
type FileTemplateBindings struct {
	Values, Funcs, Components map[string]any
}
type FileModuleOptions struct {
	Load     func(*RouteContext, FilePage) (any, error)
	Bindings func(*RouteContext, FilePage, any) FileTemplateBindings
}

func RegisterFileModuleHere(FileModuleOptions) {}

type env struct{ values, funcs map[string]any }

func baseFileRenderValues() map[string]any {
	return map[string]any{"data": nil, "params": nil}
}

func newFileRenderEnv(ctx *RouteContext) env {
	e := env{values: baseFileRenderValues(), funcs: map[string]any{}}
	e.values["data"] = ctx.Data
	e.funcs["actionPath"] = nil
	registerBaseFileFuncs(&e)
	return e
}

func registerBaseFileFuncs(e *env) { e.funcs["asset"] = nil }

func writeBuiltinComponent(tag string) bool {
	switch tag {
	case "Each", "For":
	case "Scene3D":
	default:
		return false
	}
	return true
}
`

var routedFixture = map[string]string{
	"site/typed/page.gsx": `package typed

func Page() Node {
	return <h1>{data.Heading}</h1>
}
`,
	"site/typed/page.server.go": `package typed

import "m31labs.dev/gosx/route"

type PageData struct{ Heading string }

func init() {
	route.RegisterFileModuleHere(route.FileModuleOptions{
		Load: func(*route.RouteContext, route.FilePage) (any, error) { return PageData{Heading: "h"}, nil },
	})
}
`,
	"site/layout.gsx": `package site

func Layout() Node {
	return <body><nav>{data.brand}</nav><Slot /></body>
}
`,
	"site/layout.server.go": `package site

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterFileModuleHere(route.FileModuleOptions{
		Load: func(*route.RouteContext, route.FilePage) (any, error) {
			return map[string]any{"brand": "é😀"}, nil
		},
	})
}
`,
	"site/page.gsx": `package site

func Page() Node {
	return <main title={data.title}>
		<Scene3D width={"😀" + data.title} />
		<Each of={data.rows} as="row"><li>{row.label}</li></Each>
		<p>{data.owner.Name}{data.brand}</p>
		<a href={actionPath("save")}>{asset(data.title)}</a>
		<Badge text={data.title} />
	</main>
}
`,
	"site/page.server.go": `package site

import (
	"example.com/ws/model"
	"m31labs.dev/gosx/route"
)

func badge(text string) string { return text }

func init() {
	route.RegisterFileModuleHere(route.FileModuleOptions{
		Load: load,
		Bindings: func(*route.RouteContext, route.FilePage, any) route.FileTemplateBindings {
			return route.FileTemplateBindings{Funcs: map[string]any{"Badge": badge}}
		},
	})
}

func load(*route.RouteContext, route.FilePage) (any, error) {
	data := map[string]any{
		"title": "hello",
		"rows":  []map[string]any{{"label": "a"}, {"label": "b"}},
	}
	data["owner"] = model.User{Name: "n"}
	return data, nil
}
`,
	"site/open/page.gsx": `package open

func Page() Node {
	return <p title={data.title}>{data.title}<Scene3D /></p>
}
`,
	"site/open/page.server.go": `package open

import "m31labs.dev/gosx/route"

var extra = map[string]any{}

func init() {
	route.RegisterFileModuleHere(route.FileModuleOptions{
		Load: func(*route.RouteContext, route.FilePage) (any, error) { return extra, nil },
	})
}
`,
}

func startRouted(t *testing.T) *lspClient {
	t.Helper()
	c := startLSP(t)
	writeTree(t, filepath.Join(c.root, "..", "stub"), map[string]string{"route/route.go": stubRoute})
	writeTree(t, c.root, routedFixture)
	return c
}

func (c *lspClient) definition(name, marker string) []string {
	c.t.Helper()
	c.open(name, c.read(name))
	raw, message := c.request("textDocument/definition", c.at(name, c.read(name), marker))
	var location *Location
	if message != "" || json.Unmarshal(raw, &location) != nil || location == nil {
		c.t.Fatalf("definition of %q: %s %q", marker, raw, message)
	}
	if !strings.HasPrefix(URIToPath(location.URI), c.root) {
		return []string{filepath.Base(URIToPath(location.URI))}
	}
	return c.lines([]Location{*location}, nil)
}

func TestRouterSuppliedNames(t *testing.T) {
	c := startRouted(t)
	titles := []string{
		`site/page.server.go: "[title]": "hello",`,
		`site/page.gsx: return <main title={data.[title]}>`,
		`site/page.gsx: <Scene3D width={"😀" + data.[title]} />`,
		`site/page.gsx: <a href={actionPath("save")}>{asset(data.[title])}</a>`,
		`site/page.gsx: <Badge text={data.[title]} />`,
	}
	expectLines(t, c.references("site/page.gsx", "data.|title}>", nil), titles...)
	expectLines(t, c.definition("site/page.gsx", "data.|title}>"), `site/page.server.go: "[title]": "hello",`)
	// Rows built as a literal keep their keys through <Each>.
	expectLines(t, c.definition("site/page.gsx", "row.|label"), `site/page.server.go: "rows":  []map[string]any{{"[label]": "a"}, {"label": "b"}},`)
	// A struct value leads to its field.
	expectLines(t, c.definition("site/page.gsx", "data.owner.|Name"), "model/model.go: [Name] string")
	// Layout data reaches the page.
	expectLines(t, c.definition("site/page.gsx", "data.|brand"), `site/layout.server.go: return map[string]any{"[brand]": "é😀"}, nil`)
	expectLines(t, c.definition("site/page.gsx", "<|Badge "), `site/page.server.go: return route.FileTemplateBindings{Funcs: map[string]any{"[Badge]": badge}}`)
	expectLines(t, c.definition("site/page.gsx", "<|Scene3D "), "route.go")
	expectLines(t, c.definition("site/typed/page.gsx", "data.|Heading"), `site/typed/page.server.go: type PageData struct{ [Heading] string }`)
	// The router's own names, in every page that uses them.
	if got := c.references("site/page.gsx", "<|Scene3D ", nil); len(got) != 3 {
		t.Fatalf("Scene3D: %v", got)
	}
	if got := c.references("site/page.gsx", "|actionPath(", nil); len(got) != 2 {
		t.Fatalf("actionPath and its declaration: %v", got)
	}
	// Unknown data still lists the page's uses.
	expectLines(t, c.references("site/open/page.gsx", "{data.|title}<", nil),
		"site/open/page.gsx: return <p title={data.[title]}>{data.title}<Scene3D /></p>",
		"site/open/page.gsx: return <p title={data.title}>{data.[title]}<Scene3D /></p>")
}

func TestRenameRouterSuppliedNames(t *testing.T) {
	c := startRouted(t)
	// The open page shares the key name but not the data.
	changed, message := c.rename("site/page.gsx", "data.|title}>", "heading", nil)
	if message != "" || changedFiles(changed) != "site/page.gsx site/page.server.go" ||
		strings.Count(changed["site/page.gsx"], "data.heading") != 4 || !strings.Contains(changed["site/page.server.go"], `"heading": "hello"`) {
		t.Fatalf("data key: %q %v", message, changed)
	}
	changed, message = c.rename("site/page.server.go", `{"|label": "a"}`, "name", nil)
	if message != "" || strings.Count(changed["site/page.server.go"], `"name":`) != 2 || !strings.Contains(changed["site/page.gsx"], "row.name") {
		t.Fatalf("row key: %q %v", message, changed)
	}
	changed, message = c.rename("model/model.go", "User struct {\n\t|Name", "Handle", nil)
	if message != "" || !strings.Contains(changed["site/page.gsx"], "data.owner.Handle") {
		t.Fatalf("field behind data: %q %v", message, changed)
	}
	changed, message = c.rename("site/typed/page.gsx", "data.|Heading", "Title", nil)
	if message != "" || !strings.Contains(changed["site/typed/page.gsx"], "data.Title") || !strings.Contains(changed["site/typed/page.server.go"], "PageData{Title:") {
		t.Fatalf("struct data: %q %v", message, changed)
	}
	changed, message = c.rename("site/page.gsx", "<|Badge ", "Chip", nil)
	if message != "" || !strings.Contains(changed["site/page.gsx"], "<Chip text=") || !strings.Contains(changed["site/page.server.go"], `"Chip": badge`) {
		t.Fatalf("bound component: %q %v", message, changed)
	}
}

func TestRenameRefusesWhatItCannotFinish(t *testing.T) {
	c := startRouted(t)
	for _, test := range []struct{ file, marker, newName, want string }{
		{"site/page.gsx", "<|Scene3D ", "Stage", "file router binds"},
		{"site/page.gsx", "{|data.owner", "model", "file router binds"},
		{"site/open/page.gsx", "{data.|title}<", "heading", "built at run time"},
		{"site/page.gsx", "data.|title}>", "rows", "already has a key"},
	} {
		if _, message := c.rename(test.file, test.marker, test.newName, nil); !strings.Contains(message, test.want) {
			t.Errorf("rename %q: got %q, want %q", test.marker, message, test.want)
		}
	}
	// A reader by name, and a key computed at run time: name the place.
	server := c.read("site/page.server.go")
	writeTree(t, c.root, map[string]string{"site/page.server.go": server + "\nfunc peek(m map[string]any) any { return m[\"title\"] }\n"})
	if _, message := c.rename("site/page.gsx", "data.|title}>", "heading", nil); !strings.Contains(message, "page.server.go:28 reads it by name") {
		t.Errorf("reader by name: %q", message)
	}
	writeTree(t, c.root, map[string]string{"site/page.server.go": server, "site/peek.go": "package site\n\nfunc peek(m map[string]any) any { return m[\"title\"] }\n"})
	if _, message := c.rename("site/page.gsx", "data.|title}>", "heading", nil); !strings.Contains(message, "peek.go:3 reads it by name") {
		t.Errorf("reader elsewhere in the package: %q", message)
	}
	writeTree(t, c.root, map[string]string{"site/peek.go": "package site\n"})
	writeTree(t, c.root, map[string]string{"site/page.server.go": strings.Replace(server, "return data, nil", "data[keys()] = 1\n\treturn data, nil", 1) + "\nfunc keys() string { return \"x\" }\n"})
	if _, message := c.rename("site/page.gsx", "data.|title}>", "heading", nil); !strings.Contains(message, "a key computed at page.server.go:") {
		t.Errorf("computed key: %q", message)
	}
}

// The names must come out of this repository's router as it is written today.
func TestRouterNamesAreReadFromTheRouter(t *testing.T) {
	w := newWSIndex([]string{filepath.Join("..", "route")})
	w.roots = []string{absClean(filepath.Join("..", "route"))}
	w.refresh(nil, true)
	sources := map[string]string{}
	for path, f := range w.files {
		if !f.isTest() {
			sources[path] = f.text
		}
	}
	names := parseRouterNames(sources)
	for name, component := range map[string]bool{
		"data": false, "params": false, "query": false, "actionPath": false, "asset": false,
		"Scene3D": true, "Each": true, "If": true, "Link": true,
	} {
		if got, ok := names[name]; !ok || got.component != component {
			t.Errorf("route/ binds %s: %v %+v", name, ok, got)
		}
	}
}

func TestProgressAndCancellation(t *testing.T) {
	c := startLSP(t)
	params := c.at("model/model.go", c.read("model/model.go"), "User struct {\n\t|Name")
	params["workDoneToken"] = "t1"

	// Cancel a request before the server can finish it: hold the index.
	var out strings.Builder
	s := &server{docs: map[string]string{}, docVersions: map[string]int{}, writer: &out,
		indexResults: make(chan func() error), indexDone: make(chan struct{})}
	s.index = newWSIndex([]string{c.root})
	s.index.mu.Lock()
	raw, _ := json.Marshal(params)
	if err := s.handle(request{ID: json.RawMessage("7"), Method: "textDocument/references", Params: raw}); err != nil {
		t.Fatal(err)
	}
	if err := s.handle(request{Method: "$/cancelRequest", Params: json.RawMessage(`{"id":7}`)}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `"code":-32800`) {
		t.Fatalf("not answered as cancelled: %s", out.String())
	}
	answered := out.Len()
	s.index.mu.Unlock()
	if err := s.waitIndexRequests(); err != nil {
		t.Fatal(err)
	}
	if out.Len() != answered || s.index.checked != 0 {
		t.Fatalf("cancelled request did work: %d packages, %q", s.index.checked, out.String()[answered:])
	}

	// With no delay, a request with a token reports progress.
	out.Reset()
	s.progressDelay = 0
	if err := s.handle(request{ID: json.RawMessage("8"), Method: "textDocument/references", Params: raw}); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(time.Minute)
	for s.indexPending > 0 {
		select {
		case reply := <-s.indexResults:
			if err := reply(); err != nil {
				t.Fatal(err)
			}
		case <-deadline:
			t.Fatal("no reply")
		}
	}
	for _, want := range []string{`"kind":"begin"`, `"cancellable":true`, `"token":"t1"`, `"kind":"end"`, `"id":8`} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("missing %s in %s", want, out.String())
		}
	}
}

// A module's package often imports the page packages below it, to register
// them. Reading its layout data must not loop.
func TestRoutedPagesImportedByTheirLayoutModule(t *testing.T) {
	c := startRouted(t)
	writeTree(t, c.root, map[string]string{"site/modules.go": "package site\n\nimport _ \"example.com/ws/site/open\"\n"})
	if got := c.references("site/open/page.gsx", "{data.|title}<", nil); len(got) != 2 {
		t.Fatalf("%v", got)
	}
}
