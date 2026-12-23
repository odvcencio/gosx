package ir_test

import (
	"errors"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/ir"
)

// A local that nothing reads and that does nothing is dropped without harm. A
// tag, a member or a quoted value that only looks like it does not read it.
func TestDroppedStatementWithoutEffectIsAccepted(t *testing.T) {
	for name, body := range map[string]string{
		"tag of another name":   "title := \"x\"\n\treturn <Card />",
		"member in attribute":   "title := \"x\"\n\treturn <p data-x={data.title}>{data.title}</p>",
		"read before declared":  "_ = title\n\ttitle := \"x\"\n\treturn <p>ok</p>",
		"blank never read":      "var _ Node\n\t_ = data\n\treturn <p>ok</p>",
		"blank constant":        "const _ = 1\n\t_ = data\n\treturn <p>ok</p>",
		"var without value":     "var unused int\n\treturn <p>ok</p>",
		"var with plain value":  "var unused = 1\n\treturn <p>ok</p>",
		"constant expression":   "const unused = len(\"ab\")\n\treturn <p>ok</p>",
		"range declares":        "for i, item := range data.items {\n\t}\n\treturn <p>ok</p>",
		"empty statement":       "return <p>ok</p>;;",
		"comment beside nil":    "return <p>ok</p>, /* c */ nil",
		"comment after return":  "return <p>ok</p> // note",
		"block comment after":   "return <p>ok</p> /* note */",
		"comment after nil":     "return <p>ok</p>, nil // note",
		"if with empty else if": "if data.a {\n\t} else if data.b {\n\t}\n\treturn <p>ok</p>",
	} {
		t.Run(name, func(t *testing.T) {
			prog := lowerForRepair(t, "func Page(props any) Node {\n\t"+body+"\n}\n")
			if len(prog.Components) != 1 || len(prog.Components[0].UnexecutedBody) != 0 {
				t.Fatalf("UnexecutedBody = %+v", prog.Components)
			}
		})
	}
}

// A statement that would call something or end the component is recorded.
func TestDroppedStatementWithEffectIsRefused(t *testing.T) {
	for name, body := range map[string]string{
		"call in if initializer": "if x := audit(); x {\n\t}",
		"call in else":           "if data.a {\n\t} else {\n\t\taudit()\n\t}",
		"range over a call":      "for range audit() {\n\t}",
		"var with a call":        "var unused = audit()",
		"grouped var with call":  "var (\n\t\tunused = audit()\n\t)",
		"short var with a call":  "unused := audit()",
		"blank assigned a call":  "_ = audit()",
	} {
		t.Run(name, func(t *testing.T) {
			prog := lowerForRepair(t, "func Page(props any) Node {\n\t"+body+"\n\treturn <p>ok</p>\n}\n")
			if len(prog.Components) != 1 || len(prog.Components[0].UnexecutedBody) != 1 {
				t.Fatalf("UnexecutedBody = %+v", prog.Components)
			}
			if d := prog.Components[0].UnexecutedBody[0]; d.Span.StartLine != 6 || prog.Components[0].HasUnexecutedReturn {
				t.Fatalf("diagnostic = %+v", d)
			}
		})
	}
}

