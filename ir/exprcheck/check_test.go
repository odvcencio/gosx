package exprcheck

import "testing"

func TestTargetDiagnostics(t *testing.T) {
	for _, tt := range []struct{ op, a, b string }{
		{"+", "int", "float64"}, {"==", "int64", "string"}, {"==", "float64", "string"}, {"&&", "int", "int"}, {"!", "string", ""}, {"==", "string", "nil"},
	} {
		op := Operation{File: "page.gsx", Span: Span{17, 35}, Operator: tt.op, Operands: []Operand{{Type: tt.a}}}
		if tt.b != "" {
			op.Operands = append(op.Operands, Operand{Type: tt.b})
		}
		d := Check(Transpile, op)
		if d == nil || d.File != op.File || d.Span != op.Span || d.Target != Transpile || d.Reason == "" {
			t.Fatalf("missing source diagnostic for %v: %v", tt, d)
		}
		for _, target := range []Target{Route, VM} {
			if d := Check(target, op); d != nil {
				t.Fatal(d)
			}
		}
	}
	op := Operation{Operator: "+", Operands: []Operand{{Type: "int", Literal: true}, {Type: "float64"}}}
	if d := Check(Transpile, op); d != nil {
		t.Fatalf("untyped constant promotion: %v", d)
	}
}

func TestNativeBitwiseTargetSupport(t *testing.T) {
	for _, operator := range []string{"&", "|", "^", "&^", "<<", ">>"} {
		op := Operation{File: "mask.gsx", Operator: operator, Operands: []Operand{{Type: "int"}, {Type: "int", Literal: true}}}
		if d := Check(Transpile, op); d != nil {
			t.Fatalf("native Go bitwise operator rejected: %v", d)
		}
		for _, target := range []Target{Route, VM} {
			if d := Check(target, op); d == nil {
				t.Fatalf("%s unexpectedly supports %s", target, operator)
			}
		}
	}
}
