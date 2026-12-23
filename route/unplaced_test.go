package route_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/controller"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island/program"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/server"
)

const unplacedIsland = `package page

import (
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/signal"
)

//gosx:island
func Contact(props any) gosx.Node {
	count := signal.New(0)
	return <p>{props.phone}{count.Get()}</p>
}

`

const unplacedHead = "package page\n\nimport \"m31labs.dev/gosx\"\n\n"

const unplacedGuard = "func Guard(props any) gosx.Node {\n\treturn <div><If when={props.signedIn}>{children}</If></div>\n}\n\n"

type unplacedCase struct {
	files map[string]string
	// signedIn is what Load reports.
	signedIn bool
	// status defaults to 200.
	status      int
	want, never []string
	// resolved counts the deferred functions that must run.
	resolved int32
	load     func(*route.RouteContext, map[string]any)
	// loads replaces load for one file.
	loads map[string]func(*route.RouteContext, map[string]any) error
	// base mounts the app under a path.
	base  string
	bound func(*route.RouteContext) route.FileTemplateBindings
}

func serveUnplaced(t *testing.T, mode string, c unplacedCase) {
	t.Helper()
	for _, key := range []string{"GOSX_ENV", "APP_ENV", "ENV", "NODE_ENV", "GO_ENV", "GOSX_DEV"} {
		t.Setenv(key, "")
	}
	t.Setenv("GOSX_ENV", mode)
	dir := t.TempDir()
	modules := route.NewFileModuleRegistry()
	var resolved atomic.Int32
	for name, src := range c.files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(src), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := modules.Register(route.FileModuleFor(name, route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, _ route.FilePage) (any, error) {
				data := map[string]any{"signedIn": c.signedIn, "role": "guest"}
				if load := c.loads[name]; load != nil {
					if err := load(ctx, data); err != nil {
						return nil, err
					}
				} else if c.load != nil {
					c.load(ctx, data)
				}
				return data, nil
			},
			Bindings: func(ctx *route.RouteContext, _ route.FilePage, _ any) route.FileTemplateBindings {
				var out route.FileTemplateBindings
				if c.bound != nil {
					out = c.bound(ctx)
				}
				if out.Funcs == nil {
					out.Funcs = map[string]any{}
				}
				out.Funcs["section"] = func() gosx.Node {
					return ctx.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) {
						resolved.Add(1)
						return gosx.El("p", gosx.Text("SECRET-section")), nil
					})
				}
				if out.Components == nil {
					out.Components = map[string]any{}
				}
				out.Components["Bound"] = func(signedIn bool, children gosx.Node) gosx.Node {
					if !signedIn {
						return gosx.Text("SIGNIN")
					}
					return children
				}
				out.Components["Twice"] = func(children gosx.Node) gosx.Node { return gosx.Fragment(children, children) }
				return out
			},
		})); err != nil {
			t.Fatal(err)
		}
	}
	router := route.NewRouter()
	router.SetBasePath(c.base)
	router.SetLayout(func(ctx *route.RouteContext, body gosx.Node) gosx.Node {
		return server.HTMLDocument(ctx.Document("T", body))
	})
	if err := router.AddDir(dir, route.FileRoutesOptions{Modules: modules}); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	router.Build().ServeHTTP(w, httptest.NewRequest(http.MethodGet, c.base+"/account", nil))
	got := w.Body.String()
	status := c.status
	if status == 0 {
		status = http.StatusOK
	}
	if w.Code != status {
		t.Fatalf("status = %d, want %d:\n%s", w.Code, status, got)
	}
	for _, want := range c.want {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
	for _, never := range c.never {
		if strings.Contains(got, never) {
			t.Errorf("sent %q in:\n%s", never, got)
		}
	}
	if n := resolved.Load(); n != c.resolved {
		t.Errorf("deferred functions run = %d, want %d", n, c.resolved)
	}
}

