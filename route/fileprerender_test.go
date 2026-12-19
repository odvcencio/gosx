package route

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/action"
	"m31labs.dev/gosx/server"
)

func TestFilePrerenderAndLiveRouteUsePublicPageURLs(t *testing.T) {
	root := t.TempDir()
	writeRouteFile(t, root, "notes/route.config.json", `{"prerender":true}`)
	writeRouteFile(t, root, "notes/page.gsx", `package app

func Page() Node {
	return <main>
		<h1>{data.title}</h1>
		<p>{query.tab}</p>
		<form method="post" action={actionPath("save")}><button>Save</button></form>
	</main>
}
`)
	modules := NewFileModuleRegistry()
	if err := modules.Register(FileModuleFor("notes/page.gsx", FileModuleOptions{
		Load: func(*RouteContext, FilePage) (any, error) {
			return map[string]string{"title": "My notes"}, nil
		},
		Metadata: func(*RouteContext, FilePage, any) (server.Metadata, error) {
			return server.Metadata{MetadataBase: "https://example.test"}, nil
		},
		Actions: FileActions{"save": func(*action.Context) error { return nil }},
	})); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GOSX_STATIC_EXPORT_ONLY", "")
	for _, tc := range []struct{ name, export, marker, tab string }{
		{"prerender", "1", "load", "published"},
		{"live", "", "", "drafts"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("GOSX_STATIC_EXPORT", tc.export)
			router := NewRouter()
			if err := router.SetBasePath("/portal"); err != nil {
				t.Fatal(err)
			}
			router.SetLayout(func(ctx *RouteContext, body gosx.Node) gosx.Node {
				return server.HTMLDocument(ctx.Document("Notes", body))
			})
			if err := router.AddDir(root, FileRoutesOptions{Modules: modules}); err != nil {
				t.Fatal(err)
			}
			w := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/portal/notes?tab="+tc.tab+"&source=email", nil)
			router.Build().ServeHTTP(w, req)
			if w.Code != http.StatusOK || w.Header().Get("X-GoSX-Prerender") != tc.marker {
				t.Fatalf("status %d, headers %v", w.Code, w.Header())
			}
			body := w.Body.String()
			for _, want := range []string{
				`rel="canonical" href="https://example.test/portal/notes"`,
				`action="/portal/notes/__actions/save"`,
				`<h1>My notes</h1>`,
				`<p>` + tc.tab + `</p>`,
			} {
				if !strings.Contains(body, want) {
					t.Errorf("missing %q in %s", want, body)
				}
			}
		})
	}
}

func TestFileRoutesPrerenderUsesResolvedHooksBeforeLoading(t *testing.T) {
	for _, tc := range []struct {
		name, config          string
		load, actions, export bool
		staticOnly            bool
		reason                string
		want                  int
	}{
		{name: "static", export: true, want: 200},
		{name: "loader", load: true, export: true, want: 204},
		{name: "actions", actions: true, export: true, want: 204},
		{name: "opt-in-loader", load: true, config: `{"prerender":true}`, export: true, want: 200},
		{name: "opt-in-actions", actions: true, config: `{"prerender":true}`, export: true, want: 200},
		{name: "opt-out", config: `{"prerender":false}`, export: true, want: 204},
		{name: "static-only-loader", load: true, export: true, staticOnly: true, want: 200},
		{name: "static-only-actions", actions: true, export: true, staticOnly: true, want: 204, reason: "actions"},
		{name: "static-only-opt-out", load: true, config: `{"prerender":false}`, export: true, staticOnly: true, want: 204, reason: "config"},
		{name: "live-loader", load: true, want: 200},
		{name: "live-opt-out", load: true, config: `{"prerender":false}`, want: 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			exportEnv := ""
			if tc.export {
				exportEnv = "1"
			}
			t.Setenv("GOSX_STATIC_EXPORT", exportEnv)
			onlyEnv := ""
			if tc.staticOnly {
				onlyEnv = "1"
			}
			t.Setenv("GOSX_STATIC_EXPORT_ONLY", onlyEnv)
			root := t.TempDir()
			source := filepath.Join(root, "page.gsx")
			if err := os.WriteFile(source, []byte("package app\nfunc Page() Node { return <p>page</p> }\n"), 0600); err != nil {
				t.Fatal(err)
			}
			if tc.config != "" {
				if err := os.WriteFile(filepath.Join(root, "route.config.json"), []byte(tc.config), 0600); err != nil {
					t.Fatal(err)
				}
			}
			loads := 0
			opts := FileModuleOptions{}
			if tc.load {
				opts.Load = func(*RouteContext, FilePage) (any, error) { loads++; return nil, nil }
			}
			if tc.actions {
				opts.Actions = FileActions{"save": func(*action.Context) error { return nil }}
			}
			modules := NewFileModuleRegistry()
			if err := modules.Register(FileModuleFor(source, opts)); err != nil {
				t.Fatal(err)
			}
			router := NewRouter()
			if err := router.AddDir(root, FileRoutesOptions{Modules: modules, Render: func(*RouteContext, FilePage) (gosx.Node, error) { return gosx.Text("page"), nil }}); err != nil {
				t.Fatal(err)
			}
			w := httptest.NewRecorder()
			router.Build().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
			if w.Code != tc.want {
				t.Fatalf("status=%d want=%d", w.Code, tc.want)
			}
			if tc.want == 204 && (loads != 0 || w.Body.Len() != 0 || w.Header().Get("X-GoSX-Prerender") != "skip") {
				t.Fatalf("skipped page loaded or rendered: loads=%d headers=%v", loads, w.Header())
			}
			if tc.reason != "" && w.Header().Get("X-GoSX-Prerender-Reason") != tc.reason {
				t.Fatalf("skip reason = %q, want %q", w.Header().Get("X-GoSX-Prerender-Reason"), tc.reason)
			}
			if tc.load && tc.want == 200 && loads != 1 {
				t.Fatalf("loads=%d want=1", loads)
			}
			if tc.export && tc.load && tc.want == 200 && w.Header().Get("X-GoSX-Prerender") != "load" {
				t.Fatal("missing opted-in loader metadata")
			}
			if !tc.export && w.Header().Get("X-GoSX-Prerender") != "" {
				t.Fatal("export metadata leaked into live responses")
			}
		})
	}
}
