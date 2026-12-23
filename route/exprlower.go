package route

import (
	"fmt"
	"go/ast"
	"go/token"
	"reflect"

	"m31labs.dev/gosx/internal/exprsem"
	"m31labs.dev/gosx/internal/exprvalue"
	"m31labs.dev/gosx/internal/gsxexpr"
)

// Ahead-of-time lowering of `.gsx` `{expr}` holes.
//
// WHY: ir.Node.Text keeps the raw Go source of every expression hole, so the
// render path first re-parsed the source and then re-walked the AST with a type
// switch on every request. Lowering turns one expression source into one closure
// tree, built once. The render path then calls the closure. Three costs go away:
//
//   - go/parser.ParseExpr per hole per render (37.1% of allocated objects).
//   - The ast.Expr type switch per node per render.
//   - Literal decoding per render. evalBasicLit called strconv.Unquote,
//     ParseInt or ParseFloat on every render of every literal. Lowering folds
//     each literal to its decoded value.
//
// Semantics match the island VM's short-circuit evaluation of && and ||.
// route/exprlower_test.go holds the reference interpreter and behavioral tests
// that compare values, call traces, and errors.

// fileExprFunc evaluates one lowered expression against a render environment.
type fileExprFunc func(env fileRenderEnv) any

// nilFileExpr answers nil for expression shapes the evaluator does not support.
func nilFileExpr(fileRenderEnv) any { return nil }

// lowerFileExpr compiles a parsed expression into a closure tree.
func lowerFileExpr(expr ast.Expr) fileExprFunc {
	return lowerFileExprTyped(expr, nil)
}