// Each refusal says what is wrong with the body and on which line.
func TestLegacyRefusalSaysWhatIsWrong(t *testing.T) {
	const (
		early  = "conditional or early return"
		before = "statement before return"
		last   = "must end with a single top-level GSX return"
		single = "must return a single GSX element or fragment"
	)
	type issue struct {
		line int
		text string
	}
	for name, tc := range map[string]struct {
		body    string
		returns bool
		want    []issue
	}{
		"closure that returns":  {"f := func() {\n\t\treturn\n\t}\n\treturn <p>ok</p>", false, []issue{{6, before}}},
		"if else at the end":    {"if data.a {\n\t\treturn <p>a</p>\n\t} else {\n\t\treturn <p>b</p>\n\t}", true, []issue{{6, early}}},
		"call after the return": {"return <p>ok</p>\n\taudit()", true, []issue{{6, early}, {7, last}}},
		"call returned last":    {"if data.a {\n\t\treturn <p>a</p>\n\t}\n\treturn render()", true, []issue{{6, early}, {9, single}}},
		"second result":         {"return <p>ok</p>, denied", true, []issue{{6, single}}},
	} {
		t.Run(name, func(t *testing.T) {
			comp := lowerForRepair(t, "func Page(props any) Node {\n\t"+tc.body+"\n}\n").Components[0]
			if comp.HasUnexecutedReturn != tc.returns || len(comp.UnexecutedBody) != len(tc.want) {
				t.Fatalf("returns = %v, UnexecutedBody = %+v", comp.HasUnexecutedReturn, comp.UnexecutedBody)
			}
			for i, want := range tc.want {
				if d := comp.UnexecutedBody[i]; d.Span.StartLine != want.line || !strings.Contains(d.Message, want.text) {
					t.Errorf("diagnostic %d = %+v, want line %d, %q", i, d, want.line, want.text)
				}
			}
		})
	}
}

// An island is told what an island can run, not how to compile the file.
func TestLegacyIslandHintsAreAboutIslands(t *testing.T) {
	for body, want := range map[string]string{
		"if data.a {\n\t\treturn <p>a</p>\n\t}": "control flow into an event handler",
		"audit()":                               "only signal, computed, and handler declarations",
	} {
		comp := lowerForRepair(t, "//gosx:island\nfunc Panel() Node {\n\t"+body+"\n\treturn <p>b</p>\n}\n").Components[0]
		if len(comp.UnexecutedBody) != 1 {
			t.Fatalf("UnexecutedBody = %+v", comp.UnexecutedBody)
		}
		if hint := comp.UnexecutedBody[0].Hint; !strings.Contains(hint, want) || strings.Contains(hint, "gosx compile") {
			t.Errorf("hint = %q", hint)
		}
	}
}

// An island runs only its signals, computeds and handlers. A local of any other
// shape is recorded as a lost declaration.
func TestIslandRecordsAnUnsupportedLocal(t *testing.T) {
	const island = "//gosx:island\nfunc Panel() Node {\n\tcount := signal.New(0)\n\t%s\n\treturn <b>{count.Get()}</b>\n}\n"
	lower := func(t *testing.T, local string) *ir.Program {
		return lowerForRepair(t, strings.Replace(island, "%s", local, 1))
	}
	for name, local := range map[string]string{
		"short":              "x := audit()",
		"var":                "var x = audit()",
		"grouped var":        "var (\n\t\tx = audit()\n\t)",
		"one of a group":     "var (\n\t\ta = signal.New(1)\n\t\tx = audit()\n\t)",
		"one of two names":   "a, x := signal.New(1), audit()",
		"two names one call": "a, x := audit()",
		"var two names":      "var a, x = audit()",
	} {
		t.Run(name, func(t *testing.T) {
			prog := lower(t, local)
			got := prog.Components[0].UnexecutedBody
			if len(got) != 1 || got[0].Code != "legacy-lost-declaration" || got[0].Span.StartLine != 8 {
				t.Fatalf("UnexecutedBody = %+v", got)
			}
			// LowerIsland alone accepts a lost declaration and leaves the
			// refusal to the caller.
			if _, err := ir.LowerIsland(prog, 0); err != nil {
				t.Fatalf("LowerIsland: %v", err)
			}
		})
	}
	for name, local := range map[string]string{
		"var":         "var a = signal.New(1)",
		"grouped var": "var (\n\t\ta = signal.New(1)\n\t\tb = signal.New(2)\n\t)",
	} {
		t.Run("supported "+name, func(t *testing.T) {
			if got := lower(t, local).Components[0].UnexecutedBody; len(got) != 0 {
				t.Fatalf("UnexecutedBody = %+v", got)
			}
		})
	}
	// Any other statement is not a lost declaration, and lowering refuses it.
	prog := lower(t, "audit()")
	if got := prog.Components[0].UnexecutedBody; len(got) != 1 || got[0].Code != "" {
		t.Fatalf("UnexecutedBody = %+v", got)
	}
	if _, err := ir.LowerIsland(prog, 0); err == nil {
		t.Fatal("LowerIsland accepted a dropped call")
	}
}

