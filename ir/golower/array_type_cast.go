// `[]T(x)` ArrayType-cast lowering.
//
// Go's AST represents `[]rune(s)` as a CallExpr whose Fun is an
// *ast.ArrayType with Elt = "rune". This was recognized as needing
// handling before graph_surface.go could lower cleanly.
//
// Supported element types — exactly what graph_surface.go uses:
//
//   []rune(s)   → OpToRunes(s)         — string → rune-array (Value "rune")
//   []byte(s)   → OpToRunes(s)         — string → byte-array (Value "byte");
//                                        the evaluator materializes numeric
//                                        UTF-8 bytes so len/index match Go.
//
// Other element types (`[]int(...)`, `[]Node(...)`) are rejected with
// a clear diagnostic — they'd need genuine type-aware conversion that
// the supported subset doesn't promise.

package golower

import (
	"go/ast"

	"m31labs.dev/gosx/island/program"
)

// lowerArrayTypeCast emits OpToRunes for `[]rune(s)` / `[]byte(s)`, tagging
// the Expr Value with the element kind ("rune" or "byte") so the evaluator
// can tell the two conversions apart.
// Other element types fall through to an issue + zero-value Expr so
// the rest of the surrounding expression keeps lowering.
func (c *lowerCtx) lowerArrayTypeCast(at *ast.ArrayType, call *ast.CallExpr) program.ExprID {
	if at.Len != nil {
		c.addIssue(call, "fixed-length array conversions are not supported (use []T or []rune)", escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpLitInt, Value: "0", Type: program.TypeInt})
	}
	if len(call.Args) != 1 {
		c.addIssue(call, "[]T(x) cast requires exactly 1 argument", escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpLitInt, Value: "0", Type: program.TypeInt})
	}
	elt, ok := at.Elt.(*ast.Ident)
	if !ok {
		c.addIssue(call, "only `[]rune(s)` and `[]byte(s)` casts are supported (element type must be a builtin identifier)", escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpLitInt, Value: "0", Type: program.TypeInt})
	}
	switch elt.Name {
	case "rune", "byte", "int32", "uint8":
		mode := "rune"
		if elt.Name == "byte" || elt.Name == "uint8" {
			mode = "byte"
		}
		argID := c.lowerExpr(call.Args[0])
		return c.addExpr(program.Expr{
			Op:       program.OpToRunes,
			Value:    mode,
			Operands: []program.ExprID{argID},
		})
	default:
		c.addIssue(call, "only `[]rune(s)` and `[]byte(s)` casts are supported", escapeHatchSuggestion)
		return c.addExpr(program.Expr{Op: program.OpLitInt, Value: "0", Type: program.TypeInt})
	}
}
