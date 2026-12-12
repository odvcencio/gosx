package vm

import (
	"encoding/json"
	"testing"

	"m31labs.dev/gosx/island/program"
	"m31labs.dev/gosx/signal"
)

// helper to build a minimal program from expressions.
func progFromExprs(exprs []program.Expr) *program.Program {
	return &program.Program{
		Name:  "test",
		Exprs: exprs,
	}
}

func TestVMDiagnosticsExposeZeroValueFallbacks(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "not-an-int", Type: program.TypeInt},
		{Op: program.OpAdd, Operands: []program.ExprID{0}, Type: program.TypeInt},
		{Op: program.OpCode(250), Type: program.TypeAny},
	})
	vm := NewVM(prog, nil)

	if v, diags := vm.EvalWithDiagnostics(8); v.Type != program.TypeAny || len(diags) != 1 || diags[0].Code != "expr_out_of_range" {
		t.Fatalf("EvalWithDiagnostics out-of-range: value=%+v diagnostics=%+v", v, diags)
	}
	if _, diags := vm.EvalWithDiagnostics(0); len(diags) != 1 || diags[0].Code != "invalid_int_literal" {
		t.Fatalf("invalid int diagnostics = %+v", diags)
	}
	if _, diags := vm.EvalWithDiagnostics(1); len(diags) != 1 || diags[0].Code != "missing_operands" {
		t.Fatalf("missing operand diagnostics = %+v", diags)
	}
	if _, diags := vm.EvalWithDiagnostics(2); len(diags) != 1 || diags[0].Code != "unknown_opcode" {
		t.Fatalf("unknown opcode diagnostics = %+v", diags)
	}

	all := vm.Diagnostics()
	if len(all) != 4 {
		t.Fatalf("Diagnostics length = %d, want 4: %+v", len(all), all)
	}
	all[0].Code = "mutated"
	if got := vm.Diagnostics()[0].Code; got != "expr_out_of_range" {
		t.Fatalf("Diagnostics returned mutable backing slice, got first code %q", got)
	}
	vm.ClearDiagnostics()
	if got := vm.Diagnostics(); len(got) != 0 {
		t.Fatalf("ClearDiagnostics left diagnostics: %+v", got)
	}
}

func TestVMDiagnosticSinkReceivesDiagnostics(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpSignalSet, Value: "missing", Operands: []program.ExprID{1}},
		{Op: program.OpLitInt, Value: "1", Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)
	var got []Diagnostic
	vm.SetDiagnosticSink(func(d Diagnostic) {
		got = append(got, d)
	})

	vm.Eval(0)
	if len(got) != 1 || got[0].Code != "missing_signal" {
		t.Fatalf("diagnostic sink = %+v", got)
	}
}

func TestNewVMNilProgramRecordsDiagnostic(t *testing.T) {
	vm := NewVM(nil, nil)
	diags := vm.Diagnostics()
	if len(diags) != 1 || diags[0].Code != "nil_program" {
		t.Fatalf("nil program diagnostics = %+v", diags)
	}
}

// --- Literal evaluation ---

func TestVMLitInt(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "42", Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(0)
	if v.Type != program.TypeInt {
		t.Fatalf("expected TypeInt, got %d", v.Type)
	}
	if v.num != 42 {
		t.Fatalf("expected 42, got %f", v.num)
	}
}

func TestVMLitString(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitString, Value: "hello", Type: program.TypeString},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(0)
	if v.Type != program.TypeString {
		t.Fatalf("expected TypeString, got %d", v.Type)
	}
	if v.Text() != "hello" {
		t.Fatalf("expected 'hello', got %q", v.Text())
	}
}

func TestVMLitFloat(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitFloat, Value: "3.14", Type: program.TypeFloat},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(0)
	if v.Type != program.TypeFloat {
		t.Fatalf("expected TypeFloat, got %d", v.Type)
	}
	if v.num != 3.14 {
		t.Fatalf("expected 3.14, got %f", v.num)
	}
}

func TestVMLitBool(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitBool, Value: "true", Type: program.TypeBool},
		{Op: program.OpLitBool, Value: "false", Type: program.TypeBool},
	})
	vm := NewVM(prog, nil)

	v := vm.Eval(0)
	if !v.Truth() {
		t.Fatal("expected true")
	}

	v2 := vm.Eval(1)
	if v2.Truth() {
		t.Fatal("expected false")
	}
}

// --- Arithmetic ---

func TestVMAdd(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "10", Type: program.TypeInt},
		{Op: program.OpLitInt, Value: "3", Type: program.TypeInt},
		{Op: program.OpAdd, Operands: []program.ExprID{0, 1}, Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if v.num != 13 {
		t.Fatalf("expected 13, got %f", v.num)
	}
}

