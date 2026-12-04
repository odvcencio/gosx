package vm

import (
	"testing"

	"m31labs.dev/gosx/island/program"
	"m31labs.dev/gosx/signal"
)

func TestIntegerLiteralGoSyntax(t *testing.T) {
	for _, tc := range []struct {
		literal string
		want    int64
	}{
		{"012", 10}, {"0o12", 10}, {"0xCAFE", 51966}, {"0b1010", 10},
		{"1_234", 1234}, {"0_12", 10}, {"0X_FF", 255}, {"0B_1010", 10}, {"-0O_12", -10},
	} {
		t.Run(tc.literal, func(t *testing.T) {
			expr := program.Expr{Op: program.OpLitInt, Value: tc.literal, Type: program.TypeInt}
			machine := NewVM(progFromExprs([]program.Expr{expr}), nil)
			for path, got := range map[string]Value{"cached": machine.Eval(0), "synthetic": machine.evalExpr(&expr)} {
				if got.Type != program.TypeInt || got.integer() != tc.want {
					t.Errorf("%s: got %s (type %v), want %d", path, got.String(), got.Type, tc.want)
				}
			}
			if diags := machine.Diagnostics(); len(diags) != 0 {
				t.Errorf("valid literal diagnostics: %+v", diags)
			}
		})
	}
}

func TestSignalUpdateRejectsWithoutMutation(t *testing.T) {
	prog := progFromExprs([]program.Expr{
		{Op: program.OpLitInt, Value: "9", Type: program.TypeInt},
		{Op: program.OpSignalSet, Value: "operand", Operands: []program.ExprID{0}},
		{Op: program.OpSignalUpdate, Value: "count", Operands: []program.ExprID{1}},
	})
	machine := NewVM(prog, nil)
	count, operand := signal.New(IntVal(3)), signal.New(IntVal(1))
	machine.SetSignal("count", count)
	machine.SetSignal("operand", operand)
	_, diags := machine.EvalWithDiagnostics(2)
	if count.Get().String() != "3" || operand.Get().String() != "1" {
		t.Errorf("rejected Update mutated count=%s operand=%s", count.Get().String(), operand.Get().String())
	}
	if len(diags) != 1 || diags[0].Code != "unsupported_signal_update" {
		t.Fatalf("Update diagnostics = %+v", diags)
	}
}
