//go:build !tinygo && !js

package ir_test

import (
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/ir"
)

func factorySource(decl, factory string) string {
	return factorySourceButton(decl, factory, `choose("alpha")`)
}

// factorySourceButton builds an otherwise-valid island whose first button
// interpolates first (inside onClick={...}); the remaining buttons are the
// valid factory calls, so a parse/lower failure is attributable to first.
func factorySourceButton(decl, factory, first string) string {
	return "package app\nimport \"m31labs.dev/gosx/signal\"\n" + decl + `
picked := signal.New("none")
count := signal.New(0)
` + factory + `
return <section>
<button onClick={` + first + `}>A</button>
<button onClick={choose("beta")}>B</button>
<button onClick={choose(` + "`alpha`" + `)}>A2</button>
<button onClick={choose("a\nb")}>E</button>
<p>{picked.Get()}</p>
<output>{count.Get()}</output>
</section>
}`
}

const factoryDecl = `choose := func(id string) func() { return func() { picked.Set("id {id}: [" + id + "]"); count.Set(count.Get() + 1) } }`

func buttonHandlers(t *testing.T, island *vm.Island) []string {
	t.Helper()
	var out []string
	tree := island.CurrentTree()
	for _, n := range tree.Nodes {
		if n.Tag == "button" {
			for _, ev := range n.Events {
				if ev.Name == "click" || ev.Name == "onClick" {
					out = append(out, ev.Handler)
				}
			}
		}
	}
	if len(out) != 4 || slices.Contains(out, "") {
		t.Fatalf("rendered click handlers = %q", out)
	}
	return out
}

func TestEventFactoryLocalHandlers(t *testing.T) {
	for _, decl := range []string{"//gosx:island\ncomponent Picker() {", "//gosx:island\nfunc Picker() Node {"} {
		for _, prog := range guardPrograms(t, factorySource(decl, factoryDecl)) {
			island := vm.NewIsland(prog, `{}`)
			t.Cleanup(island.Dispose)
			h := buttonHandlers(t, island)
			if h[0] == h[1] || h[0] != h[2] || h[0] == h[3] {
				t.Fatalf("dedup/distinct handlers = %q", h)
			}
			steps := []struct {
				h     int
				text  string
				count string
			}{{0, "id {id}: [alpha]", "1"}, {0, "id {id}: [alpha]", "2"}, {1, "id {id}: [beta]", "3"}, {3, "id {id}: [a\nb]", "4"}}
			for _, s := range steps {
				island.Dispatch(h[s.h], `{}`)
				if got := guardText(island, "p"); !slices.Equal(got, []string{s.text}) {
					t.Fatalf("text = %q, want %q", got, s.text)
				}
				if got := guardText(island, "output"); !slices.Equal(got, []string{s.count}) {
					t.Fatalf("count = %q, want %q", got, s.count)
				}
			}
		}
	}
}

func TestEventFactoryRejectsInvalidCalls(t *testing.T) {
	const decl = "//gosx:island\ncomponent Picker() {"
	// Each case invalidates only the first button; the rest stays valid.
	cases := []struct{ name, first string }{
		{"bare", `choose`},
		{"dynamic", `choose(picked.Get())`},
		{"nonstring", `choose(123)`},
		{"noargs", `choose()`},
		{"twoargs", `choose("a", "b")`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			src := factorySourceButton(decl, factoryDecl, tc.first)
			p, err := parse(t, []byte(src))
			if err != nil {
				return
			}
			if _, err = ir.LowerIsland(p, 0); err == nil {
				t.Fatalf("invalid factory use %s accepted", tc.name)
			}
		})
	}
	// Affecting outer scope before returning the handler is also invalid.
	t.Run("outereffect", func(t *testing.T) {
		src := factorySource(decl, `choose := func(id string) func() { count.Set(99); return func() { picked.Set(id) } }`)
		p, err := parse(t, []byte(src))
		if err != nil {
			return
		}
		if _, err = ir.LowerIsland(p, 0); err == nil {
			t.Fatalf("invalid factory use outereffect accepted")
		}
	})
}