func TestVMAddConcatsStrings(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitString, Value: "badge ", Type: program.TypeString},
		{Op: program.OpLitString, Value: "tone-success", Type: program.TypeString},
		{Op: program.OpAdd, Operands: []program.ExprID{0, 1}, Type: program.TypeAny},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if v.Type != program.TypeString {
		t.Fatalf("expected TypeString, got %d", v.Type)
	}
	if v.Text() != "badge tone-success" {
		t.Fatalf("expected concatenated string, got %q", v.Text())
	}
}

func TestVMSub(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "10", Type: program.TypeInt},
		{Op: program.OpLitInt, Value: "3", Type: program.TypeInt},
		{Op: program.OpSub, Operands: []program.ExprID{0, 1}, Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if v.num != 7 {
		t.Fatalf("expected 7, got %f", v.num)
	}
}

func TestVMMul(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "4", Type: program.TypeInt},
		{Op: program.OpLitInt, Value: "5", Type: program.TypeInt},
		{Op: program.OpMul, Operands: []program.ExprID{0, 1}, Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if v.num != 20 {
		t.Fatalf("expected 20, got %f", v.num)
	}
}

func TestVMDiv(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "10", Type: program.TypeInt},
		{Op: program.OpLitInt, Value: "3", Type: program.TypeInt},
		{Op: program.OpDiv, Operands: []program.ExprID{0, 1}, Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if v.num != 3 {
		t.Fatalf("expected 3 (integer division), got %f", v.num)
	}
}

func TestVMMod(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "10", Type: program.TypeInt},
		{Op: program.OpLitInt, Value: "3", Type: program.TypeInt},
		{Op: program.OpMod, Operands: []program.ExprID{0, 1}, Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if v.num != 1 {
		t.Fatalf("expected 1, got %f", v.num)
	}
}

func TestVMNeg(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "5", Type: program.TypeInt},
		{Op: program.OpNeg, Operands: []program.ExprID{0}, Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(1)
	if v.num != -5 {
		t.Fatalf("expected -5, got %f", v.num)
	}
}

// --- Comparisons ---

func TestVMEq(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "5", Type: program.TypeInt},
		{Op: program.OpLitInt, Value: "5", Type: program.TypeInt},
		{Op: program.OpEq, Operands: []program.ExprID{0, 1}, Type: program.TypeBool},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if !v.Truth() {
		t.Fatal("5 == 5 should be true")
	}
}

func TestVMNeq(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "5", Type: program.TypeInt},
		{Op: program.OpLitInt, Value: "6", Type: program.TypeInt},
		{Op: program.OpNeq, Operands: []program.ExprID{0, 1}, Type: program.TypeBool},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if !v.Truth() {
		t.Fatal("5 != 6 should be true")
	}
}

func TestVMLt(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "3", Type: program.TypeInt},
		{Op: program.OpLitInt, Value: "5", Type: program.TypeInt},
		{Op: program.OpLt, Operands: []program.ExprID{0, 1}, Type: program.TypeBool},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if !v.Truth() {
		t.Fatal("3 < 5 should be true")
	}
}

func TestVMGt(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "5", Type: program.TypeInt},
		{Op: program.OpLitInt, Value: "3", Type: program.TypeInt},
		{Op: program.OpGt, Operands: []program.ExprID{0, 1}, Type: program.TypeBool},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if !v.Truth() {
		t.Fatal("5 > 3 should be true")
	}
}

func TestVMLte(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "5", Type: program.TypeInt},
		{Op: program.OpLitInt, Value: "5", Type: program.TypeInt},
		{Op: program.OpLte, Operands: []program.ExprID{0, 1}, Type: program.TypeBool},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if !v.Truth() {
		t.Fatal("5 <= 5 should be true")
	}
}

func TestVMGte(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "5", Type: program.TypeInt},
		{Op: program.OpLitInt, Value: "3", Type: program.TypeInt},
		{Op: program.OpGte, Operands: []program.ExprID{0, 1}, Type: program.TypeBool},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if !v.Truth() {
		t.Fatal("5 >= 3 should be true")
	}
}

func TestVMEvalTreeCachesDOMAttrsForEvents(t *testing.T) {
	prog := &program.Program{
		Name: "Events",
		Nodes: []program.Node{
			{
				Kind: program.NodeElement,
				Tag:  "button",
				Attrs: []program.Attr{
					{Kind: program.AttrEvent, Name: "click", Event: "increment"},
				},
				Children: []program.NodeID{1},
			},
			{Kind: program.NodeText, Text: "+"},
		},
		Root: 0,
	}

	vm := NewVM(prog, nil)
	tree := vm.EvalTree()
	if len(tree.Nodes) == 0 {
		t.Fatal("expected resolved tree nodes")
	}

	node := tree.Nodes[0]
	if len(node.DOMAttrs) != 2 {
		t.Fatalf("expected 2 DOM attrs for click handler, got %d", len(node.DOMAttrs))
	}
	if node.DOMAttrs[0].Name != "data-gosx-on-click" || node.DOMAttrs[0].Value != "increment" {
		t.Fatalf("unexpected delegated handler attr: %+v", node.DOMAttrs[0])
	}
	if node.DOMAttrs[1].Name != "data-gosx-handler" || node.DOMAttrs[1].Value != "increment" {
		t.Fatalf("unexpected click shorthand attr: %+v", node.DOMAttrs[1])
	}
}

