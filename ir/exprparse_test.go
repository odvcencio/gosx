package ir

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/island/program"
)

func TestParseTypedRecordInitializer(t *testing.T) {
	exprs, id, err := ParseExpr(`scene.OpticsState{Ready:false, BearingLabel:"000° N", Position:scene.Vector3{X:12, Z:-3},}`, &ExprScope{})
	if err != nil {
		t.Fatal(err)
	}
	m := vm.NewVM(&program.Program{Exprs: exprs}, nil)
	got := m.Eval(id).Map()
	if got["BearingLabel"].Text() != "000° N" || got["Ready"].Truth() || got["Position"].Map()["X"].Number() != 12 || got["Position"].Map()["Z"].Number() != -3 {
		t.Fatalf("record initializer degraded: %#v", got)
	}
	for _, source := range []string{`scene.OpticsState{true}`, `scene.OpticsState{Ready:}`, `scene.OpticsState{Ready:false`} {
		if _, _, err := ParseExpr(source, &ExprScope{}); err == nil {
			t.Fatalf("accepted malformed record %q", source)
		}
	}
}

func TestParseIntLiteral(t *testing.T) {
	exprs, rootID, err := ParseExpr("42", &ExprScope{})
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpLitInt {
		t.Fatal("expected LitInt")
	}
	if exprs[rootID].Value != "42" {
		t.Fatalf("expected 42, got %s", exprs[rootID].Value)
	}
}

func TestParseNegativeIntLiteral(t *testing.T) {
	exprs, rootID, err := ParseExpr("-3", &ExprScope{})
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpLitInt {
		t.Fatal("expected LitInt")
	}
	if exprs[rootID].Value != "-3" {
		t.Fatalf("expected -3, got %s", exprs[rootID].Value)
	}
}

func TestParseFloatLiteral(t *testing.T) {
	exprs, rootID, err := ParseExpr("3.14", &ExprScope{})
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpLitFloat {
		t.Fatal("expected LitFloat")
	}
	if exprs[rootID].Value != "3.14" {
		t.Fatalf("expected 3.14, got %s", exprs[rootID].Value)
	}
}

func TestParseStringLiteral(t *testing.T) {
	exprs, rootID, err := ParseExpr(`"hello"`, &ExprScope{})
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpLitString {
		t.Fatal("expected LitString")
	}
	if exprs[rootID].Value != "hello" {
		t.Fatalf("expected hello, got %s", exprs[rootID].Value)
	}
}

func TestParseBoolLiteral(t *testing.T) {
	exprs, rootID, err := ParseExpr("true", &ExprScope{})
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpLitBool {
		t.Fatal("expected LitBool")
	}
}

func TestParseBoolFalse(t *testing.T) {
	exprs, rootID, err := ParseExpr("false", &ExprScope{})
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpLitBool {
		t.Fatal("expected LitBool")
	}
	if exprs[rootID].Value != "false" {
		t.Fatalf("expected false, got %s", exprs[rootID].Value)
	}
}

func TestParseSignalGet(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"count": true}}
	exprs, rootID, err := ParseExpr("count", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpSignalGet {
		t.Fatal("expected SignalGet")
	}
	if exprs[rootID].Value != "count" {
		t.Fatal("expected count")
	}
}

func TestParsePropGet(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"name": true}}
	exprs, rootID, err := ParseExpr("name", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpPropGet {
		t.Fatal("expected PropGet")
	}
}

func TestParseAddition(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"a": true, "b": true}}
	exprs, rootID, err := ParseExpr("a + b", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpAdd {
		t.Fatal("expected Add")
	}
	if len(exprs[rootID].Operands) != 2 {
		t.Fatal("expected 2 operands")
	}
}

func TestParseSubtraction(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"a": true, "b": true}}
	exprs, rootID, err := ParseExpr("a - b", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpSub {
		t.Fatal("expected Sub")
	}
}

func TestParseMultiplication(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"a": true, "b": true}}
	exprs, rootID, err := ParseExpr("a * b", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpMul {
		t.Fatal("expected Mul")
	}
}

