package route

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx"
)

// repairModule gives page.gsx data and bindings.
func repairModule(t *testing.T, data any, bindings FileTemplateBindings) *FileModuleRegistry {
	t.Helper()
	modules := NewFileModuleRegistry()
	if err := modules.Register(FileModuleFor("page.gsx", FileModuleOptions{
		Load:     func(*RouteContext, FilePage) (any, error) { return data, nil },
		Bindings: func(*RouteContext, FilePage, any) FileTemplateBindings { return bindings },
	})); err != nil {
		t.Fatal(err)
	}
	return modules
}

// servedRepair wants a page that holds want, in development and in production.
func servedRepair(t *testing.T, modules *FileModuleRegistry, files map[string]string, want string) {
	t.Helper()
	for _, env := range []string{"development", "production"} {
		t.Setenv("GOSX_ENV", env)
		w, logs := serveRepair(t, "/", modules, files)
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), want) || strings.Contains(w.Body.String(), "SECRET") {
			t.Fatalf("%s: status=%d body=%s log=%s, want %s", env, w.Code, w.Body.String(), logs, want)
		}
	}
}

// Inside func Link, <Link> is the built-in that the function wraps.
func TestFuncComponentWrapsTheBuiltinOfItsName(t *testing.T) {
	page := "func Page() gosx.Node {\n\treturn <main>%s</main>\n}\n"
	for name, tc := range map[string]struct{ src, call, want string }{
		"Link":  {"type LinkProps struct {\n\tHref string\n}\n\nfunc Link(props LinkProps) gosx.Node {\n\treturn <Link href={props.Href} class=\"own\">{children}</Link>\n}\n\n", `<Link href="/docs">Docs</Link>`, `<main><a href="/docs" class="own"`},
		"Form":  {"func Form(props any) gosx.Node {\n\treturn <Form action={props.action} method=\"post\" class=\"own\">{children}</Form>\n}\n\n", `<Form action="/save">x</Form>`, `<main><form action="/save" method="post" class="own"`},
		"Image": {"func Image(props any) gosx.Node {\n\treturn <figure><Image src={props.src} alt=\"own\" /></figure>\n}\n\n", `<Image src="/a.png" />`, `<main><figure><img`},
		"If":    {"func If(props any) gosx.Node {\n\treturn <div class=\"own\"><If when={props.when}>{children}</If></div>\n}\n\n", `<If when={true}>yes</If><If when={false}>SECRET</If>`, `<main><div class="own">yes</div><div class="own"></div></main>`},
	} {
		t.Run(name, func(t *testing.T) {
			servedRepair(t, nil, map[string]string{"page.gsx": repairPage(tc.src + fmt.Sprintf(page, tc.call))}, tc.want)
		})
	}
}