// --- Boolean logic ---

func TestVMAnd(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitBool, Value: "true", Type: program.TypeBool},
		{Op: program.OpLitBool, Value: "false", Type: program.TypeBool},
		{Op: program.OpAnd, Operands: []program.ExprID{0, 1}, Type: program.TypeBool},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if v.Truth() {
		t.Fatal("true && false should be false")
	}
}

func TestVMOr(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitBool, Value: "true", Type: program.TypeBool},
		{Op: program.OpLitBool, Value: "false", Type: program.TypeBool},
		{Op: program.OpOr, Operands: []program.ExprID{0, 1}, Type: program.TypeBool},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if !v.Truth() {
		t.Fatal("true || false should be true")
	}
}

// TestVMLogicalShortCircuitSkipsRightOperand is the regression test for
// w1-vm-island-F5: OpAnd/OpOr evaluated both operands, so a side-effecting
// right operand ran even when the left operand already decided the result.
func TestVMLogicalShortCircuitSkipsRightOperand(t *testing.T) {
	cases := []struct {
		name      string
		op        program.OpCode
		left      bool
		wantCalls int
		want      bool
	}{
		{"false && record", program.OpAnd, false, 0, false},
		{"true && record", program.OpAnd, true, 1, true},
		{"true || record", program.OpOr, true, 0, true},
		{"false || record", program.OpOr, false, 1, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			left := "false"
			if tc.left {
				left = "true"
			}
			prog := progFromExprs([]program.Expr{
				{Op: program.OpLitBool, Value: left, Type: program.TypeBool},
				{Op: program.OpHostCall, Value: "rec.Record"},
				{Op: tc.op, Operands: []program.ExprID{0, 1}, Type: program.TypeBool},
			})
			machine := NewVM(prog, nil)
			rec := NewHostRecorder()
			rec.ReturnFor = map[string]Value{"Record": BoolVal(true)}
			machine.BindHost("rec", rec)
			got := machine.Eval(2)
			if got.Truth() != tc.want {
				t.Fatalf("result = %v, want %v", got.Truth(), tc.want)
			}
			if len(rec.Calls) != tc.wantCalls {
				t.Fatalf("host calls = %d, want %d (%+v)", len(rec.Calls), tc.wantCalls, rec.Calls)
			}
		})
	}
}

func TestVMNot(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitBool, Value: "true", Type: program.TypeBool},
		{Op: program.OpNot, Operands: []program.ExprID{0}, Type: program.TypeBool},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(1)
	if v.Truth() {
		t.Fatal("!true should be false")
	}
}

// --- Prop access ---

func TestVMPropGet(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpPropGet, Value: "title", Type: program.TypeString},
	})
	props := map[string]Value{
		"title": StringVal("Hello World"),
	}
	vm := NewVM(prog, props)
	v := vm.Eval(0)
	if v.Text() != "Hello World" {
		t.Fatalf("expected 'Hello World', got %q", v.Text())
	}
}

func TestVMPropGetMissing(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpPropGet, Value: "missing", Type: program.TypeString},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(0)
	if v.Type != program.TypeString {
		t.Fatalf("expected TypeString zero value, got type %d", v.Type)
	}
	if v.Text() != "" {
		t.Fatalf("expected empty string, got %q", v.Text())
	}
}

// --- Signal access ---

func TestVMSignalGet(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpSignalGet, Value: "count", Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)
	sig := signal.New[Value](IntVal(5))
	vm.SetSignal("count", sig)

	v := vm.Eval(0)
	if v.num != 5 {
		t.Fatalf("expected 5, got %f", v.num)
	}
}

func TestVMSignalSet(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "42", Type: program.TypeInt},
		{Op: program.OpSignalSet, Operands: []program.ExprID{0}, Value: "count", Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)
	sig := signal.New[Value](IntVal(0))
	vm.SetSignal("count", sig)

	vm.Eval(1) // execute the set
	v := sig.Get()
	if v.num != 42 {
		t.Fatalf("expected signal to be 42, got %f", v.num)
	}
}

// --- Conditional ---

func TestVMCondTrue(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitBool, Value: "true", Type: program.TypeBool},
		{Op: program.OpLitString, Value: "yes", Type: program.TypeString},
		{Op: program.OpLitString, Value: "no", Type: program.TypeString},
		{Op: program.OpCond, Operands: []program.ExprID{0, 1, 2}, Type: program.TypeString},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(3)
	if v.Text() != "yes" {
		t.Fatalf("expected 'yes', got %q", v.Text())
	}
}

