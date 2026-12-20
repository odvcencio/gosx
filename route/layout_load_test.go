package route

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

func TestNestedLayoutLoadPropsForwardIntoLayoutsAndPages(t *testing.T) {
	root := t.TempDir()
	subDir := filepath.Join(root, "docs")
	if err := os.MkdirAll(subDir, 0755); err != nil {
		t.Fatal(err)
	}

	rootLayout := filepath.Join(root, "layout.gsx")
	subLayout := filepath.Join(subDir, "layout.gsx")
	pageFile := filepath.Join(subDir, "page.gsx")

	if err := os.WriteFile(rootLayout, []byte(`package app
func Layout() Node {
	return <div data-site={data.Site} data-role={data.Role}><Slot /></div>
}
`), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(subLayout, []byte(`package docs
func Layout() Node {
	return <section data-sub-site={data.Site} data-section={data.Section} data-role={data.Role}><Slot /></section>
}
`), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pageFile, []byte(`package docs
func Page() Node {
	return <article data-page-site={data.Site} data-page-section={data.Section} data-title={data.Title}>{data.Site}:{data.Section}:{data.Title}:{data.ParentSite}</article>
}
`), 0644); err != nil {
		t.Fatal(err)
	}

	reg := NewFileModuleRegistry()
	if err := reg.Register(FileModuleFor(rootLayout, FileModuleOptions{
		Load: func(ctx *RouteContext, _ FilePage) (any, error) {
			return map[string]any{
				"Site": "Acme",
				"Role": "guest",
			}, nil
		},
	})); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(FileModuleFor(subLayout, FileModuleOptions{
		Load: func(ctx *RouteContext, _ FilePage) (any, error) {
			return map[string]any{
				"Section": "Guides",
				"Role":    "editor",
			}, nil
		},
	})); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(FileModuleFor(pageFile, FileModuleOptions{
		Load: func(ctx *RouteContext, _ FilePage) (any, error) {
			parentSite, _ := ctx.ParentData("Site").(string)
			return map[string]any{
				"Title":      "Intro",
				"ParentSite": parentSite,
			}, nil
		},
	})); err != nil {
		t.Fatal(err)
	}

	router := NewRouter()
	if err := router.AddDir(root, FileRoutesOptions{Modules: reg}); err != nil {
		t.Fatalf("AddDir: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "/docs", nil)
	rec := httptest.NewRecorder()
	router.Build().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, want := range []string{
		`data-site="Acme"`,
		`data-role="editor"`,
		`data-sub-site="Acme"`,
		`data-section="Guides"`,
		`data-page-site="Acme"`,
		`data-page-section="Guides"`,
		`data-title="Intro"`,
		`Acme:Guides:Intro:Acme`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing %q in body:\n%s", want, body)
		}
	}
}

func TestLayoutLoadReusedByErrorPageOnlyWithinRequest(t *testing.T) {
	root := t.TempDir()
	writeRouteFile(t, root, "layout.gsx", `package app
func Layout() Node { return <div data-site={data.Site} data-leaf={data.Leaf}><Slot /></div> }
`)
	writeRouteFile(t, root, "docs/layout.gsx", `package docs
func Layout() Node { return <section><Slot /></section> }
`)
	writeRouteFile(t, root, "docs/page.gsx", `package docs
func Page() Node { return <main>Page</main> }
`)
	writeRouteFile(t, root, "docs/error.gsx", `package docs
func Page() Node { return <main data-error-site={data.Site}>Failed</main> }
`)

	var outer, inner int
	reg := NewFileModuleRegistry()
	register := func(file string, opts FileModuleOptions) {
		t.Helper()
		if err := reg.Register(FileModuleFor(file, opts)); err != nil {
			t.Fatal(err)
		}
	}
	register("layout.gsx", FileModuleOptions{Load: func(ctx *RouteContext, _ FilePage) (any, error) {
		outer++
		return map[string]any{"Site": ctx.Request.URL.Query().Get("case")}, nil
	}})
	register("docs/layout.gsx", FileModuleOptions{Load: func(ctx *RouteContext, _ FilePage) (any, error) {
		inner++
		if ctx.ParentData("Site") != ctx.Request.URL.Query().Get("case") {
			t.Errorf("inner layout received stale parent data %v", ctx.ParentData("Site"))
		}
		return nil, nil
	}})
	register("docs/page.gsx", FileModuleOptions{
		Load: func(ctx *RouteContext, _ FilePage) (any, error) {
			switch ctx.ParentData("Site") {
			case "load":
				return nil, errors.New("page load failed")
			case "redirect":
				ctx.SetStatus(http.StatusSeeOther)
				ctx.Header().Set("Location", "/next")
			}
			return map[string]any{"Leaf": "private"}, nil
		},
		Render: func(ctx *RouteContext, _ FilePage, _ any) (gosx.Node, error) {
			if ctx.ParentData("Site") == "render" {
				return gosx.Node{}, errors.New("page render failed")
			}
			return gosx.Text("Page"), nil
		},
	})
	router := NewRouter()
	if err := router.AddDir(root, FileRoutesOptions{Modules: reg}); err != nil {
		t.Fatal(err)
	}
	handler := router.Build()
	for i, mode := range []string{"load", "render", "redirect"} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/docs?case="+mode, nil))
		if outer != i+1 || inner != i+1 {
			t.Fatalf("%s: layout loads %d/%d after %d requests", mode, outer, inner, i+1)
		}
		body := rec.Body.String()
		if !strings.Contains(body, `data-site="`+mode+`"`) || strings.Contains(body, "private") {
			t.Fatalf("%s: incorrect layout scope: %s", mode, body)
		}
		if mode == "redirect" {
			if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/next" {
				t.Fatalf("redirect: %d %v", rec.Code, rec.Header())
			}
		} else if rec.Code != http.StatusInternalServerError || !strings.Contains(body, `data-error-site="`+mode+`"`) {
			t.Fatalf("%s: %d %s", mode, rec.Code, body)
		}
	}
}

