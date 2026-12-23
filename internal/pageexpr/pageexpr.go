// Package pageexpr finds expression syntax that the page renderer cannot run.
// "gosx check", "gosx build" and the renderer share it, so they cannot
// disagree about what is supported.
//
// It judges syntax only. Whether a name is bound is known to the running page.
package pageexpr

import (
	"go/ast"
	"go/token"
	"strings"

	"m31labs.dev/gosx/internal/exprmethod"
	"m31labs.dev/gosx/internal/gsxexpr"
)

// Finding is one unsupported construct.
type Finding struct {
	// Kind is a stable short name of the construct.
	Kind string
	// Message says what is unsupported and what to do instead.
	Message string
}

const inLoad = "; compute the value in Load and read it from data"

// Check returns the unsupported constructs of one expression.
func Check(source string) []Finding {
	source = strings.TrimSpace(source)
	if source == "" {
		return nil
	}
	expr, err := gsxexpr.ParseExpr(source)
	if err != nil {
		if cond, cons, alt, ok := gsxexpr.SplitTernary(source); ok {
			return append(append(Check(cond), Check(cons)...), Check(alt)...)
		}
		if grouped := gsxexpr.RewriteGroupedTernaries(source); grouped != source {
			return Check(grouped)
		}
		return []Finding{{"syntax", "this is not an expression a page can run" + inLoad}}
	}
	var c checker
	c.expr(expr)
	return c.found
}

// Unsupported says why the page renderer cannot run expr.
func Unsupported(expr ast.Expr) string {
	var c checker
	c.expr(expr)
	if len(c.found) == 0 {
		return unsupported
	}
	return c.found[0].Message
}

// BadPredicate is the message for a func that map, filter or find cannot run.
const BadPredicate = "the func passed to map, filter or find needs one parameter and one returned expression"

const unsupported = "this expression is not supported in a page" + inLoad

type checker struct{ found []Finding }

func (c *checker) add(kind, message string) {
	c.found = append(c.found, Finding{kind, message})
}

func (c *checker) exprs(list []ast.Expr) {
	for _, expr := range list {
		c.expr(expr)
	}
}

func (c *checker) expr(expr ast.Expr) {
	switch node := expr.(type) {
	case *ast.BasicLit, *ast.Ident:
	case *ast.ParenExpr:
		c.expr(node.X)
	case *ast.SelectorExpr:
		c.expr(node.X)
	case *ast.IndexExpr:
		c.expr(node.X)
		c.expr(node.Index)
	case *ast.BinaryExpr:
		switch node.Op {
		case token.LAND, token.LOR, token.EQL, token.NEQ, token.LSS, token.GTR, token.LEQ, token.GEQ,
			token.ADD, token.SUB, token.MUL, token.QUO, token.REM:
		default:
			c.add("operator", "the "+node.Op.String()+" operator is not supported in a page"+inLoad)
		}
		c.expr(node.X)
		c.expr(node.Y)
	case *ast.UnaryExpr:
		switch node.Op {
		case token.NOT, token.ADD, token.SUB:
		default:
			c.add("operator", "the "+node.Op.String()+" operator is not supported in a page"+inLoad)
		}
		c.expr(node.X)
	case *ast.CompositeLit:
		c.composite(node, false)
	case *ast.CallExpr:
		c.call(node)
	case *ast.SliceExpr:
		c.add("slice", "x[a:b] is not supported in a page; use x.Slice(a, b)")
	case *ast.FuncLit:
		c.add("func-literal", "a func literal is only supported as the argument of map, filter or find"+inLoad)
	case *ast.TypeAssertExpr:
		c.add("type-assertion", "a type assertion is not supported in a page"+inLoad)
	case *ast.StarExpr:
		c.add("pointer", "a pointer dereference is not needed in a page; write the value without *")
	default:
		c.add("other", unsupported)
	}
}

// composite accepts unkeyed slice literals of scalars, any and nested slices.
// elided marks an inner literal whose type the outer one supplies.
func (c *checker) composite(node *ast.CompositeLit, elided bool) {
	if _, isMap := node.Type.(*ast.MapType); isMap {
		c.add("map-literal", "a map literal is not supported in a page"+inLoad)
		return
	}
	if node.Type == nil && !elided || node.Type != nil && !sliceType(node.Type) {
		c.add("composite-literal", "only slice literals such as []string{\"a\"} are supported in a page"+inLoad)
		return
	}
	for _, element := range node.Elts {
		switch element := element.(type) {
		case *ast.KeyValueExpr:
			c.add("composite-literal", "a keyed slice element is not supported in a page"+inLoad)
		case *ast.CompositeLit:
			c.composite(element, true)
		default:
			c.expr(element)
		}
	}
}

func sliceType(expr ast.Expr) bool {
	slice, ok := expr.(*ast.ArrayType)
	if !ok || slice.Len != nil {
		return false
	}
	if elem, ok := slice.Elt.(*ast.Ident); ok {
		switch elem.Name {
		case "any", "string", "bool", "byte", "rune", "int", "int8", "int16", "int32", "int64",
			"uint", "uint8", "uint16", "uint32", "uint64", "float32", "float64":
			return true
		}
		return false
	}
	return sliceType(slice.Elt)
}

func (c *checker) call(node *ast.CallExpr) {
	if node.Ellipsis.IsValid() {
		c.add("spread-call", "a call with ... is not supported in a page"+inLoad)
	}
	sel, isMethod := node.Fun.(*ast.SelectorExpr)
	if !isMethod {
		if _, literal := node.Fun.(*ast.FuncLit); literal {
			c.add("func-literal", "calling a func literal is not supported in a page"+inLoad)
			return
		}
		c.expr(node.Fun)
		c.exprs(node.Args)
		return
	}
	c.expr(sel.X)
	method, builtin := exprmethod.Lookup(gsxexpr.SelectorName(sel.Sel.Name))
	for _, arg := range node.Args {
		if lit, ok := arg.(*ast.FuncLit); ok && builtin && method.Predicate && len(node.Args) == 1 {
			c.predicate(lit)
			continue
		}
		c.expr(arg)
	}
}

// predicate accepts a one parameter closure whose body is one expression.
func (c *checker) predicate(lit *ast.FuncLit) {
	params := lit.Type.Params.List
	var result ast.Expr
	if len(params) == 1 && len(params[0].Names) <= 1 && len(lit.Body.List) == 1 {
		switch stmt := lit.Body.List[0].(type) {
		case *ast.ReturnStmt:
			if len(stmt.Results) == 1 {
				result = stmt.Results[0]
			}
		case *ast.ExprStmt:
			result = stmt.X
		}
	}
	if result == nil {
		c.add("func-literal", BadPredicate)
		return
	}
	c.expr(result)
}