// Without a limit such a page fills the stack, which ends the whole process.
func TestEndlessComponentsFailThePage(t *testing.T) {
	page := "func Page() gosx.Node {\n\treturn <main><Tree /></main>\n}\n\n"
	for name, files := range map[string]map[string]string{
		"itself twice":     {"page.gsx": repairPage(page + "func Tree() gosx.Node {\n\treturn <ul><Tree /><Tree /></ul>\n}\n")},
		"in turns":         {"page.gsx": repairPage(page + "func Tree() gosx.Node {\n\treturn <ul><Link /></ul>\n}\n\nfunc Link() gosx.Node {\n\treturn <li><Tree /></li>\n}\n")},
		"its own child":    {"page.gsx": repairPage(page + "func Tree() gosx.Node {\n\treturn <Wrap><Tree /></Wrap>\n}\n\nfunc Wrap() gosx.Node {\n\treturn <ul>{children}</ul>\n}\n")},
		"plain text":       {"page.gsx": repairPage(strings.Replace(page, "<Tree />", "<TextBlock text=\"\"><Tree /></TextBlock>", 1) + "func Tree() gosx.Node {\n\treturn <b><Tree /></b>\n}\n")},
		"strict":           {"page.gsx": repairPage("var _ gosx.Node\n\n" + strings.Replace(page, "func Page() gosx.Node", "component Page()", 1) + "component Tree() {\n\treturn <ul><Tree /></ul>\n}\n")},
		"strict Link":      {"page.gsx": repairPage("var _ gosx.Node\n\n" + strings.NewReplacer("Tree", "Link", "func Page() gosx.Node", "component Page()").Replace(page) + "component Link() {\n\treturn <ul><Link /></ul>\n}\n")},
		"neighbour":        {"page.gsx": repairPage(page), "tree.gsx": repairPage("var _ gosx.Node\n\ncomponent Tree() {\n\treturn <ul><Tree /></ul>\n}\n")},
		"neighbour's Link": {"page.gsx": repairPage(strings.ReplaceAll(page, "Tree", "Link")), "link.gsx": repairPage("var _ gosx.Node\n\ncomponent Link() {\n\treturn <ul><Link /></ul>\n}\n")},
	} {
		t.Run(name, func(t *testing.T) {
			start := time.Now()
			refusedRepair(t, nil, files)
			if _, logs := serveRepair(t, "/", nil, files); !strings.Contains(logs, "nested 1000 deep") {
				t.Errorf("log = %q", logs)
			}
			if took := time.Since(start); took > 10*time.Second {
				t.Errorf("three requests took %v", took)
			}
		})
	}
}

func TestComponentsMayNestAsDeepAsTheirData(t *testing.T) {
	var item any = map[string]any{"name": "leaf"}
	for range 200 {
		item = map[string]any{"name": "branch", "items": []any{item}}
	}
	src := "func Tree(props any) gosx.Node {\n\treturn <ul><Each of={props.items} as=\"item\"><li>{item.name}<Tree items={item.items} /></li></Each></ul>\n}\n\nfunc Page() gosx.Node {\n\treturn <main><Tree items={data.items} /></main>\n}\n"
	servedRepair(t, repairModule(t, item, FileTemplateBindings{}), map[string]string{"page.gsx": repairPage(src)}, "<li>leaf<ul></ul></li>")
}

// A type, a constant or a function without markup in another file of the folder
// is no component, whatever its name.
func TestNeighbourWithoutComponentLeavesTheBuiltin(t *testing.T) {
	page := repairPage("func Page() gosx.Node {\n\treturn <main><Form action=\"/x\" method=\"post\">a</Form><Link href=\"/y\">b</Link></main>\n}\n")
	component := "\nfunc Other() gosx.Node {\n\treturn <p>x</p>\n}\n"
	for name, neighbour := range map[string]string{
		"types":      "type Form struct {\n\tName string\n}\n\ntype Link struct {\n\tHref string\n}\n" + component,
		"constants":  "const Form = \"form\"\n\nvar Link = \"link\"\n" + component,
		"text func":  "func Link(path string) string {\n\treturn \"/\" + path\n}\n" + component,
		"broken":     "// The component Link is built in.\n// component Form is, too.\nfunc Other() gosx.Node {\n\treturn <div>\n}\n",
		"broken use": "type Link struct{}\n\nfunc (l Link) Form() gosx.Node {\n\treturn <Form><Link></Form>\n}\n",
	} {
		t.Run(name, func(t *testing.T) {
			servedRepair(t, nil, map[string]string{"page.gsx": page, "other.gsx": repairPage(neighbour)}, `<main><form action="/x" method="post"`)
		})
	}
}