func TestVMCondFalse(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitBool, Value: "false", Type: program.TypeBool},
		{Op: program.OpLitString, Value: "yes", Type: program.TypeString},
		{Op: program.OpLitString, Value: "no", Type: program.TypeString},
		{Op: program.OpCond, Operands: []program.ExprID{0, 1, 2}, Type: program.TypeString},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(3)
	if v.Text() != "no" {
		t.Fatalf("expected 'no', got %q", v.Text())
	}
}

// --- String ops ---

func TestVMConcat(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitString, Value: "hello", Type: program.TypeString},
		{Op: program.OpLitString, Value: " world", Type: program.TypeString},
		{Op: program.OpConcat, Operands: []program.ExprID{0, 1}, Type: program.TypeString},
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if v.Text() != "hello world" {
		t.Fatalf("expected 'hello world', got %q", v.Text())
	}
}

// --- Counter program evaluation ---

func TestVMCounterProgram(t *testing.T) {
	prog := program.CounterProgram()
	vm := NewVM(prog, nil)

	// Create and register a signal for "count" with initial value 5.
	countSig := signal.New[Value](IntVal(5))
	vm.SetSignal("count", countSig)

	// Evaluate expr[0] (SignalGet "count") — should return 5.
	v := vm.Eval(0)
	if v.num != 5 {
		t.Fatalf("expected count=5, got %f", v.num)
	}

	// Dispatch decrement: evaluate expr[2] (SignalSet "count" <- expr[4])
	// expr[4] = Sub(expr[6], expr[7]) = Sub(SignalGet("count"), LitInt("1")) = 5 - 1 = 4
	vm.Eval(2)
	v = countSig.Get()
	if v.num != 4 {
		t.Fatalf("expected count=4 after decrement, got %f", v.num)
	}

	// Dispatch increment: evaluate expr[3] (SignalSet "count" <- expr[5])
	// expr[5] = Add(expr[8], expr[9]) = Add(SignalGet("count"), LitInt("1")) = 4 + 1 = 5
	vm.Eval(3)
	v = countSig.Get()
	if v.num != 5 {
		t.Fatalf("expected count=5 after increment, got %f", v.num)
	}
}

// --- EvalTree ---

func TestVMEvalTree(t *testing.T) {
	prog := program.CounterProgram()
	vm := NewVM(prog, nil)

	countSig := signal.New[Value](IntVal(7))
	vm.SetSignal("count", countSig)

	tree := vm.EvalTree()

	if len(tree.Nodes) != len(prog.Nodes) {
		t.Fatalf("expected %d nodes, got %d", len(prog.Nodes), len(tree.Nodes))
	}

	// Node 0: div with class="counter"
	n0 := tree.Nodes[0]
	if n0.Tag != "div" {
		t.Fatalf("node 0 tag: expected 'div', got %q", n0.Tag)
	}
	if len(n0.Attrs) != 1 || n0.Attrs[0].Name != "class" || n0.Attrs[0].Value != "counter" {
		t.Fatalf("node 0 attrs: expected class=counter, got %+v", n0.Attrs)
	}
	if len(n0.Children) != 3 {
		t.Fatalf("node 0 children: expected 3, got %d", len(n0.Children))
	}

	// First child: button (decrement) — event attrs should be excluded
	n1 := tree.Nodes[n0.Children[0]]
	if n1.Tag != "button" {
		t.Fatalf("first child tag: expected 'button', got %q", n1.Tag)
	}
	if len(n1.Attrs) != 0 {
		t.Fatalf("first child attrs: expected 0 (event attrs excluded), got %d", len(n1.Attrs))
	}

	// Middle child: expr node showing count — should resolve to "7"
	n2 := tree.Nodes[n0.Children[1]]
	if n2.Text != "7" {
		t.Fatalf("middle child text: expected '7', got %q", n2.Text)
	}

	// First button child: text "-"
	n4 := tree.Nodes[n1.Children[0]]
	if n4.Text != "-" {
		t.Fatalf("first button text: expected '-', got %q", n4.Text)
	}

	// Second button child: text "+"
	n3 := tree.Nodes[n0.Children[2]]
	n5 := tree.Nodes[n3.Children[0]]
	if n5.Text != "+" {
		t.Fatalf("second button text: expected '+', got %q", n5.Text)
	}
}

// --- Error resilience ---

func TestVMOutOfBoundsExprID(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "1", Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)

	// Evaluate an expr ID that is beyond the expression table.
	v := vm.Eval(999)
	if v.Type != program.TypeAny {
		t.Fatalf("expected TypeAny zero value for OOB, got type %d", v.Type)
	}
}

