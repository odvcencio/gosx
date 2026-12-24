//go:build !tinygo

// Package gsxcompile compiles .gsx source to the component IR: it parses,
// lowers and validates one file. gosx.Compile and its relatives are the public
// names. Engine surfaces use it too, without the root package.
package gsxcompile

import (
	"go/build"

	gotreesitter "github.com/odvcencio/gotreesitter"
	"m31labs.dev/gosx/internal/gsxlang"
	"m31labs.dev/gosx/ir"
)

// Compile implements gosx.Compile. A syntax error is a *gsxlang.SyntaxError.
func Compile(source []byte) (*ir.Program, error) {
	tree, _, prog, err := File("", source, build.Default)
	if tree != nil {
		defer tree.Release()
	}
	return prog, err
}

// File implements gosx.ParseAndCompileFileWithBuildContext. Callers must release
// any returned tree, including on error. A syntax error is a
// *gsxlang.SyntaxError.
func File(path string, source []byte, ctx build.Context) (*gotreesitter.Tree, *gotreesitter.Language, *ir.Program, error) {
	tree, lang, err := gsxlang.Parse(source)
	if err != nil {
		return tree, lang, nil, err
	}

	root := tree.RootNode()
	if root.HasError() {
		return tree, lang, nil, gsxlang.DescribeError(root, source, lang)
	}
	if err := gsxlang.RequirePackageClause(root, lang); err != nil {
		return tree, lang, nil, err
	}

	prog, err := ir.LowerFileWithBuildContext(root, source, lang, path, ctx)
	if err != nil {
		return tree, lang, nil, err
	}

	diags := ir.Validate(prog)
	if len(diags) > 0 {
		return tree, lang, nil, ir.NewDiagnosticsError("validation", diags)
	}

	return tree, lang, prog, nil
}
