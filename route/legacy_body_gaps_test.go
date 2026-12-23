package route

import (
	"bytes"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"
	"weak"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/server"
)

const gapPublicMessage = "The server could not finish this section."

// gapPage is page.gsx with body inside <main>, after the declarations.
func gapPage(decls, body string) string {
	return repairPage(decls + "func Page() gosx.Node {\n\treturn <main>" + body + "</main>\n}\n")
}

func gapFiles(decls, body string) map[string]string {
	return map[string]string{"page.gsx": gapPage(decls, body)}
}

// gapWith returns page.gsx and its neighbours. Each neighbour gets the usual
// package clause and imports unless it brings its own.
func gapWith(body string, neighbours map[string]string) map[string]string {
	files := gapFiles("", body)
	for name, source := range neighbours {
		files[name] = repairPage(source)
	}
	return files
}

func gapOtherPackage(body string) string {
	return "package pages\n\nimport \"m31labs.dev/gosx\"\n\n" + body
}

// gapServed wants a page in development and in production that holds want and
// no SECRET. The log must not hold any of unlogged.
func gapServed(t *testing.T, modules *FileModuleRegistry, files map[string]string, want string, unlogged ...string) {
	t.Helper()
	for _, env := range []string{"development", "production"} {
		t.Setenv("GOSX_ENV", env)
		w, logs := serveRepair(t, "/", modules, files)
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), want) || strings.Contains(w.Body.String(), "SECRET") {
			t.Fatalf("%s: status=%d body=%s log=%s, want %s", env, w.Code, w.Body.String(), logs, want)
		}
		for _, text := range unlogged {
			if strings.Contains(logs, text) {
				t.Fatalf("%s: log holds %q: %s", env, text, logs)
			}
		}
	}
}

// gapRefused wants an error page in development and in production whose log
// holds every one of logged.
func gapRefused(t *testing.T, modules *FileModuleRegistry, files map[string]string, logged ...string) {
	t.Helper()
	for _, env := range []string{"development", "production"} {
		t.Setenv("GOSX_ENV", env)
		w, logs := serveRepair(t, "/", modules, files)
		if w.Code != http.StatusInternalServerError || strings.Contains(w.Body.String(), "SECRET") {
			t.Fatalf("%s: status=%d body=%s log=%s", env, w.Code, w.Body.String(), logs)
		}
		for _, text := range logged {
			if !strings.Contains(logs, text) {
				t.Fatalf("%s: log lacks %q: %s", env, text, logs)
			}
		}
	}
}

// gapBlank wants a value that is only shown: development fails and names the
// problem; production renders want and logs one line about it.
func gapBlank(t *testing.T, modules *FileModuleRegistry, files map[string]string, want, message string) {
	t.Helper()
	t.Setenv("GOSX_ENV", "development")
	if w, logs := serveRepair(t, "/", modules, files); w.Code != http.StatusInternalServerError || !strings.Contains(logs, message) {
		t.Fatalf("development: status=%d body=%s log=%s, want %q", w.Code, w.Body.String(), logs, message)
	}
	t.Setenv("GOSX_ENV", "production")
	w, logs := serveRepair(t, "/", modules, files)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), want) || strings.Contains(w.Body.String(), "SECRET") {
		t.Fatalf("production: status=%d body=%s log=%s, want %s", w.Code, w.Body.String(), logs, want)
	}
	if strings.Count(logs, "[gosx]") != 1 || !strings.Contains(logs, message) {
		t.Fatalf("production: want one log line with %q, got %q", message, logs)
	}
}

type gapFlag func() bool

func (gapFlag) String() string { return "yes" }

func gapData() map[string]any {
	return map[string]any{
		"name":    "bo",
		"yes":     true,
		"problem": errors.New("stored problem"),
		"flag":    gapFlag(func() bool { return true }),
		"docs":    []any{map[string]any{"title": "a"}, map[string]any{"title": "b"}},
		"list":    []string{"x", "y", "z"},
		"fns":     []any{func(s string) string { return "hi " + s }},
		"text":    "not a map",
		"uint":    uint(3),
		"float":   2.5,
		"words":   []string{"guest"},
		"object":  map[string]any{"role": "guest"},
		"broken":  gapUnreadable{},
	}
}

type gapStruct struct{ Name string }

type gapUnreadable struct{}

func (gapUnreadable) CheckedSpreadProps() (map[string]any, error) {
	return nil, errors.New("these props cannot be spread")
}

func gapModules(t *testing.T) *FileModuleRegistry {
	t.Helper()
	return repairModule(t, gapData(), FileTemplateBindings{
		Values: map[string]any{"maybe": nil},
		Funcs: map[string]any{
			"viewer":   func(string) (string, error) { return "", errors.New("no session") },
			"check":    func() error { return errors.New("no session") },
			"isAdmin":  func() bool { return false },
			"kind":     func(v any) string { return "kind" },
			"greet":    func(s string) string { return "hi " + s },
			"shows":    func(b bool) string { return fmt.Sprint(b) },
			"me":       func() gapStruct { return gapStruct{"bo"} },
			"takes":    func(gapStruct) string { return "taken" },
			"takesTwo": func(gapStruct, gapStruct) bool { return true },
			"takesAll": func(...gapStruct) string {
				return "all"
			},
			"echo":    func(s string) string { return s },
			"none":    func() (gapStruct, bool) { return gapStruct{}, false },
			"empty":   func() (gapStruct, bool) { return gapStruct{}, true },
			"partial": func() (gapStruct, bool) { return gapStruct{"part"}, false },
			"zero":    func() (int, bool) { return 0, false },
			"noted":   func() (gapStruct, string) { return gapStruct{}, "note" },
		},
	})
}

// Code that gosx check rejects fails in development, also in a part that does
// not run. Production reports only the part that runs.
func TestGapUnsupportedSyntaxInAHole(t *testing.T) {
	operator := "the & operator is not supported"
	gapBlank(t, nil, gapFiles("", `<p>{"a" + "b"[0:1]}</p>`), "<p>a</p>", "x[a:b] is not supported")
	gapBlank(t, nil, gapFiles("", `<p>{1i}</p>`), "<p></p>", "not supported")
	gapBlank(t, nil, gapFiles("", `<p>{func(){ return 1 }()}</p>`), "<p></p>", "calling a func literal")
	gapBlank(t, nil, gapFiles("", `<p title={a b}>x</p>`), "<p>x</p>", "not an expression a page can run")
	gapRefused(t, nil, gapFiles("", `<If when={1i}>SECRET</If>`), "not supported")
	for _, body := range []string{`<If when={false && (1 & 1) == 1}>SECRET</If>ok`, `<p>{true ? "ok" : 1 & 1}</p>`} {
		t.Setenv("GOSX_ENV", "development")
		if w, logs := serveRepair(t, "/", nil, gapFiles("", body)); w.Code != http.StatusInternalServerError || !strings.Contains(logs, operator) {
			t.Fatalf("development %s: status=%d log=%s", body, w.Code, logs)
		}
		t.Setenv("GOSX_ENV", "production")
		if w, logs := serveRepair(t, "/", nil, gapFiles("", body)); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "ok</") || logs != "" {
			t.Fatalf("production %s: status=%d body=%s log=%s", body, w.Code, w.Body.String(), logs)
		}
	}
}

func TestGapValuesThatAreNotConditions(t *testing.T) {
	modules := gapModules(t)
	gapRefused(t, modules, gapFiles("", `<If when={false != isAdmin}>SECRET</If>`), "compared with nil")
	gapRefused(t, modules, gapFiles("", `<If when={true ? check() : false}>SECRET</If>`), "returns an error")
	gapRefused(t, modules, gapFiles("", `<If when={shows(isAdmin) == "true"}>SECRET</If>`), "cannot be called")
	for _, tc := range []struct{ body, want string }{
		// An error that Load returned as data is a value like any other.
		{`<If when={data.problem}>known</If>`, "<main>known</main>"},
		{`<If title={isAdmin()} when={data.problem}>known</If>`, "<main>known</main>"},
		{`<If when={data.flag}>yes</If>`, "<main>yes</main>"},
		{`<If when={data.gone == data.other}>same</If>`, "<main>same</main>"},
		{`<If when={data.gone}>SECRET</If>ok`, "<main>ok</main>"},
		{`<If when={maybe()}>SECRET</If>ok`, "<main>ok</main>"},
		{`<p>{false ? "SECRET" : "no"}</p>`, "<p>no</p>"},
		{`<p>{kind(isAdmin)}</p>`, "<p>kind</p>"},
	} {
		gapServed(t, modules, gapFiles("", tc.body), tc.want)
	}
}

