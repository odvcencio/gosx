package transpile

import (
	"go/build"

	gotreesitter "github.com/odvcencio/gotreesitter"
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/ir"
)

type packageSyntax struct {
	tree *gotreesitter.Tree
	lang *gotreesitter.Language
}

// ParsedPackage owns a loaded package's validated syntax and IR for projection.
type ParsedPackage struct {
	entry  PackageFile
	files  []PackageFile
	syntax map[string]packageSyntax
}

// LoadParsedPackage loads the package containing path and keeps its syntax
// trees for Go projection. Call Release when finished with the package.
func LoadParsedPackage(path string) (*ParsedPackage, error) {
	return LoadParsedPackageWithBuildContext(path, build.Default)
}

// LoadParsedPackageWithBuildContext is LoadParsedPackage with an explicit
// build context for companion Go schema selection.
func LoadParsedPackageWithBuildContext(path string, ctx build.Context) (*ParsedPackage, error) {
	return loadParsedPackage(path, nil, ctx)
}

// LoadParsedPackageFromSource parses a saved GSX package with the editor's
// source for path. The caller owns the returned snapshot and must Release it.
// The source must remain immutable until Release.
func LoadParsedPackageFromSource(path string, source []byte) (*ParsedPackage, error) {
	return loadParsedPackage(path, source, build.Default)
}

func loadParsedPackage(path string, source []byte, ctx build.Context) (*ParsedPackage, error) {
	p := &ParsedPackage{syntax: make(map[string]packageSyntax)}
	files, err := loadPackageSource(path, source, func(path string, source []byte) (*ir.Program, error) {
		tree, lang, prog, err := gosx.ParseAndCompileFileWithBuildContext(path, source, ctx)
		if err != nil {
			tree.Release()
			return nil, err
		}
		if len(p.syntax) == 0 {
			p.entry = PackageFile{Path: path, Source: source, Program: prog}
		}
		p.syntax[path] = packageSyntax{tree: tree, lang: lang}
		return prog, nil
	})
	if err != nil {
		p.Release()
		return nil, err
	}
	p.files = files
	return p, nil
}

// LoadParsedPackageDir selects the first .gsx file in dir as the package entry.
func LoadParsedPackageDir(dir string) (*ParsedPackage, error) {
	return LoadParsedPackageDirWithBuildContext(dir, build.Default)
}

// LoadParsedPackageDirWithBuildContext is LoadParsedPackageDir with an
// explicit build context for companion Go schema selection.
func LoadParsedPackageDirWithBuildContext(dir string, ctx build.Context) (*ParsedPackage, error) {
	first, err := firstPackageFile(dir)
	if err != nil {
		return nil, err
	}
	return LoadParsedPackageWithBuildContext(first, ctx)
}

// Files returns the package's files. Keep their source and IR read-only until
// projection finishes.
func (p *ParsedPackage) Files() []PackageFile { return p.files }

// Entry returns the validated file selected by LoadParsedPackage.
func (p *ParsedPackage) Entry() PackageFile { return p.entry }

// DescribeMissingEntryComponents reports standalone markup using the retained tree.
func (p *ParsedPackage) DescribeMissingEntryComponents() error {
	if len(p.entry.Program.Components) > 0 {
		return nil
	}
	syntax := p.syntax[p.entry.Path]
	return gosx.DescribeMissingComponents(syntax.tree.RootNode(), p.entry.Source, syntax.lang)
}

// UnaliasedImportPaths finds imports that need Go package name resolution.
func (p *ParsedPackage) UnaliasedImportPaths() []string {
	return unaliasedImportPaths(p.files, p.syntax)
}

// SharedComponents returns the strict components exposed to shared callers.
func (p *ParsedPackage) SharedComponents() map[string]SharedComponent {
	return collectSharedComponents(p.files, p.syntax)
}

// Transpile emits strict Go projections using the package's validated trees.
func (p *ParsedPackage) Transpile(importNames map[string]string, sharedImports map[string]SharedImport) (map[string]string, error) {
	return transpilePackage(p.files, importNames, sharedImports, p.syntax)
}

// Release releases the package's syntax trees. It is safe to call twice.
func (p *ParsedPackage) Release() {
	for _, parsed := range p.syntax {
		parsed.tree.Release()
	}
	p.syntax = nil
	p.files = nil
	p.entry = PackageFile{}
}
