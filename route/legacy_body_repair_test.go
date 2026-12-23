package route

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/server"
)

const repairHead = "package page\n\nimport (\n\t\"strings\"\n\t\"m31labs.dev/gosx\"\n)\n\n"

func serveRepair(t *testing.T, path string, modules *FileModuleRegistry, files map[string]string) (*httptest.ResponseRecorder, string) {
	t.Helper()
	root := t.TempDir()
	for name, contents := range files {
		writeRouteFile(t, root, name, contents)
	}
	var logs bytes.Buffer
	log.SetOutput(&logs)
	defer log.SetOutput(os.Stderr)
	router := NewRouter()
	if err := router.AddDir(root, FileRoutesOptions{Modules: modules}); err != nil {
		t.Fatalf("AddDir: %v", err)
	}
	w := httptest.NewRecorder()
	router.Build().ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
	return w, logs.String()
}

// refusedRepair wants an error page in development and in production, where an
// expression that cannot run is otherwise left blank.
func refusedRepair(t *testing.T, modules *FileModuleRegistry, files map[string]string) {
	t.Helper()
	for _, env := range []string{"development", "production"} {
		t.Setenv("GOSX_ENV", env)
		w, _ := serveRepair(t, "/", modules, files)
		if w.Code != http.StatusInternalServerError || strings.Contains(w.Body.String(), "SECRET") {
			t.Fatalf("%s: status=%d body=%s", env, w.Code, w.Body.String())
		}
	}
}

// repairPage adds the usual package clause and imports to body, unless it
// brings its own.
func repairPage(body string) string {
	if strings.HasPrefix(body, "package ") {
		return body
	}
	return repairHead + body
}

func TestLegacyUnloweredDeclarationsAreRefused(t *testing.T) {
	account := "func Account() gosx.Node {\n\treturn <p>SECRET</p>\n}\n\n"
	for name, files := range map[string]map[string]string{
		"page":                 {"page.gsx": repairPage(account + "func Page() gosx.Node {\n\treturn (<p>in</p>)\n}\n")},
		"private page":         {"page.gsx": repairPage(account + "func page() gosx.Node {\n\treturn (<p>in</p>)\n}\n")},
		"entry by other name":  {"page.gsx": repairPage(account + "func Home() gosx.Node {\n\treturn (<p>in</p>)\n}\n")},
		"layout":               {"layout.gsx": repairPage("func Shell() gosx.Node {\n\treturn <main>SECRET<Slot /></main>\n}\n\nfunc Layout() gosx.Node {\n\treturn (<div><Slot /></div>)\n}\n"), "page.gsx": repairPage("func Page() gosx.Node {\n\treturn <p>ok</p>\n}\n")},
		"guard":                {"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <main><RequireLogin><p>SECRET</p></RequireLogin></main>\n}\n\nfunc RequireLogin(props any) gosx.Node {\n\treturn (<>{props.Children}</>)\n}\n")},
		"guard in Each":        {"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <main><Each of={[]string{\"a\"}} as=\"x\"><RequireLogin><p>SECRET</p></RequireLogin></Each></main>\n}\n\nvar RequireLogin = func(props any) gosx.Node {\n\treturn <p>no</p>\n}\n")},
		"guard in textarea":    {"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <textarea><RequireLogin>SECRET</RequireLogin></textarea>\n}\n\nfunc RequireLogin(props any) gosx.Node {\n\treturn props.Children\n}\n")},
		"builtin Form":         {"page.gsx": repairPage("func Form(props any) gosx.Node {\n\tif !data.signedIn {\n\t\treturn <p>SIGNIN</p>\n\t}\n\treturn <div>{props.Children}</div>\n}\n\nfunc Page() gosx.Node {\n\treturn <main><Form name=\"x\"><p>SECRET</p></Form></main>\n}\n")},
		"builtin unlowered If": {"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <main><If when={true}><p>SECRET</p></If></main>\n}\n\nfunc If(props any) gosx.Node {\n\treturn (<p>no</p>)\n}\n")},
		"Mesh inside Scene3D":  {"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <Scene3D><Mesh><p>SECRET</p></Mesh></Scene3D>\n}\n\nfunc Mesh(props any) gosx.Node {\n\tif !data.signedIn {\n\t\treturn <p>no</p>\n\t}\n\treturn <div>{props.Children}</div>\n}\n")},
		"imported Go tag":      {"page.gsx": "package page\n\nimport ui \"example.test/app/ui\"\n\nfunc Page() Node {\n\treturn <main><ui.RequireLogin><p>SECRET</p></ui.RequireLogin></main>\n}\n"},
		"member of no import":  {"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <main><ui.RequireLogin><p>SECRET</p></ui.RequireLogin></main>\n}\n")},
	} {
		t.Run(name, func(t *testing.T) { refusedRepair(t, nil, files) })
	}
}

