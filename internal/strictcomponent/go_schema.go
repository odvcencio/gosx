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
	"strconv"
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

// BuildContextFromEnv derives the build context a Go command run with env
// would select files with: GOOS/GOARCH/CGO_ENABLED and GOFLAGS -tags.
func BuildContextFromEnv(env []string) build.Context {
	ctx := build.Default
	vars := make(map[string]string)
	for _, entry := range env {
		if key, value, ok := strings.Cut(entry, "="); ok {
			vars[key] = value
		}
	}
	if v := vars["GOOS"]; v != "" {
		ctx.GOOS = v
	}
	if v := vars["GOARCH"]; v != "" {
		ctx.GOARCH = v
	}
	if v, ok := vars["CGO_ENABLED"]; ok && v != "" {
		ctx.CgoEnabled = v != "0"
	}
	fields := strings.Fields(vars["GOFLAGS"])
	for i := 0; i < len(fields); i++ {
		field := fields[i]
		var tags string
		switch {
		case strings.HasPrefix(field, "-tags="):
			tags = strings.TrimPrefix(field, "-tags=")
		case strings.HasPrefix(field, "--tags="):
			tags = strings.TrimPrefix(field, "--tags=")
		case (field == "-tags" || field == "--tags") && i+1 < len(fields):
			i++
			tags = fields[i]
		default:
			continue
		}
		for _, tag := range strings.Split(tags, ",") {
			if tag = strings.TrimSpace(tag); tag != "" {
				ctx.BuildTags = append(ctx.BuildTags, tag)
			}
		}
	}
	return ctx
}

func ReadGoSchemaDir(dir string) (map[string]GoSchemaFile, error) {
	return ReadGoSchemaDirWithContext(build.Default, dir)
}

func ReadGoSchemaDirWithContext(ctx build.Context, dir string) (map[string]GoSchemaFile, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	files := make(map[string]GoSchemaFile)
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() && IsCompanionGoFile(name) {
			files[name] = ReadGoSchemaFileWithContext(ctx, filepath.Join(dir, name))
		}
	}
	return files, nil
}

func ReadGoSchemaFile(path string) GoSchemaFile {
	return ReadGoSchemaFileWithContext(build.Default, path)
}

func ReadGoSchemaFileWithContext(ctx build.Context, path string) GoSchemaFile {
	// Refuse non-regular files (FIFOs, devices, sockets): reading one can
	// block forever, and schema discovery runs synchronously in the LSP
	// and under the route compile mutex.
	if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
		return GoSchemaFile{}
	}
	source, err := os.ReadFile(path)
	if err != nil {
		return GoSchemaFile{}
	}
	return ParseGoSchemaFileWithContext(ctx, path, source)
}

// ParseGoSchemaFile projects both disk and editor contents using the same build constraints.
func ParseGoSchemaFile(path string, source []byte) GoSchemaFile {
	return ParseGoSchemaFileWithContext(build.Default, path, source)
}

func ParseGoSchemaFileWithContext(ctx build.Context, path string, source []byte) GoSchemaFile {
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
	importPaths := make(map[string]string)
	for _, imp := range file.Imports {
		importPath, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			continue
		}
		alias := ""
		if imp.Name != nil {
			alias = imp.Name.Name
		} else {
			alias = importPath[strings.LastIndex(importPath, "/")+1:]
		}
		if alias != "_" && alias != "." {
			importPaths[alias] = importPath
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
				ast.Inspect(field.Type, func(n ast.Node) bool {
					selector, ok := n.(*ast.SelectorExpr)
					if !ok {
						return true
					}
					if ident, ok := selector.X.(*ast.Ident); ok && importPaths[ident.Name] == "m31labs.dev/gosx/route" {
						ident.Name = "route"
					}
					return true
				})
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