func TestStrictLayoutAndPageLoadStructPropForwarding(t *testing.T) {
	type layoutProps struct {
		SiteName string
	}
	type pageProps struct {
		SiteName  string
		PageTitle string
	}

	root := t.TempDir()
	layoutFile := filepath.Join(root, "layout.gsx")
	pageFile := filepath.Join(root, "page.gsx")

	if err := os.WriteFile(layoutFile, []byte(`package app
type LayoutProps struct {
	SiteName string
}
component Layout(props: LayoutProps) {
	return <main data-strict-site={props.SiteName}>{children}</main>
}
`), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pageFile, []byte(`package app
type PageProps struct {
	SiteName  string
	PageTitle string
}
component Page(props: PageProps) {
	return <h1>{props.SiteName} - {props.PageTitle}</h1>
}
`), 0644); err != nil {
		t.Fatal(err)
	}

	reg := NewFileModuleRegistry()
	if err := reg.Register(FileModuleFor(layoutFile, FileModuleOptions{
		Load: func(ctx *RouteContext, _ FilePage) (any, error) {
			return layoutProps{SiteName: "GoSX"}, nil
		},
	})); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(FileModuleFor(pageFile, FileModuleOptions{
		Load: func(ctx *RouteContext, _ FilePage) (any, error) {
			return pageProps{PageTitle: "Guide"}, nil
		},
	})); err != nil {
		t.Fatal(err)
	}

	router := NewRouter()
	if err := router.AddDir(root, FileRoutesOptions{Modules: reg}); err != nil {
		t.Fatalf("AddDir: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	router.Build().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	if !strings.Contains(body, `data-strict-site="GoSX"`) || !strings.Contains(body, `<h1>GoSX - Guide</h1>`) {
		t.Fatalf("unexpected strict layout+page output:\n%s", body)
	}
}

type explicitZeroPageProps struct {
	SiteName string
	Count    int
	Enabled  bool
	Subtitle string
	explicit map[string]bool
}

func (p explicitZeroPageProps) ExplicitFields() map[string]bool {
	return p.explicit
}

func TestLayoutLoadExplicitZeroWinsAndLeafPropsDoNotLeakToOuterLayout(t *testing.T) {
	root := t.TempDir()
	layoutFile := filepath.Join(root, "layout.gsx")
	pageFile := filepath.Join(root, "sub", "page.gsx")
	if err := os.MkdirAll(filepath.Dir(pageFile), 0755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(layoutFile, []byte(`package app
func Layout() Node {
	return <div data-outer-site={data.SiteName} data-outer-count={data.Count} data-outer-enabled={data.Enabled} data-outer-leak={data.LeafOnly}><Slot /></div>
}
`), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pageFile, []byte(`package sub
func Page() Node {
	return <section data-page-site={data.SiteName} data-page-count={data.Count} data-page-enabled={data.Enabled} data-page-subtitle={data.Subtitle} data-leaf-only={data.LeafOnly} />
}
`), 0644); err != nil {
		t.Fatal(err)
	}

	reg := NewFileModuleRegistry()
	if err := reg.Register(FileModuleFor(layoutFile, FileModuleOptions{
		Load: func(ctx *RouteContext, _ FilePage) (any, error) {
			return map[string]any{"SiteName": "GoSX", "Count": 42, "Enabled": true, "Subtitle": "DefaultSub"}, nil
		},
	})); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(FileModuleFor(pageFile, FileModuleOptions{
		Load: func(ctx *RouteContext, _ FilePage) (any, error) {
			return map[string]any{"Count": 0, "Enabled": false, "Subtitle": "", "LeafOnly": "secret"}, nil
		},
	})); err != nil {
		t.Fatal(err)
	}

	router := NewRouter()
	if err := router.AddDir(root, FileRoutesOptions{Modules: reg}); err != nil {
		t.Fatalf("AddDir: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "/sub", nil)
	rec := httptest.NewRecorder()
	router.Build().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	// Outer layout must keep Count=42, Enabled=true, and empty LeafOnly (no leaf leak backward).
	for _, want := range []string{
		`data-outer-site="GoSX"`,
		`data-outer-count="42"`,
		`data-outer-enabled="true"`,
		`data-page-site="GoSX"`,
		`data-page-count="0"`,
		`data-page-enabled="false"`,
		`data-page-subtitle=""`,
		`data-leaf-only="secret"`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing %q in body:\n%s", want, body)
		}
	}
	if strings.Contains(body, `data-outer-leak="secret"`) {
		t.Fatalf("leaf page props leaked backward into outer layout:\n%s", body)
	}

	// Verify struct-level explicit zero preservation via ExplicitFields.
	merged := forwardStrictStructProps(
		map[string]any{"SiteName": "GoSX", "Count": 42, "Enabled": true, "Subtitle": "DefaultSub"},
		explicitZeroPageProps{Count: 0, Enabled: false, Subtitle: "", explicit: map[string]bool{"Count": true, "Enabled": true, "Subtitle": true}},
	).(explicitZeroPageProps)
	if merged.SiteName != "GoSX" || merged.Count != 0 || merged.Enabled || merged.Subtitle != "" {
		t.Fatalf("explicit zero struct fields lost during forwarding: %+v", merged)
	}
}

func TestReplaceHTMLPlaceholdersDoesNotRescanInsertedPage(t *testing.T) {
	got, used := replaceHTMLPlaceholders("<div>{{slot}}</div>", map[string]string{"Slot": "<code>{{outlet}}</code>"}, defaultLayoutHTMLPlaceholders)
	if !used {
		t.Fatalf("expected placeholder to be reported used")
	}
	want := "<div><code>{{outlet}}</code></div>"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	if strings.Count(got, "{{outlet}}") != 1 {
		t.Fatalf("got %q, want exactly one {{outlet}}", got)
	}
}
