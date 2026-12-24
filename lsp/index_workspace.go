package lsp

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/build"
	"go/importer"
	goparser "go/parser"
	"go/token"
	"go/types"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"golang.org/x/mod/modfile"
)

// wsIndex is the workspace index behind references, rename, highlight,
// workspace symbols and signature help. Files are parsed again only when their
// content changes, and packages are type checked only when a request needs
// them and their inputs changed.
type wsIndex struct {
	mu    sync.Mutex // guards everything below except pending
	roots []string
	fset  *token.FileSet
	files map[string]*wsFile
	cache map[string]*wsChecked // by package path, plus "#test" for test builds
	ext   *externalImporter
	gen   int
	// rescan makes every request compare the workspace with the disk, for
	// clients that do not report file changes.
	rescan  bool
	scanned bool

	modules map[string]string // module directory by source directory
	// byPackage is derived from files; nil after they change.
	byPackage map[string][]*wsFile
	owners    map[*types.Var]symKey // struct field names, per loaded package
	owned     map[*types.Package]bool

	routers map[string]routerCache
	servers map[string]*serverPackage

	// ctx, report and wanted belong to the request being served.
	ctx    context.Context
	report func(done, total int)
	// wanted, when set, is the packages whose bodies a query reads.
	wanted map[string]bool
	seen   int

	// read, parsed and checked count work done, so tests can prove it stays
	// local.
	read, parsed, checked int

	pendingMu sync.Mutex
	pending   map[string]bool // paths the editor or file system reported
}

type wsModule struct{ dir, path string }

type wsFile struct {
	path      string
	text      string
	sum       [32]byte
	modTime   time.Time
	size      int64
	fromDisk  bool
	sh        *shadow // nil for .go files
	ast       *ast.File
	broken    bool
	excluded  bool // by build constraints
	generated bool
	pkgName   string
	imports   []string // resolved import paths
	pkgPath   string
	symbols   []wsSymbol
}

func (f *wsFile) isTest() bool { return strings.HasSuffix(f.path, "_test.go") }

// sourceOffset maps a position in f's parsed form to an offset in f.text.
func (f *wsFile) sourceOffset(fset *token.FileSet, pos token.Pos, n int) (int, bool) {
	if !pos.IsValid() {
		return 0, false
	}
	offset := fset.PositionFor(pos, false).Offset
	if f.sh == nil {
		return offset, offset+n <= len(f.text)
	}
	return f.sh.toSource(offset, n)
}

func (f *wsFile) rangeAt(start, end int) Range {
	return Range{Start: positionForOffset(f.text, start), End: positionForOffset(f.text, end)}
}

// symKey names a symbol in a way that survives re-checking its package: a
// package-level or member symbol by package path and dotted name, a local one
// by where it is declared.
type symKey struct {
	pkg   string // empty for locals
	name  string
	file  string // locals only
	start int
}

type occurrence struct {
	key   symKey
	file  *wsFile
	start int
	end   int
	decl  bool
	write bool
	attr  bool // a component attribute naming a props field
	kind  string
}

type wsChecked struct {
	// shallow results skip function bodies: enough for importers.
	shallow bool
	// Routed names, see bindRouter.
	injected  map[types.Object]occurrence
	dataRoots map[types.Object]*wsFile
	open      map[symKey]string
	chains    map[string][]*wsFile

	fingerprint string
	exported    *types.Package // what importers see
	signature   string
	depGens     string
	gen         int
	occurrences []occurrence
	info        *types.Info
	pkg         *types.Package
	files       []*wsFile
	errors      []string
	unresolved  []occurrence // identifiers go/types could not resolve
}

func newWSIndex(roots []string) *wsIndex {
	w := &wsIndex{
		fset:    token.NewFileSet(),
		files:   map[string]*wsFile{},
		cache:   map[string]*wsChecked{},
		pending: map[string]bool{},
	}
	for _, root := range roots {
		if root != "" {
			w.roots = append(w.roots, filepath.Clean(root))
		}
	}
	w.ext = newExternalImporter(w.fset)
	return w
}

// touch records that path changed. It never blocks on indexing.
func (w *wsIndex) touch(path string) {
	w.pendingMu.Lock()
	w.pending[filepath.Clean(path)] = true
	w.pendingMu.Unlock()
}

func (w *wsIndex) contains(path string) bool {
	for _, root := range w.roots {
		if rel, err := filepath.Rel(root, path); err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

// skippedDir reports a folder that holds no source of the workspace's own. A
// name starting with "_" is a dynamic route, not an ignored folder.
func skippedDir(dir string) bool {
	switch name := filepath.Base(dir); {
	case name == "node_modules" || name == "vendor" || name == "testdata" || strings.HasPrefix(name, "."):
		return true
	}
	data, err := os.ReadFile(filepath.Join(dir, "go.mod"))
	// gosx build marks its output, a copy of the source, with this module.
	return err == nil && modfile.ModulePath(data) == "gosx.invalid/build-output"
}

// indexable reports whether path is source below a root and no skipped folder.
func (w *wsIndex) indexable(path string) bool {
	if !isSourcePath(path) || strings.HasSuffix(path, ".gsx.go") {
		return false
	}
	for _, root := range w.roots {
		rel, err := filepath.Rel(root, path)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			continue
		}
		for dir := filepath.Dir(path); dir != root && dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
			if skippedDir(dir) {
				return false
			}
		}
		return true
	}
	return false
}