// lowerFileExprTyped is lowerFileExpr with an enclosing element type, used
// for composite-literal elements: Go elides the inner type in
// [][]int{{1, 2}}, and a character literal in a typed slice (e.g.
// []rune{'A'}) must keep its rune value rather than its string form.
func lowerFileExprTyped(expr ast.Expr, expected reflect.Type) fileExprFunc {
	switch node := expr.(type) {
	case *ast.BasicLit:
		// A character literal destined for an integer/rune element keeps
		// its rune value; evalBasicLit would otherwise fold it to a string
		// and numeric conversion would turn 'A' into 0.
		if node.Kind == token.CHAR && expected != nil && isIntegerKind(expected.Kind()) {
			if text, err := strconvUnquote(node.Value); err == nil {
				if runes := []rune(text); len(runes) == 1 {
					value := runes[0]
					return func(fileRenderEnv) any { return value }
				}
			}
		}
		// Fold the literal now. The decoded value never changes.
		value := evalBasicLit(node)
		return func(fileRenderEnv) any { return value }

	case *ast.Ident:
		// evalIdent answers these three names before it consults the
		// environment, so fold them.
		switch node.Name {
		case "true":
			return func(fileRenderEnv) any { return true }
		case "false":
			return func(fileRenderEnv) any { return false }
		case "nil":
			return nilFileExpr
		}
		name := node.Name
		return func(env fileRenderEnv) any { return evalIdent(name, env) }

	case *ast.BinaryExpr:
		left := lowerFileExpr(node.X)
		right := lowerFileExpr(node.Y)
		op := node.Op
		switch op {
		case token.LAND:
			return func(env fileRenderEnv) any { return fileLogicalTruth(left(env)) && fileLogicalTruth(right(env)) }
		case token.LOR:
			return func(env fileRenderEnv) any { return fileLogicalTruth(left(env)) || fileLogicalTruth(right(env)) }
		}
		return func(env fileRenderEnv) any { return applyFileBinaryOp(op, left(env), right(env)) }

	case *ast.UnaryExpr:
		operand := lowerFileExpr(node.X)
		op := node.Op
		return func(env fileRenderEnv) any {
			return applyFileUnaryOp(op, operand(env))
		}

	case *ast.ParenExpr:
		return lowerFileExprTyped(node.X, expected)

	case *ast.SelectorExpr:
		target := lowerFileExpr(node.X)
		name := gsxexpr.SelectorName(node.Sel.Name)
		return func(env fileRenderEnv) any {
			return env.selectMember(target(env), name)
		}

	case *ast.IndexExpr:
		target := lowerFileExpr(node.X)
		index := lowerFileExpr(node.Index)
		return func(env fileRenderEnv) any {
			value := target(env)
			key := index(env)
			if env.propsFrame == propsFrameStrict {
				if values, ok := value.(map[string]string); ok {
					if name, ok := key.(string); ok {
						return values[name]
					}
				}
			}
			if rv, ok := indirectValueOf(value); ok && rv.Kind() == reflect.Struct {
				env.reportExpr("[]", fmt.Sprintf("a %T cannot be indexed; read a field as x.Name", value))
				return nil
			}
			return indexValue(value, key)
		}

	case *ast.CompositeLit:
		var sliceType reflect.Type
		if node.Type != nil {
			sliceType = fileSliceType(node.Type)
		} else if expected != nil && expected.Kind() == reflect.Slice {
			// Elided inner type: [][]int{{1, 2}} carries the element type.
			sliceType = expected
		}
		if sliceType == nil {
			return nilFileExpr
		}
		for _, element := range node.Elts {
			if _, keyed := element.(*ast.KeyValueExpr); keyed {
				return nilFileExpr
			}
		}
		elements := make([]fileExprFunc, len(node.Elts))
		for i, element := range node.Elts {
			elements[i] = lowerFileExprTyped(element, sliceType.Elem())
		}
		return func(env fileRenderEnv) any {
			slice := reflect.MakeSlice(sliceType, len(elements), len(elements))
			if !fillFileSlice(slice, elements, env) {
				return nil
			}
			return slice.Interface()
		}

	case *ast.CallExpr:
		// len(x) is a language builtin on every other evaluator — transpile
		// compiles to Go's real len(), and the island DSL's own parser
		// (ir/exprparse.go) lowers it to OpLen — never a registered
		// function. Route used to resolve the bare identifier "len" through
		// evalIdent like any other call target, which only found a callable
		// when the caller's fileRenderEnv had registered one itself (see
		// registerBaseFileFuncs, which only newFileRenderEnv's callers
		// reach — RenderProgramComponent, and any other bare-env caller,
		// silently rendered every len(...) hole empty). Special-casing it
		// here, before the generic identifier/funcs lookup below, makes
		// len(x) behave identically on every fileRenderEnv, matching the
		// other two evaluators and closing the gap
		// docs/expression-support-matrix.md pinned as string_len_builtin.
		if id, ok := node.Fun.(*ast.Ident); ok && id.Name == "len" && len(node.Args) == 1 {
			arg := lowerFileExpr(node.Args[0])
			return func(env fileRenderEnv) any {
				return fileEvalLen(arg(env))
			}
		}
		if id, ok := node.Fun.(*ast.Ident); ok && id.Name == gsxexpr.IfCall && len(node.Args) == 3 {
			cond, yes, no := lowerFileExpr(node.Args[0]), lowerFileExpr(node.Args[1]), lowerFileExpr(node.Args[2])
			return func(env fileRenderEnv) any {
				if truthy(cond(env)) {
					return yes(env)
				}
				return no(env)
			}
		}
		if sel, ok := node.Fun.(*ast.SelectorExpr); ok && !node.Ellipsis.IsValid() {
			return lowerFileMethodCall(sel, node.Args)
		}
		fn := lowerFileExpr(node.Fun)
		args := lowerFileExprs(node.Args)
		if id, ok := node.Fun.(*ast.Ident); ok && id.Name == "append" && len(args) > 0 && !node.Ellipsis.IsValid() {
			if elemType := staticAppendElemType(node.Args[0]); elemType != nil {
				for i := 1; i < len(node.Args); i++ {
					args[i] = lowerFileExprTyped(node.Args[i], elemType)
				}
			}
			return func(env fileRenderEnv) any {
				if value, exists := env.lookupValue("append"); exists {
					return callFileExpr(value, args, env)
				}
				if value, exists := env.funcs["append"]; exists {
					return callFileExpr(value, args, env)
				}
				return appendFileSlice(args[0](env), args[1:], env)
			}
		}
		if id, ok := node.Fun.(*ast.Ident); ok {
			return lowerFileCall(id.Name, fn, args)
		}
		return func(env fileRenderEnv) any {
			return env.call("this call", fn(env), args)
		}

	default:
		return nilFileExpr
	}
}

func lowerFileExprs(exprs []ast.Expr) []fileExprFunc {
	out := make([]fileExprFunc, len(exprs))
	for i, expr := range exprs {
		out[i] = lowerFileExpr(expr)
	}
	return out
}

