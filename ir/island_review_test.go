package ir_test

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/ir"
)

func TestIslandRejectsAnOuterClosureParameter(t *testing.T) {
	_, _, err := ir.ParseExpr(`props.Rows.map(func(r){ return r.Cells.filter(func(c){ return c > r.Min }).len() })`, nil)
	if err == nil || !strings.Contains(err.Error(), "outer closure") {
		t.Fatalf("error = %v, want the outer parameter to be rejected", err)
	}
	if _, _, err := ir.ParseExpr(`props.Rows.map(func(r){ return r.Cells.filter(func(r){ return r > 1 }).len() })`, nil); err != nil {
		t.Fatalf("a shadowing parameter: %v", err)
	}
}