func isSourcePath(path string) bool {
	ext := filepath.Ext(path)
	return ext == ".go" || ext == ".gsx"
}

// refresh brings the file set up to date. open holds unsaved editor buffers,
// which win over the disk. force compares every file with the disk.
func (w *wsIndex) refresh(open map[string]string, force bool) {
	w.pendingMu.Lock()
	pending := w.pending
	w.pending = map[string]bool{}
	w.pendingMu.Unlock()

	// A scan reads only source, so module files are handled from their events,
	// and one of those needs a scan.
	for changed := range pending {
		if !isSourcePath(changed) {
			w.reload(changed)
			force = true
		}
	}
	if !w.scanned || force || w.rescan {
		w.scan()
		w.scanned = true
	} else {
		for changed := range pending {
			w.reload(changed)
		}
	}
	for path, text := range open {
		path = filepath.Clean(path)
		if w.indexable(path) {
			w.setText(path, text, false)
		}
	}
	// A closed buffer reverts to what is on disk.
	for path, f := range w.files {
		if _, isOpen := open[path]; !isOpen && !f.fromDisk {
			w.reload(path)
		}
	}
}

func (w *wsIndex) scan() {
	seen := map[string]bool{}
	for _, root := range w.roots {
		// WalkDir does not enter a root that is a symlink. Walk its target and
		// keep the spelling the editor opened.
		walked := root
		if real, err := filepath.EvalSymlinks(root); err == nil {
			walked = real
		}
		_ = filepath.WalkDir(walked, func(path string, entry fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if walked != root {
				rel, relErr := filepath.Rel(walked, path)
				if relErr != nil {
					return nil
				}
				path = filepath.Join(root, rel)
			}
			if entry.IsDir() {
				if path != root && skippedDir(path) {
					return filepath.SkipDir
				}
				return nil
			}
			if !isSourcePath(path) || strings.HasSuffix(path, ".gsx.go") || !entry.Type().IsRegular() {
				return nil
			}
			info, err := entry.Info()
			if err != nil {
				return nil
			}
			seen[path] = true
			if old := w.files[path]; old != nil && old.fromDisk && old.modTime.Equal(info.ModTime()) && old.size == info.Size() {
				return nil
			}
			w.reload(path)
			return nil
		})
	}
	for path := range w.files {
		if !seen[path] {
			delete(w.files, path)
			w.byPackage = nil
		}
	}
}

func (w *wsIndex) reload(path string) {
	if !isSourcePath(path) {
		// go.mod changes move packages and dependencies.
		if base := filepath.Base(path); base == "go.mod" || base == "go.sum" || base == "go.work" {
			w.ext.reset()
			w.modules, w.owners, w.routers, w.servers = nil, nil, nil, nil
			w.cache = map[string]*wsChecked{}
			// Every file has to be parsed again, under its new package path.
			for _, f := range w.files {
				f.sum, f.modTime = [32]byte{}, time.Time{}
			}
		}
		return
	}
	if !w.indexable(path) {
		return
	}
	info, err := os.Stat(path)
	if err != nil {
		delete(w.files, path)
		w.byPackage = nil
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		delete(w.files, path)
		w.byPackage = nil
		return
	}
	w.read++
	w.setText(path, string(data), true)
	if f := w.files[path]; f != nil {
		f.modTime, f.size = info.ModTime(), info.Size()
	}
}

var generatedHeader = regexp.MustCompile(`(?m)^// Code generated .* DO NOT EDIT\.\r?$`)

func (w *wsIndex) setText(path, text string, fromDisk bool) {
	sum := sha256.Sum256([]byte(text))
	if old := w.files[path]; old != nil && old.sum == sum {
		old.fromDisk = fromDisk
		return
	}
	w.files[path] = w.parse(path, text, sum, fromDisk)
	w.byPackage = nil
}

