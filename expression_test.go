package gosx

import "testing"

func TestGeneratedExpressionKernel(t *testing.T) {
	type small int8
	if got := ExprArithmetic("+", small(127), small(1)); got != small(-128) {
		t.Fatalf("named integer result=%v", got)
	}
	if got := ExprArithmetic("/", 7, 0); got != 0 {
		t.Fatalf("zero division=%d", got)
	}
	for _, op := range []string{"&&", "||"} {
		left := op == "||"
		if got := ExprLogical(op, left, func() bool { t.Fatal("evaluated a short-circuited operand"); return false }); got != left {
			t.Fatal("wrong short-circuit result")
		}
	}
	if got := ExprIndex([]int{42}, int64(1<<32)); got != 0 {
		t.Fatalf("wide index wrapped: %d", got)
	}
	if got := ExprIndex([]bool{true}, -1); got {
		t.Fatal("out-of-range bool must be false")
	}
	if got := RenderHTML(Expr(nil)); got != "" {
		t.Fatalf("nil text=%q", got)
	}
}