func callFileExpr(fn any, args []fileExprFunc, env fileRenderEnv) any {
	values := make([]any, len(args))
	for i, arg := range args {
		values[i] = arg(env)
	}
	return callValue(fn, values)
}

func fileSliceType(expr ast.Expr) reflect.Type {
	slice, ok := expr.(*ast.ArrayType)
	if !ok || slice.Len != nil {
		return nil
	}
	if elem, ok := slice.Elt.(*ast.Ident); ok {
		if zero, ok := strictScalarZeroValue(elem.Name); ok {
			return reflect.SliceOf(reflect.TypeOf(zero))
		}
		if elem.Name == "any" {
			return reflect.TypeFor[[]any]()
		}
	}
	if elem := fileSliceType(slice.Elt); elem != nil {
		return reflect.SliceOf(elem)
	}
	return nil
}

func appendFileSlice(value any, elements []fileExprFunc, env fileRenderEnv) any {
	src := reflect.ValueOf(value)
	if !src.IsValid() || src.Kind() != reflect.Slice {
		return nil
	}
	if len(elements) == 0 {
		return value
	}
	// Props may be shared between renders. Match the island VM's append
	// semantics and leave even the unused capacity of the source alone.
	size := src.Len() + len(elements)
	dst := reflect.MakeSlice(src.Type(), size, size)
	reflect.Copy(dst, src)
	if !fillFileSlice(dst.Slice(src.Len(), size), elements, env) {
		return nil
	}
	return dst.Interface()
}

func isIntegerKind(kind reflect.Kind) bool {
	switch kind {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return true
	}
	return false
}

// staticAppendElemType returns the element type of a composite-literal first
// argument to append, when it is statically a recognized slice type.
func staticAppendElemType(expr ast.Expr) reflect.Type {
	lit, ok := expr.(*ast.CompositeLit)
	if !ok || lit.Type == nil {
		return nil
	}
	if sliceType := fileSliceType(lit.Type); sliceType != nil {
		return sliceType.Elem()
	}
	return nil
}

func fillFileSlice(dst reflect.Value, elements []fileExprFunc, env fileRenderEnv) bool {
	elemType := dst.Type().Elem()
	for i, element := range elements {
		raw := element(env)
		value := reflect.ValueOf(raw)
		if value.IsValid() && value.Type().AssignableTo(elemType) {
			dst.Index(i).Set(value)
			continue
		}
		// A character literal that reached fillFileSlice as its folded
		// string form (e.g. append to a []rune variable) still denotes a
		// single rune: 'A' is 65, not the numeric parse of "A".
		if elemType.Kind() == reflect.Int32 {
			if text, ok := raw.(string); ok {
				if runes := []rune(text); len(runes) == 1 {
					dst.Index(i).Set(reflect.ValueOf(runes[0]).Convert(elemType))
					continue
				}
			}
		}
		if value.IsValid() && value.Type().ConvertibleTo(elemType) && !value.CanConvert(elemType) {
			return false
		}
		value, ok := reflectValue(raw, elemType)
		if !ok {
			return false
		}
		dst.Index(i).Set(value)
	}
	return true
}

// Logical operands use the same text conversion as other binary operators.
// A Stringer can run user code, so convert only once and only when selected.
func fileLogicalTruth(v any) bool {
	if isStringLike(v) {
		return exprsem.Truth(exprsem.Scalar{Kind: exprsem.String, S: stringifyValue(v)})
	}
	return exprsem.Truth(exprvalue.Scalar(v))
}

func applyFileBinaryOp(op token.Token, left, right any) any {
	if op == token.EQL {
		return equalValues(left, right)
	}
	if op == token.NEQ {
		return !equalValues(left, right)
	}
	a, b := exprvalue.Scalar(left), exprvalue.Scalar(right)
	// Nodes and Stringers are server boundary values with a text representation.
	if isStringLike(left) {
		a = exprsem.Scalar{Kind: exprsem.String, S: stringifyValue(left)}
	}
	if isStringLike(right) {
		b = exprsem.Scalar{Kind: exprsem.String, S: stringifyValue(right)}
	}
	return exprsem.Binary(op.String(), a, b).Native()
}
func applyFileUnaryOp(op token.Token, value any) any {
	return exprsem.Unary(op.String(), exprvalue.Scalar(value)).Native()
}