func (w *wsIndex) parse(file, text string, sum [32]byte, fromDisk bool) *wsFile {
	w.parsed++
	f := &wsFile{path: file, text: text, sum: sum, fromDisk: fromDisk}
	f.pkgPath = w.importPath(filepath.Dir(file))
	code := text
	if filepath.Ext(file) == ".gsx" {
		f.sh = projectGSX([]byte(text), func(relative string) string {
			return w.importPath(filepath.Join(filepath.Dir(file), relative))
		})
		code, f.broken = f.sh.code, f.sh.broken
	} else {
		if i := strings.Index(text, "\npackage "); i >= 0 {
			f.generated = generatedHeader.MatchString(text[:i])
		} else {
			f.generated = generatedHeader.MatchString(text)
		}
		ctx := build.Default
		ctx.OpenFile = func(string) (io.ReadCloser, error) { return io.NopCloser(strings.NewReader(text)), nil }
		match, err := ctx.MatchFile(filepath.Dir(file), filepath.Base(file))
		f.excluded = err == nil && !match
	}
	parsed, err := goparser.ParseFile(w.fset, file, code, goparser.SkipObjectResolution|goparser.AllErrors|goparser.ParseComments)
	// A .gsx file whose Go form does not parse hides uses, like any other.
	if err != nil {
		f.broken = true
	}
	f.ast = parsed
	if parsed != nil {
		if parsed.Name != nil {
			f.pkgName = parsed.Name.Name
		}
		for _, spec := range parsed.Imports {
			if value, err := strconv.Unquote(spec.Path.Value); err == nil {
				f.imports = append(f.imports, value)
			}
		}
		f.symbols = fileSymbols(w.fset, f)
	}
	if strings.HasSuffix(f.pkgName, "_test") {
		f.pkgPath += "_test"
	}
	return f
}

// importPath is the Go import path of dir, from the nearest go.mod.
func (w *wsIndex) importPath(dir string) string {
	for cur := dir; ; cur = filepath.Dir(cur) {
		data, err := os.ReadFile(filepath.Join(cur, "go.mod"))
		if err == nil {
			if module := modfile.ModulePath(data); module != "" {
				rel, err := filepath.Rel(cur, dir)
				if err == nil {
					return path.Join(module, filepath.ToSlash(rel))
				}
			}
		}
		if filepath.Dir(cur) == cur {
			return "_" + filepath.ToSlash(dir)
		}
	}
}

// packageFiles lists the buildable files of one package.
func (w *wsIndex) packageFiles(pkgPath string, tests bool) []*wsFile {
	var files []*wsFile
	names := map[string]int{}
	for _, f := range w.packages()[pkgPath] {
		if !f.excluded && f.ast != nil && (tests || !f.isTest()) {
			files = append(files, f)
			names[f.pkgName]++
		}
	}
	// A directory holds one package. Drop strays such as a //go:build-less
	// helper main next to it.
	best := ""
	for name, n := range names {
		if n > names[best] || n == names[best] && name < best {
			best = name
		}
	}
	kept := files[:0]
	for _, f := range files {
		if f.pkgName == best {
			kept = append(kept, f)
		}
	}
	sort.Slice(kept, func(i, j int) bool { return kept[i].path < kept[j].path })
	return kept
}

func (w *wsIndex) packages() map[string][]*wsFile {
	if w.byPackage == nil {
		w.byPackage = map[string][]*wsFile{}
		for _, f := range w.files {
			w.byPackage[f.pkgPath] = append(w.byPackage[f.pkgPath], f)
		}
	}
	return w.byPackage
}

// testsExport reports an export_test.go-style declaration.
func (w *wsIndex) testsExport(pkgPath string) bool {
	for _, f := range w.packages()[pkgPath] {
		if !f.isTest() || f.excluded {
			continue
		}
		for _, symbol := range f.symbols {
			if ast.IsExported(symbol.name) && symbol.container == "" && !isTestEntry(symbol.name) {
				return true
			}
		}
	}
	return false
}