// entryNames lists the declarations that may have been meant as the page.
func entryNames(decls []ir.UnrenderedDecl) []string {
	var names []string
	for _, decl := range decls {
		names = append(names, decl.Name)
	}
	return names
}

// A declaration may be a page when it holds markup or its result may be a Node.
func TestDeclarationThatMayBeAPageIsAnEntry(t *testing.T) {
	for name, tc := range map[string]struct {
		src   string
		entry bool
	}{
		"markup in a call":       {"func Home() any {\n\treturn wrap(<p>a</p>)\n}\n", true},
		"markup in parentheses":  {"func Home() any {\n\treturn (<p>a</p>)\n}\n", true},
		"markup in a func value": {"var Home = wrap(func() any { return <p>a</p> })\n", true},
		"private Node func":      {"func home() Node {\n\treturn account()\n}\n", true},
		"func value":             {"var Home = func() Node {\n\treturn account()\n}\n", true},
		"wrapped func value":     {"var Home = wrap(func() Node {\n\treturn account()\n})\n", true},
		"text func":              {"func Home() string {\n\treturn \"a\"\n}\n", false},
		"constant":               {"const Home = 1\n", false},
		"text func value":        {"var Home = func() string { return \"a\" }\n", false},
	} {
		t.Run(name, func(t *testing.T) {
			prog := lowerForRepair(t, tc.src)
			if len(prog.Unrendered) != 1 || prog.Unrendered[0].Entry != tc.entry {
				t.Fatalf("Unrendered = %+v", prog.Unrendered)
			}
		})
	}
}

// Only a method named like a page or layout can have been meant as one.
func TestPageAndLayoutMethodsAreRecorded(t *testing.T) {
	for name, tc := range map[string]struct {
		method string
		want   []string
	}{
		"Page":           {"Page() Node {\n\treturn <p>a</p>\n}", []string{""}},
		"Layout":         {"Layout() Node {\n\treturn <p>a</p>\n}", []string{""}},
		"Page of text":   {"Page() string {\n\treturn \"a\"\n}", nil},
		"another method": {"Draw() Node {\n\treturn <p>a</p>\n}", nil},
	} {
		t.Run(name, func(t *testing.T) {
			prog := lowerForRepair(t, "type T struct{}\n\nfunc (T) "+tc.method+"\n")
			if got := entryNames(prog.Unrendered); !slices.Equal(got, tc.want) {
				t.Fatalf("Unrendered = %+v", prog.Unrendered)
			}
		})
	}
}

// The declaration with a preferred name is the only one that counts. Without
// one, every declaration that may be a page counts.
func TestUnrenderedEntriesPreferTheNamedDeclaration(t *testing.T) {
	const src = "func Other() Node {\n\treturn account()\n}\n\nfunc Page() Node {\n\treturn account()\n}\n\nfunc Title() string {\n\treturn \"a\"\n}\n"
	prog := lowerForRepair(t, src)
	if got := entryNames(prog.UnrenderedEntries("Page")); !slices.Equal(got, []string{"Page"}) {
		t.Errorf("preferred: %v", got)
	}
	if got := entryNames(prog.UnrenderedEntries()); !slices.Equal(got, []string{"Other", "Page"}) {
		t.Errorf("all: %v", got)
	}
}

// A blank variable runs when the package loads. A constant never does.
func TestBlankConstantIsNotSkippedInit(t *testing.T) {
	prog := lowerForRepair(t, "const _ = 1 << 2\n\nconst (\n\t_ = len(\"ab\")\n)\n\nfunc Page() Node {\n\treturn <p>ok</p>\n}\n")
	if len(prog.SkippedInit) != 0 {
		t.Fatalf("SkippedInit = %+v", prog.SkippedInit)
	}
}