// What a page cannot run is an error that says why. A value that is only shown
// stays blank in production with one log line.
func TestGapShownProblemsStayBlankWithOneLine(t *testing.T) {
	modules := gapModules(t)
	helper := "func helper() string {\n\treturn \"SECRET\"\n}\n\n"
	for name, tc := range map[string]struct{ body, want, message string }{
		"struct index":    {`<p>{me()["Name"]}</p>`, "<p></p>", "cannot be indexed"},
		"append to text":  {`<p>{append("x", "a")}</p>`, "<p></p>", "append() needs a slice"},
		"bad element":     {`<p>{[]int{isAdmin}}</p>`, "<p></p>", "cannot be an element of a []int"},
		"arity":           {`<p>{"abc".toUpper("x")}</p>`, "<p></p>", "takes 0 arguments, got 1"},
		"no arguments":    {`<p>{append()}</p>`, "<p></p>", "append() is not bound"},
		"not a func":      {`<p>{me().Name()}</p>`, "<p></p>", "not a function or method"},
		"no such field":   {`<p>{me().Nmae}</p>`, "<p></p>", "no field or method Nmae"},
		"method not call": {`<p>{data.name.toUpper}</p>`, "<p></p>", "is a method; call it"},
		"spread call":     {`<p>{echo("x"...)}</p>`, "<p></p>", "a call with ... is not supported"},
		"wrong count":     {`<p>{takes(data.gone, data.gone)}</p>`, "<p></p>", "cannot be called with these 2 arguments"},
		"wrong type":      {`<p>{takes("x")}</p>`, "<p></p>", "cannot be called with these 1 arguments"},
		"file func":       {`<p>{helper()}</p>`, "<p></p>", "helper"},
		"in a loop":       {`<Each of={data.list} as="x"><p>{helper()}</p></Each>`, "<p></p><p></p><p></p>", "helper"},
		"in a map":        {`<ul>{data.docs.map(func(d) { return helper() })}</ul>`, "<ul>", "helper"},
	} {
		t.Run(name, func(t *testing.T) {
			gapBlank(t, modules, gapFiles(helper, tc.body), tc.want, tc.message)
		})
	}
	t.Run("imported name", func(t *testing.T) {
		src := "package page\n\nimport \"example.test/app/auth\"\n\nfunc Page() Node {\n\treturn <main><p>{auth()}</p></main>\n}\n"
		gapBlank(t, nil, map[string]string{"page.gsx": src}, "<p></p>", "auth")
	})
}

// Missing data is no mistake: a value that is only shown stays empty, without
// a log line.
func TestGapMissingDataIsSilent(t *testing.T) {
	modules := gapModules(t)
	for _, tc := range []struct{ body, want string }{
		{`<p>{append(data.gone, "a")}</p>`, "<p></p>"},
		{`<p>{maybe()}</p>`, "<p></p>"},
	} {
		gapServed(t, modules, gapFiles("", tc.body), tc.want, "[gosx]")
	}
}

// An argument of a call decides what the call answers.
func TestGapArgumentsDecide(t *testing.T) {
	modules := gapModules(t)
	gapRefused(t, modules, gapFiles("", `<p>{len(viewer("x"))} results</p>`), "no session")
	gapRefused(t, modules, gapFiles("", `<If when={!takesTwo(data.gone, data.name)}>SECRET</If>`), "cannot be called")
	for _, body := range []string{
		`{data.docs.filter(func(d) { return isAdmin }).map(func(d) { return "SECRET" })}`,
		`{data.docs.find(func(d) { return isAdmin }) != nil && "SECRET"}`,
	} {
		gapRefused(t, modules, gapFiles("", body), "a function is neither true nor false")
	}
	decls := "func hidden() bool {\n\treturn true\n}\n\n"
	gapRefused(t, modules, gapFiles(decls, `{data.docs.filter(func(d) { return hidden() }).map(func(d) { return "SECRET" })}ok`), "hidden")
}

// Calls and literals that a page can run.
func TestGapExpressionsThatRun(t *testing.T) {
	modules := gapModules(t)
	for _, tc := range []struct{ body, want string }{
		{`{append([]int{1}, 2)}`, "[1, 2]"},
		{`{data.fns[0]("bo")}`, "hi bo"},
		{`{greet("bo")}`, "hi bo"},
		{`{data.docs.filter(func(d) { return d.title != "b" }).map(func(d) { return d.title })}`, "[a]"},
		{`{data.docs.filter(func(d) { d.title != "a" }).map(func(d) { d.title })}`, "[b]"},
		{`{data.docs.find(func(d) { return d.title == "b" }).title}`, "b"},
		{`<If when={empty()}>found</If>`, "found"},
		{`<If when={none()}>SECRET</If>ok`, "ok"},
		{`{partial().Name}`, "part"},
		{`{zero()}`, "0"},
		{`<If when={noted()}>noted</If>`, "noted"},
	} {
		gapServed(t, modules, gapFiles("", tc.body), "<main>"+tc.want+"</main>")
	}
	for _, src := range []string{
		"package page\n\nfunc Page() Node {\n\treturn <main>{title}ok</main>\n}\n",
		"package page\n\nimport . \"example.test/auth\"\n\nfunc Page() Node {\n\treturn <main>{title}ok</main>\n}\n",
		// A file may import packages and still read the page's own values.
		"package page\n\nimport \"example.test/app/auth\"\n\nfunc Page() Node {\n\treturn <main>{request.Method}{data.Name}ok</main>\n}\n",
	} {
		gapServed(t, nil, map[string]string{"page.gsx": src}, "ok</main>")
	}
}

// Without bindings, a program still has the page's own functions and the values
// that its caller gives.
func TestGapProgramWithoutFile(t *testing.T) {
	t.Setenv("GOSX_ENV", "development")
	render := func(src string, env ProgramRenderEnv) (string, error) {
		prog, err := gosx.Compile([]byte(src))
		if err != nil {
			t.Fatal(err)
		}
		return RenderProgramComponent(prog, "Page", env)
	}
	for _, tc := range []struct {
		src, want string
		env       ProgramRenderEnv
	}{
		{gapPage("", `{asset("/a.css")}`), "/a.css", ProgramRenderEnv{}},
		{gapPage("", `<Link href="/x">go</Link>`), `href="/x"`, ProgramRenderEnv{}},
		{gapPage("", `<Unknown />ok`), "ok</main>", ProgramRenderEnv{}},
		{gapPage("", `<ui.Unknown />ok`), "ok</main>", ProgramRenderEnv{}},
		{"package page\n\nimport \"example.test/app/user\"\n\nfunc Page() Node {\n\treturn <main>{user.Name}</main>\n}\n", "<main>bo</main>", ProgramRenderEnv{Values: map[string]any{"user": map[string]any{"Name": "bo"}}}},
	} {
		if html, err := render(tc.src, tc.env); err != nil || !strings.Contains(html, tc.want) {
			t.Errorf("%s: html=%s err=%v, want %s", tc.src, html, err, tc.want)
		}
	}
}

