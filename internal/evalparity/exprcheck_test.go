package evalparity

import (
	"go/ast"
	"go/parser"
	"go/token"
	"strings"
	"testing"

	"m31labs.dev/gosx/ir/exprcheck"
)

// TestSupportMatrixMatchesExprcheck prevents the case table's support labels
// from drifting from the production target checker. Syntax lowered to JSX or
// a ternary has no unsupported scalar operation in the current corpus. DSL
// method availability is checked by the differential harness, not exprcheck's
// scalar-operator checker.
func TestSupportMatrixMatchesExprcheck(t *testing.T) {
	rejected := 0
	for _, c := range cases {
		expr, err := parser.ParseExpr(c.Expr)
		if err != nil {
			continue
		}
		// hasMethodCall also covers constructs a scalar-operator check cannot
		// see: calls to builtins the router lacks (append) and composite
		// literals.
		hasMethodCall := false
		ast.Inspect(expr, func(n ast.Node) bool {
			switch n.(type) {
			case *ast.CallExpr:
				hasMethodCall = true
			case *ast.CompositeLit:
				hasMethodCall = true
			}
			return true
		})
		fields := map[string]string{}
		for _, line := range strings.Split(c.PropsFields, "\n") {
			parts := strings.Fields(line)
			if len(parts) == 2 {
				fields["props."+parts[0]] = parts[1]
			}
		}
		var operand func(ast.Expr) exprcheck.Operand
		operand = func(e ast.Expr) exprcheck.Operand {
			switch n := e.(type) {
			case *ast.ParenExpr:
				return operand(n.X)
			case *ast.Ident:
				if n.Name == "nil" {
					return exprcheck.Operand{Type: "nil"}
				}
				if n.Name == "true" || n.Name == "false" {
					return exprcheck.Operand{Type: "bool", Literal: true}
				}
			case *ast.BasicLit:
				typ := "int"
				if n.Kind == token.STRING {
					typ = "string"
				}
				if n.Kind == token.FLOAT {
					typ = "float64"
				}
				return exprcheck.Operand{Type: typ, Literal: true}
			case *ast.SelectorExpr:
				if id, ok := n.X.(*ast.Ident); ok {
					return exprcheck.Operand{Type: fields[id.Name+"."+n.Sel.Name]}
				}
			case *ast.UnaryExpr:
				if n.Op == token.NOT {
					return exprcheck.Operand{Type: "bool"}
				}
				return operand(n.X)
			case *ast.BinaryExpr:
				if (n.Op == token.EQL || n.Op == token.NEQ || n.Op == token.LSS || n.Op == token.GTR || n.Op == token.LEQ || n.Op == token.GEQ) || n.Op == token.LAND || n.Op == token.LOR {
					return exprcheck.Operand{Type: "bool"}
				}
				return operand(n.X)
			}
			return exprcheck.Operand{}
		}
		for _, bk := range backendOrder {
			target := exprcheck.Target(bk.String())
			diagnostics := 0
			ast.Inspect(expr, func(n ast.Node) bool {
				var op string
				var args []exprcheck.Operand
				switch n := n.(type) {
				case *ast.BinaryExpr:
					op = n.Op.String()
					args = []exprcheck.Operand{operand(n.X), operand(n.Y)}
				case *ast.UnaryExpr:
					op = n.Op.String()
					args = []exprcheck.Operand{operand(n.X)}
				default:
					return true
				}
				if d := exprcheck.Check(target, exprcheck.Operation{File: c.ID + ".gsx", Span: exprcheck.Span{Start: int(n.Pos()) - 1, End: int(n.End()) - 1}, Operator: op, Operands: args}); d != nil {
					diagnostics++
				}
				return true
			})
			_, unsupported := c.Unsupported[bk]
			// A DSL method can be unavailable even when its scalar operands
			// are valid. Still check scalar diagnostics inside method calls.
			if (diagnostics > 0 && !unsupported) || (diagnostics == 0 && unsupported && !hasMethodCall) {
				t.Errorf("%s/%s: exprcheck diagnostics=%d, unsupported=%v", c.ID, bk, diagnostics, unsupported)
			}
			if bk == Transpile && diagnostics > 0 {
				rejected++
			}
		}
	}
	t.Logf("exprcheck reports %d transpile-unsupported cases", rejected)
}