// A private helper cannot be the page while an exported component can.
func TestLegacyPrivateHelperDoesNotBlockThePage(t *testing.T) {
	w, _ := serveRepair(t, "/", nil, map[string]string{"page.gsx": repairPage("func Home() gosx.Node {\n\treturn <main>ok</main>\n}\n\nfunc icon() gosx.Node {\n\treturn (<svg></svg>)\n}\n\ntype T struct{}\n\nfunc (T) Icon() gosx.Node {\n\treturn <svg></svg>\n}\n")})
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "<main>ok</main>") {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestLegacySiblingDeclarationsAreRefused(t *testing.T) {
	page := repairPage("func Page() gosx.Node {\n\treturn <main><RequireLogin signedIn={data.signedIn}><p>SECRET</p></RequireLogin></main>\n}\n")
	strict := "var _ gosx.Node\n\ntype GuardProps struct {\n\tSignedIn bool\n}\n\ncomponent RequireLogin(props: GuardProps) {\n\treturn <div><p>SIGNIN</p><If cond={props.SignedIn}>{children}</If></div>\n}\n\n"
	for name, guard := range map[string]string{
		"early return":      "func RequireLogin(props any) gosx.Node {\n\tif !data.signedIn {\n\t\treturn <p>no</p>\n\t}\n\treturn <>{props.Children}</>\n}\n",
		"plain legacy":      "func RequireLogin(props any) gosx.Node {\n\treturn <div><If when={data.signedIn}>{props.Children}</If></div>\n}\n",
		"not lowered":       "func RequireLogin(props any) gosx.Node {\n\treturn props.Children\n}\n",
		"syntax error":      "func RequireLogin(props any) gosx.Node {\n\treturn <div>\n}\n",
		"error in a group":  "var (\n\tRequireLogin = func(props any) gosx.Node {\n\t\treturn <div>\n\t}\n)\n",
		"other package":     "package pages\n\nimport \"m31labs.dev/gosx\"\n\n" + strict,
		"with early island": strict + "//gosx:island\nfunc Widget(props any) gosx.Node {\n\tif !props.Ready {\n\t\treturn <p>Loading</p>\n\t}\n\treturn <p>Ready</p>\n}\n",
	} {
		t.Run(name, func(t *testing.T) {
			refusedRepair(t, nil, map[string]string{"page.gsx": page, "guard.gsx": repairPage(guard)})
		})
	}
	t.Run("sibling island", func(t *testing.T) {
		w, logs := serveRepair(t, "/", nil, map[string]string{
			"page.gsx":    repairPage("func Page() gosx.Node {\n\treturn <main><Counter /></main>\n}\n"),
			"counter.gsx": repairPage("//gosx:island\nfunc Counter(props any) gosx.Node {\n\tif props.Admin {\n\t\treturn <p>SECRET</p>\n\t}\n\treturn <p>ok</p>\n}\n"),
		})
		if w.Code != http.StatusInternalServerError || !strings.Contains(logs, "counter.gsx") {
			t.Fatalf("status=%d log=%q body=%s", w.Code, logs, w.Body.String())
		}
	})
	t.Run("unrelated broken neighbour", func(t *testing.T) {
		w, _ := serveRepair(t, "/", nil, map[string]string{
			"page.gsx":   repairPage("func Page() gosx.Node {\n\treturn <main><Elsewhere /></main>\n}\n"),
			"broken.gsx": repairPage("func Broken() gosx.Node {\n\treturn <div>\n}\n"),
		})
		if w.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
		}
	})
}