func isTestEntry(name string) bool {
	for _, prefix := range []string{"Test", "Benchmark", "Fuzz", "Example"} {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

// checkRun remembers the packages one request has already visited, so a shared
// dependency is walked once. A nil entry is still being checked.
type checkRun map[string]*wsChecked

// check type checks one package. With tests it includes in-package test files.
func (w *wsIndex) check(pkgPath string, tests bool, run checkRun) *wsChecked {
	files := w.packageFiles(pkgPath, tests)
	if len(files) == 0 {
		return nil
	}
	cacheKey := pkgPath
	if tests {
		hasTests := false
		for _, f := range files {
			hasTests = hasTests || f.isTest()
		}
		if !hasTests {
			return w.check(pkgPath, false, run)
		}
		cacheKey += "#test"
	}
	if done, visited := run[cacheKey]; visited {
		return done // nil for an import cycle
	}
	run[cacheKey] = nil

	workspace := w.packages()
	deps, depGens, external := w.dependencies(pkgPath, files, run)
	if w.cancelled() {
		return nil
	}
	var fingerprint strings.Builder
	for _, f := range files {
		fmt.Fprintf(&fingerprint, "%s:%x;", f.path, f.sum[:8])
	}
	fingerprint.WriteString(strings.Join(depGens, ";"))
	// Routed pages also depend on their modules.
	for _, f := range files {
		if w.isRouted(f) {
			for _, server := range w.serverChain(f) {
				fmt.Fprintf(&fingerprint, "%s:%x;", server.path, server.sum[:8])
			}
		}
	}
	shallow := w.wanted != nil && !w.wanted[pkgPath]
	old := w.cache[cacheKey]
	if old != nil && old.fingerprint == fingerprint.String() && (shallow || !old.shallow) {
		run[cacheKey] = old
		return old
	}

	w.checked++
	w.loadExternal(files[0].path, external, workspace)
	res := &wsChecked{
		fingerprint: fingerprint.String(), files: files, depGens: strings.Join(depGens, ";"), shallow: shallow,
		injected: map[types.Object]occurrence{}, dataRoots: map[types.Object]*wsFile{},
		open: map[symKey]string{}, chains: map[string][]*wsFile{},
	}
	res.info = &types.Info{
		Types:     map[ast.Expr]types.TypeAndValue{},
		Defs:      map[*ast.Ident]types.Object{},
		Uses:      map[*ast.Ident]types.Object{},
		Instances: map[*ast.Ident]types.Instance{},
	}
	syntax := make([]*ast.File, 0, len(files)+1)
	for _, f := range files {
		syntax = append(syntax, f.ast)
	}
	if prelude := w.prelude(files); prelude != nil {
		syntax = append(syntax, prelude)
	}
	config := types.Config{
		FakeImportC:      true,
		IgnoreFuncBodies: shallow,
		Importer: importerFunc(func(imp string) (*types.Package, error) {
			if pkg := deps[imp]; pkg != nil {
				return pkg, nil
			}
			return w.ext.Import(imp)
		}),
		Error: func(err error) {
			message := err.Error()
			if typed, ok := err.(types.Error); ok {
				message = typed.Msg
				pos := typed.Fset.PositionFor(typed.Pos, false)
				message = fmt.Sprintf("%s:%d: %s", filepath.Base(pos.Filename), pos.Line, message)
			}
			res.errors = append(res.errors, message)
		},
	}
	pkg := types.NewPackage(pkgPath, files[0].pkgName)
	restore := func() {}
	if !shallow {
		restore = w.bindRouter(res, pkg, files)
	}
	_ = types.NewChecker(&config, w.fset, pkg, res.info).Files(syntax)
	restore()
	res.pkg = pkg
	if w.cancelled() {
		return nil
	}
	if !shallow {
		w.collect(res, deps)
	}
	w.progressed()

	res.signature = exportSignature(res.pkg)
	if old != nil && old.signature == res.signature && old.depGens == res.depGens {
		// Nothing importers can see changed, so they stay valid.
		res.exported, res.gen = old.exported, old.gen
	} else {
		w.gen++
		res.exported, res.gen = res.pkg, w.gen
	}
	if old != nil {
		w.forget(old.pkg, res)
		w.forget(old.exported, res)
	}
	w.cache[cacheKey] = res
	run[cacheKey] = res
	return res
}

// forget drops the field names of a package that current replaced.
func (w *wsIndex) forget(pkg *types.Package, current *wsChecked) {
	if pkg == nil || pkg == current.pkg || pkg == current.exported {
		return
	}
	delete(w.owned, pkg)
	for field := range w.owners {
		if field.Pkg() == pkg {
			delete(w.owners, field)
		}
	}
}

// dependencies checks the workspace packages files import and lists the rest.
func (w *wsIndex) dependencies(pkgPath string, files []*wsFile, run checkRun) (deps map[string]*types.Package, depGens, external []string) {
	workspace := w.packages()
	deps = map[string]*types.Package{}
	for _, f := range files {
		for _, imp := range f.imports {
			if _, done := deps[imp]; done {
				continue
			}
			deps[imp] = nil
			if workspace[imp] == nil {
				external = append(external, imp)
				continue
			}
			// An external test package sees what its package's tests export.
			// Only when they add exported names, because that second build of
			// the package does not share types with the ordinary one.
			underTest := imp+"_test" == pkgPath && w.testsExport(imp)
			if dep := w.check(imp, underTest, run); dep != nil {
				deps[imp] = dep.exported
				depGens = append(depGens, fmt.Sprintf("%s@%d", imp, dep.gen))
			}
		}
	}
	sort.Strings(depGens)
	return deps, depGens, external
}

func (w *wsIndex) context() context.Context {
	if w.ctx == nil {
		return context.Background()
	}
	return w.ctx
}

func (w *wsIndex) cancelled() bool { return w.context().Err() != nil }

func (w *wsIndex) progressed() {
	w.seen++
	if w.report != nil {
		w.report(w.seen, len(w.wanted))
	}
}

func (w *wsIndex) moduleDir(file string) string {
	dir := filepath.Dir(file)
	if module, ok := w.modules[dir]; ok {
		return module
	}
	module := findModuleDir(file)
	if w.modules == nil {
		w.modules = map[string]string{}
	}
	w.modules[dir] = module
	return module
}

func findModuleDir(file string) string {
	for cur := filepath.Dir(file); ; cur = filepath.Dir(cur) {
		if _, err := os.Stat(filepath.Join(cur, "go.mod")); err == nil {
			return cur
		}
		if filepath.Dir(cur) == cur {
			return filepath.Dir(file)
		}
	}
}

// loadExternal asks go list once for every outside import of the workspace, not
// once per package.
func (w *wsIndex) loadExternal(file string, wanted []string, workspace map[string][]*wsFile) {
	for _, imp := range wanted {
		if w.ext.tried[imp] {
			continue
		}
		module := w.moduleDir(file)
		for _, f := range w.files {
			for _, other := range f.imports {
				if workspace[other] == nil && w.moduleDir(f.path) == module {
					wanted = append(wanted, other)
				}
			}
		}
		w.ext.load(w.context(), module, wanted)
		return
	}
}

// prelude declares what the shadow of a .gsx file relies on.
func (w *wsIndex) prelude(files []*wsFile) *ast.File {
	hasGSX, declaresNode, pkgName := false, false, ""
	for _, f := range files {
		hasGSX = hasGSX || f.sh != nil
		pkgName = f.pkgName
		for _, symbol := range f.symbols {
			declaresNode = declaresNode || symbol.name == "Node" && symbol.container == ""
		}
	}
	if !hasGSX {
		return nil
	}
	code := "package " + pkgName + "\nfunc " + shadowCall + "(...any) any { return nil }\n"
	if !declaresNode {
		code += "type Node = any\n"
	}
	file, _ := goparser.ParseFile(w.fset, "_gsx_prelude.go", code, goparser.SkipObjectResolution)
	return file
}

func exportSignature(pkg *types.Package) string {
	if pkg == nil {
		return ""
	}
	qualifier := func(p *types.Package) string { return p.Path() }
	var b strings.Builder
	for _, name := range pkg.Scope().Names() {
		obj := pkg.Scope().Lookup(name)
		b.WriteString(types.ObjectString(obj, qualifier))
		if typeName, ok := obj.(*types.TypeName); ok {
			b.WriteString(types.TypeString(typeName.Type().Underlying(), qualifier))
			if named, ok := typeName.Type().(*types.Named); ok {
				for i := 0; i < named.NumMethods(); i++ {
					b.WriteString(types.ObjectString(named.Method(i), qualifier))
				}
			}
		}
		b.WriteByte('\n')
	}
	return b.String()
}

func embeddedTypeName(t types.Type) *types.TypeName {
	if pointer, ok := t.(*types.Pointer); ok {
		t = pointer.Elem()
	}
	switch t := t.(type) {
	case *types.Named:
		return t.Obj()
	case *types.Alias:
		return t.Obj()
	}
	return nil
}

// fieldOwners names each struct field "Type.Field", which keeps equal field
// names on two types apart.
func fieldOwners(pkg *types.Package, owners map[*types.Var]symKey) {
	var walk func(prefix string, t types.Type)
	walk = func(prefix string, t types.Type) {
		switch t := t.(type) {
		case *types.Struct:
			for i := 0; i < t.NumFields(); i++ {
				field := t.Field(i)
				if _, done := owners[field]; done {
					continue
				}
				name := prefix + "." + field.Name()
				owners[field] = symKey{pkg: pkg.Path(), name: name}
				walk(name, field.Type())
			}
		case *types.Pointer:
			walk(prefix, t.Elem())
		case *types.Slice:
			walk(prefix, t.Elem())
		case *types.Array:
			walk(prefix, t.Elem())
		case *types.Map:
			walk(prefix, t.Key())
			walk(prefix, t.Elem())
		case *types.Chan:
			walk(prefix, t.Elem())
		case *types.Signature:
			for _, tuple := range []*types.Tuple{t.Params(), t.Results()} {
				for i := 0; i < tuple.Len(); i++ {
					walk(prefix, tuple.At(i).Type())
				}
			}
		}
	}
	// Defined types first, so "type B A" does not rename A's fields.
	for _, name := range pkg.Scope().Names() {
		if typeName, ok := pkg.Scope().Lookup(name).(*types.TypeName); ok && !typeName.IsAlias() {
			walk(name, typeName.Type().Underlying())
		}
	}
	// Then structs without a name of their own, by what declares them. Named
	// types stop the walk, so their fields keep the names above.
	for _, name := range pkg.Scope().Names() {
		switch obj := pkg.Scope().Lookup(name).(type) {
		case *types.TypeName:
			if obj.IsAlias() {
				walk(name, types.Unalias(obj.Type()))
			} else if named, ok := obj.Type().(*types.Named); ok {
				for i := 0; i < named.NumMethods(); i++ {
					walk(name+"."+named.Method(i).Name(), named.Method(i).Type())
				}
			}
		case *types.Var, *types.Func:
			walk(name, obj.Type())
		}
	}
}

// collect records every identifier of res that refers to a symbol.
func (w *wsIndex) collect(res *wsChecked, deps map[string]*types.Package) {
	if w.owners == nil {
		w.owners, w.owned = map[*types.Var]symKey{}, map[*types.Package]bool{}
	}
	owners := w.owners
	if res.pkg != nil {
		fieldOwners(res.pkg, owners)
		seen := map[*types.Package]bool{res.pkg: true}
		var visit func(pkg *types.Package)
		visit = func(pkg *types.Package) {
			if pkg == nil || seen[pkg] {
				return
			}
			seen[pkg] = true
			if w.owned[pkg] {
				return // and so are its imports
			}
			fieldOwners(pkg, owners)
			for _, imported := range pkg.Imports() {
				visit(imported)
			}
		}
		for _, imported := range res.pkg.Imports() {
			visit(imported)
		}
		for _, dep := range deps {
			visit(dep)
		}
		for pkg := range seen {
			// Export data fills a package in as more of it is needed.
			if pkg != res.pkg && pkg.Complete() {
				w.owned[pkg] = true
			}
		}
	}
	byPath := map[string]*wsFile{}
	for _, f := range res.files {
		byPath[f.path] = f
	}
	keyOf := func(obj types.Object) (symKey, string) {
		if routed, ok := res.injected[obj]; ok {
			return routed.key, routed.kind
		}
		switch o := obj.(type) {
		case nil, *types.PkgName, *types.Builtin, *types.Nil:
			return symKey{}, ""
		case *types.Var:
			o = o.Origin()
			// An embedded field is named after its type, and renames with it.
			if o.IsField() && o.Embedded() {
				if named := embeddedTypeName(o.Type()); named != nil {
					if named.Pkg() == nil {
						return symKey{}, ""
					}
					if named.Parent() == named.Pkg().Scope() {
						return symKey{pkg: named.Pkg().Path(), name: named.Name()}, "type"
					}
				}
			}
			if o.IsField() {
				if key, ok := owners[o]; ok {
					return key, "field"
				}
			}
			obj = o
		case *types.Func:
			o = o.Origin()
			if recv := o.Type().(*types.Signature).Recv(); recv != nil {
				t := recv.Type()
				if pointer, ok := t.(*types.Pointer); ok {
					t = pointer.Elem()
				}
				if named, ok := t.(*types.Named); ok && o.Pkg() != nil {
					return symKey{pkg: o.Pkg().Path(), name: named.Obj().Name() + "." + o.Name()}, "method"
				}
			}
			obj = o
		}
		if obj.Pkg() == nil {
			return symKey{}, ""
		}
		kind := "variable"
		switch obj.(type) {
		case *types.Func:
			kind = "function"
		case *types.TypeName:
			kind = "type"
		case *types.Const:
			kind = "constant"
		}
		if obj.Parent() == obj.Pkg().Scope() {
			return symKey{pkg: obj.Pkg().Path(), name: obj.Name()}, kind
		}
		position := w.fset.PositionFor(obj.Pos(), false)
		f := byPath[position.Filename]
		if f == nil {
			return symKey{}, ""
		}
		start, ok := f.sourceOffset(w.fset, obj.Pos(), len(obj.Name()))
		if !ok {
			return symKey{}, ""
		}
		return symKey{file: f.path, start: start, name: obj.Name()}, kind
	}

	for _, f := range res.files {
		writes := map[*ast.Ident]bool{}
		skip := map[*ast.Ident]bool{f.ast.Name: true}
		target := func(expr ast.Expr) {
			switch e := expr.(type) {
			case *ast.Ident:
				writes[e] = true
			case *ast.SelectorExpr:
				writes[e.Sel] = true
			}
		}
		ast.Inspect(f.ast, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.AssignStmt:
				for _, left := range n.Lhs {
					target(left)
				}
			case *ast.IncDecStmt:
				target(n.X)
			case *ast.ImportSpec:
				if n.Name != nil {
					skip[n.Name] = true
				}
			case *ast.TypeSwitchStmt:
				if assign, ok := n.Assign.(*ast.AssignStmt); ok {
					if id, ok := assign.Lhs[0].(*ast.Ident); ok {
						skip[id] = true
					}
				}
			case *ast.Ident:
				if skip[n] || n.Name == "_" {
					return true
				}
				def, use := res.info.Defs[n], res.info.Uses[n]
				obj, decl := def, def != nil
				// An embedded field is one identifier that both declares the
				// field and names its type. Keep the type.
				if use != nil {
					obj, decl = use, false
				}
				start, mapped := f.sourceOffset(w.fset, n.Pos(), len(n.Name))
				if !mapped {
					return true
				}
				occ := occurrence{file: f, start: start, end: start + len(n.Name), decl: decl, write: decl || writes[n]}
				if obj == nil {
					occ.key.name = n.Name
					res.unresolved = append(res.unresolved, occ)
					return true
				}
				if occ.key, occ.kind = keyOf(obj); occ.kind != "" {
					res.occurrences = append(res.occurrences, occ)
				}
			}
			return true
		})
		w.collectAttrs(res, f, keyOf)
		collectOpenData(res, f, w.fset)
	}
}

