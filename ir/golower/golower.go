// Package golower lowers Go source files into program.Program values for the
// shared VM. The code is in internal/golower, below the compiler, because
// engine surfaces lower their handlers with it too; this package is its public
// name.
package golower

import (
	"go/ast"
	"go/token"

	"m31labs.dev/gosx/internal/golower"
	"m31labs.dev/gosx/island/program"
)

// LowerError accumulates per-handler lowering problems so a build can
// report several issues at once instead of failing on the first.
type LowerError = golower.LowerError

// Issue is a single lowering problem. The Suggestion field, when set,
// points the author at the escape-hatch contract.
type Issue = golower.Issue

// LowerFile parses src as a Go source file and lowers each top-level
// function declaration into a program.Handler whose Body is a single
// OpSeq expression that evaluates the function body. Package-level
// `var` declarations become program.SignalDef entries. The returned Program
// has Name set to the source file's package name.
func LowerFile(src []byte) (*program.Program, error) { return golower.LowerFile(src) }

// LowerASTFile lowers an already-parsed *ast.File. Separate from
// LowerFile so callers that already have an AST (caching, multi-file
// surfaces) don't re-parse.
func LowerASTFile(fset *token.FileSet, file *ast.File) (*program.Program, error) {
	return golower.LowerASTFile(fset, file)
}

// LowerASTFiles lowers one package in the supplied file/declaration order.
// Functions and struct layouts are package-scoped; import aliases retain their
// file scope. This accepts the same Go subset as LowerFile, without type checking.
func LowerASTFiles(fset *token.FileSet, files []*ast.File) (*program.Program, error) {
	return golower.LowerASTFiles(fset, files)
}