func TestParametersTakeTheCallsAttributes(t *testing.T) {
	data := map[string]any{"menu": []any{map[string]any{"label": "Home"}, map[string]any{"label": "About"}}}
	page := "\n\nfunc Page() gosx.Node {\n\treturn <main>%s</main>\n}\n"
	for name, tc := range map[string]struct{ src, call, want string }{
		"map":           {"func Row(item map[string]any) gosx.Node {\n\treturn <li>{item.label}</li>\n}", `<Each of={data.menu} as="entry"><Row item={entry} /></Each>`, "<main><li>Home</li><li>About</li></main>"},
		"caller's loop": {"func Row(item map[string]any) gosx.Node {\n\treturn <li>{item.label}</li>\n}", `<Each of={data.menu} as="item"><Row /></Each>`, "<main><li>Home</li><li>About</li></main>"},
		"text":          {"func Badge(label string) gosx.Node {\n\treturn <b>{label}</b>\n}", `<Badge label="New" />`, "<main><b>New</b></main>"},
		"closed guard":  {"func Guard(locked bool) gosx.Node {\n\treturn <div><If when={!locked}><p>SECRET</p></If></div>\n}", `<Guard locked={true} />`, "<main><div></div></main>"},
		"second":        {"func Badge(props any, label string) gosx.Node {\n\treturn <b>{label}</b>\n}", `<Badge label="New" />`, "<main><b>New</b></main>"},
		"request value": {"func LoginForm(csrf any) gosx.Node {\n\treturn <input name={csrf.field} />\n}", `<LoginForm />`, "<main><input /></main>"},
	} {
		t.Run(name, func(t *testing.T) {
			servedRepair(t, repairModule(t, data, FileTemplateBindings{}), map[string]string{"page.gsx": repairPage(tc.src + fmt.Sprintf(page, tc.call))}, tc.want)
		})
	}
	t.Run("bound", func(t *testing.T) {
		modules := repairModule(t, nil, FileTemplateBindings{Values: map[string]any{"title": "Hello"}})
		servedRepair(t, modules, map[string]string{"page.gsx": repairPage("func Page(title string) gosx.Node {\n\treturn <main>{title}</main>\n}\n")}, "<main>Hello</main>")
	})
	t.Run("as props", func(t *testing.T) {
		t.Setenv("GOSX_ENV", "development")
		src := "type CardProps struct {\n\tTitle string\n}\n\nfunc Card(p CardProps) gosx.Node {\n\treturn <p>{p.Title}</p>\n}"
		if w, logs := serveRepair(t, "/", nil, map[string]string{"page.gsx": repairPage(src + fmt.Sprintf(page, `<Card Title="Hello" />`))}); w.Code != http.StatusInternalServerError || !strings.Contains(logs, "props.Title") {
			t.Errorf("status=%d log=%s", w.Code, logs)
		}
	})
	// A value that nothing sets is no false.
	for name, src := range map[string]string{
		"attribute missing": "func Guard(locked bool) gosx.Node {\n\treturn <div><If when={!locked}><p>SECRET</p></If></div>\n}\n\nfunc Page() gosx.Node {\n\treturn <main><Guard lock={true} /></main>\n}\n",
		"page":              "func Page(locked bool) gosx.Node {\n\treturn <main><If when={!locked}><p>SECRET</p></If></main>\n}\n",
		"props of a page":   "func Page(props any) gosx.Node {\n\treturn <main><If when={!props.locked}><p>SECRET</p></If></main>\n}\n",
	} {
		t.Run(name, func(t *testing.T) { refusedRepair(t, nil, map[string]string{"page.gsx": repairPage(src)}) })
	}
}

type repairUser struct{ Name string }

func (u repairUser) IsAdmin() bool { return u.Name == "root" }

