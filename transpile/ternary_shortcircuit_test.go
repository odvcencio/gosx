package transpile

import (
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"strings"
	"testing"
)

func TestTranspileTernaryAndShortCircuitJSX(t *testing.T) {
	source := `package demo

type User struct {
	Name   string
	Active bool
}

type BadgeProps struct {
	Label string
}

func Badge(label string) Node {
	return <span class="badge">{label}</span>
}

func Page(u *User, show bool, dark bool) Node {
	return <section class={dark ? "theme-dark" : "theme-light"} aria-current={show ? "page" : nil} data-label={show ? "online" : "offline"}>
		{Badge(show ? "online" : "offline")}
		{show ? <strong class="yes">ON</strong> : <em class="no">OFF</em>}
		{u != nil ? <span>{u.Name}</span> : nil}
		{u != nil && u.Active && <div class="active">{u.Name}</div>}
		<span>{dark ? "D" : "L"}</span>
	</section>
}
`
	out, err := Transpile([]byte(source), Options{SourceFile: "page.gsx"})
	if err != nil {
		t.Fatalf("Transpile failed: %v", err)
	}
	if _, err := parser.ParseFile(token.NewFileSet(), "page.go", out, parser.AllErrors); err != nil {
		t.Fatalf("transpiled Go has parse error: %v\n%s", err, out)
	}
	if strings.Contains(out, "?") {
		t.Fatalf("raw ternary operator leaked into transpiled Go:\n%s", out)
	}
	for _, want := range []string{
		`func() string { if show { return "online" }; return "offline" }()`,
		`func() any { if show { return "page" }; return nil }()`,
		`func() gosx.Node { if show { return gosx.El("strong"`,
		`func() gosx.Node { if gosx.ExprLogical("&&", u != nil, func() bool { return u.Active }) { return gosx.El("div"`,
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing expected Go lowering %q in:\n%s", want, out)
		}
	}
}

type stubGosxImporter struct {
	gosxPkg *types.Package
	base    types.Importer
}

func (s *stubGosxImporter) Import(path string) (*types.Package, error) {
	if path == "m31labs.dev/gosx" {
		return s.gosxPkg, nil
	}
	return s.base.Import(path)
}

func makeStubGosxPackage() *types.Package {
	pkg := types.NewPackage("m31labs.dev/gosx", "gosx")
	nodeNamed := types.NewNamed(types.NewTypeName(token.NoPos, pkg, "Node", nil), types.NewStruct(nil, nil), nil)
	scope := pkg.Scope()
	scope.Insert(nodeNamed.Obj())

	strType := types.Typ[types.String]
	anyType := types.Universe.Lookup("any").Type()
	varNode := types.NewTuple(types.NewVar(token.NoPos, pkg, "children", types.NewSlice(nodeNamed)))
	retNode := types.NewTuple(types.NewVar(token.NoPos, pkg, "", nodeNamed))

	scope.Insert(types.NewFunc(token.NoPos, pkg, "El", types.NewSignatureType(nil, nil, nil,
		types.NewTuple(types.NewVar(token.NoPos, pkg, "tag", strType), types.NewVar(token.NoPos, pkg, "args", types.NewSlice(anyType))),
		retNode, true)))
	scope.Insert(types.NewFunc(token.NoPos, pkg, "Attr", types.NewSignatureType(nil, nil, nil,
		types.NewTuple(types.NewVar(token.NoPos, pkg, "k", strType), types.NewVar(token.NoPos, pkg, "v", anyType)),
		types.NewTuple(types.NewVar(token.NoPos, pkg, "", anyType)), false)))
	scope.Insert(types.NewFunc(token.NoPos, pkg, "Attrs", types.NewSignatureType(nil, nil, nil,
		types.NewTuple(types.NewVar(token.NoPos, pkg, "a", types.NewSlice(anyType))),
		types.NewTuple(types.NewVar(token.NoPos, pkg, "", anyType)), true)))
	scope.Insert(types.NewFunc(token.NoPos, pkg, "Text", types.NewSignatureType(nil, nil, nil,
		types.NewTuple(types.NewVar(token.NoPos, pkg, "s", strType)), retNode, false)))
	scope.Insert(types.NewFunc(token.NoPos, pkg, "Expr", types.NewSignatureType(nil, nil, nil,
		types.NewTuple(types.NewVar(token.NoPos, pkg, "v", anyType)), retNode, false)))
	scope.Insert(types.NewFunc(token.NoPos, pkg, "Fragment", types.NewSignatureType(nil, nil, nil, varNode, retNode, true)))
	// This fixture indexes []string with an integer constant. Real generic
	// helper instantiation is also exercised by the evalparity Go builds.
	scope.Insert(types.NewFunc(token.NoPos, pkg, "ExprIndex", types.NewSignatureType(nil, nil, nil,
		types.NewTuple(types.NewVar(token.NoPos, pkg, "values", types.NewSlice(strType)), types.NewVar(token.NoPos, pkg, "index", types.Typ[types.Int])),
		types.NewTuple(types.NewVar(token.NoPos, pkg, "", strType)), false)))
	pkg.MarkComplete()
	return pkg
}

func TestTranspileTernarySelectorIndexCallGoTypesCompiles(t *testing.T) {
	source := `package demo

import (
	"fmt"
	"m31labs.dev/gosx"
)

type ThemeProps struct {
	Primary   string
	Secondary string
	Total     int64
}

func formatLabel(prefix string, n int64) string {
	return fmt.Sprintf("%s:%d", prefix, n)
}

func Badge(text string, count int64) gosx.Node {
	return <span data-text={text}>{count}</span>
}

func Card(props ThemeProps, flag bool) gosx.Node {
	items := []string{"first", "second"}
	return <div class={flag ? props.Primary : props.Secondary}>
		{Badge(flag ? items[0] : items[1], flag ? props.Total : 0)}
		{Badge(flag ? formatLabel(props.Primary, props.Total) : "fallback", flag ? 10 : props.Total)}
	</div>
}
`
	out, err := Transpile([]byte(source), Options{SourceFile: "card.gsx"})
	if err != nil {
		t.Fatalf("Transpile failed: %v", err)
	}
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "card.go", out, parser.AllErrors)
	if err != nil {
		t.Fatalf("ParseFile failed: %v\n%s", err, out)
	}
	for _, want := range []string{
		`func() string { if flag { return props.Primary }; return props.Secondary }()`,
		`func() string { if flag { return gosx.ExprIndex(items, 0) }; return gosx.ExprIndex(items, 1) }()`,
		`func() int64 { if flag { return props.Total }; return 0 }()`,
		`func() string { if flag { return formatLabel(props.Primary, props.Total) }; return "fallback" }()`,
		`func() int64 { if flag { return 10 }; return props.Total }()`,
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("expected inferred Go ternary %q in:\n%s", want, out)
		}
	}
	conf := types.Config{
		Importer: &stubGosxImporter{gosxPkg: makeStubGosxPackage(), base: importer.Default()},
	}
	if _, err := conf.Check("demo", fset, []*ast.File{file}, nil); err != nil {
		t.Fatalf("go/types check failed on transpiled ternary output: %v\n%s", err, out)
	}
}
