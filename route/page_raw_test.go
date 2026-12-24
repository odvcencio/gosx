package route

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/companion/scan"
	"m31labs.dev/gosx/markup"
)

func rawArticle(size int) string {
	const para = `<p class="lead">Some text with a <a href="/guide">link</a> and <code>a name</code>.</p>` + "\n"
	return "<article>" + strings.Repeat(para, size/len(para)) + "</article>"
}

func writeRoutePage(t *testing.T, source, css string) FilePage {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "page.gsx")
	if err := os.WriteFile(path, []byte(source), 0o644); err != nil {
		t.Fatal(err)
	}
	if css != "" {
		if err := os.WriteFile(filepath.Join(dir, "page.css"), []byte(css), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return FilePage{FilePath: path, Pattern: "/", Source: "page.gsx"}
}

// Raw HTML is walked once, and its companion marks are read only when the
// server asks, which it does with navigation on.
func TestRawHTMLIsWalkedOnce(t *testing.T) {
	var tagWalks, pageWalks int
	scan.WalkHook = func() { tagWalks++ }
	htmlWalkHook = func(n int) {
		if n >= 2000 {
			pageWalks++
		}
	}
	defer func() { scan.WalkHook, htmlWalkHook = nil, nil }()

	for _, variant := range []struct{ root, css string }{
		{"<main>{data.body}</main>", ""},
		{"<main>{data.body}</main>", ".lead { color: red }"},
		{"<>{data.body}</>", ".lead { color: red }"},
	} {
		css := variant.css
		page := writeRoutePage(t, "package app\n\nfunc Page() Node {\n\treturn "+variant.root+"\n}\n", css)
		for _, size := range []int{3 << 10, 30 << 10, 300 << 10} {
			ctx := &RouteContext{Data: map[string]any{"body": gosx.RawHTML(rawArticle(size))}}
			tagWalks, pageWalks = 0, 0
			node, err := DefaultFileRenderer(ctx, page)
			if err != nil {
				t.Fatal(err)
			}
			if tagWalks != 0 || pageWalks != 1 {
				t.Errorf("css=%v %d B, navigation off: %d tag walks and %d page walks, want 0 and 1", css != "", size, tagWalks, pageWalks)
			}
			tagWalks = 0
			if _, exact := markup.CompanionMarks(node, scan.Fragment); !exact || tagWalks != 1 {
				t.Errorf("css=%v %d B, navigation on: exact=%v, %d tag walks, want 1", css != "", size, exact, tagWalks)
			}
			want := rawArticle(size)
			if variant.root == "<>{data.body}</>" {
				want = want[len("<article"):]
			}
			if html := gosx.RenderHTML(node); !strings.Contains(html, want) || css != "" && !strings.Contains(html, scopeAttrName+"=") {
				t.Errorf("%d B: the raw HTML changed", size)
			}
		}
	}
}

const listPage = "package app\n\nfunc Page() Node {\n\treturn <>{EXPR}</>\n}\n"

// Nodes from a []any are scoped and marked like any other list of nodes.
func TestNodesInAnyListsAreScopedAndMarked(t *testing.T) {
	card := func(id any) gosx.Node {
		return gosx.El("article", gosx.Attrs(gosx.Attr("data-gosx-countdown", id)), gosx.Text("card"))
	}
	data := map[string]any{
		"ids":   []string{"a", "b"},
		"nodes": []any{card("a"), card("b")},
		"late":  []any{nil, card("a"), card("b")},
		"none":  []gosx.Node{},
	}
	for i, expr := range []string{
		`data.ids.map(card(_item))`,
		`data.nodes`,
		`data.late`,
		`append(data.nodes.filter(false), card("a"), card("b"))`,
	} {
		source := strings.Replace(listPage, "EXPR", expr, 1) + "// " + strconv.Itoa(i) + "\n"
		page := writeRoutePage(t, source, "article { color: red }")
		bindings := FileTemplateBindings{Funcs: map[string]any{"card": card}}
		render := func() (string, bool, bool) {
			t.Helper()
			ctx := &RouteContext{Data: data}
			node, err := renderFileNode(page.FilePath, fileRenderOptions{EvalEnv: newFileRenderEnv(ctx, page).withBindings(bindings)})
			if err != nil {
				t.Fatal(err)
			}
			marks, exact := markup.CompanionMarks(node, scan.Fragment)
			return gosx.RenderHTML(node), exact, marks.Has("countdown")
		}
		check := func(kind string) string {
			html, exact, marked := render()
			if got := strings.Count(html, "<article data-gosx-countdown="); got != 2 || strings.Count(html, scopeAttrName+"=") != 2 {
				t.Errorf("%s {%s}: want two scoped articles, got %q", kind, expr, html)
			}
			if exact && !marked {
				t.Errorf("%s {%s}: the countdown mark was lost", kind, expr)
			}
			return html
		}
		interpreted := check("interpreted")
		registerHandCompiled(t, page.FilePath, expr)
		before := CompiledPageRenders()
		compiled := check("compiled")
		if CompiledPageRenders() == before {
			t.Fatalf("{%s}: the compiled page did not serve", expr)
		}
		if compiled != interpreted {
			t.Errorf("{%s}: compiled %q, interpreted %q", expr, compiled, interpreted)
		}
	}
}

// One very large render must not make the next small one of the same file
// allocate as much.
func TestLargeRenderDoesNotSizeTheNextOne(t *testing.T) {
	page := writeRoutePage(t, "package app\n\nfunc Page() Node {\n\treturn <ul><Each of={data.rows} as=\"row\"><li>{row}</li></Each></ul>\n}\n", "")
	allocated := func(rows []string) uint64 {
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		if _, err := DefaultFileRenderer(&RouteContext{Data: map[string]any{"rows": rows}}, page); err != nil {
			t.Fatal(err)
		}
		runtime.ReadMemStats(&after)
		return after.TotalAlloc - before.TotalAlloc
	}
	small := []string{"one", "two"}
	allocated(small)
	usual := allocated(small)
	large := make([]string, 40000)
	for i := range large {
		large[i] = strings.Repeat("x", 60)
	}
	allocated(large)
	if got := allocated(small); got > 2*usual+64<<10 {
		t.Errorf("a small render after a large one allocated %d B, %d B before it", got, usual)
	}
}

// registerHandCompiled registers what pagegen writes for a page whose root is
// one expression.
func registerHandCompiled(t *testing.T, path, expr string) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	prog, err := loadCachedGSXProgram(path)
	if err != nil {
		t.Fatal(err)
	}
	RegisterCompiledPage(CompiledPage{
		SourceHash: CompiledSourceHash(data),
		IRDigest:   CompiledProgramDigest(prog),
		Component:  "Page",
		Source:     path,
		Render:     func(w *PageWriter) { w.Value(w.Eval(expr)) },
	})
}