// Nothing may be decided with a value that the page does not have.
func TestValuesThatDecideNeedToRun(t *testing.T) {
	const helper = "func isGuest() bool {\n\treturn true\n}\n\nfunc Card(props any) gosx.Node {\n\treturn <div><If when={!props.open}><p>SECRET</p></If></div>\n}\n\n"
	data := map[string]any{"role": "guest", "docs": []any{map[string]any{"title": "SECRET", "viewers": []string{""}}}}
	noSession := errors.New("no session")
	modules := repairModule(t, data, FileTemplateBindings{Funcs: map[string]any{
		"viewer":  func(string) (string, error) { return "", noSession },
		"digits":  func(string) (int, error) { return 0, noSession },
		"me":      func() repairUser { return repairUser{"guest"} },
		"isAdmin": func() bool { return false },
		"check":   func() error { return noSession },
		"plan":    func() (bool, string, error) { return false, "no plan", nil },
	}})
	for name, body := range map[string]string{
		"else":                `<If when={isGuest()} else={"SECRET"}>guest</If>`,
		"filter":              `{data.docs.filter(func(d) { return !isHidden(d) }).map(func(d) { return d.title })}`,
		"find":                `{data.docs.find(func(d) { return !isHidden(d) }).title}`,
		"ternary":             `{isGuest() ? "guest" : "SECRET"}`,
		"component attribute": `<Card open={isGuest()} />`,
		"and":                 `{!(isGuest() && true) ? "SECRET" : "guest"}`,
		"or":                  `{!(isGuest() || false) ? "SECRET" : "guest"}`,
		"not":                 `{!isGuest()}SECRET`,
		"equal":               `<If when={isGuest() == false}>SECRET</If>`,
		"unequal":             `<If when={isGuest() != true}>SECRET</If>`,
		"method argument":     `{data.docs.filter(func(d) { return d.viewers.contains(viewer(data.role)) }).map(func(d) { return d.title })}`,
		"index":               `{[]string{"SECRET", "public"}[digits(data.role)]}`,
		"index sum":           `{[]string{"SECRET", "public"}[digits(data.role) + 0]}`,
		"substring":           `{"SECRET".substring(digits(data.role), 99)}`,
		"length":              `<If when={len(viewer(data.role)) == 0}>SECRET</If>`,
		"method, no call":     `<If when={me().IsAdmin}>SECRET</If>`,
		"func, no call":       `<If when={isAdmin}>SECRET</If>`,
		"func attribute":      `<Card open={!isAdmin} />`,
		"func compared":       `<If when={isAdmin != false}>SECRET</If>`,
		"returned error":      `<If when={check()}>SECRET</If>`,
		"three results":       `<If when={plan()}>SECRET</If>`,
	} {
		t.Run(name, func(t *testing.T) {
			refusedRepair(t, modules, map[string]string{"page.gsx": repairPage(helper + "func Page() gosx.Node {\n\treturn <main>" + body + "</main>\n}\n")})
		})
	}
	// The same calls decide well when they are written as they are meant.
	for name, body := range map[string]string{
		"method":   `<If when={me().IsAdmin()}>SECRET</If>`,
		"func":     `<If when={isAdmin()}>SECRET</If>`,
		"with nil": `<If when={check() == nil}>SECRET</If>`,
		"is bound": `<If when={isAdmin == nil}>SECRET</If>`,
	} {
		t.Run(name, func(t *testing.T) {
			servedRepair(t, modules, map[string]string{"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <main>" + body + "</main>\n}\n")}, "<main></main>")
		})
	}
}

// A lookup that found nothing returns an empty struct and false.
func TestEmptyResultWithFalseIsNoValue(t *testing.T) {
	modules := repairModule(t, nil, FileTemplateBindings{Funcs: map[string]any{
		"current": func() (repairUser, bool) { return repairUser{}, false },
		"root":    func() (repairUser, bool) { return repairUser{"root"}, true },
	}})
	servedRepair(t, modules, map[string]string{"page.gsx": repairPage("func Page() gosx.Node {\n\treturn <main><If when={current()}>SECRET</If><If when={root()}>root</If></main>\n}\n")}, "<main>root</main>")
}