func TestEventFactoryParamCollidesWithRecordKey(t *testing.T) {
	// Param View must replace only the value in {View: View}, not the key.
	src := factorySource("//gosx:island\ncomponent Picker() {", `choose := func(View string) func() { return func() { request.Set(scene.PresentationRequest{View: View}) } }`)
	p, err := parse(t, []byte(src))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if len(p.Components) == 0 || p.Components[0].Scope == nil {
		t.Fatalf("no component scope in %+v", p.Components)
	}
	if len(p.Components[0].Scope.Handlers) == 0 {
		t.Fatalf("no handlers in %+v", p.Components[0].Scope)
	}
	stmt := strings.Join(p.Components[0].Scope.Handlers[0].Statements, "\n")
	if !strings.Contains(stmt, "View:") || !strings.Contains(stmt, `"alpha"`) || strings.Contains(stmt, `"alpha":`) || strings.Contains(stmt, ": View") {
		t.Fatalf("record key/value not preserved/substituted correctly: %q", stmt)
	}
}

func TestEventFactoryPreservesSameNameSelector(t *testing.T) {
	// Parameter Get must not rewrite the .Get selector on count.
	src := factorySource("//gosx:island\nfunc Picker() Node {", `choose := func(Get string) func() { return func() { picked.Set("id:" + Get); count.Set(count.Get() + 1) } }`)
	for _, prog := range guardPrograms(t, src) {
		island := vm.NewIsland(prog, `{}`)
		t.Cleanup(island.Dispose)
		island.Dispatch(buttonHandlers(t, island)[1], `{}`)
		if got := guardText(island, "p"); !slices.Equal(got, []string{"id:beta"}) {
			t.Fatalf("text = %q", got)
		}
		if got := guardText(island, "output"); !slices.Equal(got, []string{"1"}) {
			t.Fatalf("count = %q (selector rewritten?)", got)
		}
	}
}

func TestEventFactoryTypedLiteralHandlers(t *testing.T) {
	src := `package app
import "m31labs.dev/gosx/signal"
//gosx:island
component Picker() {
picked := signal.New("none")
count := signal.New(0)
ratio := signal.New(0.0)
big := signal.New[int64](0)
flag := signal.New(false)
chooseStr := func(id string) func() { return func() { picked.Set(id) } }
chooseBool := func(v bool) func() { return func() { flag.Set(flag.Get() != v) } }
chooseInt := func(n int) func() { return func() { count.Set(count.Get() + n) } }
chooseInt64 := func(n int64) func() { return func() { big.Set(n) } }
chooseFloat := func(x float64) func() { return func() { ratio.Set(x) } }
return <section>
<button onClick={chooseFloat(1)}>F1</button>
<button onClick={chooseFloat(1.0)}>F1b</button>
<button onClick={chooseFloat(-2.5e+1)}>Fneg</button>
<button onClick={chooseInt(2)}>I2</button>
<button onClick={chooseInt(-3)}>Ineg</button>
<button onClick={chooseInt64(9007199254740993)}>Big</button>
<button onClick={chooseInt64(-9223372036854775808)}>Min</button>
<button onClick={chooseBool(true)}>T</button>
<button onClick={chooseBool(false)}>F</button>
<button onClick={chooseStr("alpha")}>S</button>
<p>{ratio.Get()}</p>
<output>{count.Get()}</output>
<span>{big.Get()}</span>
<em>{flag.Get()}</em>
<strong>{picked.Get()}</strong>
</section>
}`
	for _, prog := range guardPrograms(t, src) {
		island := vm.NewIsland(prog, `{}`)
		t.Cleanup(island.Dispose)
		var h []string
		for _, n := range island.CurrentTree().Nodes {
			if n.Tag != "button" {
				continue
			}
			for _, ev := range n.Events {
				if ev.Name == "click" || ev.Name == "onClick" {
					h = append(h, ev.Handler)
				}
			}
		}
		if len(h) != 10 || slices.Contains(h, "") {
			t.Fatalf("handlers = %q", h)
		}
		// 1 and 1.0 canonicalize to the same float64 handler; every other
		// binding (including true/false) is distinct.
		if h[0] != h[1] || h[0] == h[2] || h[3] == h[4] || h[5] == h[6] || h[7] == h[8] {
			t.Fatalf("dedup/distinct handlers = %q", h)
		}
		const forged = `{"value":"forged","eventData":{"value":"forged","n":999}}`
		steps := []struct {
			h       int
			payload string
			tag     string
			want    string
		}{
			// float64: 1 and 1.0 dedup to one handler; negative exponent form.
			{0, forged, "p", "1"},
			{1, `{}`, "p", "1"},
			{2, `{}`, "p", "-25"},
			// int adds its literal to count.
			{3, forged, "output", "2"},
			{3, `{}`, "output", "4"},
			{4, forged, "output", "1"},
			// int64 sets big exactly, including the minimum value.
			{5, `{}`, "span", "9007199254740993"},
			{6, `{}`, "span", "-9223372036854775808"},
			// bool toggles flag.
			{7, `{}`, "em", "true"},
			{7, `{}`, "em", "false"},
			{8, forged, "em", "false"},
			{7, `{}`, "em", "true"},
			// string sets picked.
			{9, forged, "strong", "alpha"},
		}
		for _, s := range steps {
			island.Dispatch(h[s.h], s.payload)
			if got := guardText(island, s.tag); !slices.Equal(got, []string{s.want}) {
				t.Fatalf("after handler %d (%s) = %q, want %q", s.h, s.tag, got, s.want)
			}
		}
	}
}