// A component that the page's own file or package declares wins over a built-in
// or a layout slot of the same name, whatever its syntax.
func TestDeclaredComponentWinsOverBuiltin(t *testing.T) {
	page := "func Page() gosx.Node {\n\treturn <main><Form><p>SECRET</p></Form></main>\n}\n"
	legacy := "func Form(props any) gosx.Node {\n\treturn <div class=\"own\"><If when={data.signedIn}>{props.Children}</If></div>\n}\n\n"
	strict := "var _ gosx.Node\n\ntype FormProps struct {\n\tOpen bool\n}\n\ncomponent Form(props: FormProps) {\n\treturn <div class=\"own\"><If cond={props.Open}>{children}</If></div>\n}\n"
	for name, files := range map[string]map[string]string{
		"same file":   {"page.gsx": repairPage(legacy + page)},
		"same folder": {"page.gsx": repairPage(page), "form.gsx": repairPage(strict)},
	} {
		t.Run(name, func(t *testing.T) {
			for _, env := range []string{"development", "production"} {
				t.Setenv("GOSX_ENV", env)
				w, logs := serveRepair(t, "/", nil, files)
				if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `<main><div class="own"></div></main>`) {
					t.Fatalf("%s: status=%d body=%s log=%s", env, w.Code, w.Body.String(), logs)
				}
			}
		})
	}
	t.Run("legacy neighbour", func(t *testing.T) {
		refusedRepair(t, nil, map[string]string{"page.gsx": repairPage(page), "form.gsx": repairPage(legacy)})
	})
}

func TestLegacyUnrunnableNamesAreRefused(t *testing.T) {
	for name, src := range map[string]string{
		"dot import":     "package page\n\nimport . \"example.test/auth\"\n\nfunc Page() Node {\n\treturn <main><If when={!IsGuest(data.role)}><p>SECRET</p></If></main>\n}\n",
		"unusual path":   "package page\n\nimport \"example.test/go-auth/v2\"\n\nfunc Page() Node {\n\treturn <main><If when={!auth.Guest(data.role)}><p>SECRET</p></If></main>\n}\n",
		"parameter":      "func Guard(locked bool) gosx.Node {\n\treturn <div><If when={!locked}><p>SECRET</p></If></div>\n}\n\nfunc Page() gosx.Node {\n\treturn <main><Guard /></main>\n}\n",
		"page parameter": "func Page(locked bool) gosx.Node {\n\treturn <main><If when={!locked}><p>SECRET</p></If></main>\n}\n",
		"unknown func":   "func Page() gosx.Node {\n\treturn <main><If when={!isGuest(data.role)}><p>SECRET</p></If></main>\n}\n",
		"unknown method": "func Page() gosx.Node {\n\treturn <main>{\"x\".Role() != \"guest\" && <p>SECRET</p>}</main>\n}\n",
		"operator":       "func Page() gosx.Node {\n\treturn <main><If when={!(1 & 1)}><p>SECRET</p></If></main>\n}\n",
		"slice":          "func Page() gosx.Node {\n\treturn <main>{!\"guest\"[0:2] && <p>SECRET</p>}</main>\n}\n",
		"ternary":        "func isGuest() bool {\n\treturn true\n}\n\nfunc Page() gosx.Node {\n\treturn <main>{isGuest() ? <p>no</p> : <p>SECRET</p>}</main>\n}\n",
		"in a loop":      "func Page() gosx.Node {\n\treturn <main><Each of={[]string{\"a\"}} as=\"x\"><If when={!isGuest(x)}><p>SECRET</p></If></Each></main>\n}\n",
		"in a scene":     "func Page() gosx.Node {\n\treturn <Scene3D><If when={!isGuest(data.role)}><Html><p>SECRET</p></Html></If></Scene3D>\n}\n",
		"in plain text":  "func Page() gosx.Node {\n\treturn <title><If when={!isGuest(data.role)}>SECRET</If></title>\n}\n",
		"helper":         "func isGuest(role string) bool {\n\treturn role == \"guest\"\n}\n\nfunc Page() gosx.Node {\n\treturn <main><If when={!isGuest(data.role)}><p>SECRET</p></If></main>\n}\n",
		"const":          "const locked = true\n\nfunc Page() gosx.Node {\n\treturn <main><If when={!locked}><p>SECRET</p></If></main>\n}\n",
		"var":            "var open, locked = false, true\n\nfunc Page() gosx.Node {\n\treturn <main>{!locked && <p>SECRET</p>}</main>\n}\n",
		"imported":       "func Page() gosx.Node {\n\treturn <main><If when={!strings.HasPrefix(data.role, \"guest\")}><p>SECRET</p></If></main>\n}\n",
		"argument":       "func isGuest(role string) bool {\n\treturn role == \"guest\"\n}\n\nfunc Guard(props any) gosx.Node {\n\treturn <div><If when={props.open}>{children}</If></div>\n}\n\nfunc Page() gosx.Node {\n\treturn <main><Guard open={!isGuest(data.role)}><p>SECRET</p></Guard></main>\n}\n",
		"value":          "const locked = true\n\nfunc Page() gosx.Node {\n\treturn <main>{!locked && data.secret}</main>\n}\n",
	} {
		t.Run(name, func(t *testing.T) { refusedRepair(t, nil, map[string]string{"page.gsx": repairPage(src)}) })
	}
}

