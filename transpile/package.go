package transpile

import (
	"container/list"
	"crypto/sha256"
	"fmt"
	"go/build"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/ir"
)

// PackageFile is one .gsx source participating in package validation.
type PackageFile struct {
	Path    string
	Source  []byte
	Program *ir.Program
}

// LoadPackageDir loads every .gsx file in dir belonging to one package, the
// way LoadPackage does from a specific file, but from a directory alone —
// the shape a shared import names (an ordinary directory, e.g. "./ui"), not
// a specific file. It picks the alphabetically first .gsx file in dir as
// the package reference and delegates to LoadPackage, so a directory loaded
// this way and the identical directory loaded by naming one of its files
// directly can never resolve two different package sets.
func LoadPackageDir(dir string) ([]PackageFile, error) {
	first, err := firstPackageFile(dir)
	if err != nil {
		return nil, err
	}
	return LoadPackage(first)
}

func firstPackageFile(dir string) (string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", err
	}
	var first string
	for _, entry := range entries {
		if entry.IsDir() || !strings.EqualFold(filepath.Ext(entry.Name()), ".gsx") {
			continue
		}
		if first == "" || entry.Name() < first {
			first = entry.Name()
		}
	}
	if first == "" {
		return "", fmt.Errorf("no .gsx files found in %s", dir)
	}
	return filepath.Join(dir, first), nil
}

// LoadPackage reads and compiles every .gsx file in the same directory and
// package as path. The target file selects the package; an alphabetically
// earlier route helper with a different package can never redirect the load.
func LoadPackage(path string) ([]PackageFile, error) {
	return LoadPackageWithBuildContext(path, build.Default)
}

// LoadPackageWithBuildContext is LoadPackage with an explicit build context
// for companion Go schema selection.
func LoadPackageWithBuildContext(path string, ctx build.Context) ([]PackageFile, error) {
	schemaFingerprint, err := packageSchemaFingerprint(path, ctx)
	if err != nil {
		return nil, err
	}
	return loadPackage(path, func(path string, source []byte) (*ir.Program, error) {
		return cachedPackageCompile(path, source, schemaFingerprint, func() (*ir.Program, error) {
			tree, _, program, err := gosx.ParseAndCompileFileWithBuildContext(path, source, ctx)
			if tree != nil {
				tree.Release()
			}
			return program, err
		})
	})
}

// packageCompileCache stores immutable compiled IR for the last known inputs
// of each source file. Package loading often revisits unchanged files during
// dev/check; source and companion Go schema fingerprints make reuse safe when
// either the GSX text or the selected Go schema changes.
var packageCompileCache = struct {
	sync.Mutex
	files map[string]packageCompileEntry
	lru   *list.List
}{files: make(map[string]packageCompileEntry), lru: list.New()}

const packageCompileCacheLimit = 256

type packageCompileEntry struct {
	fingerprint [32]byte
	program     *ir.Program
	lru         *list.Element
}

func cachedPackageCompile(path string, source []byte, schemaFingerprint [32]byte, compile func() (*ir.Program, error)) (*ir.Program, error) {
	sourceFingerprint := sha256.Sum256(source)
	fingerprint := sha256.Sum256(append(schemaFingerprint[:], sourceFingerprint[:]...))
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	packageCompileCache.Lock()
	entry, ok := packageCompileCache.files[abs]
	if ok && entry.fingerprint == fingerprint {
		packageCompileCache.lru.MoveToFront(entry.lru)
		packageCompileCache.Unlock()
		return entry.program, nil
	}
	packageCompileCache.Unlock()

	program, err := compile()
	if err != nil {
		return nil, err
	}
	packageCompileCache.Lock()
	if existing, exists := packageCompileCache.files[abs]; exists {
		if existing.fingerprint == fingerprint {
			packageCompileCache.lru.MoveToFront(existing.lru)
			packageCompileCache.Unlock()
			return existing.program, nil
		}
		packageCompileCache.lru.Remove(existing.lru)
		delete(packageCompileCache.files, abs)
	}
	entry = packageCompileEntry{fingerprint: fingerprint, program: program}
	entry.lru = packageCompileCache.lru.PushFront(abs)
	packageCompileCache.files[abs] = entry
	for len(packageCompileCache.files) > packageCompileCacheLimit {
		oldest := packageCompileCache.lru.Back()
		oldestPath := oldest.Value.(string)
		packageCompileCache.lru.Remove(oldest)
		delete(packageCompileCache.files, oldestPath)
	}
	packageCompileCache.Unlock()
	return program, nil
}