func TestVMMissingSignalReturnsZero(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpSignalGet, Value: "missing", Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)

	v := vm.Eval(0)
	if v.Type != program.TypeInt {
		t.Fatalf("expected TypeInt zero value, got type %d", v.Type)
	}
	if v.num != 0 {
		t.Fatalf("expected 0, got %f", v.num)
	}
}

func TestVMBinaryWithMissingOperands(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpAdd, Operands: nil, Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)

	// Should return zero value, not panic.
	v := vm.Eval(0)
	if v.Type != program.TypeAny {
		t.Fatalf("expected TypeAny zero value, got type %d", v.Type)
	}
}

func TestVMNegWithMissingOperand(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpNeg, Operands: nil, Type: program.TypeInt},
	})
	vm := NewVM(prog, nil)

	v := vm.Eval(0)
	if v.Type != program.TypeInt {
		t.Fatalf("expected TypeInt zero value, got type %d", v.Type)
	}
}

func TestVMNotWithMissingOperand(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpNot, Operands: nil, Type: program.TypeBool},
	})
	vm := NewVM(prog, nil)

	v := vm.Eval(0)
	if v.Truth() {
		t.Fatal("expected false for Not with no operand")
	}
}

func TestVMCondWithInsufficientOperands(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpCond, Operands: []program.ExprID{}, Type: program.TypeAny},
	})
	vm := NewVM(prog, nil)

	v := vm.Eval(0)
	if v.Type != program.TypeAny {
		t.Fatalf("expected TypeAny zero value, got type %d", v.Type)
	}
}

func TestVMSignalSetMissing(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "1", Type: program.TypeInt},
		{Op: program.OpSignalSet, Operands: []program.ExprID{0}, Value: "missing", Type: program.TypeAny},
	})
	vm := NewVM(prog, nil)

	// Should not panic when signal is missing.
	v := vm.Eval(1)
	if v.Type != program.TypeAny {
		t.Fatalf("expected TypeAny zero value, got type %d", v.Type)
	}
}

// --- OpMap ---

func TestVMOpMap(t *testing.T) {
	// Build an array [1, 2, 3] via props, then map: _item * 2
	prog := progFromExprs([]program.Expr{
		{Op: program.OpPropGet, Value: "nums", Type: program.TypeAny},                // 0: the array
		{Op: program.OpPropGet, Value: "_item", Type: program.TypeInt},               // 1: current item
		{Op: program.OpLitInt, Value: "2", Type: program.TypeInt},                    // 2: literal 2
		{Op: program.OpMul, Operands: []program.ExprID{1, 2}, Type: program.TypeInt}, // 3: _item * 2
		{Op: program.OpMap, Operands: []program.ExprID{0, 3}, Type: program.TypeAny}, // 4: map(nums, _item*2)
	})
	props := map[string]Value{
		"nums": ArrayVal([]Value{IntVal(1), IntVal(2), IntVal(3)}),
	}
	vm := NewVM(prog, props)
	v := vm.Eval(4)
	if len(v.List()) != 3 {
		t.Fatalf("expected 3 items, got %d", len(v.List()))
	}
	if v.List()[0].num != 2 || v.List()[1].num != 4 || v.List()[2].num != 6 {
		t.Fatalf("expected [2, 4, 6], got [%f, %f, %f]", v.List()[0].num, v.List()[1].num, v.List()[2].num)
	}
}

// --- OpFilter ---

func TestVMOpFilter(t *testing.T) {
	// Filter [1, 2, 3, 4] keeping even: _item % 2 == 0
	prog := progFromExprs([]program.Expr{
		{Op: program.OpPropGet, Value: "nums", Type: program.TypeAny},                   // 0: array
		{Op: program.OpPropGet, Value: "_item", Type: program.TypeInt},                  // 1: _item
		{Op: program.OpLitInt, Value: "2", Type: program.TypeInt},                       // 2: literal 2
		{Op: program.OpMod, Operands: []program.ExprID{1, 2}, Type: program.TypeInt},    // 3: _item % 2
		{Op: program.OpLitInt, Value: "0", Type: program.TypeInt},                       // 4: literal 0
		{Op: program.OpEq, Operands: []program.ExprID{3, 4}, Type: program.TypeBool},    // 5: _item%2 == 0
		{Op: program.OpFilter, Operands: []program.ExprID{0, 5}, Type: program.TypeAny}, // 6: filter
	})
	props := map[string]Value{
		"nums": ArrayVal([]Value{IntVal(1), IntVal(2), IntVal(3), IntVal(4)}),
	}
	vm := NewVM(prog, props)
	v := vm.Eval(6)
	if len(v.List()) != 2 {
		t.Fatalf("expected 2 items, got %d", len(v.List()))
	}
	if v.List()[0].num != 2 || v.List()[1].num != 4 {
		t.Fatalf("expected [2, 4], got [%f, %f]", v.List()[0].num, v.List()[1].num)
	}
}