// collectAttrs links <Card title={...}> to the Title field of Card's props.
func (w *wsIndex) collectAttrs(res *wsChecked, f *wsFile, keyOf func(types.Object) (symKey, string)) {
	if f.sh == nil || len(f.sh.attrs) == 0 {
		return
	}
	idents := map[int]*ast.Ident{}
	ast.Inspect(f.ast, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.Ident:
			idents[w.fset.PositionFor(n.Pos(), false).Offset] = n
		case *ast.SelectorExpr:
			// A dotted tag (ui.Button) starts where its qualifier does.
			idents[w.fset.PositionFor(n.Pos(), false).Offset] = n.Sel
			return false
		}
		return true
	})
	for _, attr := range f.sh.attrs {
		unresolved := occurrence{key: symKey{name: attr.name}, file: f, start: attr.start, end: attr.end, attr: true}
		var fields *types.Struct
		if id := idents[attr.tagGen]; id != nil {
			if fn, ok := res.info.Uses[id].(*types.Func); ok {
				if params := fn.Type().(*types.Signature).Params(); params.Len() > 0 {
					fields = derefStructType(params.At(0).Type())
				}
			}
		}
		field := propsField(fields, attr.name)
		if field == nil {
			res.unresolved = append(res.unresolved, unresolved)
			continue
		}
		if key, kind := keyOf(field); kind != "" {
			res.occurrences = append(res.occurrences, occurrence{key: key, kind: kind, file: f, start: attr.start, end: attr.end, attr: true})
		}
	}
}