// props and children are filled by the page renderer, and _ cannot be read.
func TestUnboundParamsLeaveOutTheOnesThePageFills(t *testing.T) {
	prog := lowerForRepair(t, "func Page(props any, children Node, _ int, extra string) Node {\n\treturn <p>ok</p>\n}\n")
	if got := prog.Components[0].UnboundParams; !slices.Equal(got, []string{"extra"}) {
		t.Fatalf("UnboundParams = %v", got)
	}
}

const islandGoHead = "package page\n\nimport (\n\t\"m31labs.dev/gosx/signal\"\n\t_ \"example.test/driver\"\n\t\"example.test/browser\"\n)\n\nconst guest = \"guest\"\n\nvar limit = 3\n\nfunc save() {}\n\nvar _ = 1\n\n"

// goNameIsland is an island whose func line is 18.
func goNameIsland(t *testing.T, body, markup string) *ir.Program {
	t.Helper()
	prog, err := parse(t, []byte(islandGoHead+"//gosx:island\nfunc Panel(props any) Node {\n\tcount := signal.New(0)\n\t"+body+"\n\treturn <div>\n"+markup+"\n\t</div>\n}\n"))
	if err != nil {
		t.Fatalf("Lower: %v", err)
	}
	return prog
}

// The error about a Go name is on the line of the expression that reads it. A
// signal or handler has no line of its own, so the component's is used.
func TestIslandGoNameErrorCarriesTheLine(t *testing.T) {
	for name, tc := range map[string]struct {
		body, markup, name string
		line               int
	}{
		"text":                {"", "<b>a</b>\n<b>{limit}</b>", "limit", 23},
		"attribute":           {"", "<b\ntitle={guest}>a</b>", "guest", 23},
		"signal":              {"other := signal.New(limit)", "<b>{other.Get()}</b>", "limit", 18},
		"handler":             {"set := func() { count.Set(limit) }", "<button onClick={set}>x</button>", "limit", 18},
		"first of two names":  {"", "<b>{guest + limit}</b>", "guest", 22},
		"else of a ternary":   {"", "<b>a</b>\n{props.a ? <i>a</i> : limit}", "limit", 23},
		"fallback":            {"", "<b>a</b>\n<If when={props.a} fallback={limit}>a</If>", "limit", 23},
		"browser in the page": {"", "<b>{browser}</b>", "browser", 22},
		"ternary condition":   {"", "<b>a</b>\n<b>{limit > 1 ? <i>a</i> : <i>b</i>}</b>", "limit", 23},
	} {
		t.Run(name, func(t *testing.T) {
			prog := goNameIsland(t, tc.body, tc.markup)
			_, err := ir.LowerIsland(prog, 0)
			var diags *ir.DiagnosticsError
			if !errors.As(err, &diags) || len(diags.Diagnostics) != 1 {
				t.Fatalf("error = %v", err)
			}
			if d := diags.Diagnostics[0]; d.Span.StartLine != tc.line || !strings.Contains(d.Message, `"`+tc.name+`"`) || d.Hint == "" {
				t.Fatalf("diagnostic = %+v", d)
			}
			// gosx check reports the same place.
			found := ir.Validate(prog)
			if len(found) != 1 || found[0].Span.StartLine != tc.line || found[0].Hint != diags.Diagnostics[0].Hint {
				t.Fatalf("Validate = %+v", found)
			}
		})
	}
}

// The island's own names are not Go code, whatever the file declares.
func TestIslandOwnNamesAreNotGoNames(t *testing.T) {
	for name, tc := range map[string]struct{ body, markup string }{
		"blank":              {"", "<b>{_}</b>"},
		"handler":            {"save := func() { count.Set(1) }\n\tother := func() { count.Set(save) }", "<button onClick={other}>x</button>"},
		"browser in handler": {"run := func() { count.Set(browser) }", "<button onClick={run}>x</button>"},
	} {
		t.Run(name, func(t *testing.T) {
			prog := goNameIsland(t, tc.body, tc.markup)
			if _, err := ir.LowerIsland(prog, 0); err != nil {
				t.Fatalf("%+v", errorDiagnostics(err))
			}
		})
	}
}