func TestEventFactoryRejectsInvalidTypedCalls(t *testing.T) {
	// Each case is a minimal island: one signal s, one factory
	// choose := func(v <type>) func() { return func() { s.Set(v) } },
	// and one call under test. beforeReturn sits inside the component,
	// after the factory and before return.
	cases := []struct {
		name         string
		typ          string
		init         string
		call         string
		beforeReturn string
		want         string // substring of the diagnostic; "" means the factory diagnostic
	}{
		// A local true shadows the bool literal, so true is not a literal.
		{name: "shadowedbool", typ: "bool", init: "signal.New(false)", call: `choose(true)`, beforeReturn: "true := false"},
		{name: "false", typ: "bool", init: "signal.New(false)", call: `choose(false)`, beforeReturn: "false := true"},
		// Signed non-numeric literals.
		{name: "plusbool", typ: "bool", init: "signal.New(false)", call: `choose(+true)`},
		{name: "minusbool", typ: "bool", init: "signal.New(false)", call: `choose(-true)`},
		{name: "minusstring", typ: "string", init: `signal.New("none")`, call: `choose(-"a")`},
		// Type mismatches and non-literals.
		{name: "boolfromint", typ: "bool", init: "signal.New(false)", call: `choose(1)`},
		{name: "intfrombool", typ: "int", init: "signal.New(0)", call: `choose(true)`},
		{name: "intfromfloat", typ: "int", init: "signal.New(0)", call: `choose(1.5)`},
		{name: "int64frombool", typ: "int64", init: "signal.New[int64](0)", call: `choose(true)`},
		{name: "int64fromfloat", typ: "int64", init: "signal.New[int64](0)", call: `choose(1.5)`},
		{name: "floatfromstring", typ: "float64", init: "signal.New(0.0)", call: `choose("1")`},
		{name: "stringfromint", typ: "string", init: `signal.New("none")`, call: `choose(1)`},
		{name: "dynamic", typ: "bool", init: "signal.New(false)", call: `choose(s.Get())`},
		{name: "expression", typ: "int", init: "signal.New(0)", call: `choose(1 + 1)`},
		{name: "noargs", typ: "bool", init: "signal.New(false)", call: `choose()`},
		{name: "twoargs", typ: "bool", init: "signal.New(false)", call: `choose(true, false)`},
		// Overflow.
		{name: "intoverflow", typ: "int", init: "signal.New(0)", call: `choose(9223372036854775808)`},
		{name: "int64overflow", typ: "int64", init: "signal.New[int64](0)", call: `choose(9223372036854775808)`},
		{name: "int64underflow", typ: "int64", init: "signal.New[int64](0)", call: `choose(-9223372036854775809)`},
		{name: "floatoverflow", typ: "float64", init: "signal.New(0.0)", call: `choose(1e999)`},
		// Parenthesized parameter type is not a plain typed factory.
		{name: "parenthesizedtype", typ: "(bool)", init: "signal.New(false)", call: `choose(true)`},
		// Malformed number: a parse error at the event, not a lowering.
		{name: "malformednumber", typ: "float64", init: "signal.New(0.0)", call: `choose(1e)`, want: "event"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := ""
			if tc.beforeReturn != "" {
				before = tc.beforeReturn + "\n"
			}
			src := "package app\n" +
				`import "m31labs.dev/gosx/signal"` + "\n" +
				"//gosx:island\n" +
				"component Picker() {\n" +
				"s := " + tc.init + "\n" +
				"choose := func(v " + tc.typ + ") func() { return func() { s.Set(v) } }\n" +
				before +
				"return <section>\n" +
				"<button onClick={" + tc.call + "}>A</button>\n" +
				"<p>{s.Get()}</p>\n" +
				"</section>\n" +
				"}\n"
			p, err := parse(t, []byte(src))
			if err == nil {
				_, err = ir.LowerIsland(p, 0)
			}
			if err == nil {
				t.Fatalf("invalid factory use %s accepted", tc.name)
			}
			want := tc.want
			if want == "" {
				want = "event handler factory"
			}
			if msg := strings.ToLower(err.Error()); !strings.Contains(msg, want) {
				t.Fatalf("diagnostic for %s = %v, want substring %q", tc.name, err, want)
			}
		})
	}
}