// propsField resolves an attribute name the way transpile does.
func propsField(fields *types.Struct, attr string) *types.Var {
	if fields == nil {
		return nil
	}
	for i := 0; i < fields.NumFields(); i++ {
		if fields.Field(i).Name() == attr {
			return fields.Field(i)
		}
	}
	for i := 0; i < fields.NumFields(); i++ {
		name := fields.Field(i).Name()
		if fields.Field(i).Exported() && (lowerCamel(name) == attr || upperInitial(attr) == name) {
			return fields.Field(i)
		}
	}
	return nil
}

func upperInitial(s string) string {
	if s == "" {
		return ""
	}
	r := []rune(s)
	r[0] = unicode.ToUpper(r[0])
	return string(r)
}

// lowerCamel matches transpile's attribute spelling: URLValue -> urlValue.
func lowerCamel(value string) string {
	runes := []rune(value)
	if len(runes) == 0 || !unicode.IsUpper(runes[0]) {
		return value
	}
	end := 1
	for end < len(runes) && unicode.IsUpper(runes[end]) {
		if end+1 < len(runes) && unicode.IsLower(runes[end+1]) {
			break
		}
		end++
	}
	for i := 0; i < end; i++ {
		runes[i] = unicode.ToLower(runes[i])
	}
	return string(runes)
}

