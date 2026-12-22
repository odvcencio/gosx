package exprmethod_test

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/exprmethod"
	"m31labs.dev/gosx/ir"
)

// Every built-in the route renderer accepts must also compile for islands with
// the same arity.
func TestIslandsAcceptEveryBuiltin(t *testing.T) {
	for _, name := range exprmethod.Names() {
		method, ok := exprmethod.Lookup(strings.ToUpper(name))
		if !ok {
			t.Fatalf("%s: lookup must ignore case", name)
		}
		args := strings.TrimSuffix(strings.Repeat(`1,`, method.Arity), ",")
		scope := &ir.ExprScope{Props: map[string]bool{"v": true}}
		if _, _, err := ir.ParseExpr("v."+name+"("+args+")", scope); err != nil {
			t.Errorf("%s with %d arguments: %v", name, method.Arity, err)
		}
	}
}

func TestBounds(t *testing.T) {
	for _, tt := range [][5]int{{5, -1, 9, 0, 5}, {5, 4, 2, 2, 2}, {0, 0, -1, 0, 0}} {
		if a, b := exprmethod.Bounds(tt[0], tt[1], tt[2]); a != tt[3] || b != tt[4] {
			t.Errorf("Bounds(%d,%d,%d) = %d,%d", tt[0], tt[1], tt[2], a, b)
		}
	}
}