// Nothing depends on a {...} that only calls a function of the file, so it
// still fails in development and stays blank in production.
func TestLegacyHoleWithUnrunnableNameStaysBlank(t *testing.T) {
	files := map[string]string{"page.gsx": repairPage("func Banner() gosx.Node {\n\treturn <p>b</p>\n}\n\nfunc Page() gosx.Node {\n\treturn <main>{Banner()}<title>{Banner()}</title></main>\n}\n")}
	t.Setenv("GOSX_ENV", "production")
	if w, _ := serveRepair(t, "/", nil, files); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "<main><title></title></main>") {
		t.Fatalf("production: status=%d body=%s", w.Code, w.Body.String())
	}
	t.Setenv("GOSX_ENV", "development")
	if w, logs := serveRepair(t, "/", nil, files); w.Code != http.StatusInternalServerError || !strings.Contains(logs, "Banner()") {
		t.Fatalf("development: status=%d log=%q", w.Code, logs)
	}
}

// The same goes for every other value that is only shown.
func TestLegacyShownValuesStayBlank(t *testing.T) {
	for name, tc := range map[string]struct{ body, want string }{
		"attribute":  {`<p title={label()}>a</p>`, `<p>a</p>`},
		"operator":   {`<p>{1 & 1}</p>`, `<p></p>`},
		"sum":        {`<p>{"a" + label()}</p>`, `<p>a</p>`},
		"collection": {`<ul><Each of={label()} as="x" empty="none"><li>{x}</li></Each></ul>`, `<ul></ul>`},
		"fallback":   {`<p><If when={false} fallback={label()}>a</If></p>`, `<p></p>`},
		"parameter":  {`<p>{title}</p>`, `<p></p>`},
	} {
		t.Run(name, func(t *testing.T) {
			files := map[string]string{"page.gsx": repairPage("func Page(title string) gosx.Node {\n\treturn <main>" + tc.body + "</main>\n}\n")}
			t.Setenv("GOSX_ENV", "production")
			if w, logs := serveRepair(t, "/", nil, files); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "<main>"+tc.want+"</main>") {
				t.Fatalf("production: status=%d body=%s log=%s", w.Code, w.Body.String(), logs)
			}
			t.Setenv("GOSX_ENV", "development")
			if w, _ := serveRepair(t, "/", nil, files); w.Code != http.StatusInternalServerError {
				t.Fatalf("development: status=%d body=%s", w.Code, w.Body.String())
			}
		})
	}
}

// A function that returns an error has no value to decide with.
func TestLegacyBoundFuncErrorDecidesNothing(t *testing.T) {
	calls := 0
	modules := NewFileModuleRegistry()
	if err := modules.Register(FileModuleFor("page.gsx", FileModuleOptions{
		Bindings: func(*RouteContext, FilePage, any) FileTemplateBindings {
			return FileTemplateBindings{Funcs: map[string]any{
				"isGuest": func() (bool, error) { return false, errors.New("no session") },
				"count":   func() (int, error) { return 7, errors.New("no database") },
				"audit":   func(any) string { calls++; return "" },
			}}
		},
	})); err != nil {
		t.Fatal(err)
	}
	refusedRepair(t, modules, map[string]string{"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <main><If when={!isGuest()}><p>SECRET</p></If></main>\n}\n")})
	for _, env := range []string{"development", "production"} {
		t.Setenv("GOSX_ENV", env)
		w, logs := serveRepair(t, "/", modules, map[string]string{"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <main>{count()}</main>\n}\n")})
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "<main></main>") || !strings.Contains(logs, "no database") {
			t.Fatalf("%s: status=%d body=%s log=%q", env, w.Code, w.Body.String(), logs)
		}
	}
	// A render that has failed must not call functions on values it lacks.
	refusedRepair(t, modules, map[string]string{"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <main>{audit(isGuest())}</main>\n}\n")})
	if calls != 0 {
		t.Fatalf("audit ran %d times", calls)
	}
}

