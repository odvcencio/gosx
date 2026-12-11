// Failing-first tests for three syntax residuals: SwitchStmt,
// SliceExpr, and the `[]T(x)` ArrayType cast.
//
// Patterns pinned here:
//
//   1. switch: typeColor's string switch (graph_surface.go:303-330)
//   2. switch with default fall-through: graph_surface.go uses default
//   3. slice expr: dotted-line `[]float64{4, 4}` substring `s[i:j]`
//   4. ArrayType cast: `[]rune(s)[:n]` rune conversion + slice
//   5. ArrayType cast + len: `len([]rune(label)) > 24` in graph_surface.go
//
// Before this, each lowering call still fails. Handlers added
// for each of the patterns above make these tests PASS.

package golower

import (
	"testing"

	"m31labs.dev/gosx/client/vm"
)

// TestLowerSwitchStmt verifies that a string switch with multiple
// cases (typeColor's shape) lowers to a chain of OpCond branches.
func TestLowerSwitchStmt(t *testing.T) {
	src := []byte(`package handlers

func F(t string) string {
	switch t {
	case "concept":
		return "#7b5c3a"
	case "decision":
		return "#5a7b3a"
	case "spec":
		return "#5c7b3a"
	default:
		return "#9a8870"
	}
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")

	cases := []struct {
		in   string
		want string
	}{
		{"concept", "#7b5c3a"},
		{"decision", "#5a7b3a"},
		{"spec", "#5c7b3a"},
		{"unknown", "#9a8870"},
		{"", "#9a8870"},
	}
	for _, tc := range cases {
		machine := vm.NewVM(prog, map[string]vm.Value{
			"t": vm.StringVal(tc.in),
		})
		got := machine.EvalWithFrame(handler.Body[0])
		if got.Text() != tc.want {
			t.Errorf("F(%q) = %q, want %q", tc.in, got.Text(), tc.want)
		}
	}
}

// TestLowerSwitchStmtMultipleCaseValues verifies the `case "a", "b":`
// form where one case lists multiple match values.
func TestLowerSwitchStmtMultipleCaseValues(t *testing.T) {
	src := []byte(`package handlers

func F(t string) int {
	switch t {
	case "a", "b", "c":
		return 1
	case "d":
		return 2
	default:
		return 0
	}
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	for in, want := range map[string]int{"a": 1, "b": 1, "c": 1, "d": 2, "x": 0} {
		machine := vm.NewVM(prog, map[string]vm.Value{
			"t": vm.StringVal(in),
		})
		got := machine.EvalWithFrame(handler.Body[0])
		if int(got.Number()) != want {
			t.Errorf("F(%q) = %d, want %d", in, int(got.Number()), want)
		}
	}
}

// TestLowerSliceExpr verifies `s[i:j]` lowers through OpSlice (already
// exists for the stdlib intrinsic family). graph_surface.go's draw handler
// uses `string([]rune(label)[:22])` — the slice expression is the
// `[:22]` part.
func TestLowerSliceExpr(t *testing.T) {
	src := []byte(`package handlers

func F(s string) string {
	return s[1:4]
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, map[string]vm.Value{
		"s": vm.StringVal("hello"),
	})
	got := machine.EvalWithFrame(handler.Body[0])
	if got.Text() != "ell" {
		t.Errorf("F(\"hello\")[1:4] = %q, want \"ell\"", got.Text())
	}
}

// TestLowerArrayTypeCastForLen verifies `len([]rune(s))` lowers — the
// `[]rune(s)` is an ArrayType "call" in Go's AST. graph_surface.go
// uses this on line 404 (`if len([]rune(label)) > 24`).
func TestLowerArrayTypeCastForLen(t *testing.T) {
	src := []byte(`package handlers

func F(s string) int {
	return len([]rune(s))
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, map[string]vm.Value{
		"s": vm.StringVal("héllo"),
	})
	got := machine.EvalWithFrame(handler.Body[0])
	// "héllo" is 5 runes; the VM treats len(string) as byte length
	// historically, but len([]rune(...)) must use rune count.
	if int(got.Number()) != 5 {
		t.Errorf("len([]rune(\"héllo\")) = %d, want 5", int(got.Number()))
	}
}

// TestLowerAddressOfDropsThrough verifies that `&x` lowers to the
// underlying expression (composite reference semantics already
// propagate through Value.Map()/Items; the explicit `&`
// has no additional opcode-level meaning in the supported subset).
// Mirrors graph_surface.go's Mount handler: `ctx.PropsInto(&props)`.
func TestLowerAddressOfDropsThrough(t *testing.T) {
	src := []byte(`package handlers

func F(x float64) float64 {
	p := &x
	return *p
}`)
	// We use `*p` here only to check the read side eventually — but
	// the supported subset doesn't have * (dereference) either, so
	// the test focuses on the &x side: lowering must succeed AND
	// emit a Program; the dereference is rejected as a separate
	// diagnostic. To keep the test simple we use &x as an arg to a
	// host call instead.
	_ = src

	src2 := []byte(`package handlers

import "m31labs.dev/gosx/engine/surface"

func F(ctx *surface.Context, x float64) {
	ctx.Set(&x)
}`)
	prog, err := LowerFile(src2)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	rec := vm.NewHostRecorder()
	machine := vm.NewVM(prog, map[string]vm.Value{
		"x": vm.FloatVal(7.5),
	})
	machine.BindHost("ctx", rec)
	machine.EvalWithFrame(handler.Body[0])
	if len(rec.Calls) != 1 || rec.Calls[0].Method != "Set" {
		t.Fatalf("expected one Set call; got %+v", rec.Calls)
	}
	if rec.Calls[0].Args[0].Number() != 7.5 {
		t.Errorf("&x lowered arg = %f, want 7.5 (underlying value)", rec.Calls[0].Args[0].Number())
	}
}

// TestLowerArrayTypeCastThenSliceThenString verifies the full
// graph_surface.go pattern: `string([]rune(label)[:22]) + "…"`.
func TestLowerArrayTypeCastThenSliceThenString(t *testing.T) {
	src := []byte(`package handlers

func F(label string) string {
	return string([]rune(label)[:3]) + "…"
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, map[string]vm.Value{
		"label": vm.StringVal("héllo world"),
	})
	got := machine.EvalWithFrame(handler.Body[0])
	if got.Text() != "hél…" {
		t.Errorf("F(\"héllo world\") = %q, want %q", got.Text(), "hél…")
	}
}

// TestLowerSwitchBreakDoesNotExitLoop verifies that a break inside a
// switch within a loop exits only the switch, while a break inside a
// nested loop still exits that loop.
func TestLowerSwitchBreakDoesNotExitLoop(t *testing.T) {
	src := []byte(`package handlers

func F() int {
	n := 0
	for i := 0; i < 3; i++ {
		switch i {
		case 1:
			break
		}
		n++
	}
	return n
}

func G() int {
	n := 0
	for i := 0; i < 3; i++ {
		for j := 0; j < 3; j++ {
			if j == 1 {
				break
			}
			n++
		}
		n++
	}
	return n
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	machine := vm.NewVM(prog, nil)
	got := machine.EvalWithFrame(findHandler(t, prog.Handlers, "F").Body[0])
	if int(got.Number()) != 3 {
		t.Errorf("F() = %d, want 3 (switch break must not exit the loop)", int(got.Number()))
	}
	got = machine.EvalWithFrame(findHandler(t, prog.Handlers, "G").Body[0])
	if int(got.Number()) != 6 {
		t.Errorf("G() = %d, want 6 (inner-loop break must still exit the inner loop)", int(got.Number()))
	}
}

// TestLowerSliceOmittedHighEvaluatesReceiverOnce verifies that
// items()[:] evaluates the receiver exactly once when deriving the
// omitted upper bound.
func TestLowerSliceOmittedHighEvaluatesReceiverOnce(t *testing.T) {
	src := []byte(`package handlers

var calls int

func items() []int {
	calls = calls + 1
	return []int{5, 6, 7}
}

func F() int {
	s := items()[:]
	return calls*100 + len(s)*10 + s[2]
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	vm.InitSignals(machine, prog)
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 137 {
		t.Errorf("F() = %d, want 137 (items() called once, 3 elements, last is 7)", int(got.Number()))
	}
}

// TestLowerArrayTypeCastByteVsRune is the regression test for
// w1-ir-transpile-F21: []byte(s) was lowered to the same OpToRunes as
// []rune(s), so len([]byte("é")) counted runes (1) instead of UTF-8 bytes
// (2: 0xc3, 0xa9).
func TestLowerArrayTypeCastByteVsRune(t *testing.T) {
	src := []byte(`package handlers

func ByteLen(s string) int {
	return len([]byte(s))
}

func ByteAt(s string, i int) int {
	return []byte(s)[i]
}

func RuneLen(s string) int {
	return len([]rune(s))
}

func RuneString(s string) string {
	return string([]rune(s))
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	const eAcute = "é" // U+00E9: UTF-8 bytes 0xc3 0xa9, one rune
	checks := []struct {
		handler string
		props   map[string]vm.Value
		want    float64
		wantStr string
	}{
		{"ByteLen", map[string]vm.Value{"s": vm.StringVal(eAcute)}, 2, ""},
		{"ByteLen", map[string]vm.Value{"s": vm.StringVal("ab")}, 2, ""},
		{"ByteAt", map[string]vm.Value{"s": vm.StringVal(eAcute), "i": vm.IntVal(0)}, 0xc3, ""},
		{"ByteAt", map[string]vm.Value{"s": vm.StringVal(eAcute), "i": vm.IntVal(1)}, 0xa9, ""},
		{"RuneLen", map[string]vm.Value{"s": vm.StringVal(eAcute)}, 1, ""},
		{"RuneString", map[string]vm.Value{"s": vm.StringVal(eAcute)}, 0, eAcute},
	}
	for _, tc := range checks {
		handler := findHandler(t, prog.Handlers, tc.handler)
		machine := vm.NewVM(prog, tc.props)
		got := machine.EvalWithFrame(handler.Body[0])
		if tc.wantStr != "" {
			if got.Text() != tc.wantStr {
				t.Errorf("%s(%v) = %q, want %q", tc.handler, tc.props, got.Text(), tc.wantStr)
			}
			continue
		}
		if got.Number() != tc.want {
			t.Errorf("%s(%v) = %v, want %v", tc.handler, tc.props, got.Number(), tc.want)
		}
	}
}