// Such a program has no folder, so files in the working directory are not its
// neighbours.
func TestGapProgramFromTextHasNoNeighbours(t *testing.T) {
	dir := t.TempDir()
	writeRouteFile(t, dir, "guard.gsx", repairPage("func Guard(props any) gosx.Node {\n\treturn <div></div>\n}\n"))
	t.Chdir(dir)
	prog, err := gosx.Compile([]byte(gapPage("", `<Guard>inside</Guard>`)))
	if err != nil {
		t.Fatal(err)
	}
	if html, err := RenderProgramComponent(prog, "Page", ProgramRenderEnv{}); err != nil || !strings.Contains(html, "inside") {
		t.Fatalf("html=%s err=%v", html, err)
	}
}

// A Go name of the file wins over the page's built-in names, also when the
// page's module binds other names.
func TestGapGoNamesWinOverRequestNamesWithBindings(t *testing.T) {
	modules := gapModules(t)
	for _, src := range []string{
		"package page\n\nimport \"example.test/app/user\"\n\nfunc Page() Node {\n\treturn <main><If when={!user.Guest}><p>SECRET</p></If></main>\n}\n",
		"var session = true\n\nfunc Page() gosx.Node {\n\treturn <main><If when={!session}><p>SECRET</p></If></main>\n}\n",
		"const request = \"locked\"\n\nfunc Page() gosx.Node {\n\treturn <main><If when={request != \"locked\"}><p>SECRET</p></If></main>\n}\n",
	} {
		gapRefused(t, modules, map[string]string{"page.gsx": repairPage(src)}, "which this file declares or imports in Go")
	}
}

// An exported name of a dot import or an imported package's own name has no
// value without a binding.
func TestGapImportedNamesReadWithoutCall(t *testing.T) {
	for _, src := range []string{
		"package page\n\nimport . \"example.test/auth\"\n\nfunc Page() Node {\n\treturn <main><If when={!Guest}><p>SECRET</p></If></main>\n}\n",
		"package page\n\nimport \"example.test/app/auth\"\n\nfunc Page() Node {\n\treturn <main><If when={!auth}><p>SECRET</p></If></main>\n}\n",
	} {
		gapRefused(t, nil, map[string]string{"page.gsx": src}, "which this file declares or imports in Go")
	}
}

// Looking a tag up among the bindings is not reading its import.
func TestGapChildlessTagOfAnImportKeepsThePlaceholder(t *testing.T) {
	src := "package page\n\nimport ui \"example.test/app/ui\"\n\nfunc Page() Node {\n\treturn <main><ui.Badge />ok</main>\n}\n"
	gapServed(t, nil, map[string]string{"page.gsx": src}, "ok</main>", "which this file declares")
}

// A Go parameter that a call does not set says how to set it.
func TestGapUnsetParameterSaysHowToPassIt(t *testing.T) {
	attribute := "pass it as an attribute called "
	for name, param := range map[string]string{
		"scalar":   "label string",
		"pointer":  "label *string",
		"slice":    "label []string",
		"variadic": "label ...string",
		"map":      "label map[string]string",
		"func":     "label func() string",
		"node":     "label gosx.Node",
		"dot node": "label Node",
		"error":    "label error",
		"second":   "props any, label Theme",
	} {
		t.Run(name, func(t *testing.T) {
			src := "func Row(" + param + ") gosx.Node {\n\treturn <li>{label}</li>\n}\n\n"
			gapBlank(t, nil, gapFiles(src, `<Row />`), "<li></li>", attribute+"label")
		})
	}
	gapBlank(t, nil, gapFiles("func Row(p Theme) gosx.Node {\n\treturn <li>{p}</li>\n}\n\n", `<Row />`), "<li></li>", "read the attributes from props")
}

// A spread that cannot be read is reported where its value is read. The
// caller's value of the same name does not take its place.
func TestGapBrokenSpreadIsNotReplacedByTheCallersValue(t *testing.T) {
	src := "func Row(label string) gosx.Node {\n\treturn <li>{label}</li>\n}\n\n"
	gapRefused(t, gapModules(t), gapFiles(src, `<Each of={[]string{"SECRET"}} as="label"><Row {...data.broken} /></Each>`), "these props cannot be spread")
}

// What a page shows of an element, a built-in or an undeclared tag is only
// shown.
func TestGapAttributesThatAreOnlyShown(t *testing.T) {
	helper := "func helper() string {\n\treturn \"x\"\n}\n\n"
	for _, body := range []string{
		`<Link href="/x" title={helper()}>a</Link>`,
		`<Unknown title={helper()} />`,
		`<title>{helper()}</title>`,
	} {
		gapBlank(t, nil, gapFiles(helper, body), "<main>", "helper")
	}
}

// The text of a TextBlock comes from its children.
func TestGapTextOfATextBlock(t *testing.T) {
	part := "func Part() gosx.Node {\n\treturn <b>part</b>\n}\n\n"
	isle := "//gosx:island\nfunc Isle() gosx.Node {\n\treturn <b>isle</b>\n}\n\n"
	link := "func Link() gosx.Node {\n\treturn <b><Link href=\"/x\">inner</Link>after</b>\n}\n\n"
	modules := gapModules(t)
	for name, tc := range map[string]struct{ decls, body, want string }{
		"own component": {part, `<TextBlock>a <Part /> b</TextBlock>`, "a part b"},
		"island":        {isle, `<TextBlock>a<Isle />b</TextBlock>`, "ab"},
		"engine":        {"//gosx:engine surface\nfunc Motor() gosx.Node {\n\treturn <canvas>no</canvas>\n}\n\n", `<TextBlock>a<Motor />b</TextBlock>`, "ab"},
		"unknown":       {"", `<TextBlock>a<Nothing />b</TextBlock>`, "ab"},
		"wraps builtin": {link, `<TextBlock>a<Link />b</TextBlock>`, "aafterb"},
		"conditional":   {"", `<TextBlock>{data.yes && <b>yes</b>}</TextBlock>`, "yes"},
		"condition off": {"", `<TextBlock>a{data.gone && <b>no</b>}b</TextBlock>`, "ab"},
	} {
		t.Run(name, func(t *testing.T) {
			gapServed(t, modules, gapFiles(tc.decls, tc.body), `data-gosx-text-layout-source="`+tc.want+`"`)
		})
	}
	helper := "func helper() string {\n\treturn \"x\"\n}\n\n"
	for _, body := range []string{
		`<TextBlock>a{helper()}b</TextBlock>`,
		`<TextBlock>a{data.gone ? <b>no</b> : helper()}b</TextBlock>`,
	} {
		t.Setenv("GOSX_ENV", "production")
		w, logs := serveRepair(t, "/", nil, gapFiles(helper, body))
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `data-gosx-text-layout-source="ab"`) {
			t.Errorf("%s: status=%d body=%s log=%s", body, w.Code, w.Body.String(), logs)
		}
	}
}

// gapScene renders a page and returns the scene that its <Scene3D> built,
// with the markup that stands in for it.
func gapScene(t *testing.T, body string) string {
	t.Helper()
	root := t.TempDir()
	writeRouteFile(t, root, "page.gsx", gapPage("", body))
	env := newFileRenderEnv(nil, FilePage{})
	env.values["data"] = gapData()
	scene := ""
	env.renderEngine = func(cfg engine.Config, fallback gosx.Node) gosx.Node {
		scene = string(cfg.Props) + gosx.RenderHTML(fallback)
		return fallback
	}
	if _, err := renderFileNode(filepath.Join(root, "page.gsx"), fileRenderOptions{EvalEnv: env}); err != nil {
		t.Fatal(err)
	}
	return scene
}

func TestGapConditionsInsideAScene(t *testing.T) {
	scene := gapScene(t, `<Scene3D><If when={data.yes}><Mesh id="shown-mesh" /></If><If when={data.gone}><Mesh id="hidden-mesh" /></If></Scene3D>`)
	if !strings.Contains(scene, "shown-mesh") || strings.Contains(scene, "hidden-mesh") {
		t.Errorf("objects: %s", scene)
	}
	scene = gapScene(t, `<Scene3D><If when={data.yes}><p>fallback-on</p></If><If when={data.gone}><p>fallback-off</p></If></Scene3D>`)
	if !strings.Contains(scene, "fallback-on") || strings.Contains(scene, "fallback-off") {
		t.Errorf("fallback: %s", scene)
	}
}

