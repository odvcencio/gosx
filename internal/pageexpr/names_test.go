package pageexpr_test

import (
	"go/parser"
	"maps"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/pageexpr"
	"m31labs.dev/gosx/ir"
)

func TestGoNamesListsDeclarationsAndImports(t *testing.T) {
	prog, err := gosx.Compile([]byte(`package page

import (
	"example.test/tools/v3"
	"strings"

	other "example.test/pkg"
)

const locked = true

var _, open = 1, 2

func helper(name string) string { return name }

func Page() gosx.Node {
	return <main>{data.name}</main>
}
`))
	if err != nil {
		t.Fatal(err)
	}
	got := pageexpr.GoNames(prog)
	want := map[string]pageexpr.NameKind{
		"Page": pageexpr.Declared, "helper": pageexpr.Declared, "locked": pageexpr.Declared, "open": pageexpr.Declared,
		"other": pageexpr.Import, "strings": pageexpr.Import, "tools": pageexpr.Import,
	}
	if !maps.Equal(got, want) {
		t.Errorf("names = %v, want %v", got, want)
	}
}

// The package's own name is not known, only its path.
func TestGoNamesCoverUsualPackageNames(t *testing.T) {
	for path, want := range map[string]string{
		"example.test/auth":       "auth",
		"example.test/auth/v2":    "auth",
		"gopkg.in/auth.v3":        "auth",
		"example.test/go-auth":    "auth",
		"example.test/auth-go":    "auth",
		"example.test/go-auth/v2": "auth",
		"example.test/x-auth":     "xauth?",
		"example.test/a-auth":     "a_auth?",
	} {
		name, guessed := strings.CutSuffix(want, "?")
		kind := pageexpr.Import
		if guessed {
			kind = pageexpr.GuessedImport
		}
		names := pageexpr.GoNames(&ir.Program{Imports: []ir.Import{{Path: path}}})
		if names[name] != kind {
			t.Errorf("%s: %q has kind %d, want %d", path, name, names[name], kind)
		}
	}
	dot := &ir.Program{Imports: []ir.Import{{Path: "example.test/auth", Alias: "."}}}
	if pageexpr.GoNames(dot)["."] != pageexpr.Import {
		t.Error("a dot import is not marked")
	}
	both := &ir.Program{GoDecls: []string{"auth"}, Imports: []ir.Import{{Path: "example.test/go-auth"}}}
	if pageexpr.GoNames(both)["auth"] != pageexpr.Declared {
		t.Error("a guess hides a declaration")
	}
}

func TestUnsupportedNamesTheReason(t *testing.T) {
	for source, want := range map[string]string{
		"x[1:2]":           "x[a:b] is not supported in a page; use x.Slice(a, b)",
		"x & y":            "the & operator is not supported in a page; compute the value in Load and read it from data",
		"f(x...)":          "a call with ... is not supported in a page; compute the value in Load and read it from data",
		"map[string]int{}": "a map literal is not supported in a page; compute the value in Load and read it from data",
		"1i":               "this expression is not supported in a page; compute the value in Load and read it from data",
	} {
		expr, err := parser.ParseExpr(source)
		if err != nil {
			t.Fatal(err)
		}
		if got := pageexpr.Unsupported(expr); got != want {
			t.Errorf("%s: %q, want %q", source, got, want)
		}
	}
}