// The framework puts user, session, page and others into every page. A Go name
// of the file means the file's own.
func TestGoNamesHideRequestValues(t *testing.T) {
	for name, src := range map[string]string{
		"package":        "package page\n\nimport \"example.test/app/user\"\n\nfunc Page() Node {\n\treturn <main><If when={!user.IsGuest(data.role)}><p>SECRET</p></If></main>\n}\n",
		"package member": "package page\n\nimport \"example.test/app/user\"\n\nfunc Page() Node {\n\treturn <main><If when={!user.Guest}><p>SECRET</p></If></main>\n}\n",
		"alias":          "package page\n\nimport session \"example.test/app/accounts\"\n\nfunc Page() Node {\n\treturn <main><If when={!session.IsGuest(data.role)}><p>SECRET</p></If></main>\n}\n",
		"func":           "func user(role string) bool {\n\treturn role == \"guest\"\n}\n\nfunc Page() gosx.Node {\n\treturn <main><If when={!user(data.role)}><p>SECRET</p></If></main>\n}\n",
		"var":            "var session = true\n\nfunc Page() gosx.Node {\n\treturn <main><If when={!session}><p>SECRET</p></If></main>\n}\n",
		"const":          "const action = \"locked\"\n\nfunc Page() gosx.Node {\n\treturn <main><If when={action != \"locked\"}><p>SECRET</p></If></main>\n}\n",
		"caller's loop":  "package page\n\nimport \"example.test/app/item\"\n\nfunc Row() Node {\n\treturn <li><If when={!item.IsHidden(\"x\")}><p>SECRET</p></If></li>\n}\n\nfunc Page() Node {\n\treturn <main><Each of={[]string{\"a\"}} as=\"item\"><Row /></Each></main>\n}\n",
	} {
		t.Run(name, func(t *testing.T) {
			refusedRepair(t, nil, map[string]string{"page.gsx": repairPage(src)})
		})
	}
	for name, tc := range map[string]struct{ src, want string }{
		"request value":   {"package page\n\nimport \"example.test/app/user\"\n\nfunc Page() Node {\n\treturn <main>{user.name}{request.method}</main>\n}\n", "<main>GET</main>"},
		"own loop":        {"package page\n\nimport \"example.test/app/item\"\n\nfunc Page() Node {\n\treturn <main><Each of={[]string{\"a\"}} as=\"item\">{item}{item.ToUpper()}</Each></main>\n}\n", "<main>aA</main>"},
		"guessed name":    {"package page\n\nimport \"example.test/shop/user-cart\"\n\nfunc Page() Node {\n\treturn <main><If when={cart}>SECRET</If>{cart.total}ok</main>\n}\n", "<main>ok</main>"},
		"no name of data": {"package page\n\nimport \"example.test/app/user\"\n\nfunc Page() Node {\n\treturn <main><If when={data.user.Name}>SECRET</If>ok</main>\n}\n", "<main>ok</main>"},
	} {
		t.Run(name, func(t *testing.T) {
			servedRepair(t, nil, map[string]string{"page.gsx": tc.src}, tc.want)
		})
	}
	t.Run("bound", func(t *testing.T) {
		modules := repairModule(t, nil, FileTemplateBindings{Values: map[string]any{"user": map[string]any{"IsGuest": func(string) bool { return true }}}})
		servedRepair(t, modules, map[string]string{"page.gsx": "package page\n\nimport \"example.test/app/user\"\n\nfunc Page() Node {\n\treturn <main><If when={!user.IsGuest(\"x\")}><p>SECRET</p></If></main>\n}\n"}, "<main></main>")
	})
}

// A function's branch that is only shown may stay blank. The refused page is
// never stored.
func TestShownBranchStaysBlankAndRefusalIsNotStored(t *testing.T) {
	const helper = "func helper() string {\n\treturn \"x\"\n}\n\nfunc Page() gosx.Node {\n\treturn <main>%s</main>\n}\n"
	t.Setenv("GOSX_ENV", "production")
	w, logs := serveRepair(t, "/", repairModule(t, map[string]any{"a": true}, FileTemplateBindings{}), map[string]string{"page.gsx": repairPage(fmt.Sprintf(helper, `{data.a ? helper() : "SECRET"}`))})
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "<main></main>") {
		t.Errorf("status=%d body=%s log=%s", w.Code, w.Body.String(), logs)
	}
	w, _ = serveRepair(t, "/", nil, map[string]string{"page.gsx": repairPage(fmt.Sprintf(helper, `{helper() == "x"}`))})
	if cc := w.Header().Get("Cache-Control"); w.Code != http.StatusInternalServerError || cc != "no-store" {
		t.Errorf("status=%d Cache-Control=%q", w.Code, cc)
	}
}

