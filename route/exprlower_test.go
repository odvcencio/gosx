package route

import (
	"go/ast"
	"go/parser"
	"go/token"
	"reflect"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/ir"
)

// referenceEvalFileNode is the AST-walking interpreter that route used before
// ahead-of-time lowering landed. It stays as the test oracle: the differential
// test below proves that lowerFileExpr answers the same value for every
// supported expression shape.
func referenceEvalFileNode(expr ast.Expr, env fileRenderEnv) any {
	switch node := expr.(type) {
	case *ast.BasicLit:
		return evalBasicLit(node)
	case *ast.Ident:
		return evalIdent(node.Name, env)
	case *ast.BinaryExpr:
		left := referenceEvalFileNode(node.X, env)
		if node.Op == token.LAND && !fileLogicalTruth(left) {
			return false
		}
		if node.Op == token.LOR && fileLogicalTruth(left) {
			return true
		}
		return applyFileBinaryOp(node.Op, left, referenceEvalFileNode(node.Y, env))
	case *ast.UnaryExpr:
		return applyFileUnaryOp(node.Op, referenceEvalFileNode(node.X, env))
	case *ast.ParenExpr:
		return referenceEvalFileNode(node.X, env)
	case *ast.SelectorExpr:
		return selectValue(referenceEvalFileNode(node.X, env), node.Sel.Name)
	case *ast.IndexExpr:
		return indexValue(referenceEvalFileNode(node.X, env), referenceEvalFileNode(node.Index, env))
	case *ast.CallExpr:
		values := make([]any, 0, len(node.Args))
		for _, arg := range node.Args {
			values = append(values, referenceEvalFileNode(arg, env))
		}
		return callValue(referenceEvalFileNode(node.Fun, env), values)
	default:
		return nil
	}
}

// exprLowerNestedStruct backs the nested-selector differential case below: a
// real Go struct value (not a map), so chained selector_expression
// evaluation exercises the same reflection-based selectStructValue path a
// nested props read (props.Player.Name) does at the strict-component
// renderer boundary.
type exprLowerNestedStruct struct {
	Value string
}

func exprLowerTestEnv() fileRenderEnv {
	return fileRenderEnv{
		values: map[string]any{
			"data": map[string]any{
				"count":  3,
				"name":   "gosx",
				"ratio":  1.5,
				"on":     true,
				"off":    false,
				"items":  []string{"alpha", "beta", "gamma"},
				"lookup": map[string]int{"a": 1, "b": 2},
				"blank":  "",
				"none":   nil,
				"nested": exprLowerNestedStruct{Value: "leaf"},
			},
			"total": 10,
			"label": "Hello",
		},
		funcs: map[string]any{
			"len":   fileEvalLen,
			"upper": strings.ToUpper,
			"add":   func(a, b int) int { return a + b },
			"boom":  func() (string, error) { return "", errNotUsed },
		},
	}
}

var errNotUsed = errTestSentinel("boom")

func TestLowerFileExprAppendKeepsInputAndResolvesCustomFunctions(t *testing.T) {
	type member struct{ name string }
	type members []*member
	first, second := &member{"one"}, &member{"two"}
	backing := members{first, second}
	env := fileRenderEnv{
		values: map[string]any{"items": backing[:1], "next": first},
	}
	eval := lowerFileExprSource("append(items, next)")
	if got, ok := eval(env).(members); !ok || len(got) != 2 || got[0] != first || got[1] != first {
		t.Fatalf("append returned %#v", got)
	}
	if backing[1] != second {
		t.Fatal("append modified the source backing array")
	}
	env.funcs = map[string]any{"append": func(members, *member) string { return "custom" }}
	if got := eval(env); got != "custom" {
		t.Fatalf("registered append returned %#v", got)
	}
}

type errTestSentinel string

func (e errTestSentinel) Error() string { return string(e) }