func unplacedPage(body string) map[string]string {
	return map[string]string{"account/page.gsx": unplacedHead + unplacedGuard + "func Page() gosx.Node {\n\treturn <main>" + body + "</main>\n}\n"}
}

func unplacedIslandPage(body string) map[string]string {
	return map[string]string{"account/page.gsx": unplacedIsland + unplacedGuard + "func Page() gosx.Node {\n\treturn <main>" + body + "</main>\n}\n"}
}

// Children are rendered before a component decides to show them, so what that
// render registered must not be sent when the markup is dropped.
func TestDroppedMarkupSendsNothingItRegistered(t *testing.T) {
	const guarded = `<Guard signedIn={data.signedIn}>`
	badLayout := unplacedHead + "func Layout() gosx.Node {\n\tif !data.signedIn {\n\t\treturn <p>SIGNIN</p>\n\t}\n\treturn <section><Slot /></section>\n}\n"
	goodLayout := unplacedHead + "func Layout() gosx.Node {\n\treturn <section><If when={data.signedIn} fallback=\"SIGNIN\"><Slot /></If></section>\n}\n"
	withLayout := func(layout string, files map[string]string) map[string]string {
		files["account/layout.gsx"] = layout
		return files
	}
	refused := func(body, head string) map[string]string {
		return map[string]string{"account/page.gsx": head + "func isGuest(role string) bool { return true }\n\nfunc Page() gosx.Node {\n\treturn <main>" + body + "<If when={!isGuest(data.role)}><p>more</p></If></main>\n}\n"}
	}
	cases := map[string]unplacedCase{
		"island in guard": {
			files: unplacedIslandPage(guarded + `<Contact phone="SECRET" /></Guard>`),
			never: []string{"SECRET", "gosx-island-0", `"component":"Contact"`, `"islands":1`},
		},
		"island in shown guard": {
			files:    unplacedIslandPage(guarded + `<Contact phone="SECRET" /></Guard>`),
			signedIn: true,
			want:     []string{`"phone":"SECRET"`, `"islands":1`},
		},
		"island in bound guard": {
			files: unplacedIslandPage(`<Bound signedIn={data.signedIn}><Contact phone="SECRET" /></Bound>`),
			never: []string{"SECRET"},
		},
		"one island of two dropped": {
			files: unplacedIslandPage(guarded + `<Contact phone="SECRET" /></Guard><Contact phone="public" />`),
			want:  []string{`id="gosx-island-1"`, `"phone":"public"`, `"islands":1`},
			never: []string{"SECRET", `"id":"gosx-island-0"`},
		},
		"island in bad layout": {
			files: withLayout(badLayout, unplacedIslandPage(`<Contact phone="SECRET" />`)),
			never: []string{"SECRET"}, status: 500,
		},
		"island in good layout": {
			files: withLayout(goodLayout, unplacedIslandPage(`<Contact phone="SECRET" />`)),
			never: []string{"SECRET"}, status: 500,
		},
		"island then refused": {
			files:  refused(`<Contact phone="SECRET" />`, unplacedIsland),
			status: 500, never: []string{"SECRET", "gosx-island-0"},
		},
		"section in guard": {
			files: unplacedPage(guarded + `{section()}</Guard>`),
			never: []string{"SECRET", "gosx-deferred-1"},
		},
		"section in shown guard": {
			files:    unplacedPage(guarded + `{section()}</Guard>`),
			signedIn: true,
			want:     []string{`<div id="gosx-deferred-1" data-gosx-deferred>LOADING</div>`, "SECRET-section"},
			resolved: 1,
		},
		"section in bound guard": {
			files: unplacedPage(`<Bound signedIn={data.signedIn}>{section()}</Bound>`),
			never: []string{"SECRET"},
		},
		"section placed twice": {
			files:    unplacedPage(`<Twice>{section()}</Twice>`),
			want:     []string{"SECRET-section"},
			resolved: 1,
		},
		"section in bad layout": {
			files:  withLayout(badLayout, unplacedPage(`{section()}`)),
			status: 500, never: []string{"SECRET"},
		},
		"section in good layout": {
			files:  withLayout(goodLayout, unplacedPage(`{section()}`)),
			status: 500, never: []string{"SECRET"},
		},
		"section then refused": {
			files:  refused(`{section()}`, unplacedHead),
			status: 500, never: []string{"SECRET"},
		},
		"section from Load not placed": {
			files: unplacedPage(`<If when={data.signedIn}>{data.section}</If>`),
			load: func(ctx *route.RouteContext, data map[string]any) {
				data["section"] = ctx.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) { return gosx.Text("SECRET"), nil })
			},
			never: []string{"SECRET", "gosx-deferred-1"},
		},
		"text cannot keep a section or an island": {
			files: unplacedIslandPage(guarded + `{section()}<Contact phone="SECRET" /></Guard><p id={data.fake} title={data.quote}>{data.quote}</p>`),
			load: func(_ *route.RouteContext, data map[string]any) {
				data["fake"] = "gosx-island-0"
				data["quote"] = `<div id="gosx-island-0" data-gosx-island="Contact"></div><div id="gosx-deferred-1" data-gosx-deferred></div>`
			},
			never: []string{"SECRET"},
		},
		"section inside a section": {
			files: unplacedPage(`{data.outer}`),
			load: func(ctx *route.RouteContext, data map[string]any) {
				inner := ctx.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) { return gosx.Text("INNER-DONE"), nil })
				data["outer"] = ctx.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) { return inner, nil })
			},
			want: []string{"INNER-DONE"},
		},
		"island placed by a section": {
			files: unplacedPage(`{data.later}`),
			load: func(ctx *route.RouteContext, data map[string]any) {
				node := ctx.Runtime().Island(&program.Program{Name: "Widget", Nodes: []program.Node{{Kind: program.NodeElement, Tag: "p"}}}, map[string]any{"phone": "LATE"})
				data["later"] = ctx.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) { return node, nil })
			},
			want: []string{`"phone":"LATE"`},
		},
		"custom section id shared with a public one": {
			files: unplacedPage(guarded + `{data.secret}</Guard>{data.open}`),
			load: func(ctx *route.RouteContext, data map[string]any) {
				opts := server.DeferredOptions{ID: "cart"}
				data["secret"] = ctx.DeferWithOptions(opts, gosx.Text("LOADING"), func() (gosx.Node, error) { return gosx.Text("SECRET"), nil })
				data["open"] = ctx.DeferWithOptions(opts, gosx.Text("LOADING"), func() (gosx.Node, error) { return gosx.Text("public"), nil })
			},
			want: []string{"public"}, never: []string{"SECRET"},
		},
		"surface in guard": {
			files: unplacedPage(guarded + `<Surface name="Chart" id="chart" balance="SECRET" /></Guard><Surface name="Chart" id="chart" balance="demo" />`),
			want:  []string{`"balance":"demo"`, `"engines":1`},
			never: []string{"SECRET"},
		},
		"scene and video in guard": {
			files: unplacedPage(guarded + `<Scene3D label="SECRET" /><Video src="/SECRET.mp4" /></Guard>`),
			never: []string{"SECRET", `"engines":2`},
		},
		"worker in guard": {
			files: unplacedPage(guarded + `<Worker name="Sync" jsRef="/w.js" token="SECRET" /></Guard>`),
			never: []string{"SECRET"},
		},
		"worker in shown guard": {
			files:    unplacedPage(guarded + `<Worker name="Sync" jsRef="/w.js" token="SECRET" /></Guard>`),
			signedIn: true,
			want:     []string{`"token":"SECRET"`, `"engines":1`},
		},
		"error answer starts empty": {
			files:  refused(``, unplacedHead),
			status: 500,
			load: func(ctx *route.RouteContext, _ map[string]any) {
				ctx.Runtime().BindHub("feed", "/ws/SECRET-hub", nil)
				ctx.ManagedScript("/SECRET.js", server.ManagedScriptOptions{})
				ctx.Runtime().Controller(controller.Config{Name: "SECRET-controller"})
			},
			never: []string{"SECRET"},
		},
		"video in guard under a base path": {
			files: unplacedPage(guarded + `<Video src="/SECRET.mp4" poster="/SECRET.jpg" /></Guard>`),
			base:  "/app", never: []string{"SECRET"},
		},
		"scene in guard under a base path": {
			files: unplacedPage(guarded + `<Scene3D><Model src="/SECRET.glb" /></Scene3D></Guard>`),
			base:  "/app", never: []string{"SECRET"},
		},
		"a dropped twin does not take the shown one along": {
			files: unplacedPage(guarded + `<Surface name="Chart" id="chart" balance="demo" /></Guard><Bound signedIn={!data.signedIn}><Surface name="Chart" id="chart" balance="demo" /></Bound>`),
			want:  []string{`id="chart" data-gosx-engine="Chart" data-gosx-engine-id="gosx-engine-chart"`, `"engines":1`, `"balance":"demo"`},
		},
		"worker id from the address": {
			files: unplacedPage(`<Worker id={data.room} name="Sync" jsRef="/w.js" />`),
			load: func(_ *route.RouteContext, data map[string]any) {
				data["room"] = "x---><img src=x onerror=alert(1)>"
			},
			want: []string{`"component":"Sync"`}, never: []string{"<img"},
		},
		"worker in the overlay of a scene": {
			files: unplacedPage(`<Scene3D><Html><Worker name="Sync" jsRef="/w.js" token="public" /></Html></Scene3D>`),
			want:  []string{`"token":"public"`, `"engines":2`},
		},
		"worker in the overlay of a dropped scene": {
			files: unplacedPage(guarded + `<Scene3D><Html><Worker name="Sync" jsRef="/w.js" token="SECRET" /></Html></Scene3D></Guard>`),
			never: []string{"SECRET"},
		},
		"many sections": {
			files: unplacedPage(`<Each of={data.rows} as="row"><p>{row}</p></Each>`),
			load: func(ctx *route.RouteContext, data map[string]any) {
				rows := make([]gosx.Node, 300)
				for i := range rows {
					rows[i] = ctx.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) { return gosx.Text("ROW-" + strconv.Itoa(i) + "."), nil })
				}
				data["rows"] = rows
			},
			want: []string{"ROW-0.", "ROW-299."},
		},
		"an error answer keeps what its layout shows": {
			files: withLayout(unplacedIsland+"func Layout() gosx.Node {\n\treturn <section><Contact phone=\"layout\" /><Surface name=\"Chart\" id=\"chart\" balance=\"layout\" /><Slot /></section>\n}\n", refused(``, unplacedHead)),
			loads: map[string]func(*route.RouteContext, map[string]any) error{
				"account/layout.gsx": func(ctx *route.RouteContext, _ map[string]any) error {
					ctx.Runtime().BindHub("site", "/ws/site", nil)
					ctx.AddHead(gosx.RawHTML(`<meta name="site" content="layout">`))
					return nil
				},
				"account/page.gsx": func(ctx *route.RouteContext, _ map[string]any) error {
					ctx.Runtime().BindHub("feed", "/ws/SECRET-hub", nil)
					ctx.AddHead(gosx.RawHTML(`<meta name="note" content="SECRET-head">`))
					ctx.BodyAttrs("data-balance", "SECRET-body")
					ctx.SetMetadata(server.Metadata{Description: "SECRET-description"})
					_ = ctx.Engine(engine.Config{Name: "Sync", Kind: engine.KindWorker, Props: []byte(`{"token":"SECRET-worker"}`)}, gosx.Text(""))
					return nil
				},
			},
			status: 500,
			want:   []string{`"phone":"layout"`, `"balance":"layout"`, `"/ws/site"`, `<meta name="site"`, `"islands":1`},
			never:  []string{"SECRET"},
		},
		"a failed layout keeps what the outer one loaded": {
			files: map[string]string{
				"layout.gsx":         unplacedHead + "func Layout() gosx.Node {\n\treturn <section><Slot /></section>\n}\n",
				"account/layout.gsx": badLayout,
				"account/page.gsx":   unplacedHead + "func Page() gosx.Node {\n\treturn <p>ok</p>\n}\n",
			},
			loads: map[string]func(*route.RouteContext, map[string]any) error{
				"layout.gsx": func(ctx *route.RouteContext, _ map[string]any) error {
					ctx.Runtime().BindHub("site", "/ws/site", nil)
					return nil
				},
				"account/page.gsx": func(ctx *route.RouteContext, _ map[string]any) error {
					ctx.Runtime().BindHub("feed", "/ws/SECRET-hub", nil)
					return nil
				},
			},
			status: 500, want: []string{`"/ws/site"`}, never: []string{"SECRET"},
		},
		"an error page whose Load fails": {
			files: map[string]string{
				"account/page.gsx": refused(``, unplacedHead)["account/page.gsx"],
				"error.gsx":        unplacedHead + "func Page() gosx.Node {\n\treturn <p>sorry</p>\n}\n",
			},
			loads: map[string]func(*route.RouteContext, map[string]any) error{
				"error.gsx": func(ctx *route.RouteContext, _ map[string]any) error {
					ctx.Runtime().BindHub("feed", "/ws/SECRET-hub", nil)
					ctx.ManagedScript("/SECRET.js", server.ManagedScriptOptions{})
					return errors.New("no")
				},
			},
			status: 500, never: []string{"SECRET"},
		},
		"failed layout starts empty": {
			files:  withLayout(goodLayout, unplacedPage(`<p>ok</p>`)),
			status: 500,
			load: func(ctx *route.RouteContext, _ map[string]any) {
				ctx.Runtime().BindHub("feed", "/ws/SECRET-hub", nil)
			},
			never: []string{"SECRET"},
		},
	}
	// Both environments share the render, but not the error text.
	for _, mode := range []string{"development", "production"} {
		for name, c := range cases {
			t.Run(mode+"/"+name, func(t *testing.T) { serveUnplaced(t, mode, c) })
		}
	}
}