// packageSchemaFingerprint includes every companion Go source file, including
// files excluded by the current build tags. This conservative invalidation
// means a schema edit or tag change can never reuse stale typed IR.
func packageSchemaFingerprint(path string, ctx build.Context) ([32]byte, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return [32]byte{}, err
	}
	dir := filepath.Dir(abs)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return [32]byte{}, err
	}
	h := sha256.New()
	fmt.Fprintf(h, "%s\\x00%s\\x00%s\\x00%s\\x00%s\\x00%v\\x00%v\\x00%v\\x00%v\\x00", ctx.GOOS, ctx.GOARCH, ctx.GOROOT, ctx.GOPATH, ctx.Compiler, ctx.BuildTags, ctx.ToolTags, ctx.ReleaseTags, ctx.InstallSuffix)
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".go" {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			return [32]byte{}, fmt.Errorf("read schema source %s: %w", entry.Name(), err)
		}
		fmt.Fprintf(h, "%s\\x00", entry.Name())
		h.Write(data)
		h.Write([]byte{0})
	}
	var fingerprint [32]byte
	copy(fingerprint[:], h.Sum(nil))
	return fingerprint, nil
}

func loadPackage(path string, compile func(string, []byte) (*ir.Program, error)) ([]PackageFile, error) {
	return loadPackageSource(path, nil, compile)
}

func loadPackageSource(path string, targetSource []byte, compile func(string, []byte) (*ir.Program, error)) ([]PackageFile, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if targetSource == nil {
		targetSource, err = os.ReadFile(abs)
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", abs, err)
		}
	}
	targetProgram, err := compile(abs, targetSource)
	if err != nil {
		return nil, fmt.Errorf("%s:%w", abs, err)
	}

	entries, err := os.ReadDir(filepath.Dir(abs))
	if err != nil {
		return nil, err
	}
	var paths []string
	for _, entry := range entries {
		if entry.IsDir() || !strings.EqualFold(filepath.Ext(entry.Name()), ".gsx") {
			continue
		}
		paths = append(paths, filepath.Join(filepath.Dir(abs), entry.Name()))
	}
	sort.Strings(paths)

	files := make([]PackageFile, 0, len(paths))
	for _, file := range paths {
		source := targetSource
		isTarget := samePackageFile(file, abs)
		if !isTarget {
			source, err = os.ReadFile(file)
			if err != nil {
				return nil, fmt.Errorf("read %s: %w", file, err)
			}
			// The Go package clause is identical in GoSX. Screening siblings
			// takes only the header, so their full syntax is parsed once.
			header, _ := parser.ParseFile(token.NewFileSet(), file, source, parser.PackageClauseOnly)
			if header == nil || header.Name == nil || header.Name.Name != targetProgram.Package {
				continue
			}
		}
		program := targetProgram
		if !isTarget {
			program, err = compile(file, source)
			if err != nil {
				return nil, fmt.Errorf("%s:%w", file, err)
			}
		}
		files = append(files, PackageFile{Path: file, Source: source, Program: program})
	}
	return files, nil
}

// SharedImport supplies a shared call's projection facts for one shared
// (./ or ../ prefixed) import: the Go import path substituted for the
// relative source text, and the props shape of every strict component the
// target directory declares. gosx check (strictcheck, a later work
// package) is the intended producer, built from the target directory's own
// loaded programs (shared components design, section 5.2). See
// Options.SharedImports and CollectSharedComponents.
type SharedImport struct {
	// GoImportPath replaces the shared import's relative path text in both
	// the projected import declaration and every qualified call through
	// its alias.
	GoImportPath string
	// Components resolves the props type and field-name aliases of every
	// strict component the target directory exports, keyed by component
	// name.
	Components map[string]SharedComponent
}

// SharedComponent is one shared strict component's Go-facing call shape:
// its props struct's bare type name, and the field-name aliases
// (collectStructFieldsFromTypeDecl's own lower-camel rule) used to resolve
// an attribute name to its exact exported Go field — the identical
// resolution a same-file struct call already runs.
type SharedComponent struct {
	// PropsType is the props struct's bare (unqualified) type name, e.g.
	// "TeamMarkProps". The caller's alias is prepended at the call site
	// (transpiler.sharedPropsType), so this field never carries a package
	// qualifier of its own.
	PropsType string
	// Fields maps an attribute spelling — exact or lower-camel — to its
	// exact exported Go field name, matching t.propsFields' alias
	// convention. An empty value marks an ambiguous lower-camel spelling,
	// which projection rejects the same way a same-file call already does.
	Fields map[string]string
}