func TestBindingRunsANeighboursFuncComponent(t *testing.T) {
	guard := func(props map[string]any, children gosx.Node) gosx.Node { return gosx.El("p", gosx.Text("SIGNIN")) }
	for _, name := range []string{"Guard", "Form"} {
		modules := repairModule(t, nil, FileTemplateBindings{Components: map[string]any{name: guard}})
		servedRepair(t, modules, map[string]string{
			"page.gsx":  repairPage(fmt.Sprintf("func Page() gosx.Node {\n\treturn <main><%[1]s><p>SECRET</p></%[1]s></main>\n}\n", name)),
			"guard.gsx": repairPage(fmt.Sprintf("func %s(props any) gosx.Node {\n\treturn <div>{props.Children}</div>\n}\n", name)),
		}, "<main><p>SIGNIN</p></main>")
	}
}

func TestLayoutSlotStaysTheSlot(t *testing.T) {
	servedRepair(t, nil, map[string]string{
		"page.gsx":   repairPage("func Page() gosx.Node {\n\treturn <p>content</p>\n}\n"),
		"layout.gsx": repairPage("func Slot() gosx.Node {\n\treturn <aside>SECRET</aside>\n}\n\nfunc Layout() gosx.Node {\n\treturn <main><Slot /></main>\n}\n"),
	}, "<main><p>content</p></main>")
	refusedRepair(t, nil, map[string]string{
		"page.gsx":   repairPage("func Page() gosx.Node {\n\treturn <p>SECRET</p>\n}\n"),
		"layout.gsx": repairPage("func Slot() gosx.Node {\n\tif data.locked {\n\t\treturn <p>locked</p>\n\t}\n\treturn <div>{children}</div>\n}\n\nfunc Layout() gosx.Node {\n\treturn <main><Slot /></main>\n}\n"),
	})
}

// While the folder cannot be read, nobody knows whether another file guards the
// children. The next request must not remember that.
func TestUnreadableFolderFailsThePage(t *testing.T) {
	for _, name := range []string{"Guard", "Form"} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("GOSX_ENV", "production")
			root := filepath.Join(t.TempDir(), "app")
			writeRouteFile(t, root, "page.gsx", repairPage(fmt.Sprintf("func Page() gosx.Node {\n\treturn <main><%[1]s Open={false}><p>SECRET</p></%[1]s></main>\n}\n", name)))
			writeRouteFile(t, root, "guard.gsx", repairPage(fmt.Sprintf("var _ gosx.Node\n\ntype GuardProps struct {\n\tOpen bool\n}\n\ncomponent %s(props: GuardProps) {\n\treturn <div><If cond={props.Open}>{children}</If></div>\n}\n", name)))
			page := filepath.Join(root, "page.gsx")
			render := func() (string, error) {
				node, err := renderFileNode(page, fileRenderOptions{EvalEnv: newFileRenderEnv(nil, FilePage{})})
				return gosx.RenderHTML(node), err
			}
			if _, err := loadCachedGSXProgram(page); err != nil {
				t.Fatal(err)
			}
			for from, to := range map[string]string{root: root + ".away"} {
				if err := os.Rename(from, to); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(from, nil, 0o600); err != nil {
					t.Fatal(err)
				}
				if html, err := render(); err == nil {
					t.Errorf("rendered %s", html)
				}
				if err := errors.Join(os.Remove(from), os.Rename(to, from)); err != nil {
					t.Fatal(err)
				}
			}
			if html, err := render(); err != nil || html != "<main><div></div></main>" {
				t.Errorf("after: %s, %v", html, err)
			}
		})
	}
}

