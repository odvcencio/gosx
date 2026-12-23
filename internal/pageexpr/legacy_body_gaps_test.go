package pageexpr_test

import (
	"go/parser"
	"go/token"
	"testing"

	"m31labs.dev/gosx/internal/pageexpr"
	"m31labs.dev/gosx/ir"
)

// Only a name that an expression can write is listed, or "." for a dot import.
func TestGoNamesListsOnlyNamesAnExpressionCanWrite(t *testing.T) {
	for _, imp := range []ir.Import{
		{Path: "example.test/data.json"}, {Path: "example.test/user-cart"}, {Path: "example.test/cart", Alias: "."},
	} {
		names := pageexpr.GoNames(&ir.Program{Imports: []ir.Import{imp}})
		for name := range names {
			if name != "." && !token.IsIdentifier(name) {
				t.Errorf("%s: listed %q", imp.Path, name)
			}
		}
		if _, listed := names["."]; listed != (imp.Alias == ".") {
			t.Errorf("%s: names = %v", imp.Path, names)
		}
	}
}

// Root is the name a chain starts from and the member it reads first. The
// constants nil, true and false are no names.
func TestRootNamesTheStartOfAChain(t *testing.T) {
	for source, want := range map[string][2]string{
		"a":        {"a", ""},
		"a.b":      {"a", "b"},
		"a.b.c.d":  {"a", "b"},
		"(a).b.c":  {"a", "b"},
		"a.b[0].c": {"a", "b"},
		"a.b().c":  {"a", "b"},
		"nil":      {"", ""},
		"true":     {"", ""},
		"false":    {"", ""},
		"true.b":   {"", "b"},
		"1":        {"", ""},
	} {
		expr, err := parser.ParseExpr(source)
		if err != nil {
			t.Fatal(err)
		}
		if name, member := pageexpr.Root(expr); name != want[0] || member != want[1] {
			t.Errorf("Root(%s) = %q, %q, want %q, %q", source, name, member, want[0], want[1])
		}
	}
}

// Every expression that a page cannot evaluate is given a reason.
func TestUnsupportedNamesOtherFormsAndBadPredicates(t *testing.T) {
	const other = "this expression is not supported in a page; compute the value in Load and read it from data"
	for source, want := range map[string]string{
		"[]int":                            other,
		"data.rows.filter(func(x int) {})": pageexpr.BadPredicate,
		"data.rows.filter(func(x int) bool { x++; return true })": pageexpr.BadPredicate,
		"data.rows.filter(func(x, y int) bool { return true })":   pageexpr.BadPredicate,
	} {
		expr, err := parser.ParseExpr(source)
		if err != nil {
			t.Fatal(err)
		}
		if found := pageexpr.Check(source); len(found) == 0 || found[0].Message != want {
			t.Errorf("Check(%s) = %+v, want %q", source, found, want)
		}
		if got := pageexpr.Unsupported(expr); got != want {
			t.Errorf("%s: %q, want %q", source, got, want)
		}
	}
}