// The exception is for the called name alone: once it is bound, its arguments
// decide what the hole shows.
func TestLegacyHoleArgumentsAreRefused(t *testing.T) {
	modules := NewFileModuleRegistry()
	if err := modules.Register(FileModuleFor("page.gsx", FileModuleOptions{
		Bindings: func(*RouteContext, FilePage, any) FileTemplateBindings {
			return FileTemplateBindings{Funcs: map[string]any{"showIf": func(ok bool, text string) string {
				if !ok {
					return ""
				}
				return text
			}}}
		},
	})); err != nil {
		t.Fatal(err)
	}
	refusedRepair(t, modules, map[string]string{"page.gsx": repairPage("func showIf(ok bool, text string) string {\n\treturn text\n}\n\nfunc isGuest(role string) bool {\n\treturn role == \"guest\"\n}\n\nfunc Page() gosx.Node {\n\treturn <main>{showIf(!isGuest(data.role), \"SECRET\")}</main>\n}\n")})
}

func TestLegacyBoundGuardErrorsFailThePage(t *testing.T) {
	signIn := gosx.El("p", gosx.Text("SIGNIN"))
	boolGuard := func(signedIn bool, children gosx.Node) gosx.Node {
		if !signedIn {
			return signIn
		}
		return children
	}
	errorGuard := func(signedIn bool, children gosx.Node) (gosx.Node, error) {
		if !signedIn {
			return signIn, fmt.Errorf("not signed in")
		}
		return children, nil
	}
	for name, tc := range map[string]struct {
		guard any
		attr  string
	}{
		"error":           {errorGuard, " signedIn={false}"},
		"missing attr":    {boolGuard, ""},
		"text for bool":   {boolGuard, ` role="guest"`},
		"number for bool": {boolGuard, " level={2}"},
		"list for bool":   {boolGuard, ` roles={[]string{"guest"}}`},
	} {
		t.Run(name, func(t *testing.T) {
			modules := NewFileModuleRegistry()
			if err := modules.Register(FileModuleFor("page.gsx", FileModuleOptions{
				Bindings: func(*RouteContext, FilePage, any) FileTemplateBindings {
					return FileTemplateBindings{Components: map[string]any{"RequireLogin": tc.guard}}
				},
			})); err != nil {
				t.Fatal(err)
			}
			refusedRepair(t, modules, map[string]string{"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <main><RequireLogin" + tc.attr + "><p>SECRET</p></RequireLogin></main>\n}\n")})
		})
	}
}

const repairRefused = "func Page() gosx.Node {\n\tif data.signedIn {\n\t\treturn <p>SECRET</p>\n\t}\n\treturn <p>PUBLIC</p>\n}\n"

func TestLegacyRefusalIsLoggedAndNotCached(t *testing.T) {
	good := repairPage("func Page() gosx.Node {\n\treturn <p>ok</p>\n}\n")
	for name, tc := range map[string]struct {
		path, want string
		files      map[string]string
	}{
		"layout":       {"/", "layout.gsx", map[string]string{"page.gsx": good, "layout.gsx": repairPage(strings.Replace(repairRefused, "Page", "Layout", 1))}},
		"not found":    {"/missing", "not-found.gsx", map[string]string{"page.gsx": good, "not-found.gsx": repairPage(repairRefused)}},
		"error page":   {"/", "error.gsx", map[string]string{"page.gsx": repairPage(repairRefused), "error.gsx": repairPage(repairRefused)}},
		"public cache": {"/", "page.gsx", map[string]string{"page.gsx": repairPage(repairRefused), "route.config.json": `{"cache":{"public":true,"maxAge":"1h"}}`}},
	} {
		t.Run(name, func(t *testing.T) {
			w, logs := serveRepair(t, tc.path, nil, tc.files)
			if w.Code != http.StatusInternalServerError || !strings.Contains(logs, tc.want) {
				t.Fatalf("status=%d log=%q", w.Code, logs)
			}
			if cc := w.Header().Get("Cache-Control"); strings.Contains(cc, "public") {
				t.Fatalf("Cache-Control=%q", cc)
			}
		})
	}
}

