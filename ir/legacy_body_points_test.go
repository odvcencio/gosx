package ir_test

import (
	"errors"
	"strings"
	"testing"

	"m31labs.dev/gosx/ir"
)

func TestGoDeclsHoldNoTypes(t *testing.T) {
	prog := lowerForRepair(t, "type Link struct{}\n\ntype (\n\tA = int\n\tB string\n)\n\nfunc helper() int { return 1 }\n\nconst c = 1\n")
	if got := strings.Join(prog.GoDecls, ","); got != "helper,c" {
		t.Fatalf("GoDecls = %q", got)
	}
}

func TestUnrenderedEntryNeedsAResultThatMayBeANode(t *testing.T) {
	const types = "type Item struct{ Body Node }\n\ntype View = gosx.Node\n\ntype Other View\n\ntype Make func() Node\n\ntype Shape interface{ Draw() Node }\n\ntype Title string\n\n"
	for result, want := range map[string]bool{
		"Node": true, "gosx.Node": true, "(Node, error)": true, "View": true, "Other": true, "Make": true,
		"Item": false, "*Item": false, "[]Item": false, "map[string]Item": false, "Shape": false, "Title": false,
		"[]string": false, "*int": false, "func() int": false, "any": false, "interface{}": false,
		"elsewhere.View": false, "Undeclared": false,
	} {
		prog := lowerForRepair(t, types+"func Home() "+result+" {\n\treturn zero()\n}\n")
		decl, ok := prog.UnrenderedByName("Home")
		if !ok || decl.Entry != want {
			t.Errorf("result %s: Entry = %v, want %v", result, decl.Entry, want)
		}
	}
	if decl, _ := lowerForRepair(t, types+"func home() View {\n\treturn zero()\n}\n").UnrenderedByName("home"); decl.Entry {
		t.Error("a private func counts only when it names Node")
	}
}

func TestDroppedDeclarationCountsOnlyWhereGoCodeReadsIt(t *testing.T) {
	const page = "func Page(props any) Node {\n\t%s\n\treturn %s\n}\n"
	for name, tc := range map[string][2]string{
		"attribute name":   {"const max = 3", `<input max="5" />`},
		"text":             {"type card struct{}", `<p>A card</p>`},
		"quoted value":     {"const max = 3", `<input title="max" />`},
		"tag name":         {"const Card = 3", `<Card />`},
		"lowercase tag":    {"p := 1", `<p>ok</p>`},
		"field":            {"const max = 3", `<p>{props.max}</p>`},
		"string":           {"const max = 3", `<p class={"max"}>{"max"}</p>`},
		"string in braces": {"max := 3", `<p data-x={join("max", props.a)}>ok</p>`},
		"comment":          {"max := 3", `<p data-x={props.a /* max */}>{props.b /* max */}</p>`},
		"text in ternary":  {"max := 3", `<p>{props.a ? <b>max</b> : "max"}</p>`},
		"raw text":         {"max := 3", `<style>.max{}</style>`},
		"member tag":       {"const ui = 3", `<ui.Card />`},
	} {
		t.Run(name, func(t *testing.T) {
			prog := lowerForRepair(t, strings.Replace(strings.Replace(page, "%s", tc[0], 1), "%s", tc[1], 1))
			if got := prog.Components[0].UnexecutedBody; len(got) != 0 {
				t.Fatalf("UnexecutedBody = %+v", got)
			}
		})
	}
	for name, tc := range map[string][2]string{
		"text expression":   {"const max = 3", `<p>{max}</p>`},
		"attribute":         {"const max = 3", `<input max={max} />`},
		"spread":            {"attrs := 3", `<input {...attrs} />`},
		"ternary":           {"max := 3", `<p>{props.a ? max : 0}</p>`},
		"ternary attribute": {"max := 3", `<p data-x={props.a ? max : 0}>ok</p>`},
		"nested markup":     {"max := 3", `<p>{props.a ? <b data-x={max}>x</b> : "y"}</p>`},
		"local component":   {"Card := props.card", `<Card />`},
		"local member tag":  {"ui := props.ui", `<ui.Card />`},
		"local type tag":    {"type Guard struct{}", `<Guard>ok</Guard>`},
		"composite type":    {"type row struct{}", `<p>{len([]row{})}</p>`},
		"later statement":   {"max := 3\n\tif props.a == max {\n\t}", `<p>ok</p>`},
	} {
		t.Run("read "+name, func(t *testing.T) {
			prog := lowerForRepair(t, strings.Replace(strings.Replace(page, "%s", tc[0], 1), "%s", tc[1], 1))
			if len(prog.Components[0].UnexecutedBody) == 0 {
				t.Fatal("must be refused")
			}
		})
	}
}