// A strict layout writes the manifest while it renders, before the component
// around the island has decided anything.
func TestDroppedIslandLeavesAnEarlyManifest(t *testing.T) {
	serveUnplaced(t, "production", unplacedCase{
		files: map[string]string{"account/page.gsx": unplacedIsland + `component Shell(props: ShellProps) {
	return <div><If cond={props.Show}>{children}</If>{slotPageHead}</div>
}

type ShellProps struct {
	Show bool
}

func Page() gosx.Node {
	return <main><Shell {...data.shell}><Contact phone="SECRET" /></Shell><Contact phone="public" /></main>
}
`},
		load:  func(_ *route.RouteContext, data map[string]any) { data["shell"] = struct{ Show bool }{} },
		want:  []string{`"phone":"public"`},
		never: []string{"SECRET"},
	})
}

// The links stand in the document apart from the manifest.
func TestDroppedSceneLeavesNoPreloadLink(t *testing.T) {
	for _, base := range []string{"", "/app"} {
		serveUnplaced(t, "production", unplacedCase{
			base: base,
			files: map[string]string{"account/page.gsx": unplacedIsland + `component Shell(props: ShellProps) {
	return <div>{slotPreloadHints}<If cond={props.Show}>{children}</If>{slotPageHead}</div>
}

type ShellProps struct {
	Show bool
}

func Page() gosx.Node {
	return <main><Shell {...data.shell}><Scene3D><Model src="/SECRET.glb" /></Scene3D></Shell><Contact phone="public" /></main>
}
`},
			load:  func(_ *route.RouteContext, data map[string]any) { data["shell"] = struct{ Show bool }{} },
			want:  []string{`"phone":"public"`},
			never: []string{"SECRET"},
		})
	}
}