func TestParseComparison(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"x": true}}
	exprs, rootID, err := ParseExpr("x > 5", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpGt {
		t.Fatal("expected Gt")
	}
}

func TestParseEquality(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"x": true}}
	exprs, rootID, err := ParseExpr("x == 5", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpEq {
		t.Fatal("expected Eq")
	}
}

func TestParseNotEqual(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"x": true}}
	exprs, rootID, err := ParseExpr("x != 0", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpNeq {
		t.Fatal("expected Neq")
	}
}

func TestParseLessEqual(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"x": true}}
	exprs, rootID, err := ParseExpr("x <= 10", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpLte {
		t.Fatal("expected Lte")
	}
}

func TestParseGreaterEqual(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"x": true}}
	exprs, rootID, err := ParseExpr("x >= 0", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpGte {
		t.Fatal("expected Gte")
	}
}

func TestParseLogicalAnd(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"a": true, "b": true}}
	exprs, rootID, err := ParseExpr("a && b", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpAnd {
		t.Fatal("expected And")
	}
}

func TestParseLogicalOr(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"a": true, "b": true}}
	exprs, rootID, err := ParseExpr("a || b", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpOr {
		t.Fatal("expected Or")
	}
}

func TestParseSignalSetMethod(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"count": true}}
	exprs, rootID, err := ParseExpr("count.Set(0)", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpSignalSet {
		t.Fatal("expected SignalSet")
	}
	if exprs[rootID].Value != "count" {
		t.Fatal("expected count")
	}
}

func TestParseSignalGetMethod(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"count": true}}
	exprs, rootID, err := ParseExpr("count.Get()", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpSignalGet {
		t.Fatal("expected SignalGet")
	}
}

func TestParseSharedSignalAliasMethods(t *testing.T) {
	scope := &ExprScope{
		Signals:       map[string]bool{"$count": true},
		SignalAliases: map[string]string{"count": "$count"},
	}
	getExprs, getRootID, err := ParseExpr("count.Get()", scope)
	if err != nil {
		t.Fatal(err)
	}
	if getExprs[getRootID].Op != program.OpSignalGet {
		t.Fatal("expected SignalGet")
	}
	if getExprs[getRootID].Value != "$count" {
		t.Fatalf("expected $count, got %q", getExprs[getRootID].Value)
	}

	setExprs, setRootID, err := ParseExpr("count.Set(1)", scope)
	if err != nil {
		t.Fatal(err)
	}
	if setExprs[setRootID].Op != program.OpSignalSet {
		t.Fatal("expected SignalSet")
	}
	if setExprs[setRootID].Value != "$count" {
		t.Fatalf("expected $count, got %q", setExprs[setRootID].Value)
	}
}

func TestParseSignalUpdateMethod(t *testing.T) {
	scope := &ExprScope{
		Signals:  map[string]bool{"count": true},
		Handlers: map[string]bool{"increment": true},
	}
	exprs, rootID, err := ParseExpr("count.Update(increment)", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpSignalUpdate {
		t.Fatal("expected SignalUpdate")
	}
	if exprs[rootID].Value != "count" {
		t.Fatal("expected count")
	}
}

func TestParseHandlerCall(t *testing.T) {
	scope := &ExprScope{Handlers: map[string]bool{"handleClick": true}}
	exprs, rootID, err := ParseExpr("handleClick()", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpIndirectCall {
		t.Fatal("expected IndirectCall")
	}
	if exprs[rootID].Value != "handleClick" {
		t.Fatal("expected handleClick")
	}
}

func TestParseNegation(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"x": true}}
	exprs, rootID, err := ParseExpr("!x", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpNot {
		t.Fatal("expected Not")
	}
}

func TestParseUnaryMinus(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"x": true}}
	exprs, rootID, err := ParseExpr("-x", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpNeg {
		t.Fatal("expected Neg")
	}
}