// A server error must not inherit what the page told caches.
func TestGapServerErrorDropsThePageCacheState(t *testing.T) {
	for name, fail := range map[string]bool{"page": false, "error": true} {
		t.Run(name, func(t *testing.T) {
			modules := NewFileModuleRegistry()
			if err := modules.Register(FileModuleFor("page.gsx", FileModuleOptions{
				Load: func(ctx *RouteContext, _ FilePage) (any, error) {
					ctx.CacheState().SetPolicy(server.PublicCache(time.Hour))
					ctx.CacheState().SetETag(`"v1"`)
					return map[string]any{"fail": fail}, nil
				},
				Bindings: func(*RouteContext, FilePage, any) FileTemplateBindings {
					return FileTemplateBindings{Funcs: map[string]any{"run": func(fail bool) (bool, error) {
						if fail {
							return false, errors.New("no session")
						}
						return true, nil
					}}}
				},
			})); err != nil {
				t.Fatal(err)
			}
			t.Setenv("GOSX_ENV", "production")
			w, logs := serveRepair(t, "/", modules, gapFiles("", `<If when={run(data.fail)}>ok</If>`))
			cache, etag := w.Header().Get("Cache-Control"), w.Header().Get("ETag")
			if !fail && (w.Code != http.StatusOK || !strings.Contains(cache, "public") || etag != `"v1"`) {
				t.Fatalf("status=%d Cache-Control=%q ETag=%q log=%s", w.Code, cache, etag, logs)
			}
			if fail && (w.Code != http.StatusInternalServerError || cache != "no-store" || etag != "") {
				t.Fatalf("status=%d Cache-Control=%q ETag=%q log=%s", w.Code, cache, etag, logs)
			}
		})
	}
}

// The refusal names file, line, column and the hint, in the log of development
// and of production. A visitor of production sees neither.
func TestGapRefusalNamesPlaceAndHint(t *testing.T) {
	guard := "func Guard(props any) gosx.Node {\n\tif !props.open {\n\t\treturn <p>no</p>\n\t}\n\treturn <div>{props.Children}</div>\n}\n"
	use := `<Guard><p>SECRET</p></Guard>`
	for name, tc := range map[string]struct {
		files map[string]string
		file  string
		line  int
	}{
		"same file":  {gapFiles(guard+"\n", use), "page.gsx", 9},
		"neighbour":  {gapWith(use, map[string]string{"guard.gsx": guard}), "guard.gsx", 9},
		"unrendered": {gapWith(use, map[string]string{"guard.gsx": "func Guard(props any) gosx.Node {\n\treturn (<p>no</p>)\n}\n"}), "guard.gsx", 8},
	} {
		t.Run(name, func(t *testing.T) {
			place := regexp.MustCompile(regexp.QuoteMeta(tc.file) + fmt.Sprintf(`:%d:\d+`, tc.line))
			for _, env := range []string{"development", "production"} {
				t.Setenv("GOSX_ENV", env)
				w, logs := serveRepair(t, "/", nil, tc.files)
				if w.Code != http.StatusInternalServerError || !place.MatchString(logs) || !strings.Contains(logs, " (") || !strings.Contains(logs, "gosx compile") {
					t.Fatalf("%s: status=%d log=%s, want %s", env, w.Code, logs, place)
				}
				if env == "production" && (strings.Contains(w.Body.String(), ".gsx") || strings.Contains(w.Body.String(), "gosx compile")) {
					t.Fatalf("production body=%s", w.Body.String())
				}
			}
		})
	}
}

type gapPublic struct{}

func (gapPublic) Error() string         { return "quota of table seven" }
func (gapPublic) PublicMessage() string { return "Try again later." }

// Errors of a program render keep a message that is safe to show, their own if
// they have one. A RenderProfileError keeps its type.
func TestGapProgramRenderErrors(t *testing.T) {
	render := func(src string, env ProgramRenderEnv) error {
		prog, err := gosx.Compile([]byte(src))
		if err != nil {
			t.Fatal(err)
		}
		_, err = RenderProgramComponent(prog, "Page", env)
		return err
	}
	publicMessage := func(err error) string {
		var public server.PublicError
		if errors.As(err, &public) {
			return public.PublicMessage()
		}
		return ""
	}
	t.Setenv("GOSX_ENV", "production")
	decides := gapPage("", `<If when={!gapUnbound()}>x</If>`)
	if err := render(decides, ProgramRenderEnv{}); publicMessage(err) != gapPublicMessage || !strings.Contains(err.Error(), "gapUnbound") {
		t.Errorf("unbound call: %v", err)
	}
	failing := ProgramRenderEnv{Funcs: map[string]any{"run": func() (bool, error) { return false, errors.New("table seven is gone") }}}
	err := render(gapPage("", `<If when={run()}>x</If>`), failing)
	if publicMessage(err) != gapPublicMessage || !strings.Contains(err.Error(), "run() failed: table seven is gone") {
		t.Errorf("failed call: %v", err)
	}
	var located *RenderError
	if !errors.As(err, &located) || located.Span.StartLine == 0 {
		t.Errorf("failed call has no position: %#v", err)
	}
	own := ProgramRenderEnv{Funcs: map[string]any{"Card": func(map[string]any) (string, error) { return "", gapPublic{} }}}
	if err := render(gapPage("", `<Card />`), own); publicMessage(err) != "Try again later." {
		t.Errorf("own public message: %v", err)
	}
	profile := &RenderProfile{Validate: func(*ir.Program) []ir.Diagnostic { return []ir.Diagnostic{{Message: "not allowed"}} }}
	err = render(gapPage("", `ok`), ProgramRenderEnv{Profile: profile})
	if _, ok := err.(*RenderProfileError); !ok {
		t.Errorf("profile error has type %T", err)
	}
}

// An application's own Render gets an error that is safe to show.
func TestGapFileRendererErrorHasPublicMessage(t *testing.T) {
	t.Setenv("GOSX_ENV", "production")
	root := t.TempDir()
	writeRouteFile(t, root, "page.gsx", gapPage("", `<If when={!gapUnbound()}>x</If>`))
	_, err := DefaultFileRenderer(nil, FilePage{FilePath: filepath.Join(root, "page.gsx")})
	var public server.PublicError
	if !errors.As(err, &public) || public.PublicMessage() != gapPublicMessage {
		t.Fatalf("err = %v", err)
	}
}

// A line about a failed call is logged once, however often the page is shown.
func TestGapFailedCallIsLoggedOnce(t *testing.T) {
	t.Setenv("GOSX_ENV", "production")
	var logs bytes.Buffer
	log.SetOutput(&logs)
	defer log.SetOutput(os.Stderr)
	root := t.TempDir()
	writeRouteFile(t, root, "page.gsx", gapPage("", `<p>{viewer("x")}</p>`))
	router := NewRouter()
	if err := router.AddDir(root, FileRoutesOptions{Modules: gapModules(t)}); err != nil {
		t.Fatal(err)
	}
	handler := router.Build()
	for range 3 {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "<p></p>") {
			t.Fatalf("status=%d body=%s log=%s", w.Code, w.Body.String(), logs.String())
		}
	}
	if strings.Count(logs.String(), "no session") != 1 {
		t.Fatalf("log = %q", logs.String())
	}
}

// Nothing of a failed render runs on.
func TestGapFailedRenderCallsNothingMore(t *testing.T) {
	calls := 0
	modules := repairModule(t, nil, FileTemplateBindings{Funcs: map[string]any{
		"check": func() error { return errors.New("no session") },
		"audit": func() string { calls++; return "" },
	}})
	gapRefused(t, modules, gapFiles("", `<p><If when={check()}>x</If></p><p>{audit()}</p>`), "returns an error")
	if calls != 0 {
		t.Fatalf("audit ran %d times", calls)
	}
}