func TestVMOpFilterEmptyPreservesListIdentity(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpPropGet, Value: "items", Type: program.TypeAny},
		{Op: program.OpLitBool, Value: "false", Type: program.TypeBool},
		{Op: program.OpFilter, Operands: []program.ExprID{0, 1}, Type: program.TypeAny},
	})
	machine := NewVM(prog, map[string]Value{
		"items": ArrayVal([]Value{StringVal("saved")}),
	})
	got := machine.Eval(2)
	if !got.IsList() || len(got.List()) != 0 {
		t.Fatalf("filter-empty = %#v, want an empty list", got)
	}
	encoded, err := json.Marshal(got.ToAny())
	if err != nil {
		t.Fatal(err)
	}
	if string(encoded) != "[]" {
		t.Fatalf("filter-empty JSON = %s, want []", encoded)
	}
}

// --- OpContains (string) ---

func TestVMOpContainsString(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitString, Value: "hello world", Type: program.TypeString},          // 0
		{Op: program.OpLitString, Value: "world", Type: program.TypeString},                // 1
		{Op: program.OpContains, Operands: []program.ExprID{0, 1}, Type: program.TypeBool}, // 2
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(2)
	if !v.Truth() {
		t.Fatal("expected 'hello world' to contain 'world'")
	}
}

// --- OpToUpper ---

func TestVMOpToUpper(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitString, Value: "hello", Type: program.TypeString},              // 0
		{Op: program.OpToUpper, Operands: []program.ExprID{0}, Type: program.TypeString}, // 1
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(1)
	if v.Text() != "HELLO" {
		t.Fatalf("expected 'HELLO', got %q", v.Text())
	}
}

func TestVMOpIndexObjectField(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpPropGet, Value: "user", Type: program.TypeAny},                  // 0
		{Op: program.OpLitString, Value: "Name", Type: program.TypeString},             // 1
		{Op: program.OpIndex, Operands: []program.ExprID{0, 1}, Type: program.TypeAny}, // 2
	})
	vm := NewVM(prog, map[string]Value{
		"user": ObjectVal(map[string]Value{"Name": StringVal("Ada")}),
	})

	v := vm.Eval(2)
	if v.Text() != "Ada" {
		t.Fatalf("expected Ada, got %q", v.Text())
	}
}

func TestVMOpIndexArray(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpPropGet, Value: "items", Type: program.TypeAny},                 // 0
		{Op: program.OpLitInt, Value: "1", Type: program.TypeInt},                      // 1
		{Op: program.OpIndex, Operands: []program.ExprID{0, 1}, Type: program.TypeAny}, // 2
	})
	vm := NewVM(prog, map[string]Value{
		"items": ArrayVal([]Value{StringVal("a"), StringVal("b")}),
	})

	v := vm.Eval(2)
	if v.Text() != "b" {
		t.Fatalf("expected b, got %q", v.Text())
	}
}

// --- OpSplit / OpJoin round-trip ---

func TestVMOpSplitJoinRoundTrip(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitString, Value: "a,b,c", Type: program.TypeString},                       // 0
		{Op: program.OpSplit, Operands: []program.ExprID{0}, Value: ",", Type: program.TypeAny},   // 1: split by ","
		{Op: program.OpJoin, Operands: []program.ExprID{1}, Value: ",", Type: program.TypeString}, // 2: join by ","
	})
	vm := NewVM(prog, nil)

	// Check split
	split := vm.Eval(1)
	if len(split.List()) != 3 {
		t.Fatalf("expected 3 items from split, got %d", len(split.List()))
	}

	// Check round-trip
	joined := vm.Eval(2)
	if joined.Text() != "a,b,c" {
		t.Fatalf("expected 'a,b,c' after round-trip, got %q", joined.Text())
	}
}

func TestVMOpSplitJoinDynamicSeparator(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitString, Value: "a|b|c", Type: program.TypeString},              // 0
		{Op: program.OpLitString, Value: "|", Type: program.TypeString},                  // 1
		{Op: program.OpSplit, Operands: []program.ExprID{0, 1}, Type: program.TypeAny},   // 2
		{Op: program.OpLitString, Value: "::", Type: program.TypeString},                 // 3
		{Op: program.OpJoin, Operands: []program.ExprID{2, 3}, Type: program.TypeString}, // 4
	})
	vm := NewVM(prog, nil)

	if split := vm.Eval(2); len(split.List()) != 3 {
		t.Fatalf("expected 3 items from split, got %d", len(split.List()))
	}
	if joined := vm.Eval(4); joined.Text() != "a::b::c" {
		t.Fatalf("expected a::b::c, got %q", joined.Text())
	}
}

// --- OpToString on int ---