// importers returns pkgPath and every workspace package that reaches it
// through imports.
func (w *wsIndex) importers(pkgPath string) []string {
	reverse := map[string][]string{}
	for _, f := range w.files {
		for _, imp := range f.imports {
			reverse[imp] = append(reverse[imp], f.pkgPath)
		}
	}
	seen := map[string]bool{pkgPath: true}
	queue := []string{pkgPath}
	if w.packages()[pkgPath+"_test"] != nil {
		seen[pkgPath+"_test"] = true
		queue = append(queue, pkgPath+"_test")
	}
	for i := 0; i < len(queue); i++ {
		for _, importer := range reverse[queue[i]] {
			if !seen[importer] {
				seen[importer] = true
				queue = append(queue, importer)
			}
		}
	}
	sort.Strings(queue)
	return queue
}

// symbolAt finds the identifier at a byte offset of file.
func (w *wsIndex) symbolAt(file string, offset int) (occurrence, bool) {
	f := w.files[filepath.Clean(file)]
	if f == nil || f.excluded {
		return occurrence{}, false
	}
	res := w.check(f.pkgPath, true, checkRun{})
	if res == nil {
		return occurrence{}, false
	}
	var best occurrence
	found := false
	for _, occ := range res.occurrences {
		if occ.file.path != f.path || offset < occ.start || offset > occ.end {
			continue
		}
		if !found || offset < occ.end {
			best, found = occ, true
		}
	}
	return best, found
}