// CollectSharedComponents builds a shared directory's component map from
// its already-loaded package files, using the identical extraction a
// same-file typed call already runs (collectComponentProps,
// collectStructFieldsFromTypeDecl) so a shared call resolves through the
// same rules as a same-file call and the two projections cannot drift
// apart. A legacy component (a func, not a `component` declaration) is
// omitted: shared components design section 4.3 admits only a strict
// component as a shared call target.
func CollectSharedComponents(files []PackageFile) map[string]SharedComponent {
	return collectSharedComponents(files, nil)
}

func collectSharedComponents(files []PackageFile, syntax map[string]packageSyntax) map[string]SharedComponent {
	components := make(map[string]SharedComponent)
	for _, file := range files {
		if parsed, ok := syntax[file.Path]; ok {
			collectFileSharedComponents(file, parsed, components)
			continue
		}
		tree, lang, err := gosx.Parse(file.Source)
		if err == nil && !tree.RootNode().HasError() {
			collectFileSharedComponents(file, packageSyntax{tree: tree, lang: lang}, components)
		}
		tree.Release()
	}
	return components
}

func collectFileSharedComponents(file PackageFile, syntax packageSyntax, components map[string]SharedComponent) {
	root := syntax.tree.RootNode()
	ft := &transpiler{src: file.Source, lang: syntax.lang}
	if file.Program != nil {
		ft.collectGoStructFields(file.Program)
	}
	ft.collectStructFields(root)
	ft.collectComponentProps(root)
	for name := range ft.strictNames {
		propsType := strings.TrimSpace(ft.propsTypes[name])
		if propsType == "" {
			continue
		}
		baseType := propsType
		if idx := strings.LastIndex(baseType, "."); idx >= 0 {
			baseType = baseType[idx+1:]
		}
		if idx := strings.Index(baseType, "["); idx >= 0 {
			baseType = baseType[:idx]
		}
		components[name] = SharedComponent{
			PropsType: propsType,
			Fields:    ft.propsFields[baseType],
		}
	}
}

// StrictProjection emits one coherent strict-only Go file. The full original
// file is collected before emission so same-file prop schemas, import aliases,
// and strict calls remain visible to one another. Legacy funcs and top-level
// route/data/request DSL declarations never enter the projection. Top-level
// constants are retained because Go types may depend on array lengths and
// other compile-time values; dynamic variables remain excluded.
func StrictProjection(file PackageFile) (string, bool, error) {
	return StrictProjectionWithImportNames(file, nil)
}

// StrictProjectionWithImportNames projects a file using Go-resolved default
// package identifiers. Import paths do not always encode the package name
// (for example github.com/redis/go-redis/v9 declares package redis).
func StrictProjectionWithImportNames(file PackageFile, importNames map[string]string) (string, bool, error) {
	hasStrict := fileHasStrict(file)
	generated, err := Transpile(file.Source, Options{
		SourceFile:       file.Path,
		strictProjection: true,
		importNames:      importNames,
	})
	if err != nil {
		return "", false, err
	}
	return generated, hasStrict, nil
}

// UnaliasedImportPaths returns stable-sorted imports whose package identifier
// must be resolved by Go rather than supplied explicitly in source.
func UnaliasedImportPaths(files []PackageFile) []string {
	return unaliasedImportPaths(files, nil)
}

func unaliasedImportPaths(files []PackageFile, syntax map[string]packageSyntax) []string {
	paths := make(map[string]struct{})
	for _, packageFile := range files {
		parsed, ok := syntax[packageFile.Path]
		if ok {
			collectUnaliasedImports(packageFile, parsed, paths)
		} else {
			tree, lang, err := gosx.Parse(packageFile.Source)
			if err == nil {
				collectUnaliasedImports(packageFile, packageSyntax{tree: tree, lang: lang}, paths)
			}
			tree.Release()
		}
	}
	out := make([]string, 0, len(paths))
	for importPath := range paths {
		out = append(out, importPath)
	}
	sort.Strings(out)
	return out
}

func collectUnaliasedImports(file PackageFile, syntax packageSyntax, paths map[string]struct{}) {
	root := syntax.tree.RootNode()
	for i := 0; i < int(root.NamedChildCount()); i++ {
		child := root.NamedChild(i)
		if child.Type(syntax.lang) != "import_declaration" {
			continue
		}
		text := string(file.Source[child.StartByte():child.EndByte()])
		parsed, err := parser.ParseFile(token.NewFileSet(), file.Path, "package gosximports\n"+text, parser.ImportsOnly)
		if err != nil {
			continue
		}
		for _, spec := range parsed.Imports {
			if spec.Name != nil {
				continue
			}
			if importPath, err := strconv.Unquote(spec.Path.Value); err == nil {
				paths[importPath] = struct{}{}
			}
		}
	}
}