func TestVMOpToStringInt(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "42", Type: program.TypeInt},                        // 0
		{Op: program.OpToString, Operands: []program.ExprID{0}, Type: program.TypeString}, // 1
	})
	vm := NewVM(prog, nil)
	v := vm.Eval(1)
	if v.Type != program.TypeString {
		t.Fatalf("expected TypeString, got %d", v.Type)
	}
	if v.Text() != "42" {
		t.Fatalf("expected '42', got %q", v.Text())
	}
}

// --- Missing operand resilience for new opcodes ---

func TestVMNewOpcodesMissingOperands(t *testing.T) {
	// All new opcodes should return zero values when operands are missing.
	ops := []program.OpCode{
		program.OpMap, program.OpFilter, program.OpFind, program.OpSlice,
		program.OpAppend, program.OpContains,
		program.OpToUpper, program.OpToLower, program.OpTrim,
		program.OpSplit, program.OpJoin,
		program.OpReplace, program.OpSubstring,
		program.OpStartsWith, program.OpEndsWith,
		program.OpToString, program.OpToInt, program.OpToFloat,
	}
	for _, op := range ops {
		prog := progFromExprs([]program.Expr{
			{Op: op, Operands: nil, Type: program.TypeAny},
		})
		vm := NewVM(prog, nil)
		// Should not panic
		vm.Eval(0)
	}
}

func TestValueEachEntriesObjectOrderIsStable(t *testing.T) {
	entries := valueEachEntries(ObjectVal(map[string]Value{
		"zeta":  StringVal("z"),
		"alpha": StringVal("a"),
		"mu":    StringVal("m"),
	}))
	if len(entries) != 3 {
		t.Fatalf("expected 3 entries, got %d", len(entries))
	}
	if entries[0].Key.Text() != "alpha" || entries[1].Key.Text() != "mu" || entries[2].Key.Text() != "zeta" {
		t.Fatalf("expected sorted object keys, got %+v", entries)
	}
}

func TestResolveConditionalUsesTruthyExpressionAndFallback(t *testing.T) {
	prog := &program.Program{
		Name: "Conditional",
		Nodes: []program.Node{
			{
				Kind:     program.NodeConditional,
				Expr:     0,
				Attrs:    []program.Attr{{Kind: program.AttrExpr, Name: "fallback", Expr: 2}},
				Children: []program.NodeID{1},
			},
			{Kind: program.NodeText, Text: "visible"},
		},
		Root: 0,
		Exprs: []program.Expr{
			{Op: program.OpPropGet, Value: "shown", Type: program.TypeBool},
			{Op: program.OpLitString, Value: "unused", Type: program.TypeString},
			{Op: program.OpLitString, Value: "hidden", Type: program.TypeString},
		},
	}

	vm := NewVM(prog, map[string]Value{"shown": BoolVal(true)})
	tree := vm.EvalTree()
	if len(tree.Nodes) != 1 || tree.Nodes[0].Text != "visible" {
		t.Fatalf("expected visible child, got %#v", tree.Nodes)
	}

	vm = NewVM(prog, map[string]Value{"shown": BoolVal(false)})
	tree = vm.EvalTree()
	if len(tree.Nodes) != 1 || tree.Nodes[0].Text != "hidden" {
		t.Fatalf("expected fallback text, got %#v", tree.Nodes)
	}
}

func TestResolveForEachRestoresScopedProps(t *testing.T) {
	prog := &program.Program{
		Name: "ForEachRestore",
		Nodes: []program.Node{
			{
				Kind: program.NodeForEach,
				Expr: 0,
				Attrs: []program.Attr{
					{Kind: program.AttrStatic, Name: "as", Value: "row"},
					{Kind: program.AttrStatic, Name: "index", Value: "rowIndex"},
				},
				Children: []program.NodeID{1},
			},
			{Kind: program.NodeExpr, Expr: 1},
		},
		Root: 0,
		Exprs: []program.Expr{
			{Op: program.OpPropGet, Value: "items", Type: program.TypeAny},
			{Op: program.OpPropGet, Value: "row", Type: program.TypeString},
		},
	}

	vm := NewVM(prog, map[string]Value{
		"items":    ArrayVal([]Value{StringVal("a"), StringVal("b")}),
		"_item":    StringVal("outer-item"),
		"_index":   IntVal(99),
		"_key":     StringVal("outer-key"),
		"row":      StringVal("outer-row"),
		"rowKey":   StringVal("outer-row-key"),
		"rowIndex": IntVal(42),
	})

	tree := &ResolvedTree{}
	out := vm.appendForEach(tree, nil, 0, prog.Nodes[0])
	if len(out) != 2 || len(tree.Nodes) != 2 {
		t.Fatalf("expected 2 resolved nodes from for-each, got out=%v nodes=%d", out, len(tree.Nodes))
	}
	if tree.Nodes[out[0]].Text != "a" || tree.Nodes[out[1]].Text != "b" {
		t.Fatalf("expected resolved for-each children to be [a b], got %q and %q", tree.Nodes[out[0]].Text, tree.Nodes[out[1]].Text)
	}
	if vm.props["_item"].Text() != "outer-item" {
		t.Fatalf("expected _item restored, got %q", vm.props["_item"].Text())
	}
	if vm.props["_index"].num != 99 {
		t.Fatalf("expected _index restored, got %f", vm.props["_index"].num)
	}
	if vm.props["_key"].Text() != "outer-key" {
		t.Fatalf("expected _key restored, got %q", vm.props["_key"].Text())
	}
	if vm.props["row"].Text() != "outer-row" {
		t.Fatalf("expected row restored, got %q", vm.props["row"].Text())
	}
	if vm.props["rowKey"].Text() != "outer-row-key" {
		t.Fatalf("expected rowKey restored, got %q", vm.props["rowKey"].Text())
	}
	if vm.props["rowIndex"].num != 42 {
		t.Fatalf("expected rowIndex restored, got %f", vm.props["rowIndex"].num)
	}
}

