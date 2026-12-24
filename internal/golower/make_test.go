// Failing-first tests for the `make(...)` builtin.
//
// Before this, the lowerer treats `make` as a bare-identifier function call
// and falls through to the user-fn registry probe — which fails with
// "calls to user-defined function \"make\" are not supported" because
// no FuncDef ever registers under that name. graph_surface.go's
// stepLayout uses two `make(map[string]float64, len(gNodes))` calls
// (lines 231-232), which is the dominant motivating shape.
//
// The patterns pinned here cover the three forms graph_surface.go and
// the broader engine-surface authoring contract actually use:
//
//   1. make(map[K]V)            — zero-arg empty-map allocation
//   2. make(map[K]V, hint)      — capacity-hinted map (hint ignored at runtime)
//   3. make([]T, 0)             — empty slice allocation
//   4. make([]T, n)             — pre-sized slice (n zero-values)
//   5. make([]T, 0, cap)        — explicit cap argument (cap ignored)
//
// The OpMake opcode, its VM evaluator, and the lowerCallExpr dispatch
// (`case "make":` BEFORE the user-fn registry probe) make these tests
// PASS.

package golower

import (
	"testing"

	"m31labs.dev/gosx/client/vm"
)

// TestLowerMakeEmptyMap verifies `make(map[string]float64)` allocates
// an empty map that can be read + written through the normal map-
// lookup and LHS-selector dispatchers.
func TestLowerMakeEmptyMap(t *testing.T) {
	src := []byte(`package handlers

func F() float64 {
	m := make(map[string]float64)
	m["k"] = 3.5
	return m["k"]
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	got := machine.EvalWithFrame(handler.Body[0])
	if got.Number() != 3.5 {
		t.Errorf("F() = %f, want 3.5", got.Number())
	}
}

// TestLowerMakeMapWithHint verifies that the capacity hint is accepted
// (and ignored — Go's runtime ignores it for map iteration semantics)
// rather than tripping an arity error. Matches the graph_surface.go
// stepLayout shape: `make(map[string]float64, len(gNodes))`.
func TestLowerMakeMapWithHint(t *testing.T) {
	src := []byte(`package handlers

func F(n int) int {
	m := make(map[string]float64, n)
	m["a"] = 1
	m["b"] = 2
	return len(m)
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, map[string]vm.Value{
		"n": vm.IntVal(8),
	})
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 2 {
		t.Errorf("F(8) = %d, want 2", int(got.Number()))
	}
}

// TestLowerMakeEmptySlice verifies `make([]T, 0)` allocates an empty
// slice that participates in `append` and `len`.
func TestLowerMakeEmptySlice(t *testing.T) {
	src := []byte(`package handlers

func F() int {
	s := make([]int, 0)
	s = append(s, 7)
	s = append(s, 8)
	return len(s)
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 2 {
		t.Errorf("F() = %d, want 2", int(got.Number()))
	}
}

// TestLowerMakeSizedSlice verifies `make([]T, n)` allocates a slice of
// length n pre-filled with the type's zero value. Reading any in-range
// index returns the zero Value; writing through OpIndexSet mutates it.
func TestLowerMakeSizedSlice(t *testing.T) {
	src := []byte(`package handlers

func F(n int) int {
	s := make([]int, n)
	s[0] = 11
	s[2] = 22
	return s[0] + s[2] + len(s)
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, map[string]vm.Value{
		"n": vm.IntVal(3),
	})
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 36 {
		t.Errorf("F(3) = %d, want 36 (11 + 22 + 3)", int(got.Number()))
	}
}

// TestLowerMakeSliceWithCap verifies the three-arg form `make([]T, n, cap)`
// drops the cap argument cleanly (the VM has no capacity concept).
func TestLowerMakeSliceWithCap(t *testing.T) {
	src := []byte(`package handlers

func F() int {
	s := make([]int, 0, 100)
	s = append(s, 1)
	s = append(s, 2)
	s = append(s, 3)
	return len(s)
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 3 {
		t.Errorf("F() = %d, want 3", int(got.Number()))
	}
}

// TestLowerAppendSpread verifies that append(dst, src...) appends
// every element of src, rather than src as a single element.
func TestLowerAppendSpread(t *testing.T) {
	src := []byte(`package handlers

func F() int {
	s := append([]int{1}, []int{2, 3}...)
	return len(s)*100 + s[1]*10 + s[2]
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 323 {
		t.Errorf("F() = %d, want 323 ([1 2 3] with length 3)", int(got.Number()))
	}
}

// TestLowerMakeEvaluatesHintAndCap verifies that the optional
// capacity/hint arguments to make are evaluated once, in source
// order, even though the VM ignores their numeric result.
func TestLowerMakeEvaluatesHintAndCap(t *testing.T) {
	src := []byte(`package handlers

var calls int

func hint() int {
	calls = calls + 1
	return 3
}

func F() int {
	_ = make([]int, 0, hint())
	_ = make(map[string]int, hint())
	return calls
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	vm.InitSignals(machine, prog)
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 2 {
		t.Errorf("F() = %d, want 2 (one hint() call per make)", int(got.Number()))
	}
}