func fileHasStrict(file PackageFile) bool {
	if file.Program == nil {
		return false
	}
	for _, component := range file.Program.Components {
		if component.Syntax == ir.ComponentSyntaxStrict {
			return true
		}
	}
	return false
}

// ValidateStrictPackageBoundaries rejects strict component calls across .gsx
// files. The Go projection can type-check such calls, but the current file
// renderer compiles one .gsx file at a time and therefore cannot execute them.
func ValidateStrictPackageBoundaries(files []PackageFile) error {
	strictOwners := make(map[string][]string)
	localNames := make(map[string]map[string]struct{}, len(files))
	for _, file := range files {
		if file.Program == nil {
			continue
		}
		local := make(map[string]struct{}, len(file.Program.Components))
		for _, comp := range file.Program.Components {
			local[comp.Name] = struct{}{}
			if comp.Syntax == ir.ComponentSyntaxStrict {
				strictOwners[comp.Name] = append(strictOwners[comp.Name], file.Path)
			}
		}
		localNames[file.Path] = local
	}
	for _, file := range files {
		if file.Program == nil {
			continue
		}
		for _, node := range file.Program.Nodes {
			if node.Kind != ir.NodeComponent || node.IsSyntheticConditional() {
				continue
			}
			// The file renderer resolves a local definition first. A same-file
			// legacy component therefore legitimately shadows an identically named
			// strict peer in another file.
			if _, local := localNames[file.Path][node.Tag]; local {
				continue
			}
			for _, strictOwner := range strictOwners[node.Tag] {
				if samePackageFile(strictOwner, file.Path) {
					continue
				}
				return fmt.Errorf("%s: cross-file strict component call <%s> is not supported by the file renderer; keep caller and callee in one .gsx file", file.Path, node.Tag)
			}
		}
	}
	return nil
}

func samePackageFile(a, b string) bool {
	aAbs, _ := filepath.Abs(a)
	bAbs, _ := filepath.Abs(b)
	return filepath.Clean(aAbs) == filepath.Clean(bAbs)
}

// TranspilePackage projects a package after enforcing the current renderer
// boundary. Legacy-only packages are a true no-op. Once a package contains a
// strict component, every same-package file contributes its retained type
// declarations so prop types can live beside legacy templates.
func TranspilePackage(files []PackageFile) (map[string]string, error) {
	return TranspilePackageWithImportNames(files, nil)
}

// TranspilePackageWithImportNames projects a package using package identifiers
// resolved by the Go tool in the target module/workspace. It carries no
// shared-import resolution (see TranspilePackageWithSharedImports): a
// package with no shared import is unaffected either way, and a package
// that does have one fails closed with errUnresolvedSharedCall's message
// naming gosx check, exactly as it did before shared imports existed.
func TranspilePackageWithImportNames(files []PackageFile, importNames map[string]string) (map[string]string, error) {
	return TranspilePackageWithSharedImports(files, importNames, nil)
}

// TranspilePackageWithSharedImports projects a package using package
// identifiers resolved by the Go tool, and resolves every shared (./ or
// ../ prefixed) import through sharedImports — the map gosx check
// (strictcheck) builds by loading each shared directory with
// LoadPackageDir and CollectSharedComponents. A nil or empty sharedImports
// reproduces TranspilePackageWithImportNames exactly.
func TranspilePackageWithSharedImports(files []PackageFile, importNames map[string]string, sharedImports map[string]SharedImport) (map[string]string, error) {
	return transpilePackage(files, importNames, sharedImports, nil)
}

func transpilePackage(files []PackageFile, importNames map[string]string, sharedImports map[string]SharedImport, syntax map[string]packageSyntax) (map[string]string, error) {
	if err := ValidateStrictPackageBoundaries(files); err != nil {
		return nil, err
	}
	hasStrict := false
	for _, file := range files {
		hasStrict = hasStrict || fileHasStrict(file)
	}
	if !hasStrict {
		return map[string]string{}, nil
	}

	out := make(map[string]string, len(files))
	for _, file := range files {
		opts := Options{
			SourceFile:       file.Path,
			strictProjection: true,
			importNames:      importNames,
			SharedImports:    sharedImports,
		}
		var generated string
		var err error
		if parsed, ok := syntax[file.Path]; ok {
			generated, err = transpileCompiled(file.Source, opts, parsed.tree.RootNode(), parsed.lang, file.Program)
		} else {
			generated, err = Transpile(file.Source, opts)
		}
		if err != nil {
			return nil, fmt.Errorf("transpile %s: %w", file.Path, err)
		}
		out[file.Path] = generated
	}
	return out, nil
}
