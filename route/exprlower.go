package route

import (
	"fmt"
	"go/ast"
	"go/token"
	"strings"

	"m31labs.dev/gosx/internal/exprsem"
	"m31labs.dev/gosx/internal/exprvalue"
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
// Semantics match the old AST interpreter exactly, including the eager
// evaluation of both operands of && and ||. route/exprlower_test.go holds the
// reference interpreter and a differential test that proves the match.

// fileExprFunc evaluates one lowered expression against a render environment.
type fileExprFunc func(env fileRenderEnv) any

// nilFileExpr answers the literal nil. Only the `nil` identifier uses it. An
// expression shape the evaluator cannot run no longer lowers to nil: it lowers
// to unsupportedFileExpr, which fails the render with a source position.
func nilFileExpr(fileRenderEnv) any { return nil }

// fileExprUnsupportedError reports an expression the file router cannot
// evaluate. The renderer wraps it in a *RenderError that carries the file,
// line and column of the hole.
type fileExprUnsupportedError struct {
	Reason string
}

func (e *fileExprUnsupportedError) Error() string {
	return "unsupported expression: " + e.Reason
}

// unsupportedFileExpr returns a closure that panics with a
// *fileExprUnsupportedError when it runs. writeNode adds the source position
// as the panic unwinds, and renderFileProgramHTML turns it into the returned
// error. It replaces the old silent nil answer.
func unsupportedFileExpr(reason string) fileExprFunc {
	return func(fileRenderEnv) any {
		panic(&fileExprUnsupportedError{Reason: reason})
	}
}

// fileUnsupportedBuiltins are Go builtins that file expressions do not
// evaluate. Calling one with no registered function of that name used to
// render empty.
var fileUnsupportedBuiltins = map[string]bool{
	"append": true, "cap": true, "clear": true, "copy": true, "delete": true,
	"make": true, "new": true,
}

// fileIslandMethods are the method names the island expression parser
// (ir/exprparse.go) lowers to bytecode. Go values do not have them, so a call
// that resolves to nothing is an island-only construct used on a file route.
var fileIslandMethods = map[string]bool{
	"toupper": true, "tolower": true, "trim": true, "tostring": true,
	"toint": true, "tofloat": true, "split": true, "join": true,
	"replace": true, "substring": true, "startswith": true, "endswith": true,
	"contains": true, "append": true, "slice": true, "map": true,
	"filter": true, "find": true,
}

// unresolvedCallReason names why a call whose target is not callable cannot
// be evaluated, or returns "" when the old nil answer is still the contract.
func unresolvedCallReason(fun ast.Expr) string {
	switch f := fun.(type) {
	case *ast.Ident:
		if fileUnsupportedBuiltins[f.Name] {
			return "the file router does not implement the " + f.Name + " builtin"
		}
	case *ast.SelectorExpr:
		if fileIslandMethods[strings.ToLower(f.Sel.Name)] {
			return "." + f.Sel.Name + "(...) is an island-only method; the file router cannot call it on this value"
		}
	}
	return ""
}

// lowerFileExpr compiles a parsed expression into a closure tree.
func lowerFileExpr(expr ast.Expr) fileExprFunc {
	switch node := expr.(type) {
	case *ast.BasicLit:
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
		return func(env fileRenderEnv) any {
			// Evaluate both sides. && and || do not short-circuit here, and
			// the old interpreter did not either.
			return applyFileBinaryOp(op, left(env), right(env))
		}

	case *ast.UnaryExpr:
		operand := lowerFileExpr(node.X)
		op := node.Op
		return func(env fileRenderEnv) any {
			return applyFileUnaryOp(op, operand(env))
		}

	case *ast.ParenExpr:
		return lowerFileExpr(node.X)

	case *ast.SelectorExpr:
		target := lowerFileExpr(node.X)
		name := node.Sel.Name
		return func(env fileRenderEnv) any {
			return selectValue(target(env), name)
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
			return indexValue(value, key)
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
		fn := lowerFileExpr(node.Fun)
		args := make([]fileExprFunc, len(node.Args))
		for i, arg := range node.Args {
			args[i] = lowerFileExpr(arg)
		}
		reason := unresolvedCallReason(node.Fun)
		call := func(target any, values []any) any {
			if reason != "" {
				if _, callable := callableValue(target); !callable {
					panic(&fileExprUnsupportedError{Reason: reason})
				}
			}
			return callValue(target, values)
		}
		if len(args) == 0 {
			return func(env fileRenderEnv) any {
				return call(fn(env), nil)
			}
		}
		return func(env fileRenderEnv) any {
			values := make([]any, len(args))
			for i, arg := range args {
				values[i] = arg(env)
			}
			return call(fn(env), values)
		}

	default:
		return unsupportedFileExpr(fileExprShapeName(expr) + " is not supported by the file router")
	}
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

// fileExprShapeName names an expression node kind for a diagnostic.
func fileExprShapeName(expr ast.Expr) string {
	switch expr.(type) {
	case *ast.CompositeLit:
		return "a composite literal"
	case *ast.FuncLit:
		return "a function literal"
	case *ast.SliceExpr:
		return "a slice expression"
	case *ast.StarExpr:
		return "a pointer dereference"
	case *ast.TypeAssertExpr:
		return "a type assertion"
	case *ast.IndexListExpr:
		return "a generic instantiation"
	}
	return fmt.Sprintf("%T", expr)
}