func TestIslandCannotReadAGoNameOfItsFile(t *testing.T) {
	const head = "package page\n\nimport (\n\t\"m31labs.dev/gosx/signal\"\n\t\"example.test/go-flags/v2\"\n\t\"example.test/shop-go\"\n\tacl \"example.test/access\"\n)\n\nconst guest = \"guest\"\n\nvar limit = 3\n\nfunc allowed() bool { return false }\n\n"
	island := func(params, body, markup string) error {
		t.Helper()
		prog, err := parse(t, []byte(head+"//gosx:island\nfunc Panel("+params+") Node {\n\tcount := signal.New(0)\n\t"+body+"\n\treturn <div>"+markup+"<span>{count.Get()}</span></div>\n}\n"))
		if err != nil {
			t.Fatalf("Lower: %v", err)
		}
		_, err = ir.LowerIsland(prog, 0)
		return err
	}
	for name, tc := range map[string]struct{ params, body, markup, name string }{
		"const":           {"props any", "", "<If when={props.role != guest}><p>s</p></If>", "guest"},
		"var":             {"props any", "", "<b>{limit}</b>", "limit"},
		"func":            {"props any", "", "<If when={!allowed}><p>s</p></If>", "allowed"},
		"alias":           {"props any", "", "<If when={!acl.Locked}><p>s</p></If>", "acl"},
		"import":          {"props any", "", "<If when={!flags.Locked}><p>s</p></If>", "flags"},
		"import -go":      {"props any", "", "<If when={!shop.Locked}><p>s</p></If>", "shop"},
		"attribute":       {"props any", "", "<p title={guest}>s</p>", "guest"},
		"signal init":     {"props any", "other := signal.New(limit)", "<b>{other.Get()}</b>", "limit"},
		"computed":        {"props any", "c := signal.Derive(func() bool { return props.role != guest })", "<b>{c.Get()}</b>", "guest"},
		"handler":         {"props any", "set := func() { count.Set(limit) }", "<button onClick={set}>x</button>", "limit"},
		"closure":         {"props any", "", "<b>{len(props.rows.filter(func(r) { return r != guest }))}</b>", "guest"},
		"each collection": {"props any", "", "<Each of={limit} as=\"x\"><b>{x}</b></Each>", "limit"},
	} {
		t.Run(name, func(t *testing.T) {
			err := island(tc.params, tc.body, tc.markup)
			var diags *ir.DiagnosticsError
			if !errors.As(err, &diags) || len(diags.Diagnostics) != 1 {
				t.Fatalf("error = %v", err)
			}
			if d := diags.Diagnostics[0]; d.Span.StartLine < 17 || d.Span.StartCol == 0 || !strings.Contains(d.Message, `"`+tc.name+`"`) {
				t.Fatalf("diagnostic = %+v", d)
			}
		})
	}
	for name, tc := range map[string]struct{ params, body, markup string }{
		"prop":              {"props any", "", "<b>{props.guest}{props.limit}</b>"},
		"other name":        {"props any", "", "<b>{title}</b>"},
		"signal":            {"props any", "guest := signal.New(\"a\")", "<b>{guest.Get()}</b>"},
		"computed name":     {"props any", "limit := signal.Derive(func() int { return 1 })", "<b>{limit.Get()}</b>"},
		"loop variable":     {"props any", "", "<Each of={props.rows} as=\"guest\" index=\"limit\"><b>{guest}{limit}</b></Each>"},
		"loop in a handler": {"props any", "", "<Each of={props.rows} as=\"guest\"><button onClick={count.Set(guest)}>x</button></Each>"},
		"closure parameter": {"props any", "", "<b>{len(props.rows.filter(func(guest) { return guest != \"\" }))}</b>"},
		"event field":       {"p any", "set := func() { count.Set(value) }", "<input onInput={set} />"},
		"text":              {"props any", "", "<b title=\"guest\">guest limit</b>"},
		"parameter":         {"start int, guest string", "other := signal.New(start)", "<b>{other.Get()}{guest}</b>"},
	} {
		t.Run("allowed "+name, func(t *testing.T) {
			if err := island(tc.params, tc.body, tc.markup); err != nil {
				t.Fatal(err)
			}
		})
	}
}