var exprLowerCases = []string{
	`data.count`,
	`data.name`,
	`data.ratio`,
	`data.missing`,
	`data.none`,
	`total`,
	`label`,
	`unbound`,
	`true`,
	`false`,
	`nil`,
	`42`,
	`3.25`,
	`"literal"`,
	`'x'`,
	`"a" + "b"`,
	`label + " world"`,
	`data.count + 1`,
	`data.count - 5`,
	`data.count * 2`,
	`data.count / 2`,
	`data.count / 0`,
	`data.count % 2`,
	`data.count % 0`,
	`data.count > 2`,
	`data.count >= 3`,
	`data.count < 2`,
	`data.count <= 3`,
	`data.count == 3`,
	`data.count != 3`,
	`data.blank == ""`,
	`data.none == ""`,
	`data.on && data.off`,
	`data.on || data.off`,
	`!data.on`,
	`-data.count`,
	`+data.count`,
	`(data.count + 1) * 2`,
	`data.items[0]`,
	`data.items[9]`,
	`data.lookup["a"]`,
	`data.lookup["zz"]`,
	`len(data.items)`,
	`len(data.name)`,
	`upper(data.name)`,
	`add(1, 2)`,
	`add(1)`,
	`boom()`,
	`data.items`,
	`data.lookup`,
	`^data.count`,
	`func() {}`,
	// v0.42 strict-surface shapes: concatenation and cond's `== false` idiom.
	// These are not new evaluator shapes — applyFileBinaryOp already handled
	// ADD's string branch and EQL's reflect.DeepEqual comparison — but the
	// strict extensions are what makes GoSX-authored source actually reach
	// them, so the differential oracle gets explicit coverage here.
	`"tone-" + data.name`,
	`data.name + "-suffix"`,
	`"a" + data.name + "b"`,
	`data.on == false`,
	`data.off == false`,
	// Nested prop reads (props.A.B[.C]): selectValue's struct branch is
	// pre-existing and untouched by this change, but nothing exercised a
	// chained selector through a real struct value here before — the
	// nested-selector strict-surface extension is what makes GoSX-authored
	// source actually reach it via props.Player.Name-shaped expressions, so
	// the differential oracle gets explicit coverage.
	`data.nested.Value`,
	`"leaf-" + data.nested.Value`,
}

func TestLoweredNestedSliceLiteralWithElidedInnerType(t *testing.T) {
	env := fileRenderEnv{}
	for _, src := range []string{`[][]int{{1, 2}}`, `[][]int{[]int{1, 2}}`} {
		got := evalFileExpr(src, env)
		want := [][]int{{1, 2}}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %#v (%T), want %#v", src, got, got, want)
		}
	}
	if got := evalFileExpr(`len([][]int{{1, 2}}[0])`, env); got != 2 {
		t.Errorf("len of elided inner = %#v, want 2", got)
	}
}

func TestLoweredRuneLiteralsInTypedSliceAndAppend(t *testing.T) {
	env := fileRenderEnv{values: map[string]any{"runes": []rune{'B'}}}
	got := evalFileExpr(`[]rune{'A', '7'}`, env)
	if want := []rune{'A', '7'}; !reflect.DeepEqual(got, want) {
		t.Fatalf("[]rune literal = %#v (%T), want %#v (%v)", got, got, want, []int32(got.([]rune)))
	}
	typed := got.([]rune)
	if typed[0] != 65 || typed[1] != 55 {
		t.Fatalf("rune elements = %d, %d, want 65, 55", typed[0], typed[1])
	}
	appended := evalFileExpr(`append(runes, 'A', '7')`, env)
	if want := []rune{'B', 'A', '7'}; !reflect.DeepEqual(appended, want) {
		t.Fatalf("append(runes, ...) = %#v, want %#v", appended, want)
	}
	if got := evalFileExpr(`[]rune{'A'}[0]`, env); got != rune('A') {
		t.Fatalf("indexed rune = %#v, want %d", got, rune('A'))
	}
}

func TestLoweredExprMatchesReferenceInterpreter(t *testing.T) {
	env := exprLowerTestEnv()
	for _, src := range exprLowerCases {
		parsed, err := parser.ParseExpr(src)
		if err != nil {
			t.Fatalf("parse %q: %v", src, err)
		}
		want := referenceEvalFileNode(parsed, env)
		got := lowerFileExpr(parsed)(env)
		if !reflect.DeepEqual(want, got) {
			t.Errorf("expr %q: lowered = %#v (%T), reference = %#v (%T)", src, got, got, want, want)
		}
		// evalFileExpr goes through the cache. It must agree too.
		if cached := evalFileExpr(src, env); !reflect.DeepEqual(want, cached) {
			t.Errorf("expr %q: cached = %#v, reference = %#v", src, cached, want)
		}
	}
}

type logicalStringer func() string

func (s logicalStringer) String() string { return s() }