func errorDiagnostics(err error) []ir.Diagnostic {
	var diags *ir.DiagnosticsError
	if errors.As(err, &diags) {
		return diags.Diagnostics
	}
	return nil
}

// Other lowering errors of an island are reported as they are.
func TestIslandLoweringKeepsOtherErrors(t *testing.T) {
	prog := lowerForRepair(t, "//gosx:island\nfunc Panel() Node {\n\treturn <div>\n\t\t<Missing />\n\t</div>\n}\n")
	if _, err := ir.LowerIsland(prog, 0); err == nil || !strings.Contains(err.Error(), "Missing") {
		t.Fatalf("error = %v", err)
	}
	if found := ir.Validate(prog); len(found) == 0 {
		t.Fatal("Validate reports nothing")
	}
}

// Expressions always read true, false and nil as the literals, so a page cannot
// render a component for which its file gives them another meaning.
func TestLiteralNamesCannotBeDeclaredAgain(t *testing.T) {
	for name, src := range map[string]string{
		"const":     "const true = false\n\nfunc Page() Node {\n\treturn <p>x</p>\n}\n",
		"var":       "var nil = 1\n\nfunc Page() Node {\n\treturn <p>x</p>\n}\n",
		"func":      "func false() bool {\n\treturn true\n}\n\nfunc Page() Node {\n\treturn <p>x</p>\n}\n",
		"parameter": "func Card(true bool) Node {\n\treturn <p>x</p>\n}\n",
	} {
		t.Run(name, func(t *testing.T) {
			body := lowerForRepair(t, src).Components[0].UnexecutedBody
			if len(body) != 1 || !strings.Contains(body[0].Message, "another declaration of") {
				t.Fatalf("UnexecutedBody = %+v", body)
			}
		})
	}
	for _, local := range []string{"true := data.signedIn", "const false = true", "var nil = data.role"} {
		prog := lowerForRepair(t, "func Page() Node {\n\t"+local+"\n\treturn <p>x</p>\n}\n")
		if len(prog.Components[0].UnexecutedBody) != 1 {
			t.Errorf("%s: accepted", local)
		}
	}
}

// gosx check reports what only lowering an island finds on the line it is on.
func TestValidateReportsAnInlineHandlerOnItsLine(t *testing.T) {
	prog := lowerForRepair(t, "//gosx:island\nfunc Panel() Node {\n\treturn <div>\n\t\t<button onClick={func() { audit() }}>go</button>\n\t</div>\n}\n")
	found := ir.Validate(prog)
	if len(found) != 1 {
		t.Fatalf("Validate = %+v", found)
	}
	if line := prog.Components[0].Span.StartLine; found[0].Span.StartLine != line+2 {
		t.Errorf("reported at line %d, the component starts at %d", found[0].Span.StartLine, line)
	}
}

// gosx check reports a dropped return of an island once, on its own line.
func TestValidateReportsAnIslandEarlyReturnOnce(t *testing.T) {
	prog := lowerForRepair(t, "//gosx:island\nfunc Panel() Node {\n\tif data.a {\n\t\treturn <p>a</p>\n\t}\n\treturn <p>b</p>\n}\n")
	found := ir.Validate(prog)
	if len(found) != 1 || !strings.HasPrefix(found[0].Message, "component Panel contains a conditional or early return") {
		t.Fatalf("Validate = %+v", found)
	}
	if line := prog.Components[0].Span.StartLine; found[0].Span.StartLine != line+1 {
		t.Errorf("reported at line %d, the component starts at %d", found[0].Span.StartLine, line)
	}
}