func TestLegacyRefusalHasPublicMessage(t *testing.T) {
	render := func(source string) error {
		prog, err := gosx.Compile([]byte(source))
		if err != nil {
			t.Fatal(err)
		}
		_, err = RenderProgramComponent(prog, "Page", ProgramRenderEnv{})
		return err
	}
	dir := t.TempDir()
	writeRouteFile(t, dir, "syntax.gsx", repairPage("func Page() gosx.Node {\n\treturn <div>\n}\n"))
	_, syntax := LoadFileProgram(filepath.Join(dir, "syntax.gsx"))
	_, missing := LoadFileProgram(filepath.Join(dir, "missing.gsx"))
	for name, err := range map[string]error{
		"refused body": render(repairPage(repairRefused)),
		"unbound tag":  render(repairPage("func Page() gosx.Node {\n\treturn <p><ui.Guard>SECRET</ui.Guard></p>\n}\n")),
		"no component": render(repairPage("func Home() gosx.Node {\n\treturn <p>ok</p>\n}\n")),
		"syntax error": syntax,
		"missing file": missing,
	} {
		var public server.PublicError
		if !errors.As(err, &public) || public.PublicMessage() != "The server could not finish this section." {
			t.Errorf("%s: error %v has no safe public message", name, err)
		}
	}
	if !errors.Is(missing, fs.ErrNotExist) {
		t.Errorf("missing file: %v", missing)
	}
}

// The hint of a refused body says to compile the file and bind the function.
func TestLegacyBindingRunsTheRefusedBody(t *testing.T) {
	guard := "func Page() gosx.Node {\n\treturn <main><%[1]s signedIn={data.signedIn}><p>SECRET</p></%[1]s></main>\n}\n\nfunc %[1]s(props any) gosx.Node {\n\tif !props.signedIn {\n\t\treturn <p>SIGNIN</p>\n\t}\n\treturn <>{props.Children}</>\n}\n"
	compiled := func(props struct{ SignedIn bool }, children gosx.Node) gosx.Node {
		if !props.SignedIn {
			return gosx.El("p", gosx.Text("SIGNIN"))
		}
		return children
	}
	serve := func(name string, signedIn bool) *httptest.ResponseRecorder {
		modules := NewFileModuleRegistry()
		if err := modules.Register(FileModuleFor("page.gsx", FileModuleOptions{
			Load: func(*RouteContext, FilePage) (any, error) { return map[string]any{"signedIn": signedIn}, nil },
			Bindings: func(*RouteContext, FilePage, any) FileTemplateBindings {
				return FileTemplateBindings{Components: map[string]any{name: compiled}}
			},
		})); err != nil {
			t.Fatal(err)
		}
		w, _ := serveRepair(t, "/", modules, map[string]string{"page.gsx": repairPage(fmt.Sprintf(guard, name))})
		return w
	}
	// The page's own func wins over the built-in Form, so its binding does too.
	for _, name := range []string{"RequireLogin", "Form"} {
		for _, signedIn := range []bool{false, true} {
			w := serve(name, signedIn)
			if w.Code != http.StatusOK || strings.Contains(w.Body.String(), "SECRET") != signedIn || strings.Contains(w.Body.String(), "SIGNIN") == signedIn {
				t.Errorf("%s signedIn=%t: status=%d body=%s", name, signedIn, w.Code, w.Body.String())
			}
		}
	}
}

func TestUnresolvedTagsReadTheFolderOnce(t *testing.T) {
	dir := t.TempDir()
	for i := range 20 {
		writeRouteFile(t, dir, fmt.Sprintf("part%d.gsx", i), repairPage(fmt.Sprintf("component Part%d() {\n\treturn <p>ok</p>\n}\n", i)))
	}
	allocs := func(tags int) float64 {
		prog, err := gosx.Compile([]byte(repairPage("func Page() gosx.Node {\n\treturn <main>" + strings.Repeat("<Unknown />", tags) + "</main>\n}\n")))
		if err != nil {
			t.Fatal(err)
		}
		return testing.AllocsPerRun(5, func() {
			if _, _, err := renderFileProgramHTML(prog, "Page", fileRenderOptions{SourceDir: dir, SourceFile: filepath.Join(dir, "page.gsx")}); err != nil {
				t.Fatal(err)
			}
		})
	}
	if perTag := (allocs(101) - allocs(1)) / 100; perTag > 15 {
		t.Errorf("each further unresolved tag allocates %.0f times", perTag)
	}
}