func TestGapUnknownTags(t *testing.T) {
	for _, env := range []string{"development", "production"} {
		t.Run(env, func(t *testing.T) {
			t.Setenv("GOSX_ENV", env)
			w, logs := serveRepair(t, "/", nil, gapFiles("", `<Each of={[]string{"a", "b"}} as="x"><Mystery>shown</Mystery></Each>`))
			if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "shown") {
				t.Fatalf("status=%d body=%s log=%s", w.Code, w.Body.String(), logs)
			}
			if strings.Count(logs, "nothing declares or binds component Mystery") != 1 {
				t.Fatalf("log = %q", logs)
			}
		})
	}
	// A tag that only Go declares keeps the placeholder while it has nothing
	// to guard.
	for _, imp := range []string{`. "example.test/auth"`, `Badge "example.test/auth"`} {
		src := "package page\n\nimport " + imp + "\n\nfunc Page() Node {\n\treturn <main><Badge />ok</main>\n}\n"
		gapServed(t, nil, map[string]string{"page.gsx": src}, `data-gosx-component="Badge"`)
	}
}

func TestGapContentOfAGoNameNeedsABinding(t *testing.T) {
	for name, src := range map[string]string{
		"dot import": "package page\n\nimport . \"example.test/auth\"\n\nfunc Page() Node {\n\treturn <main><Guard><p>SECRET</p></Guard></main>\n}\n",
		"alias":      "package page\n\nimport Guard \"example.test/auth\"\n\nfunc Page() Node {\n\treturn <main><Guard><p>SECRET</p></Guard></main>\n}\n",
	} {
		t.Run(name, func(t *testing.T) {
			gapRefused(t, nil, map[string]string{"page.gsx": src}, "no binding provides it")
		})
	}
	// A refused page is not also reported as an unknown tag.
	t.Setenv("GOSX_ENV", "production")
	_, logs := serveRepair(t, "/", nil, gapFiles("", `<If when={!gapUnbound()}>x</If><Stranger>y</Stranger>`))
	if strings.Contains(logs, "nothing declares") {
		t.Fatalf("log = %q", logs)
	}
}

// An engine of the file is no inline component. Its tag is a placeholder that
// does not run the engine's code, so it must not show what that code may guard.
func TestGapEngineTagShowsNoContent(t *testing.T) {
	plain := "//gosx:engine surface\nfunc Motor() gosx.Node {\n\treturn <canvas />\n}\n\n"
	guard := "//gosx:engine surface\nfunc Motor(props any) gosx.Node {\n\tif !data.signedIn {\n\t\treturn <canvas>no</canvas>\n\t}\n\treturn <canvas>{props.Children}</canvas>\n}\n\n"
	call := "//gosx:engine surface\nfunc Motor(props any) gosx.Node {\n\trequireLogin()\n\treturn <canvas>{props.Children}</canvas>\n}\n\n"
	gapServed(t, nil, gapFiles(plain, `<Motor />`), `data-gosx-component="Motor"`, "nothing declares")
	for name, engine := range map[string]string{"plain": plain, "early return": guard, "call": call} {
		t.Run(name, func(t *testing.T) {
			gapRefused(t, nil, gapFiles(engine, `<Motor><p>SECRET</p></Motor>`), "no binding provides it")
		})
	}
}

// A component that cannot be the page does not fail the file.
func TestGapRefusedIslandOrEngineIsNotThePage(t *testing.T) {
	// An island with such a return does not compile, so it has a lost local.
	for _, widget := range []string{
		"//gosx:island\nfunc Widget() gosx.Node {\n\tx := \"1\"\n\treturn <p>{x}</p>\n}\n",
		"//gosx:engine surface\nfunc Widget() gosx.Node {\n\tif data.ready {\n\t\treturn <canvas />\n\t}\n\treturn <canvas />\n}\n",
	} {
		src := "func Home() gosx.Node {\n\treturn <main>home</main>\n}\n\n" + widget
		gapServed(t, nil, map[string]string{"page.gsx": repairPage(src)}, "<main>home</main>")
	}
	gapRefused(t, nil, map[string]string{"page.gsx": repairPage("type T struct{}\n")}, "no components found")
}

// The page renderer and the island would drop the statement, so neither renders
// the island.
func TestGapIslandWithALostDeclarationIsRefused(t *testing.T) {
	isle := "//gosx:island\nfunc Counter() gosx.Node {\n\tlabel := \"x\"\n\treturn <b>SECRET{label}</b>\n}\n"
	gapRefused(t, nil, gapFiles(isle+"\n", `<Counter />`), "statement before return")
	gapRefused(t, nil, gapWith(`<Counter />`, map[string]string{"counter.gsx": isle}), "statement before return")
}

// <Slot> stays the layout's slot when the layout file declares an island of the
// name or a func that does not lower.
func TestGapLayoutSlot(t *testing.T) {
	page := repairPage("func Page() gosx.Node {\n\treturn <p>content</p>\n}\n")
	layout := "func Layout() gosx.Node {\n\treturn <main><Slot /></main>\n}\n"
	for name, slot := range map[string]string{
		"island":     "//gosx:island\nfunc Slot() gosx.Node {\n\treturn <b>SECRET</b>\n}\n\n",
		"unrendered": "func Slot() gosx.Node {\n\treturn (<b>SECRET</b>)\n}\n\n",
	} {
		t.Run(name, func(t *testing.T) {
			gapServed(t, nil, map[string]string{"page.gsx": page, "layout.gsx": repairPage(slot + layout)}, "<main><p>content</p></main>")
		})
	}
}

// A strict island of the name leaves the slot to the layout too.
func TestGapLayoutSlotBesideAStrictIsland(t *testing.T) {
	page := repairPage("func Page() gosx.Node {\n\treturn <p>content</p>\n}\n")
	layout := repairPage("var _ gosx.Node\n\n//gosx:island\ncomponent Slot() {\n\treturn <b>SECRET</b>\n}\n\ncomponent Layout() {\n\treturn <main><Slot /></main>\n}\n")
	gapServed(t, nil, map[string]string{"page.gsx": page, "layout.gsx": layout}, "<main><p>content</p></main>")
}

// The page does not run a file's own len or append, and must not answer with the
// built-in one instead.
func TestGapOwnLenAndAppendAreNotTheBuiltins(t *testing.T) {
	for name, c := range map[string]struct{ decl, when string }{
		"len":    {"func len(v any) int {\n\treturn 0\n}\n\n", `len(data.items) > 0`},
		"append": {"func append(list any, item string) []string {\n\treturn nil\n}\n\n", `append(data.items, "x")`},
	} {
		t.Run(name, func(t *testing.T) {
			files := gapFiles(c.decl, `<If when={`+c.when+`}><p>SECRET</p></If>`)
			gapRefused(t, nil, files, `cannot call or read "`+name+`"`)
			bound := repairModule(t, gapData(), FileTemplateBindings{Funcs: map[string]any{name: func(any, ...string) int { return 0 }}})
			gapServed(t, bound, files, "<main></main>")
		})
	}
}

// Three results cannot fill one bool of a props struct.
func TestGapSeveralResultsFillNoBoolField(t *testing.T) {
	type guardProps struct {
		SignedIn bool
		Children gosx.Node
	}
	modules := repairModule(t, gapData(), FileTemplateBindings{
		Funcs: map[string]any{"plan": func() (bool, string, bool) { return false, "x", false }},
		Components: map[string]any{"Guard": func(p guardProps) gosx.Node {
			if !p.SignedIn {
				return gosx.Text("sign in")
			}
			return p.Children
		}},
	})
	gapRefused(t, modules, gapFiles("", `<Guard signedIn={plan()}><p>SECRET</p></Guard>`), "no argument list from this tag fits")
}

// The name of a package is only a guess when its path holds a dash, so it does
// not hide a value that the page has.
func TestGapGuessedImportLeavesThePagesValues(t *testing.T) {
	modules := repairModule(t, struct{ Title string }{"Shop"}, FileTemplateBindings{})
	page := "package page\n\nimport \"example.test/shop/site-data\"\n\nfunc Page() Node {\n\treturn <main><If when={data.Title}>{data.Title}</If></main>\n}\n"
	gapServed(t, modules, map[string]string{"page.gsx": page}, "<main>Shop</main>")
}