// scope is the set of packages that can mention key.
func (w *wsIndex) scope(key symKey) []string {
	switch {
	case key.pkg == routerKeyPkg:
		routed := map[string]bool{}
		for _, f := range w.files {
			if w.isRouted(f) {
				routed[f.pkgPath] = true
			}
		}
		return sortedKeys(routed)
	case strings.HasPrefix(key.pkg, pageKeyPrefix):
		return w.routedScope(strings.TrimPrefix(key.pkg, pageKeyPrefix))
	case strings.HasPrefix(key.pkg, openKeyPrefix):
		if f := w.files[strings.TrimPrefix(key.pkg, openKeyPrefix)]; f != nil {
			return []string{f.pkgPath}
		}
		return nil
	}
	if key.pkg == "" {
		if f := w.files[key.file]; f != nil {
			return []string{f.pkgPath}
		}
		return nil
	}
	declaring := strings.TrimSuffix(key.pkg, "_test")
	// An embedded type names a field, which is used like any other member.
	if strings.Contains(key.name, ".") || w.isType(key) {
		// A field or method can be used without importing its package.
		return w.importers(declaring)
	}
	// Only a direct importer can name a package-level symbol.
	direct := map[string]bool{declaring: true}
	if w.packages()[declaring+"_test"] != nil {
		direct[declaring+"_test"] = true
	}
	for _, f := range w.files {
		for _, imp := range f.imports {
			if imp == declaring {
				direct[f.pkgPath] = true
			}
		}
	}
	return sortedKeys(direct)
}

func (w *wsIndex) isType(key symKey) bool {
	for _, f := range w.packages()[key.pkg] {
		for _, symbol := range f.symbols {
			if symbol.name == key.name && symbol.container == "" {
				switch symbol.kind {
				case kindStruct, kindInterface, kindClass:
					return true
				}
			}
		}
	}
	return false
}

func (w *wsIndex) checkAll(packages []string) []*wsChecked {
	var out []*wsChecked
	run := checkRun{}
	w.wanted, w.seen = map[string]bool{}, 0
	defer func() { w.wanted = nil }()
	for _, pkgPath := range packages {
		w.wanted[pkgPath] = true
	}
	for _, pkgPath := range packages {
		if w.cancelled() {
			break
		}
		if res := w.check(pkgPath, true, run); res != nil {
			out = append(out, res)
		}
	}
	return out
}

func references(results []*wsChecked, key symKey) []occurrence {
	var out []occurrence
	seen := map[string]bool{}
	for _, res := range results {
		for _, occ := range res.occurrences {
			id := occ.file.path + ":" + strconv.Itoa(occ.start)
			if occ.key == key && !seen[id] {
				seen[id] = true
				out = append(out, occ)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].file.path != out[j].file.path {
			return out[i].file.path < out[j].file.path
		}
		return out[i].start < out[j].start
	})
	return out
}

type importerFunc func(string) (*types.Package, error)

func (f importerFunc) Import(path string) (*types.Package, error) { return f(path) }

// externalImporter reads export data for dependencies outside the workspace,
// the same source internal/typeoracle uses.
type externalImporter struct {
	fset    *token.FileSet
	exports map[string]string
	tried   map[string]bool
	gc      types.Importer
}

func newExternalImporter(fset *token.FileSet) *externalImporter {
	e := &externalImporter{fset: fset}
	e.reset()
	return e
}

func (e *externalImporter) reset() {
	e.exports, e.tried = map[string]string{}, map[string]bool{}
	e.gc = importer.ForCompiler(e.fset, "gc", func(path string) (io.ReadCloser, error) {
		file, ok := e.exports[path]
		if !ok {
			return nil, fmt.Errorf("no export data for %q", path)
		}
		return os.Open(file)
	})
}

func (e *externalImporter) load(ctx context.Context, moduleDir string, paths []string) {
	var missing []string
	for _, p := range paths {
		if p != "C" && p != "unsafe" && !e.tried[p] && !strings.HasPrefix(p, "-") {
			e.tried[p] = true
			missing = append(missing, p)
		}
	}
	if len(missing) == 0 {
		return
	}
	cmd := exec.CommandContext(ctx, "go", append([]string{"list", "-e", "-export", "-deps", "-json=ImportPath,Export", "-buildvcs=false", "-mod=readonly", "--"}, missing...)...)
	cmd.Dir = moduleDir
	cmd.Env = append(os.Environ(), "GOWORK=off")
	out, err := cmd.Output()
	if ctx.Err() != nil {
		for _, p := range missing {
			delete(e.tried, p) // ask again next time
		}
		return
	}
	// Go 1.28 exits with status 1 when a listed package has a type error, also
	// with -e, but still prints every package.
	if exit, ok := err.(*exec.ExitError); err != nil && (!ok || exit.ExitCode() != 1) {
		return
	}
	decoder := json.NewDecoder(bytes.NewReader(out))
	for decoder.More() {
		var entry struct{ ImportPath, Export string }
		if decoder.Decode(&entry) != nil {
			return
		}
		if entry.Export != "" {
			e.exports[entry.ImportPath] = entry.Export
		}
	}
}

func (e *externalImporter) Import(path string) (*types.Package, error) {
	if path == "unsafe" {
		return types.Unsafe, nil
	}
	return e.gc.Import(path)
}
