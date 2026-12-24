//go:build !tinygo

package gosx

import (
	"go/build"

	gotreesitter "github.com/odvcencio/gotreesitter"
	"m31labs.dev/gosx/internal/gsxlang"
	"m31labs.dev/gosx/ir"
)

// SetGrammarBlob preloads the GoSX grammar from a pre-compiled binary blob.
// Call this before any Compile/Parse calls to skip the 40s grammar generation.
// The gosx library embeds a default blob, and callers may provide an override.
//
// An override that does not match the blob embedded in this gosx version is
// refused with an error and nothing is loaded, so a later Language() call
// falls back to the embedded blob. Parse tables from a different grammar
// version can mis-parse real source with no error node to point at
// (gosx#139: an app-staged dist/gosx-grammar.blob from an older checkout
// failed context-dependently on a multi-line self-closing svg path). The
// trivial smoke parse cannot catch that class, so the byte fingerprint is
// the gate. A rejected override costs nothing: the embedded blob carries the
// same grammar this module compiles against.
//
// Calling SetGrammarBlob after the grammar is already initialized (by an
// earlier SetGrammarBlob or Language() call) returns an error unless data
// is byte-identical to whatever already initialized it, in which case the
// call is a harmless no-op. The active language is never replaced.
func SetGrammarBlob(data []byte) error {
	return gsxlang.SetBlob(data)
}

// Language returns the GoSX tree-sitter language, generating it on first call.
// If SetGrammarBlob was called first, returns the preloaded language instantly.
// Otherwise it loads the embedded library blob before falling back to generation.
func Language() (*gotreesitter.Language, error) {
	return gsxlang.Language()
}

// ValidateGrammarBlob decodes data as a GSX grammar blob, binds the GSX
// external scanner, and smoke-parses core GoSX constructs against it.
func ValidateGrammarBlob(data []byte) error { return gsxlang.ValidateBlob(data) }

// Parse parses GoSX source into a tree-sitter tree. Callers must release a
// returned tree when finished, including when markup validation fails.
func Parse(source []byte) (*gotreesitter.Tree, *gotreesitter.Language, error) {
	tree, lang, err := gsxlang.Parse(source)
	return tree, lang, publicSyntaxError(err)
}

// Compile parses one self-contained GoSX source and produces the component IR.
// Callers lowering islands from a package should set Program.Dir to the source
// directory and Program.PackagePath to its import path before ir.LowerIsland;
// otherwise sibling Go and GoSX declarations are not available to resolve
// package types. File-based CLI, route, and development paths do this for you.
func Compile(source []byte) (*ir.Program, error) {
	tree, _, prog, err := ParseAndCompile(source)
	if tree != nil {
		defer tree.Release()
	}
	return prog, err
}

// ParseAndCompile validates GoSX and returns the syntax tree used to build
// its IR. Callers must release any returned tree, including on error.
func ParseAndCompile(source []byte) (*gotreesitter.Tree, *gotreesitter.Language, *ir.Program, error) {
	return ParseAndCompileFile("", source)
}

// ParseAndCompileFile validates a source snapshot with access to companion Go
// schemas beside path. Callers must release any returned tree.
func ParseAndCompileFile(path string, source []byte) (*gotreesitter.Tree, *gotreesitter.Language, *ir.Program, error) {
	return ParseAndCompileFileWithBuildContext(path, source, build.Default)
}

// ParseAndCompileFileWithBuildContext is ParseAndCompileFile with an explicit
// build context for companion Go schema selection.
func ParseAndCompileFileWithBuildContext(path string, source []byte, ctx build.Context) (*gotreesitter.Tree, *gotreesitter.Language, *ir.Program, error) {
	tree, lang, err := Parse(source)
	if err != nil {
		return tree, lang, nil, err
	}

	root := tree.RootNode()
	if root.HasError() {
		return tree, lang, nil, DescribeParseError(root, source, lang)
	}
	if err := gsxlang.RequirePackageClause(root, lang); err != nil {
		return tree, lang, nil, publicSyntaxError(err)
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