// Without a component called Page, the error for a helper says how to choose one.
func TestGapHelperBesideTheFirstComponentNamesThePage(t *testing.T) {
	page := "package page\n\nfunc Home() Node {\n\treturn <main>ok</main>\n}\n\nfunc Icon(name string) gosx.Node {\n\treturn gosx.Text(name)\n}\n"
	gapRefused(t, nil, map[string]string{"page.gsx": page}, "if another component is the page, name that one Page")
}

// A layout's own component Slot hides the layout tag, and the error says so.
func TestGapOwnSlotComponentIsNamedInTheError(t *testing.T) {
	gapRefused(t, nil, map[string]string{
		"page.gsx":   gapPage("", "ok"),
		"layout.gsx": "package page\n\ncomponent Slot() {\n\treturn <i>own</i>\n}\n\ncomponent Layout() {\n\treturn <div><Slot /></div>\n}\n",
	}, "its own component Slot takes the place of that tag")
}

// A Go parameter that a tag does not set is the bound function of its name.
func TestGapParameterTakesTheBoundFunction(t *testing.T) {
	card := "func Card(greet func(string) string) gosx.Node {\n\treturn <p>{greet(\"bo\")}</p>\n}\n\n"
	gapServed(t, gapModules(t), gapFiles(card, "<Card />"), "<p>hi bo</p>")
}

// A shown call whose arguments do not fit is reported, also when one of them is
// missing data.
func TestGapShownCallThatDoesNotFitIsReported(t *testing.T) {
	modules := repairModule(t, gapData(), FileTemplateBindings{Funcs: map[string]any{
		"one":  func(string) string { return "one" },
		"name": func(s fmt.Stringer) string { return s.String() },
	}})
	for _, expr := range []string{`one(data.gone, "y")`, `name(42)`} {
		gapBlank(t, modules, gapFiles("", `<p>{`+expr+`}</p>`), "<p></p>", "cannot be called with these")
	}
}

// A binding wins over another file's component of a name that is no built-in, as
// docs/expressions.md says.
func TestGapBindingWinsOverANeighbour(t *testing.T) {
	modules := repairModule(t, nil, FileTemplateBindings{Components: map[string]any{
		"Card": func(map[string]any) gosx.Node { return gosx.El("p", gosx.Text("bound")) },
	}})
	gapServed(t, modules, gapWith(`<Card />`, map[string]string{"card.gsx": "var _ gosx.Node\n\ncomponent Card() {\n\treturn <b>SECRET</b>\n}\n"}), "<main><p>bound</p></main>")
}

// Scene3D and Surface read their descendants' tags themselves. A declaration
// there that cannot render fails the page; one that no tag of theirs names does
// not.
func TestGapRefusedDeclarationsInsideSceneAndSurface(t *testing.T) {
	broken := "func Broken() gosx.Node {\n\tif data.x {\n\t\treturn <p>a</p>\n\t}\n\treturn <p>SECRET</p>\n}\n\n"
	unlowered := "func Thing() gosx.Node {\n\treturn (<p>SECRET</p>)\n}\n\n"
	mesh := "func Mesh(props any) gosx.Node {\n\tif !data.signedIn {\n\t\treturn <p>no</p>\n\t}\n\treturn <div>SECRET</div>\n}\n\n"
	bound := repairModule(t, nil, FileTemplateBindings{Components: map[string]any{
		"Thing": func() gosx.Node { return gosx.Text("bound") },
		"Mesh":  func() gosx.Node { return gosx.Text("bound") },
	}})
	for name, tc := range map[string]struct {
		modules    *FileModuleRegistry
		decl, body string
	}{
		"surface":         {nil, mesh, `<Surface><Mesh /></Surface>`},
		"named surface":   {nil, mesh, `<Surface name="GoSXScene3D"><Mesh /></Surface>`},
		"inside a mesh":   {nil, broken, `<Scene3D><Mesh><Broken /></Mesh></Scene3D>`},
		"unlowered mesh":  {nil, "func Mesh() gosx.Node {\n\treturn (<p>SECRET</p>)\n}\n\n", `<Scene3D><Mesh /></Scene3D>`},
		"before a light":  {nil, "func PointLight() gosx.Node {\n\treturn (<p>SECRET</p>)\n}\n\n", `<Scene3D><PointLight /><Mesh /></Scene3D>`},
		"deep":            {nil, broken, `<Scene3D><Group><Broken /></Group></Scene3D>`},
		"before a mesh":   {nil, broken, `<Scene3D><Broken /><Mesh /></Scene3D>`},
		"unlowered":       {nil, unlowered, `<Scene3D><Thing /></Scene3D>`},
		"bound, built-in": {bound, mesh, `<Scene3D><Mesh /></Scene3D>`},
	} {
		t.Run(name, func(t *testing.T) {
			gapRefused(t, tc.modules, gapFiles(tc.decl, tc.body), "gosx compile")
		})
	}
	for name, tc := range map[string]struct {
		modules    *FileModuleRegistry
		decl, body string
	}{
		"not rendered":   {nil, broken, `<If when={false}><Broken /></If>ok`},
		"other tags":     {nil, broken, `<Scene3D><Mesh /><Html><p>x</p></Html></Scene3D>ok`},
		"element's name": {nil, "func b() gosx.Node {\n\treturn (<i></i>)\n}\n\n", `<Scene3D><Html><b>x</b></Html></Scene3D>ok`},
		"bound":          {bound, unlowered, `<Scene3D><Thing /></Scene3D>ok`},
	} {
		t.Run(name, func(t *testing.T) {
			gapServed(t, tc.modules, gapFiles(tc.decl, tc.body), "ok</main>")
		})
	}
}

// A bool, number or string parameter of a bound component takes no value made
// from something else.
func TestGapBoundComponentScalarParameters(t *testing.T) {
	show := func(v any) gosx.Node { return gosx.Text(fmt.Sprintf("got[%v]", v)) }
	components := map[string]any{
		"Flag":   func(v bool) gosx.Node { return show(v) },
		"Ref":    func(v *bool) gosx.Node { return show(v != nil && *v) },
		"Count":  func(v int) gosx.Node { return show(v) },
		"Label":  func(v string) gosx.Node { return show(v) },
		"Flags":  func(label string, flags ...bool) gosx.Node { return show(flags) },
		"Names":  func(count int, names ...string) gosx.Node { return show(count) },
		"Single": func(props map[string]any) gosx.Node { return show(len(props) > 0) },
	}
	modules := repairModule(t, gapData(), FileTemplateBindings{Components: components})
	for name, tc := range map[string]struct{ call, want string }{
		"bool":            {`<Flag v={true} />`, "got[true]"},
		"text true":       {`<Flag v="true" />`, "got[true]"},
		"text false":      {`<Flag v="false" />`, "got[false]"},
		"text 1":          {`<Flag v="1" />`, "got[true]"},
		"text 0":          {`<Flag v="0" />`, "got[false]"},
		"empty text":      {`<Flag v="" />`, "got[false]"},
		"missing bool":    {`<Flag v={data.gone} />`, "got[false]"},
		"pointer":         {`<Ref v={true} />`, "got[true]"},
		"int":             {`<Count v={3} />`, "got[3]"},
		"numeric text":    {`<Count v="3" />`, "got[3]"},
		"empty number":    {`<Count v="" />`, "got[0]"},
		"uint":            {`<Count v={data.uint} />`, "got[3]"},
		"float":           {`<Count v={data.float} />`, "got[2]"},
		"missing number":  {`<Count v={data.gone} />`, "got[0]"},
		"text":            {`<Label v="guest" />`, "got[guest]"},
		"variadic":        {`<Flags label="a" on={true} />`, "got[[true]]"},
		"more than asked": {`<Single a="1" b="2" />`, "got[true]"},
	} {
		t.Run(name, func(t *testing.T) { gapServed(t, modules, gapFiles("", tc.call), tc.want) })
	}
	for name, call := range map[string]string{
		"text for bool":        `<Flag v="guest" />`,
		"number for bool":      `<Flag v={2} />`,
		"list for bool":        `<Flag v={data.words} />`,
		"map for bool":         `<Flag v={data.object} />`,
		"text for pointer":     `<Ref v="guest" />`,
		"text for int":         `<Count v="guest" />`,
		"bool for int":         `<Count v={true} />`,
		"list for int":         `<Count v={data.words} />`,
		"map for int":          `<Count v={data.object} />`,
		"map for string":       `<Label v={data.object} />`,
		"text for variadic":    `<Flags label="a" on="guest" />`,
		"text before variadic": `<Names count="guest" a="x" />`,
	} {
		t.Run(name, func(t *testing.T) {
			gapRefused(t, modules, gapFiles("", call), "no argument list from this tag fits")
		})
	}
	t.Run("no component", func(t *testing.T) {
		gapRefused(t, repairModule(t, nil, FileTemplateBindings{Components: map[string]any{"Card": 3}}), gapFiles("", `<Card />`), "is not a component")
	})
}