func TestLoweredLogicalOperatorsShortCircuitNestedCalls(t *testing.T) {
	for _, tc := range []struct {
		source string
		want   bool
		calls  []string
	}{
		{`false && (mark("inner", true) || fail())`, false, nil},
		{`true && (mark("first", false) || mark("second", true))`, true, []string{"first", "second"}},
		{`true || (mark("inner", false) && fail())`, true, nil},
		{`false || (mark("first", true) && mark("second",false))`, false, []string{"first", "second"}},
		{`empty && fail()`, false, []string{"string"}},
	} {
		t.Run(tc.source, func(t *testing.T) {
			var calls []string
			env := fileRenderEnv{values: map[string]any{"empty": logicalStringer(func() string { calls = append(calls, "string"); return "" })}, funcs: map[string]any{
				"mark": func(name string, v bool) bool { calls = append(calls, name); return v },
				"fail": func() bool { t.Fatal("evaluated skipped call"); return false },
			}}
			got := lowerFileExprSource(tc.source)(env)
			if got != tc.want || !slices.Equal(calls, tc.calls) {
				t.Fatalf("got %v with calls %v, want %v with %v", got, calls, tc.want, tc.calls)
			}
		})
	}
}

func TestLoweredExprShadowsBindingsPerScope(t *testing.T) {
	env := fileRenderEnv{values: map[string]any{"item": "base"}}
	inner := env.withValue("item", "loop").withValue("i", 7)

	if got := evalFileExpr("item", env); got != "base" {
		t.Fatalf("outer item = %#v, want base", got)
	}
	if got := evalFileExpr("item", inner); got != "loop" {
		t.Fatalf("inner item = %#v, want loop", got)
	}
	if got := evalFileExpr("i", inner); got != 7 {
		t.Fatalf("inner i = %#v, want 7", got)
	}
	// The parent env must not see the child binding.
	if got := evalFileExpr("i", env); got != nil {
		t.Fatalf("outer i = %#v, want nil", got)
	}
}

// A source that cannot be parsed is cached like any other. It renders nothing
// on a bare environment; a page render reports it (internal/pageexpr).
func TestCompiledFileExprCachesParseFailure(t *testing.T) {
	resetFileExprCache()
	const bad = "data.((("
	for range 2 {
		lowered := compiledFileExpr(bad)
		if lowered == nil {
			t.Fatal("expected a reporting expression for malformed source")
		}
		if got := lowered(fileRenderEnv{}); got != nil {
			t.Fatalf("malformed expression = %#v, want nil", got)
		}
		if fileExprCacheLen() != 1 {
			t.Fatalf("expected one cache entry, cache len = %d", fileExprCacheLen())
		}
	}
}

func TestCompiledFileExprStopsAtSizeCap(t *testing.T) {
	resetFileExprCache()
	t.Cleanup(resetFileExprCache)

	for i := 0; i < fileExprCacheMaxEntries+64; i++ {
		src := "unique_" + itoaTest(i)
		if compiledFileExpr(src) == nil {
			t.Fatalf("expected %q to lower", src)
		}
	}
	if got := fileExprCacheLen(); got > fileExprCacheMaxEntries {
		t.Fatalf("cache exceeded the cap: len = %d, cap = %d", got, fileExprCacheMaxEntries)
	}
	// Overflow keys still evaluate. They just lower on every call.
	if got := evalFileExpr("unique_1 == nil", fileRenderEnv{}); got != true {
		t.Fatalf("overflow expression = %#v, want true", got)
	}
}

func itoaTest(i int) string {
	if i == 0 {
		return "0"
	}
	var digits [24]byte
	pos := len(digits)
	for i > 0 {
		pos--
		digits[pos] = byte('0' + i%10)
		i /= 10
	}
	return string(digits[pos:])
}

func TestPrewarmFileProgramExprsFillsCache(t *testing.T) {
	source := []byte(`package bench

func Page() Node {
	return <div class={data.cls} {...data.rest}>{data.title}</div>
}
`)
	prog, err := gosx.Compile(source)
	if err != nil {
		t.Fatal(err)
	}

	resetFileExprCache()
	t.Cleanup(resetFileExprCache)

	prewarmFileProgramExprs(prog)

	want := map[string]bool{}
	for i := range prog.Nodes {
		node := &prog.Nodes[i]
		if node.Kind == ir.NodeExpr {
			want[strings.TrimSpace(node.Text)] = true
		}
		for _, attr := range node.Attrs {
			switch attr.Kind {
			case ir.AttrExpr, ir.AttrSpread:
				want[strings.TrimSpace(attr.Expr)] = true
			}
		}
	}
	if len(want) == 0 {
		t.Fatal("fixture has no expression holes")
	}

	fileExprCacheMu.RLock()
	defer fileExprCacheMu.RUnlock()
	for src := range want {
		if _, ok := fileExprCache[src]; !ok {
			t.Errorf("prewarm missed %q", src)
		}
	}
}