func TestEventFactoryOnInputReadsImplicitValue(t *testing.T) {
	// Same factory, two prefixes: the parenthesized arg is baked in at
	// compile time, while implicit value is read from each dispatch payload.
	src := strings.ReplaceAll(`package app
import "m31labs.dev/gosx/signal"
//gosx:island
component Picker() {
picked := signal.New("none")
count := signal.New(0)
prefix := func(p string) func() { return func() { picked.Set(p + value); count.Set(count.Get() + 1) } }
return <section>
<input onInput={prefix(("a:"))} />
<input onInput={prefix("b:")} />
<p>{picked.Get()}</p>
<output>{count.Get()}</output>
</section>
}`, "\n", "\r\n")
	for _, prog := range guardPrograms(t, src) {
		island := vm.NewIsland(prog, `{}`)
		t.Cleanup(island.Dispose)
		var handlers []string
		for _, n := range island.CurrentTree().Nodes {
			if n.Tag != "input" {
				continue
			}
			for _, ev := range n.Events {
				if ev.Name == "onInput" || ev.Name == "input" {
					handlers = append(handlers, ev.Handler)
				}
			}
		}
		if len(handlers) != 2 || slices.Contains(handlers, "") || handlers[0] == handlers[1] {
			t.Fatalf("input handlers = %q", handlers)
		}
		steps := []struct {
			h     int
			value string
			text  string
			count string
		}{{0, "hello", "a:hello", "1"}, {1, "world", "b:world", "2"}, {0, "again", "a:again", "3"}}
		for _, s := range steps {
			island.Dispatch(handlers[s.h], `{"value":"`+s.value+`"}`)
			if got := guardText(island, "p"); !slices.Equal(got, []string{s.text}) {
				t.Fatalf("text = %q, want %q", got, s.text)
			}
			if got := guardText(island, "output"); !slices.Equal(got, []string{s.count}) {
				t.Fatalf("count = %q, want %q", got, s.count)
			}
		}
	}
}