// A bound component's props struct takes the attributes that fit. A method that
// was not called fits none.
func TestGapBoundComponentProps(t *testing.T) {
	modules := repairModule(t, nil, FileTemplateBindings{
		Funcs: map[string]any{"isAdmin": func() bool { return false }},
		Components: map[string]any{"Card": func(p struct {
			Admin bool
			Tags  []int
			Name  string
		}) gosx.Node {
			return gosx.Text(fmt.Sprintf("got[%s %t]", p.Name, p.Admin))
		}},
	})
	gapServed(t, modules, gapFiles("", `<Card tags="x" name="bo" />`), "got[bo false]")
	gapRefused(t, modules, gapFiles("", `<Card admin={isAdmin} name="SECRET" />`), "Card")
}

func TestGapErrorPagesLogTheirRefusal(t *testing.T) {
	bad := "func %s() gosx.Node {\n\tif data.x {\n\t\treturn <p>SECRET</p>\n\t}\n\treturn <p>x</p>\n}\n"
	ok := repairPage("func Page() gosx.Node {\n\treturn <p>ok</p>\n}\n")
	_, logs := serveRepair(t, "/missing", nil, map[string]string{"page.gsx": ok, "not-found.gsx": repairPage(fmt.Sprintf(bad, "NotFound"))})
	if !strings.Contains(logs, "not-found page render error on") {
		t.Errorf("not-found log = %q", logs)
	}
	_, logs = serveRepair(t, "/sub/missing", nil, map[string]string{"page.gsx": ok, "sub/page.gsx": ok, "sub/not-found.gsx": repairPage(fmt.Sprintf(bad, "NotFound"))})
	if !strings.Contains(logs, "not-found page render error on") {
		t.Errorf("scoped not-found log = %q", logs)
	}
	// A route that was added by hand fails into the root error page.
	root := t.TempDir()
	writeRouteFile(t, root, "page.gsx", ok)
	writeRouteFile(t, root, "error.gsx", repairPage(fmt.Sprintf(bad, "Error")))
	router := NewRouter()
	if err := router.AddDir(root, FileRoutesOptions{}); err != nil {
		t.Fatal(err)
	}
	router.Add(Route{Pattern: "/boom", Handler: func(ctx *RouteContext) gosx.Node {
		ctx.SetHandlerError(errors.New("boom"))
		return gosx.Node{}
	}})
	var buffer bytes.Buffer
	log.SetOutput(&buffer)
	router.Build().ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/boom", nil))
	log.SetOutput(os.Stderr)
	if !strings.Contains(buffer.String(), "error page render error on") {
		t.Errorf("error log = %q", buffer.String())
	}
	_, logs = serveRepair(t, "/", nil, map[string]string{"page.gsx": repairPage(fmt.Sprintf(bad, "Page")), "error.gsx": repairPage(fmt.Sprintf(bad, "Error"))})
	if !strings.Contains(logs, "error page render error on") {
		t.Errorf("error log = %q", logs)
	}
}

// A program that LoadFileProgram returned keeps finding the files of its folder
// after it, or a file with the same text, is loaded again or changed.
func TestGapLoadedProgramsKeepTheirFolder(t *testing.T) {
	panel := repairPage("func Panel() gosx.Node {\n\treturn <section><Guard>inside</Guard></section>\n}\n")
	guard := "var _ gosx.Node\n\ncomponent Guard() {\n\treturn <div class=\"%s\">{children}</div>\n}\n"
	load := func(path string) *ir.Program {
		prog, err := LoadFileProgram(path)
		if err != nil {
			t.Fatal(err)
		}
		return prog
	}
	finds := func(prog *ir.Program, class string) {
		t.Helper()
		html, err := RenderProgramComponent(prog, "Panel", ProgramRenderEnv{})
		if err != nil || !strings.Contains(html, `class="`+class+`"`) {
			t.Errorf("%s: html=%s err=%v", class, html, err)
		}
	}
	root := t.TempDir()
	for _, folder := range []string{"first", "second"} {
		writeRouteFile(t, root, folder+"/panel.gsx", panel)
		writeRouteFile(t, root, folder+"/guard.gsx", repairPage(fmt.Sprintf(guard, folder)))
	}
	first := load(filepath.Join(root, "first", "panel.gsx"))
	second := load(filepath.Join(root, "second", "panel.gsx"))
	again := load(filepath.Join(root, "second", "panel.gsx"))
	if second != again {
		t.Error("an unchanged file gives another program each time")
	}
	finds(first, "first")
	finds(second, "second")

	writeRouteFile(t, root, "first/twin.gsx", panel)
	kept := load(filepath.Join(root, "first", "panel.gsx"))
	load(filepath.Join(root, "first", "twin.gsx"))
	writeRouteFile(t, root, "first/twin.gsx", panel+"\n// changed\n")
	load(filepath.Join(root, "first", "twin.gsx"))
	finds(kept, "first")

	// The program's own file changes, and someone else loads it again.
	writeRouteFile(t, root, "first/panel.gsx", panel+"\n// changed\n")
	if load(filepath.Join(root, "first", "panel.gsx")) == kept {
		t.Error("a changed file gives the old program")
	}
	finds(kept, "first")
}

// The file of a program is remembered only while someone holds the program.
func TestGapProgramFilesAreForgotten(t *testing.T) {
	files := programFiles{paths: make(map[weak.Pointer[ir.Program]]string), loaded: make(map[string]loadedProgram)}
	files.own("/x/panel.gsx", new(ir.Program))
	kept := files.own("/x/panel.gsx", new(ir.Program))
	for deadline := time.Now().Add(10 * time.Second); ; {
		runtime.GC()
		files.Lock()
		n := len(files.paths)
		files.Unlock()
		if n == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d files remembered", n)
		}
		time.Sleep(time.Millisecond)
	}
	if got := files.path(kept); got != "/x/panel.gsx" {
		t.Errorf("path = %q", got)
	}
}