func TestParseUnknownIdentifierDefaultsToProp(t *testing.T) {
	// Unknown identifiers default to OpPropGet (permissive for incomplete scope)
	exprs, rootID, err := ParseExpr("unknown", &ExprScope{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if exprs[rootID].Op != program.OpPropGet {
		t.Fatalf("expected OpPropGet, got %d", exprs[rootID].Op)
	}
	if exprs[rootID].Value != "unknown" {
		t.Fatalf("expected 'unknown', got %s", exprs[rootID].Value)
	}
}

func TestParseTernary(t *testing.T) {
	scope := &ExprScope{Signals: map[string]bool{"count": true}}
	exprs, rootID, err := ParseExpr(`count > 0 ? "yes" : "no"`, scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpCond {
		t.Fatalf("expected OpCond, got %d", exprs[rootID].Op)
	}
	if len(exprs[rootID].Operands) != 3 {
		t.Fatalf("expected 3 operands, got %d", len(exprs[rootID].Operands))
	}
}

func TestParseFieldAccess(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"user": true}}
	exprs, rootID, err := ParseExpr("user.Name", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpIndex {
		t.Fatalf("expected OpIndex, got %d", exprs[rootID].Op)
	}
}

func TestParseLengthField(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	exprs, rootID, err := ParseExpr("items.length", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpLen {
		t.Fatalf("expected OpLen, got %d", exprs[rootID].Op)
	}
}

func TestParseLenBuiltin(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	exprs, rootID, err := ParseExpr("len(items)", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpLen {
		t.Fatalf("expected OpLen, got %d", exprs[rootID].Op)
	}
	if len(exprs[rootID].Operands) != 1 {
		t.Fatalf("expected 1 operand, got %d", len(exprs[rootID].Operands))
	}
}

func TestParseIndexAccess(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	exprs, rootID, err := ParseExpr("items[0]", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpIndex {
		t.Fatalf("expected OpIndex, got %d", exprs[rootID].Op)
	}
}

func TestParseStringMethodChain(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"title": true}}
	exprs, rootID, err := ParseExpr(`title.Trim().ToUpper()`, scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpToUpper {
		t.Fatalf("expected OpToUpper, got %d", exprs[rootID].Op)
	}
}

func TestParseCollectionMethod(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	exprs, rootID, err := ParseExpr("items.map(_item * 2)", scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpMap {
		t.Fatalf("expected OpMap, got %d", exprs[rootID].Op)
	}
}

func TestParseSplitMethodStoresLiteralSeparator(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"title": true}}
	exprs, rootID, err := ParseExpr(`title.Split(" / ")`, scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpSplit {
		t.Fatalf("expected OpSplit, got %d", exprs[rootID].Op)
	}
	if exprs[rootID].Value != " / " {
		t.Fatalf("expected literal separator to be stored in expr value, got %q", exprs[rootID].Value)
	}
	if len(exprs[rootID].Operands) != 1 {
		t.Fatalf("expected only receiver operand when separator is literal, got %d operands", len(exprs[rootID].Operands))
	}
}

func TestParseJoinMethodStoresLiteralSeparator(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	exprs, rootID, err := ParseExpr(`items.Join(",")`, scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpJoin {
		t.Fatalf("expected OpJoin, got %d", exprs[rootID].Op)
	}
	if exprs[rootID].Value != "," {
		t.Fatalf("expected literal separator to be stored in expr value, got %q", exprs[rootID].Value)
	}
}

func TestParsePredicateMethod(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"title": true}}
	exprs, rootID, err := ParseExpr(`title.StartsWith("Go")`, scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpStartsWith {
		t.Fatalf("expected OpStartsWith, got %d", exprs[rootID].Op)
	}
}

func TestParseReplaceMethod(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"title": true}}
	exprs, rootID, err := ParseExpr(`title.Replace("a", "b")`, scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpReplace {
		t.Fatalf("expected OpReplace, got %d", exprs[rootID].Op)
	}
	if len(exprs[rootID].Operands) != 3 {
		t.Fatalf("expected receiver plus two args, got %d operands", len(exprs[rootID].Operands))
	}
}

func TestParseHandlerCallWithArgs(t *testing.T) {
	scope := &ExprScope{Handlers: map[string]bool{"submit": true}}
	exprs, rootID, err := ParseExpr(`submit("ok", 2)`, scope)
	if err != nil {
		t.Fatal(err)
	}
	if exprs[rootID].Op != program.OpIndirectCall {
		t.Fatalf("expected OpIndirectCall, got %d", exprs[rootID].Op)
	}
	if len(exprs[rootID].Operands) != 2 {
		t.Fatalf("expected 2 call args, got %d", len(exprs[rootID].Operands))
	}
}

func TestParseGoroutineRejected(t *testing.T) {
	_, _, err := ParseExpr("go func(){}", &ExprScope{})
	if err == nil {
		t.Fatal("expected error for goroutine launch")
	}
}

func TestParseChannelReceiveRejected(t *testing.T) {
	_, _, err := ParseExpr("<-ch", &ExprScope{})
	if err == nil {
		t.Fatal("expected error for channel receive")
	}
}

func TestParseChannelCreationRejected(t *testing.T) {
	_, _, err := ParseExpr("make(chan int)", &ExprScope{})
	if err == nil {
		t.Fatal("expected error for channel creation")
	}
}

func TestParseEmptyString(t *testing.T) {
	_, _, err := ParseExpr("", &ExprScope{})
	if err == nil {
		t.Fatal("expected error for empty expression")
	}
}

// Phase 4: closure-based predicates for map/filter/find.
// The parser binds the single closure parameter to the existing _item
// magic prop, lowering to the same shape as the legacy
// "items.map(_item * 2)" form.

func TestParseFilterClosureWithReturn(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	exprs, rootID, err := ParseExpr(`items.filter(func(i){ return i.active })`, scope)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if exprs[rootID].Op != program.OpFilter {
		t.Fatalf("expected OpFilter, got %d", exprs[rootID].Op)
	}
	if len(exprs[rootID].Operands) != 2 {
		t.Fatalf("expected receiver + body operand, got %d", len(exprs[rootID].Operands))
	}
	// Body should be an OpIndex (i.active) where the receiver resolves to _item.
	bodyID := exprs[rootID].Operands[1]
	body := exprs[bodyID]
	if body.Op != program.OpIndex {
		t.Fatalf("expected body OpIndex for i.active, got %d", body.Op)
	}
	// The receiver of i.active should be a PropGet on _item.
	recv := exprs[body.Operands[0]]
	if recv.Op != program.OpPropGet || recv.Value != "_item" {
		t.Fatalf("expected closure param to bind to _item PropGet, got Op=%d Value=%q", recv.Op, recv.Value)
	}
}

func TestParseFilterClosureExpressionBody(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	exprs, rootID, err := ParseExpr(`items.filter(func(i){ i.active })`, scope)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if exprs[rootID].Op != program.OpFilter {
		t.Fatalf("expected OpFilter, got %d", exprs[rootID].Op)
	}
	bodyID := exprs[rootID].Operands[1]
	body := exprs[bodyID]
	if body.Op != program.OpIndex {
		t.Fatalf("expected body OpIndex for i.active, got %d", body.Op)
	}
}

func TestParseMapClosure(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	exprs, rootID, err := ParseExpr(`items.map(func(i){ return i.name })`, scope)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if exprs[rootID].Op != program.OpMap {
		t.Fatalf("expected OpMap, got %d", exprs[rootID].Op)
	}
}

func TestParseFindClosure(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	exprs, rootID, err := ParseExpr(`items.find(func(i){ return i.id == 3 })`, scope)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if exprs[rootID].Op != program.OpFind {
		t.Fatalf("expected OpFind, got %d", exprs[rootID].Op)
	}
}

func TestParseChainedMethodCall(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	exprs, rootID, err := ParseExpr(`items.filter(func(i){ return i.active }).map(func(i){ return i.name })`, scope)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if exprs[rootID].Op != program.OpMap {
		t.Fatalf("expected outer OpMap, got %d", exprs[rootID].Op)
	}
	inner := exprs[exprs[rootID].Operands[0]]
	if inner.Op != program.OpFilter {
		t.Fatalf("expected inner OpFilter, got %d", inner.Op)
	}
}

func TestParseClosureMustBeSingleParam(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	_, _, err := ParseExpr(`items.filter(func(i, j){ return i })`, scope)
	if err == nil {
		t.Fatal("expected error for multi-param closure")
	}
}

func TestParseClosureRejectsZeroParams(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	_, _, err := ParseExpr(`items.filter(func(){ return true })`, scope)
	if err == nil {
		t.Fatal("expected error for zero-param closure")
	}
}

func TestParseClosureRejectsMultiStatementBody(t *testing.T) {
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	_, _, err := ParseExpr(`items.filter(func(i){ x := 1; return x })`, scope)
	if err == nil {
		t.Fatal("expected error for multi-statement closure body")
	}
}

func TestParseClosureOnlyAllowedInMapFilterFindArgs(t *testing.T) {
	// A bare closure outside a map/filter/find argument should fail.
	_, _, err := ParseExpr(`func(i){ return i }`, &ExprScope{})
	if err == nil {
		t.Fatal("expected error for top-level closure")
	}
}

func TestParseChainDepthCap(t *testing.T) {
	// Four levels of method chaining are allowed.
	scope := &ExprScope{Props: map[string]bool{"items": true}}
	if _, _, err := ParseExpr(`items.filter(func(i){ return i.a }).filter(func(i){ return i.b }).filter(func(i){ return i.c }).filter(func(i){ return i.d })`, scope); err != nil {
		t.Fatalf("expected 4-level chain to parse, got %v", err)
	}
	// Five levels should be rejected with a helpful error.
	_, _, err := ParseExpr(`items.filter(func(i){ return i.a }).filter(func(i){ return i.b }).filter(func(i){ return i.c }).filter(func(i){ return i.d }).filter(func(i){ return i.e })`, scope)
	if err == nil {
		t.Fatal("expected error for 5-level method chain")
	}
}

func TestParseExprProgramLimitBoundary(t *testing.T) {
	sum := func(n int) string {
		return strings.Repeat("1 + ", n-1) + "1"
	}
	exprs, rootID, err := ParseExpr(sum(32768), &ExprScope{})
	if err != nil {
		t.Fatalf("32768 literals (65,535 exprs) rejected: %v", err)
	}
	if len(exprs) != 65535 || int(rootID) >= len(exprs) {
		t.Fatalf("last admissible sum: %d exprs, root %d", len(exprs), rootID)
	}
	if _, _, err := ParseExpr(sum(32769), &ExprScope{}); err == nil || !strings.Contains(err.Error(), "65,535") {
		t.Fatalf("32769 literals error = %v, want 65,535 limit", err)
	}
	prog := &Program{
		Nodes:      []Node{{Kind: NodeExpr, Text: sum(32769)}},
		Components: []Component{{Name: "Root", Syntax: ComponentSyntaxStrict, Root: 0, IsIsland: true}},
	}
	if _, err := LowerIsland(prog, 0); err == nil || !strings.Contains(err.Error(), "65,535") {
		t.Fatalf("island render lowering oversized error = %v, want 65,535 limit", err)
	}
}

func TestParseExprQuotedChannelTextIsNotAnOperation(t *testing.T) {
	exprs, rootID, err := ParseExpr(`"<-"`, &ExprScope{})
	if err != nil {
		t.Fatalf("quoted channel text rejected: %v", err)
	}
	if got := vm.NewVM(&program.Program{Exprs: exprs}, nil).Eval(rootID); got.Text() != "<-" {
		t.Fatalf("quoted value = %q, want <-", got.Text())
	}
	if _, _, err := ParseExpr(`<-ch`, &ExprScope{}); err == nil || !strings.Contains(err.Error(), "channel operations are not allowed") {
		t.Fatalf("actual receive error = %v, want channel diagnostic", err)
	}
}