// A component that Go renders from a loaded file finds the other files of its
// folder, as the page does.
func TestLoadedProgramFindsItsNeighbours(t *testing.T) {
	panel := repairPage("func Panel() gosx.Node {\n\treturn <section><Guard Open={false}><p>SECRET</p></Guard></section>\n}\n")
	guard := "var _ gosx.Node\n\ntype GuardProps struct {\n\tOpen bool\n}\n\ncomponent Guard(props: GuardProps) {\n\treturn <div class=\"%s\"><If cond={props.Open}>{children}</If></div>\n}\n"
	root := t.TempDir()
	for _, folder := range []string{"a", "b"} {
		writeRouteFile(t, root, folder+"/page.gsx", panel)
		writeRouteFile(t, root, folder+"/guard.gsx", repairPage(fmt.Sprintf(guard, folder)))
	}
	writeRouteFile(t, root, "c/page.gsx", panel)
	writeRouteFile(t, root, "c/guard.gsx", repairPage("func Guard(props any) gosx.Node {\n\treturn <div>{props.Children}</div>\n}\n"))
	programs := map[string]string{}
	for _, folder := range []string{"a", "b", "c", "a"} {
		prog, err := LoadFileProgram(filepath.Join(root, folder, "page.gsx"))
		if err != nil {
			t.Fatal(err)
		}
		html, err := RenderProgramComponent(prog, "Panel", ProgramRenderEnv{})
		programs[folder] = fmt.Sprint(html, err != nil)
	}
	for folder, want := range map[string]string{
		"a": `<section><div class="a"></div></section>false`,
		"b": `<section><div class="b"></div></section>false`,
		"c": "true",
	} {
		if programs[folder] != want {
			t.Errorf("%s: %s, want %s", folder, programs[folder], want)
		}
	}
}

func TestSpecialPagesShowTheirOwnComponent(t *testing.T) {
	helper := "func Account() gosx.Node {\n\treturn <p>SECRET</p>\n}\n\n"
	good := helper + "func %s() gosx.Node {\n\treturn <p>sorry</p>\n}\n"
	refused := helper + "func %s() gosx.Node {\n\tif data.signedIn {\n\t\treturn <Account />\n\t}\n\treturn <p>sorry</p>\n}\n"
	page := repairPage("func Page() gosx.Node {\n\treturn <p>ok</p>\n}\n")
	fails := repairPage("func Page() gosx.Node {\n\treturn <p><If when={explode()}>x</If></p>\n}\n")
	for name, tc := range map[string]struct {
		path string
		code int
		want string
		file map[string]string
	}{
		"not found":         {"/missing", 404, "<p>sorry</p>", map[string]string{"page.gsx": page, "not-found.gsx": repairPage(fmt.Sprintf(good, "NotFound"))}},
		"NotFoundPage":      {"/missing", 404, "<p>sorry</p>", map[string]string{"page.gsx": page, "not-found.gsx": repairPage(fmt.Sprintf(good, "NotFoundPage"))}},
		"refused not found": {"/missing", 500, "", map[string]string{"page.gsx": page, "not-found.gsx": repairPage(fmt.Sprintf(refused, "NotFound"))}},
		"error":             {"/", 500, "<p>sorry</p>", map[string]string{"page.gsx": fails, "error.gsx": repairPage(fmt.Sprintf(good, "Error"))}},
		"ErrorPage":         {"/", 500, "<p>sorry</p>", map[string]string{"page.gsx": fails, "error.gsx": repairPage(fmt.Sprintf(good, "ErrorPage"))}},
		"refused error":     {"/", 500, "", map[string]string{"page.gsx": fails, "error.gsx": repairPage(fmt.Sprintf(refused, "Error"))}},
		"page without name": {"/", 500, "", map[string]string{"page.gsx": repairPage(fmt.Sprintf(refused, "Home"))}},
	} {
		t.Run(name, func(t *testing.T) {
			for _, env := range []string{"development", "production"} {
				t.Setenv("GOSX_ENV", env)
				w, logs := serveRepair(t, tc.path, nil, tc.file)
				if w.Code != tc.code || !strings.Contains(w.Body.String(), tc.want) || strings.Contains(w.Body.String(), "SECRET") {
					t.Errorf("%s: status=%d body=%s log=%s", env, w.Code, w.Body.String(), logs)
				}
			}
		})
	}
}