// TestEvalTreeRejectsCyclicNodeGraph is the regression test for
// w1-vm-island-F1: a child referring back to an ancestor made EvalTree
// recurse without bound. The walk must stop at the cyclic edge and record
// a diagnostic instead.
func TestEvalTreeRejectsCyclicNodeGraph(t *testing.T) {
	prog := &program.Program{
		Name: "cyclic",
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1}},
			{Kind: program.NodeElement, Tag: "span", Children: []program.NodeID{0}},
		},
		Root: 0,
	}
	machine := NewVM(prog, nil)
	tree := machine.EvalTree()
	if len(tree.Nodes) != 2 {
		t.Fatalf("resolved nodes = %d, want 2 (div, span): %+v", len(tree.Nodes), tree.Nodes)
	}
	found := false
	for _, d := range machine.Diagnostics() {
		if d.Code == "node_cycle" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected node_cycle diagnostic, got %+v", machine.Diagnostics())
	}
}

// TestEvalTreeSharedChildInSeparateBranchesIsLegal is the F1 control: the
// same program node appearing under two siblings is not a cycle.
func TestEvalTreeSharedChildInSeparateBranchesIsLegal(t *testing.T) {
	prog := &program.Program{
		Name: "shared",
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1, 1}},
			{Kind: program.NodeElement, Tag: "span", Children: []program.NodeID{2}},
			{Kind: program.NodeText, Text: "x"},
		},
		Root: 0,
	}
	machine := NewVM(prog, nil)
	tree := machine.EvalTree()
	for _, d := range machine.Diagnostics() {
		if d.Code == "node_cycle" {
			t.Fatalf("shared child reported as cycle: %+v", machine.Diagnostics())
		}
	}
	if len(tree.Nodes) == 0 || len(tree.Nodes[0].Children) != 2 {
		t.Fatalf("expected div with two span children, got %+v", tree.Nodes)
	}
}

// TestFragmentRootRetainsSiblingsAndReconciles is the regression test for
// w1-vm-island-F7: EvalTree discarded the root indices appendNodeRefs
// returned, so a fragment root lost every sibling after the first and
// reconcile never visited them.
func TestFragmentRootRetainsSiblingsAndReconciles(t *testing.T) {
	prog := &program.Program{
		Name: "fragment-root",
		Exprs: []program.Expr{
			{Op: program.OpPropGet, Value: "body", Type: program.TypeString},
		},
		Nodes: []program.Node{
			{Kind: program.NodeFragment, Children: []program.NodeID{1, 2}},
			{Kind: program.NodeElement, Tag: "h1", Children: []program.NodeID{3}},
			{Kind: program.NodeElement, Tag: "p", Children: []program.NodeID{4}},
			{Kind: program.NodeText, Text: "Title"},
			{Kind: program.NodeExpr, Expr: 0},
		},
		Root: 0,
	}
	machine := NewVM(prog, map[string]Value{"body": StringVal("Body")})
	prev := machine.EvalTree()
	if len(prev.Roots) != 2 {
		t.Fatalf("roots = %v, want two roots (h1, p)", prev.Roots)
	}
	if prev.Nodes[prev.Roots[0]].Tag != "h1" || prev.Nodes[prev.Roots[1]].Tag != "p" {
		t.Fatalf("root tags = %q, %q, want h1, p", prev.Nodes[prev.Roots[0]].Tag, prev.Nodes[prev.Roots[1]].Tag)
	}
	machine.SetProp("body", StringVal("Updated"))
	next := machine.EvalTree()
	ops := ReconcileTrees(prev, next, nil)
	if len(ops) != 1 || ops[0].Kind != PatchSetText || ops[0].Path != "1/0" || ops[0].Text != "Updated" {
		t.Fatalf("ops = %+v, want one SetText at 1/0 with %q", ops, "Updated")
	}
}
