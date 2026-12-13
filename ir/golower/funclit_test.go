// Failing-first tests for FuncLit closure lowering.
//
// Before this, the lowerer rejects every *ast.FuncLit with
// "unsupported expression *ast.FuncLit" from expr.go's default branch.
// Covers:
//
//   1. Simple no-capture FuncLit assigned and called:
//        f := func(x int) int { return x * 2 }
//        f(5) -> 10
//   2. FuncLit captures a local by reference (Go semantics):
//        y := 10
//        f := func() int { return y }
//        y = 20
//        f() -> 20
//   3. FuncLit captures multiple locals and uses captured arg:
//        a, b := 3, 4
//        f := func(c int) int { return a + b + c }
//        f(5) -> 12
//   4. FuncLit passed to host method (Mount-style c.StartLoop hook):
//        c.StartLoop(func(dt float64) { ... })
//      The host receives a ClosureVal and is expected to invoke it
//      later via vm.InvokeClosure.
//   5. FuncLit calling user-function (mutual surface dispatch):
//        f := func() int { return helper() }
//        f() resolves helper() through the user-fn registry.
//
// Before this, each lowering call still fails. Support requires:
//   - ClosureVal value kind + OpClosure opcode
//   - lowerer FuncLit handler + scanFuncLits anonymous registration
//   - VM evalClosureExpr + closure-aware OpIndirectCall dispatch
//   - host-side InvokeClosure entry point
//
// The capture-by-reference semantics matter: Go closes over the
// VARIABLE not the value, and the VM must match.

package golower

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/client/vm"
)

// TestLowerFuncLitSimple verifies a trivial FuncLit assigned to a local
// and immediately invoked returns the correct value.
func TestLowerFuncLitSimple(t *testing.T) {
	src := []byte(`package handlers

func F() int {
	f := func(x int) int {
		return x * 2
	}
	return f(5)
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 10 {
		t.Errorf("F() = %v, want 10", got.Number())
	}
}

// TestLowerFuncLitCapturesByReference verifies Go's closure-over-
// variable semantics: mutating the captured local AFTER the closure is
// created is visible through the closure when it later runs.
func TestLowerFuncLitCapturesByReference(t *testing.T) {
	src := []byte(`package handlers

func F() int {
	y := 10
	f := func() int {
		return y
	}
	y = 20
	return f()
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 20 {
		t.Errorf("F() = %v, want 20 (capture-by-reference)", got.Number())
	}
}

// TestLowerFuncLitCapturesMultipleAndUsesArg captures two locals and
// also takes an argument; the closure body sums all three.
func TestLowerFuncLitCapturesMultipleAndUsesArg(t *testing.T) {
	src := []byte(`package handlers

func F() int {
	a := 3
	b := 4
	f := func(c int) int {
		return a + b + c
	}
	return f(5)
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 12 {
		t.Errorf("F() = %v, want 12", got.Number())
	}
}

// TestLowerFuncLitPassedToHostCall pins that a FuncLit passed to a
// host method (the c.StartLoop pattern) lowers to a host call carrying
// a ClosureVal argument. The host can then invoke the closure via
// vm.InvokeClosure with concrete arg values.
func TestLowerFuncLitPassedToHostCall(t *testing.T) {
	src := []byte(`package handlers

import "m31labs.dev/gosx/engine/surface"

func Mount(c *surface.Canvas) {
	c.StartLoop(func(dt float64) {
		return
	})
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "Mount")
	machine := vm.NewVM(prog, nil)
	rec := vm.NewHostRecorder()
	machine.BindHost("c", rec)
	machine.EvalWithFrame(handler.Body[0])
	if len(rec.Calls) != 1 {
		t.Fatalf("expected 1 host call, got %d: %v", len(rec.Calls), rec.Calls)
	}
	if rec.Calls[0].Method != "StartLoop" {
		t.Errorf("method = %q, want StartLoop", rec.Calls[0].Method)
	}
	if len(rec.Calls[0].Args) != 1 {
		t.Fatalf("expected 1 arg, got %d", len(rec.Calls[0].Args))
	}
	cv := rec.Calls[0].Args[0]
	if !vm.IsClosure(cv) {
		t.Errorf("StartLoop arg should be a ClosureVal; got Value{Type=%v Str=%q}", cv.Type, cv.Text())
	}
}

// TestLowerFuncLitCallsUserFn verifies a FuncLit body can dispatch to
// a sibling user function via the user-fn registry; the closure inherits
// the same lowering context.
func TestLowerFuncLitCallsUserFn(t *testing.T) {
	src := []byte(`package handlers

func helper() int {
	return 7
}

func F() int {
	f := func() int {
		return helper()
	}
	return f()
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 7 {
		t.Errorf("F() = %v, want 7", got.Number())
	}
}

// TestLowerFuncLitMutateCapturedLocal verifies the closure can WRITE
// back to its captured local and the caller sees the mutation. This
// is the strongest capture-by-reference test — Go's semantics require
// it and the production c.StartLoop hook depends on it.
func TestLowerFuncLitMutateCapturedLocal(t *testing.T) {
	src := []byte(`package handlers

func F() int {
	count := 0
	f := func() {
		count = count + 1
	}
	f()
	f()
	f()
	return count
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 3 {
		t.Errorf("F() = %v, want 3 (closure-mutates-captured-local)", got.Number())
	}
}

// TestLowerFuncLitPreY_GDiagnosticGone pins that the legacy
// "unsupported expression *ast.FuncLit" diagnostic no longer fires
// for the simplest possible FuncLit.
func TestLowerFuncLitPreY_GDiagnosticGone(t *testing.T) {
	src := []byte(`package handlers

func F() {
	_ = func() {}
}`)
	_, err := LowerFile(src)
	if err == nil {
		return
	}
	if strings.Contains(err.Error(), "FuncLit") {
		t.Errorf("FuncLit lowering still rejected: %v", err)
	}
}

// TestLowerFuncLitCapturesMapKeyVariable verifies that a variable
// used as a map literal key inside a closure is captured, so the
// closure can evaluate the map literal.
func TestLowerFuncLitCapturesMapKeyVariable(t *testing.T) {
	src := []byte(`package handlers

func F() int {
	k := "answer"
	f := func() int { return map[string]int{k: 7}["answer"] }
	return f()
}`)
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	handler := findHandler(t, prog.Handlers, "F")
	machine := vm.NewVM(prog, nil)
	got := machine.EvalWithFrame(handler.Body[0])
	if int(got.Number()) != 7 {
		t.Errorf("F() = %d, want 7 (closure must capture the map key variable k)", int(got.Number()))
	}
}
