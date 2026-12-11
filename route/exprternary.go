package route

import "m31labs.dev/gosx/internal/gsxexpr"

// GSX-only plain-value ternary support for `{expr}` holes.
//
// WHY: `cond ? cons : alt` is not valid Go syntax — go/parser.ParseExpr
// rejects the "?" token unconditionally, the same way real Go does. The
// JSX-branched form (`cond ? <a> : <b>`) never reaches this file at all:
// ir/lower.go's lowerConditionalExprContainer recognizes it at compile
// time, while the tree still carries structure, and rewrites it into <If>
// subtrees before either branch's text ever becomes a NodeExpr hole. A
// PLAIN-value ternary (both branches ordinary expressions, e.g.
// `props.Flag ? "yes" : "no"`) has no JSX to rewrite around, so
// lowerConditionalExprContainer explicitly leaves it as literal hole text
// (see its "plain value ternary — the DSL handles it as a hole" comment)
// for compiledFileExpr to evaluate directly — and until this file existed,
// nothing did: go/parser's rejection made compiledFileExpr cache a nil
// entry, so the hole silently rendered empty instead of "yes"
// (docs/expression-support-matrix.md's ternary_plain_value case).
//
// The island DSL's own parser (ir/exprparse.go) and transpile-through-
// real-Go both already had no such gap — transpile via <If>, the DSL via
// its own '?' handling — so this closes route as the last holdout.

// lowerTernaryExprSource lowers a plain-value ternary hole that go/parser
// has already rejected. ok is false when src has no top-level ternary at
// all (an ordinary malformed hole — compiledFileExpr's existing "render
// empty" fallback still applies) or when any of the three parts fails to
// lower on its own.
//
// Each part lowers through compiledFileExpr, not a direct parser call, so
// it shares the ordinary cache and — since GSX ternaries are
// right-associative (`a ? b : c ? d : e` means `a ? b : (c ? d : e)`,
// matching gsxexpr.SplitTernary's matching rule) — a chained ternary in
// the alternative position lowers correctly through the same recursion,
// no special-casing needed.
func lowerTernaryExprSource(src string) (fileExprFunc, bool) {
	condSrc, consSrc, altSrc, ok := gsxexpr.SplitTernary(src)
	if !ok {
		return nil, false
	}
	cond := compiledFileExpr(condSrc)
	cons := compiledFileExpr(consSrc)
	alt := compiledFileExpr(altSrc)
	if cond == nil || cons == nil || alt == nil {
		return nil, false
	}
	return func(env fileRenderEnv) any {
		if truthy(cond(env)) {
			return cons(env)
		}
		return alt(env)
	}, true
}
