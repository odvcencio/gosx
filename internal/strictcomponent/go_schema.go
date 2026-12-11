package strictcomponent

import (
	"bytes"
	"go/ast"
	"go/build"
	"go/format"
	"go/parser"
	"go/token"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// GoSchemaFile is a Go file's package and type declarations. A nil field map records
// a type that cannot be used as a schema, but still participates in duplicates.
type GoSchemaFile struct {
	pkg   string
	types map[string]map[string]string
}

func IsCompanionGoFile(name string) bool {
	return strings.HasSuffix(name, ".go") && !strings.HasSuffix(name, "_test.go")
}

func ReadGoSchemaDir(dir string) (map[string]GoSchemaFile, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	files := make(map[string]GoSchemaFile)
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() && IsCompanionGoFile(name) {
			files[name] = ReadGoSchemaFile(filepath.Join(dir, name))
		}
	}
	return files, nil
}

func ReadGoSchemaFile(path string) GoSchemaFile {
	source, err := os.ReadFile(path)
	if err != nil {
		return GoSchemaFile{}
	}
	return ParseGoSchemaFile(path, source)
}

// ParseGoSchemaFile projects both disk and editor contents using the same build constraints.
func ParseGoSchemaFile(path string, source []byte) GoSchemaFile {
	ctx := build.Default
	ctx.OpenFile = func(string) (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(source)), nil
	}
	match, err := ctx.MatchFile(filepath.Dir(path), filepath.Base(path))
	if err != nil || !match {
		return GoSchemaFile{}
	}
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, path, source, parser.SkipObjectResolution)
	if err != nil {
		return GoSchemaFile{}
	}
	for _, imp := range file.Imports {
		if imp.Path.Value == `"C"` {
			return GoSchemaFile{}
		}
	}
	out := GoSchemaFile{pkg: file.Name.Name, types: make(map[string]map[string]string)}
	for _, decl := range file.Decls {
		group, ok := decl.(*ast.GenDecl)
		if !ok || group.Tok != token.TYPE {
			continue
		}
		for _, spec := range group.Specs {
			typ := spec.(*ast.TypeSpec)
			name := typ.Name.Name
			if _, duplicate := out.types[name]; duplicate {
				out.types[name] = nil
				continue
			}
			out.types[name] = nil
			body, ok := typ.Type.(*ast.StructType)
			if !ok || typ.TypeParams != nil {
				continue
			}
			fields := make(map[string]string)
			for _, field := range body.Fields.List {
				var typeText bytes.Buffer
				if err := format.Node(&typeText, fset, field.Type); err != nil {
					return GoSchemaFile{}
				}
				for _, id := range field.Names {
					if id.IsExported() {
						fields[id.Name] = typeText.String()
					}
				}
			}
			out.types[name] = fields
		}
	}
	return out
}

// MergeGoSchemaFiles builds schemas per package, replacing disk files with editor overlays.
func MergeGoSchemaFiles(files, overlays map[string]GoSchemaFile) map[string]map[string]map[string]string {
	packages := make(map[string]map[string]map[string]string)
	add := func(file GoSchemaFile) {
		if file.pkg == "" {
			return
		}
		types := packages[file.pkg]
		if types == nil {
			types = make(map[string]map[string]string)
			packages[file.pkg] = types
		}
		for name, fields := range file.types {
			if _, duplicate := types[name]; duplicate {
				types[name] = nil
			} else {
				types[name] = fields
			}
		}
	}
	for name, file := range files {
		if _, shadowed := overlays[name]; !shadowed {
			add(file)
		}
	}
	for _, file := range overlays {
		add(file)
	}
	for _, types := range packages {
		for name, fields := range types {
			if fields == nil {
				delete(types, name)
			}
		}
	}
	return packages
}