// A neighbour that cannot be rendered does not leave the tag to a built-in or a
// placeholder.
func TestGapNeighbourThatCannotRun(t *testing.T) {
	early := "func %s(props any) gosx.Node {\n\tif !data.x {\n\t\treturn <p>no</p>\n\t}\n\treturn <div>{props.Children}</div>\n}\n"
	plain := "func %s(props any) gosx.Node {\n\treturn <div>{props.Children}</div>\n}\n"
	form := `<Form><p>SECRET</p></Form>`
	for name, tc := range map[string]struct {
		body, message string
		files         map[string]string
	}{
		"broken func":      {form, "form.gsx", map[string]string{"form.gsx": "func Form(props any) gosx.Node {\n\treturn <div>\n}\n"}},
		"unlowered":        {form, "form.gsx", map[string]string{"form.gsx": "func Form() gosx.Node {\n\treturn (<p>no</p>)\n}\n"}},
		"unlowered, bare":  {`<Form />`, "form.gsx", map[string]string{"form.gsx": "func Form() gosx.Node {\n\treturn (<p>no</p>)\n}\n"}},
		"text func, tag":   {`<Guard><p>SECRET</p></Guard>`, "Guard", map[string]string{"guard.gsx": "func Guard(s string) string {\n\treturn s\n}\n"}},
		"early, bare":      {`<Guard />`, "statement", map[string]string{"guard.gsx": "func Guard() gosx.Node {\n\tx()\n\treturn <p>no</p>\n}\n"}},
		"plain func":       {`<Guard><p>SECRET</p></Guard>`, "declares it as a func component", map[string]string{"guard.gsx": fmt.Sprintf(plain, "Guard")}},
		"other package":    {`<Guard><p>SECRET</p></Guard>`, "declares it in package pages, but this page is in package page", map[string]string{"guard.gsx": gapOtherPackage(fmt.Sprintf(plain, "Guard"))}},
		"after another":    {form, "b.gsx", map[string]string{"a.gsx": gapOtherPackage(fmt.Sprintf(early, "Form")), "b.gsx": fmt.Sprintf(plain, "Form")}},
		"unreadable, form": {form, "is a directory", nil},
		"unreadable, tag":  {`<Guard><p>SECRET</p></Guard>`, "is a directory", nil},
	} {
		t.Run(name, func(t *testing.T) {
			if tc.files != nil {
				gapRefused(t, nil, gapWith(tc.body, tc.files), tc.message)
				// The refused tag is not also reported as one that nothing declares.
				if _, logs := serveRepair(t, "/", nil, gapWith(tc.body, tc.files)); strings.Contains(logs, "nothing declares") {
					t.Fatalf("log = %q", logs)
				}
				return
			}
			gapLinked(t, tc.body, ".", func(status int, body, logs string) {
				if status != http.StatusInternalServerError || strings.Contains(body, "SECRET") || !strings.Contains(logs, tc.message) {
					t.Fatalf("status=%d body=%s log=%s", status, body, logs)
				}
			})
		})
	}
}

// gapLinked serves a page beside link.gsx, a symbolic link to target.
func gapLinked(t *testing.T, body, target string, check func(status int, body, logs string)) {
	t.Helper()
	root := t.TempDir()
	writeRouteFile(t, root, "page.gsx", gapPage("", body))
	if err := os.Symlink(target, filepath.Join(root, "link.gsx")); err != nil {
		t.Fatal(err)
	}
	for _, env := range []string{"development", "production"} {
		t.Setenv("GOSX_ENV", env)
		var logs bytes.Buffer
		log.SetOutput(&logs)
		router := NewRouter()
		err := router.AddDir(root, FileRoutesOptions{})
		w := httptest.NewRecorder()
		if err == nil {
			router.Build().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
		}
		log.SetOutput(os.Stderr)
		if err != nil {
			t.Fatal(err)
		}
		check(w.Code, w.Body.String(), logs.String())
	}
}

// Neighbours that do not declare the tag leave it alone.
func TestGapNeighboursThatDoNotDeclareTheTag(t *testing.T) {
	early := "func %s(props any) gosx.Node {\n\tif !data.x {\n\t\treturn <p>no</p>\n\t}\n\treturn <div>{props.Children}</div>\n}\n"
	plain := "func %s(props any) gosx.Node {\n\treturn <div>SECRET</div>\n}\n"
	other := "func Other() gosx.Node {\n\treturn <p>x</p>\n}\n"
	broken := "func %s() gosx.Node {\n\treturn <div>\n}\n"
	form := `<Form action="/x">a</Form>`
	for name, tc := range map[string]struct {
		body, want string
		files      map[string]string
	}{
		"unrelated, content":  {`<Mystery>in</Mystery>`, "in", map[string]string{"other.gsx": other}},
		"unrelated, bare":     {`<Mystery />ok`, "ok</main>", map[string]string{"other.gsx": other}},
		"func, bare":          {`<Guard />ok`, "ok</main>", map[string]string{"guard.gsx": fmt.Sprintf(plain, "Guard")}},
		"other package":       {form, "<form", map[string]string{"form.gsx": gapOtherPackage("var _ gosx.Node\n\ncomponent Form() {\n\treturn <div>SECRET</div>\n}\n")}},
		"other package, bare": {`<Guard />ok`, "ok</main>", map[string]string{"guard.gsx": gapOtherPackage(fmt.Sprintf(early, "Guard"))}},
		"mentions only": {`<Form action="/x" />`, "<form", map[string]string{
			"a.gsx": "// Form is built in.\n" + fmt.Sprintf(broken, "Other"),
			"b.gsx": fmt.Sprintf(plain, "Form"),
		}},
		"text func and func": {`<Form action="/x" />`, "<form", map[string]string{
			"a.gsx": "func Form(s string) string {\n\treturn s\n}\n",
			"b.gsx": fmt.Sprintf(plain, "Form"),
		}},
		"strict wins": {`<Form>in</Form>`, `<b>in</b>`, map[string]string{
			"a.gsx": "var _ gosx.Node\n\ncomponent Form() {\n\treturn <b>{children}</b>\n}\n",
		}},
		"strict before broken": {`<Form>in</Form>`, `<b>in</b>`, map[string]string{
			"a.gsx": "var _ gosx.Node\n\ncomponent Form() {\n\treturn <b>{children}</b>\n}\n",
			"z.gsx": fmt.Sprintf(broken, "Form"),
		}},
		"strict beside broken": {`<Guard>in</Guard>`, `<b>in</b>`, map[string]string{
			"a.gsx": "var _ gosx.Node\n\ncomponent Guard() {\n\treturn <b>{children}</b>\n}\n",
			"z.gsx": fmt.Sprintf(broken, "Guard"),
		}},
		"member tag":   {`<ui.Badge />ok`, "ok</main>", map[string]string{"other.gsx": "var x = ui.Badge\n\n" + fmt.Sprintf(broken, "Other")}},
		"island Video": {`<Video />`, `data-gosx-island="Video"`, map[string]string{"video.gsx": "//gosx:island\nfunc Video() gosx.Node {\n\treturn <b>own</b>\n}\n"}},
		"not .gsx":     {form, "<form", map[string]string{"notes.txt": "package x\n\nfunc Form() {\n"}},
		"folder .gsx":  {form, "<form", map[string]string{"parts.gsx/readme.txt": "x"}},
	} {
		t.Run(name, func(t *testing.T) {
			files := gapFiles("", tc.body)
			for file, source := range tc.files {
				if strings.HasSuffix(file, ".gsx") {
					source = repairPage(source)
				}
				files[file] = source
			}
			gapServed(t, nil, files, tc.want)
		})
	}
	// A link that leads nowhere declares nothing.
	for _, body := range []string{form, `<Mystery>a</Mystery>`} {
		gapLinked(t, body, "nowhere", func(status int, html, logs string) {
			if status != http.StatusOK || !strings.Contains(html, "a</") {
				t.Fatalf("%s: status=%d body=%s log=%s", body, status, html, logs)
			}
		})
	}
}

// Development reads the neighbours again after they change.
func TestGapDevelopmentSeesAChangedNeighbour(t *testing.T) {
	t.Setenv("GOSX_ENV", "development")
	root := t.TempDir()
	writeRouteFile(t, root, "page.gsx", gapPage("", `<Form action="/x"><p>SECRET</p></Form>`))
	page := filepath.Join(root, "page.gsx")
	render := func() (string, error) {
		node, err := renderFileNode(page, fileRenderOptions{EvalEnv: newFileRenderEnv(nil, FilePage{})})
		return gosx.RenderHTML(node), err
	}
	if html, err := render(); err != nil || !strings.Contains(html, "<form") {
		t.Fatalf("before: %s, %v", html, err)
	}
	writeRouteFile(t, root, "form.gsx", repairPage("func Form() gosx.Node {\n\treturn (<p>no</p>)\n}\n"))
	if html, err := render(); err == nil {
		t.Fatalf("after: %s", html)
	}
}
