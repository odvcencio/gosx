package lsp

import (
	"go/ast"
	"go/constant"
	goparser "go/parser"
	"go/token"
	"go/types"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// A file-routed page gets names it never imports: data, params, actionPath,
// <Scene3D> and whatever its module's Load and Bindings supply. The router's
// own names are read from the router's source (the version the workspace
// builds against), so this file holds no second list of them.

const (
	routerPackage = "m31labs.dev/gosx/route"

	routerKeyPkg  = "router" // bound by the router itself
	pageKeyPrefix = "page:"  // supplied by a string key in a .server.go file
	openKeyPrefix = "page?:" // read by a page whose data is built at run time

	kindRouter = "router"
	kindData   = "data"
)

type routerName struct {
	component bool
	function  bool // bound in env.funcs
	decl      Location
}

// routerNames reads the names the file router binds for moduleDir's pages.
func (w *wsIndex) routerNames(moduleDir string) map[string]routerName {
	var sources []*wsFile
	for _, f := range w.packages()[routerPackage] {
		if !f.isTest() && !f.excluded && f.sh == nil {
			sources = append(sources, f)
		}
	}
	stamp := ""
	for _, f := range sources {
		stamp += string(f.sum[:8])
	}
	key := moduleDir
	if len(sources) > 0 {
		key = "" // the workspace holds the router; edits to it count
	}
	if cached, ok := w.routers[key]; ok && cached.stamp == stamp {
		return cached.names
	}
	texts := map[string]string{}
	for _, f := range sources {
		texts[f.path] = f.text
	}
	if len(texts) == 0 {
		cmd := exec.CommandContext(w.context(), "go", "list", "-e", "-f", "{{.Dir}}", "-mod=readonly", routerPackage)
		cmd.Dir = moduleDir
		cmd.Env = append(os.Environ(), "GOWORK=off")
		out, err := cmd.Output()
		if w.context().Err() != nil {
			return nil
		}
		if dir := strings.TrimSpace(string(out)); err == nil && dir != "" {
			paths, _ := filepath.Glob(filepath.Join(dir, "*.go"))
			for _, path := range paths {
				if data, err := os.ReadFile(path); err == nil && !strings.HasSuffix(path, "_test.go") {
					texts[path] = string(data)
				}
			}
		}
	}
	names := parseRouterNames(texts)
	if w.routers == nil {
		w.routers = map[string]routerCache{}
	}
	w.routers[key] = routerCache{stamp: stamp, names: names}
	return names
}

type routerCache struct {
	stamp string
	names map[string]routerName
}

// parseRouterNames finds what the router binds: the keys of
// baseFileRenderValues, the env.values and env.funcs assignments that build a
// render environment, and the cases of writeBuiltinComponent.
func parseRouterNames(sources map[string]string) map[string]routerName {
	names := map[string]routerName{}
	paths := make([]string, 0, len(sources))
	for path := range sources {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, path := range paths {
		text := sources[path]
		fset := token.NewFileSet()
		file, _ := goparser.ParseFile(fset, path, text, goparser.SkipObjectResolution)
		if file == nil {
			continue
		}
		add := func(expr ast.Expr, component bool) {
			literal, ok := expr.(*ast.BasicLit)
			if !ok || literal.Kind != token.STRING {
				return
			}
			name, err := strconv.Unquote(literal.Value)
			if err != nil || !token.IsIdentifier(name) {
				return
			}
			if _, seen := names[name]; seen {
				return
			}
			start := fset.Position(literal.Pos()).Offset + 1
			names[name] = routerName{component: component, decl: Location{
				URI:   pathToURI(path),
				Range: Range{Start: positionForOffset(text, start), End: positionForOffset(text, start+len(name))},
			}}
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				switch fn.Name.Name {
				case "baseFileRenderValues":
					if ret, ok := n.(*ast.ReturnStmt); ok && len(ret.Results) == 1 {
						if literal, ok := ret.Results[0].(*ast.CompositeLit); ok {
							for _, element := range literal.Elts {
								if kv, ok := element.(*ast.KeyValueExpr); ok {
									add(kv.Key, false)
								}
							}
						}
						return false
					}
				case "newFileRenderEnv", "registerBaseFileFuncs":
					if assign, ok := n.(*ast.AssignStmt); ok {
						for _, left := range assign.Lhs {
							if index, ok := left.(*ast.IndexExpr); ok {
								add(index.Index, false)
								if from, ok := index.X.(*ast.SelectorExpr); ok && from.Sel.Name == "funcs" {
									if literal, ok := index.Index.(*ast.BasicLit); ok {
										if name, err := strconv.Unquote(literal.Value); err == nil {
											entry := names[name]
											entry.function = true
											names[name] = entry
										}
									}
								}
							}
						}
					}
				case "writeBuiltinComponent":
					if clause, ok := n.(*ast.CaseClause); ok {
						for _, expr := range clause.List {
							add(expr, true)
						}
					}
				}
				return true
			})
		}
	}
	return names
}

// isRouted reports whether the file router renders f with a module's data.
func (w *wsIndex) isRouted(f *wsFile) bool {
	if f.sh == nil {
		return false
	}
	switch stem := strings.TrimSuffix(filepath.Base(f.path), ".gsx"); stem {
	case "page", "layout", "not-found", "error":
		return true
	default:
		return w.files[filepath.Join(filepath.Dir(f.path), stem+".server.go")] != nil
	}
}

// serverChain lists the module files whose Load data reaches page, outermost
// layout first.
func (w *wsIndex) serverChain(page *wsFile) []*wsFile {
	var chain []*wsFile
	own := strings.TrimSuffix(page.path, ".gsx") + ".server.go"
	for dir := filepath.Dir(page.path); w.contains(dir); dir = filepath.Dir(dir) {
		layout := w.files[filepath.Join(dir, "layout.server.go")]
		if layout != nil && layout.path != own {
			chain = append([]*wsFile{layout}, chain...)
		}
		if filepath.Dir(dir) == dir {
			break
		}
	}
	if server := w.files[own]; server != nil {
		chain = append(chain, server)
	}
	return chain
}

// shape is what is known about a value a module supplies.
type shape struct {
	typ      types.Type // a type known as a whole
	keys     map[string]*shapeKey
	elements *shape // of a slice literal
	open     string // why some keys may be unknown
}

type shapeKey struct {
	field     *types.Var // a struct field merged into a map; no suppliers
	suppliers []supplier
	value     *shape
}

type supplier struct {
	file       *wsFile
	start, end int
}

func (s *shape) merge(other *shape) {
	if other == nil {
		return
	}
	if s.typ == nil {
		s.typ = other.typ
	}
	if s.open == "" {
		s.open = other.open
	}
	if other.elements != nil {
		if s.elements == nil {
			s.elements = &shape{}
		}
		s.elements.merge(other.elements)
	}
	for name, key := range other.keys {
		if s.keys == nil {
			s.keys = map[string]*shapeKey{}
		}
		if s.keys[name] == nil {
			s.keys[name] = &shapeKey{value: &shape{}}
		}
		if key.field != nil {
			s.keys[name].field = key.field
		}
		s.keys[name].suppliers = append(s.keys[name].suppliers, key.suppliers...)
		s.keys[name].value.merge(key.value)
	}
}

// flatten turns a struct shape into keys that are its fields.
func (s *shape) flatten() {
	if s.keys != nil || s.typ == nil {
		return
	}
	fields := derefStructType(s.typ)
	if fields == nil {
		return
	}
	s.keys, s.typ = map[string]*shapeKey{}, nil
	for i := 0; i < fields.NumFields(); i++ {
		if field := fields.Field(i); field.Exported() {
			s.keys[field.Name()] = &shapeKey{field: field, value: &shape{typ: field.Type()}}
		}
	}
}

// serverPackage is a type-checked module package, without the .gsx shadows'
// routed names.
type serverPackage struct {
	fingerprint string
	pkg         *types.Package
	info        *types.Info
	files       []*wsFile
}

type shapeReader struct {
	w     *wsIndex
	pkg   *serverPackage
	depth int
}

func (r *shapeReader) position(pos token.Pos) int {
	return r.w.fset.PositionFor(pos, false).Offset
}

func (r *shapeReader) fileOf(pos token.Pos) *wsFile {
	name := r.w.fset.PositionFor(pos, false).Filename
	for _, f := range r.pkg.files {
		if f.path == name {
			return f
		}
	}
	return nil
}

func (r *shapeReader) where(pos token.Pos) string {
	p := r.w.fset.PositionFor(pos, false)
	return filepath.Base(p.Filename) + ":" + strconv.Itoa(p.Line)
}

// function reads what fn returns as its first result.
func (r *shapeReader) function(body *ast.BlockStmt) *shape {
	out := &shape{}
	ast.Inspect(body, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.FuncLit:
			return false
		case *ast.ReturnStmt:
			if len(n.Results) > 0 {
				out.merge(r.value(n.Results[0], body))
			} else {
				out.open = "a bare return in " + r.where(n.Pos())
			}
		}
		return true
	})
	return out
}

func (r *shapeReader) declaredFunc(expr ast.Expr) *ast.FuncDecl {
	id, ok := expr.(*ast.Ident)
	if !ok {
		return nil
	}
	obj, ok := r.pkg.info.Uses[id].(*types.Func)
	if !ok {
		return nil
	}
	for _, f := range r.pkg.files {
		for _, decl := range f.ast.Decls {
			if fn, ok := decl.(*ast.FuncDecl); ok && r.pkg.info.Defs[fn.Name] == obj {
				return fn
			}
		}
	}
	return nil
}

func (r *shapeReader) value(expr ast.Expr, body *ast.BlockStmt) *shape {
	if r.depth > 8 {
		return &shape{open: "values nested too deeply"}
	}
	r.depth++
	defer func() { r.depth-- }()
	expr = ast.Unparen(expr)
	typed := r.pkg.info.Types[expr]
	if typed.IsNil() {
		return &shape{}
	}
	switch e := expr.(type) {
	case *ast.CompositeLit:
		if typed.Type == nil {
			break
		}
		switch t := typed.Type.Underlying().(type) {
		case *types.Map:
			return r.mapLiteral(e, body)
		case *types.Slice:
			if _, known := t.Elem().Underlying().(*types.Struct); known {
				break
			}
			elements := &shape{}
			for _, element := range e.Elts {
				elements.merge(r.value(element, body))
			}
			if elements.keys != nil {
				return &shape{elements: elements}
			}
		}
	case *ast.CallExpr:
		if fn := r.declaredFunc(e.Fun); fn != nil && fn.Body != nil {
			return r.function(fn.Body)
		}
	case *ast.Ident:
		if local, ok := r.pkg.info.Uses[e].(*types.Var); ok && body != nil && local.Pos() >= body.Pos() && local.Pos() < body.End() {
			if _, isMap := local.Type().Underlying().(*types.Map); isMap {
				return r.localMap(local, body)
			}
		}
	}
	return r.opaque(typed.Type, expr.Pos())
}

// opaque is a value known only by its type.
func (r *shapeReader) opaque(t types.Type, pos token.Pos) *shape {
	if t == nil {
		return &shape{open: "a value of unknown type at " + r.where(pos)}
	}
	switch u := t.Underlying().(type) {
	case *types.Map, *types.Interface:
		return &shape{open: "a map or value built at run time at " + r.where(pos)}
	case *types.Slice:
		if _, dynamic := u.Elem().Underlying().(*types.Map); dynamic {
			return &shape{typ: types.Default(t), open: "rows built at run time at " + r.where(pos)}
		}
	}
	return &shape{typ: types.Default(t)}
}

func (r *shapeReader) mapLiteral(literal *ast.CompositeLit, body *ast.BlockStmt) *shape {
	out := &shape{keys: map[string]*shapeKey{}}
	for _, element := range literal.Elts {
		if kv, ok := element.(*ast.KeyValueExpr); ok {
			r.addKey(out, kv.Key, kv.Value, body)
		}
	}
	return out
}

func (r *shapeReader) addKey(out *shape, key, value ast.Expr, body *ast.BlockStmt) {
	constantValue := r.pkg.info.Types[key].Value
	literal, isLiteral := ast.Unparen(key).(*ast.BasicLit)
	file := r.fileOf(key.Pos())
	if constantValue == nil || constantValue.Kind() != constant.String || !isLiteral || file == nil {
		out.open = "a key computed at " + r.where(key.Pos())
		return
	}
	name := constant.StringVal(constantValue)
	if !token.IsIdentifier(name) {
		return // .gsx cannot select it
	}
	start := r.position(literal.Pos()) + 1
	entry := &shape{keys: map[string]*shapeKey{name: {
		suppliers: []supplier{{file: file, start: start, end: start + len(name)}},
		value:     r.value(value, body),
	}}}
	out.merge(entry)
}

// localMap follows a map variable: its literal, then every m["key"] = value.
func (r *shapeReader) localMap(local *types.Var, body *ast.BlockStmt) *shape {
	out := &shape{}
	is := func(expr ast.Expr) bool {
		id, ok := ast.Unparen(expr).(*ast.Ident)
		return ok && (r.pkg.info.Uses[id] == local || r.pkg.info.Defs[id] == local)
	}
	ast.Inspect(body, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.AssignStmt:
			for i, left := range n.Lhs {
				if index, ok := left.(*ast.IndexExpr); ok && is(index.X) && len(n.Rhs) == len(n.Lhs) {
					r.addKey(out, index.Index, n.Rhs[i], body)
				} else if is(left) {
					if len(n.Rhs) != len(n.Lhs) {
						out.open = "a map assigned at " + r.where(n.Pos())
						continue
					}
					if call, ok := n.Rhs[i].(*ast.CallExpr); ok {
						if id, ok := call.Fun.(*ast.Ident); ok && id.Name == "make" {
							continue
						}
					}
					out.merge(r.value(n.Rhs[i], body))
				}
			}
		case *ast.ValueSpec:
			for i, name := range n.Names {
				if is(name) && i < len(n.Values) {
					out.merge(r.value(n.Values[i], body))
				}
			}
		case *ast.CallExpr:
			for _, argument := range n.Args {
				if is(argument) {
					out.open = "a function that may add keys, called at " + r.where(n.Pos())
				}
			}
		}
		return true
	})
	return out
}

// serverCheck type checks the package of one module file.
func (w *wsIndex) serverCheck(server *wsFile) *serverPackage {
	files := w.packageFiles(server.pkgPath, false)
	var fingerprint strings.Builder
	for _, f := range files {
		fingerprint.WriteString(f.path)
		fingerprint.Write(f.sum[:8])
	}
	if old := w.servers[server.pkgPath]; old != nil && old.fingerprint == fingerprint.String() {
		return old
	}
	out := &serverPackage{fingerprint: fingerprint.String(), files: files, info: &types.Info{
		Types: map[ast.Expr]types.TypeAndValue{},
		Defs:  map[*ast.Ident]types.Object{},
		Uses:  map[*ast.Ident]types.Object{},
	}}
	// Dependencies only need their exports. Checking them shallow also keeps
	// them from binding routed names, which would come back here for ever when
	// a module's package imports the pages below it.
	wanted := w.wanted
	w.wanted = map[string]bool{}
	deps, _, external := w.dependencies(server.pkgPath, files, checkRun{})
	w.wanted = wanted
	if w.cancelled() {
		return nil
	}
	w.loadExternal(server.path, external, w.packages())
	syntax := make([]*ast.File, 0, len(files)+1)
	for _, f := range files {
		syntax = append(syntax, f.ast)
	}
	if prelude := w.prelude(files); prelude != nil {
		syntax = append(syntax, prelude)
	}
	config := types.Config{FakeImportC: true, Error: func(error) {}, Importer: importerFunc(func(imp string) (*types.Package, error) {
		if pkg := deps[imp]; pkg != nil {
			return pkg, nil
		}
		return w.ext.Import(imp)
	})}
	out.pkg, _ = config.Check(server.pkgPath, w.fset, syntax, out.info)
	if w.servers == nil {
		w.servers = map[string]*serverPackage{}
	}
	w.servers[server.pkgPath] = out
	return out
}

// moduleShapes reads the data and the named bindings one module file supplies.
func (w *wsIndex) moduleShapes(server *wsFile) (data *shape, bindings map[string]*shapeKey) {
	checked := w.serverCheck(server)
	if checked == nil {
		return &shape{}, nil
	}
	if checked.pkg != nil {
		w.ownFields(checked.pkg)
	}
	var file *wsFile
	for _, f := range checked.files {
		if f.path == server.path {
			file = f
		}
	}
	if file == nil {
		return &shape{open: filepath.Base(server.path) + " is not built here"}, nil
	}
	r := &shapeReader{w: w, pkg: checked}
	data = &shape{}
	bindings = map[string]*shapeKey{}
	ast.Inspect(file.ast, func(n ast.Node) bool {
		kv, ok := n.(*ast.KeyValueExpr)
		if !ok {
			return true
		}
		field, ok := kv.Key.(*ast.Ident)
		if !ok || field.Name != "Load" && field.Name != "Bindings" {
			return true
		}
		var body *ast.BlockStmt
		if literal, ok := kv.Value.(*ast.FuncLit); ok {
			body = literal.Body
		} else if fn := r.declaredFunc(kv.Value); fn != nil {
			body = fn.Body
		}
		if body == nil {
			if field.Name == "Load" {
				data.open = "a Load function declared elsewhere, at " + r.where(kv.Pos())
			}
			return true
		}
		if field.Name == "Load" {
			data.merge(r.function(body))
			return true
		}
		// Bindings returns FileTemplateBindings{Values: {...}, ...}.
		ast.Inspect(body, func(n ast.Node) bool {
			group, ok := n.(*ast.KeyValueExpr)
			if !ok {
				return true
			}
			id, ok := group.Key.(*ast.Ident)
			if !ok || id.Name != "Values" && id.Name != "Funcs" && id.Name != "Components" {
				return true
			}
			bound := r.value(group.Value, body)
			for name, key := range bound.keys {
				bindings[name] = key
			}
			return false
		})
		return true
	})
	return data, bindings
}

func (w *wsIndex) ownFields(pkg *types.Package) {
	if w.owners == nil {
		w.owners, w.owned = map[*types.Var]symKey{}, map[*types.Package]bool{}
	}
	fieldOwners(pkg, w.owners)
	for _, imported := range pkg.Imports() {
		fieldOwners(imported, w.owners)
	}
}

// pageData is the data and bindings one routed file sees.
type pageData struct {
	data     *shape
	bindings map[string]*shapeKey
	chain    []*wsFile
	// open says why other code may also supply a key.
	open map[symKey]string
}

func (w *wsIndex) pageData(page *wsFile) *pageData {
	out := &pageData{data: &shape{}, bindings: map[string]*shapeKey{}, chain: w.serverChain(page), open: map[symKey]string{}}
	var loads []*shape
	contributions := 0
	for _, server := range out.chain {
		data, bindings := w.moduleShapes(server)
		loads = append(loads, data)
		if data.typ != nil || data.keys != nil {
			contributions++
		}
		for name, key := range bindings {
			out.bindings[name] = key
		}
	}
	for _, data := range loads {
		// When several modules supply data the router merges them into one
		// map, a struct's exported fields becoming its keys.
		if contributions > 1 {
			data.flatten()
		}
		// A nearer module replaces a key, as merged route data does.
		for name := range data.keys {
			delete(out.data.keys, name)
		}
		out.data.merge(data)
	}
	return out
}

// dataType turns a shape into a Go type whose fields are the supplied keys, so
// go/types resolves data.key and ranges over rows.
func (w *wsIndex) dataType(pkg *types.Package, s *shape, prefix string, page *pageData) types.Type {
	anyType := types.Universe.Lookup("any").Type()
	switch {
	case s == nil:
		return anyType
	case s.keys != nil:
		names := make([]string, 0, len(s.keys))
		for name := range s.keys {
			names = append(names, name)
		}
		sort.Strings(names)
		var fields []*types.Var
		for _, name := range names {
			key := s.keys[name]
			if len(key.suppliers) == 0 {
				fields = append(fields, key.field)
				continue
			}
			path := prefix + "." + name
			id := symKey{pkg: pageKeyPrefix + key.suppliers[0].file.path, name: path}
			field := types.NewField(token.NoPos, pkg, name, w.dataType(pkg, key.value, path, page), false)
			w.owners[field] = id
			if s.open != "" {
				page.open[id] = s.open
			}
			fields = append(fields, field)
		}
		return types.NewStruct(fields, nil)
	case s.elements != nil:
		return types.NewSlice(w.dataType(pkg, s.elements, prefix+"[]", page))
	case s.typ != nil:
		return s.typ
	}
	return anyType
}

// declaredNames are the names a file declares for itself; the router's names
// never replace them.
func declaredNames(file *ast.File) map[string]bool {
	out := map[string]bool{}
	add := func(exprs ...ast.Expr) {
		for _, expr := range exprs {
			if id, ok := expr.(*ast.Ident); ok {
				out[id.Name] = true
			}
		}
	}
	ast.Inspect(file, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.AssignStmt:
			if n.Tok == token.DEFINE {
				add(n.Lhs...)
			}
		case *ast.RangeStmt:
			if n.Tok == token.DEFINE {
				add(n.Key, n.Value)
			}
		case *ast.ValueSpec:
			for _, name := range n.Names {
				add(name)
			}
		case *ast.Field:
			for _, name := range n.Names {
				add(name)
			}
		}
		return true
	})
	return out
}

// bindRouter declares the routed names of res's pages in pkg. The names differ
// from page to page, so each file's references are renamed to private package
// variables while it is checked. The returned function restores them.
func (w *wsIndex) bindRouter(res *wsChecked, pkg *types.Package, files []*wsFile) func() {
	var renamed []*ast.Ident
	var names []string
	for n, f := range files {
		if !w.isRouted(f) {
			continue
		}
		router := w.routerNames(w.moduleDir(f.path))
		if router == nil {
			continue
		}
		page := w.pageData(f)
		if w.cancelled() {
			break
		}
		if w.owners == nil {
			w.owners, w.owned = map[*types.Var]symKey{}, map[*types.Package]bool{}
		}
		declared := declaredNames(f.ast)
		skip := map[*ast.Ident]bool{f.ast.Name: true}
		ast.Inspect(f.ast, func(node ast.Node) bool {
			switch node := node.(type) {
			case *ast.SelectorExpr:
				skip[node.Sel] = true
			case *ast.KeyValueExpr:
				if id, ok := node.Key.(*ast.Ident); ok {
					skip[id] = true
				}
			}
			return true
		})
		injected := map[string]types.Object{}
		bind := func(name string) types.Object {
			if obj, done := injected[name]; done {
				return obj
			}
			var key symKey
			var typ types.Type
			kind := kindRouter
			anyType := types.Universe.Lookup("any").Type()
			callable := types.NewSignatureType(nil, nil, nil,
				types.NewTuple(types.NewVar(token.NoPos, pkg, "", types.NewSlice(anyType))),
				types.NewTuple(types.NewVar(token.NoPos, pkg, "", anyType)), true)
			switch bound, isBound := page.bindings[name]; {
			case isBound:
				kind = kindData
				key = symKey{pkg: pageKeyPrefix + bound.suppliers[0].file.path, name: "bind." + name}
				if isComponentTag(name) || bound.value.typ != nil && isFunc(bound.value.typ) {
					typ = callable
				} else {
					typ = w.dataType(pkg, bound.value, "bind."+name, page)
				}
			case declared[name] || pkg.Scope().Lookup(name) != nil:
				return nil
			default:
				builtin, ok := router[name]
				if !ok || types.Universe.Lookup(name) != nil {
					return nil
				}
				key = symKey{pkg: routerKeyPkg, name: name}
				switch {
				case builtin.component, builtin.function:
					typ = callable
				case name == "data":
					typ = w.dataType(pkg, page.data, "data", page)
				default:
					typ = anyType
				}
			}
			obj := types.NewVar(token.NoPos, pkg, "_gsx"+strconv.Itoa(n)+"_"+name, typ)
			pkg.Scope().Insert(obj)
			injected[name] = obj
			res.injected[obj] = occurrence{key: key, kind: kind}
			if name == "data" && key.pkg == routerKeyPkg {
				res.dataRoots[obj] = f
			}
			return obj
		}
		ast.Inspect(f.ast, func(node ast.Node) bool {
			id, ok := node.(*ast.Ident)
			if !ok || skip[id] {
				return true
			}
			if obj := bind(id.Name); obj != nil {
				renamed, names = append(renamed, id), append(names, id.Name)
				id.Name = obj.Name()
			}
			return true
		})
		// <Each> and <If> are built-ins that leave no identifier behind.
		for _, tag := range f.sh.builtins {
			if builtin, ok := router[tag.name]; ok && builtin.component {
				res.occurrences = append(res.occurrences, occurrence{
					key: symKey{pkg: routerKeyPkg, name: tag.name}, kind: kindRouter,
					file: f, start: tag.start, end: tag.end,
				})
			}
		}
		// The string keys are where page data is declared.
		var declare func(s *shape, prefix string)
		declare = func(s *shape, prefix string) {
			if s == nil {
				return
			}
			for name, key := range s.keys {
				if len(key.suppliers) == 0 {
					continue
				}
				path := prefix + "." + name
				id := symKey{pkg: pageKeyPrefix + key.suppliers[0].file.path, name: path}
				for _, at := range key.suppliers {
					res.occurrences = append(res.occurrences, occurrence{key: id, kind: kindData, file: at.file, start: at.start, end: at.end, decl: true, write: true})
				}
				declare(key.value, path)
			}
			declare(s.elements, prefix+"[]")
		}
		declare(page.data, "data")
		declare(&shape{keys: page.bindings}, "bind")
		for key, why := range page.open {
			res.open[key] = why
		}
		res.chains[f.path] = page.chain
	}
	return func() {
		for i, id := range renamed {
			id.Name = names[i]
		}
	}
}

func isFunc(t types.Type) bool {
	_, ok := t.Underlying().(*types.Signature)
	return ok
}

// collectOpenData records data.key where the key is not known, so references
// can list the uses in the page.
func collectOpenData(res *wsChecked, f *wsFile, fset *token.FileSet) {
	ast.Inspect(f.ast, func(n ast.Node) bool {
		selector, ok := n.(*ast.SelectorExpr)
		if !ok || res.info.Uses[selector.Sel] != nil {
			return true
		}
		root, ok := selector.X.(*ast.Ident)
		if !ok || res.dataRoots[res.info.Uses[root]] != f {
			return true
		}
		if start, ok := f.sourceOffset(fset, selector.Sel.Pos(), len(selector.Sel.Name)); ok {
			res.occurrences = append(res.occurrences, occurrence{
				key: symKey{pkg: openKeyPrefix + f.path, name: "data." + selector.Sel.Name}, kind: kindData,
				file: f, start: start, end: start + len(selector.Sel.Name),
			})
		}
		return true
	})
}

// routedScope is the packages that can read a page key: the module's package
// and every package with pages below it.
func (w *wsIndex) routedScope(serverPath string) []string {
	dir := filepath.Dir(serverPath) + string(filepath.Separator)
	seen := map[string]bool{}
	for path, f := range w.files {
		if strings.HasPrefix(path, dir) && f.sh != nil {
			seen[f.pkgPath] = true
		}
	}
	if f := w.files[serverPath]; f != nil {
		seen[f.pkgPath] = true
	}
	// A layout above reads the data of the pages below it.
	for above := filepath.Dir(filepath.Dir(serverPath)); w.contains(above); above = filepath.Dir(above) {
		if f := w.files[filepath.Join(above, "layout.gsx")]; f != nil {
			seen[f.pkgPath] = true
		}
		if above == filepath.Dir(above) {
			break
		}
	}
	return sortedKeys(seen)
}

func sortedKeys(set map[string]bool) []string {
	out := make([]string, 0, len(set))
	for key := range set {
		out = append(out, key)
	}
	sort.Strings(out)
	return out
}

// otherKeyUse finds code in a module's package that reads the key by name,
// which a rename cannot update safely.
func (w *wsIndex) otherKeyUse(serverPath, name string, refs []occurrence) string {
	server := w.files[serverPath]
	if server == nil {
		return ""
	}
	supplied := map[string]bool{}
	for _, ref := range refs {
		supplied[ref.file.path+":"+strconv.Itoa(ref.start)] = true
	}
	found := ""
	check := func(expr ast.Expr) {
		literal, ok := expr.(*ast.BasicLit)
		if !ok || literal.Kind != token.STRING || found != "" {
			return
		}
		position := w.fset.PositionFor(literal.Pos(), false)
		value, err := strconv.Unquote(literal.Value)
		if err != nil || value != name {
			return
		}
		offset, line := position.Offset+1, position.Line
		if f := w.files[position.Filename]; f != nil && f.sh != nil {
			// Positions are in the Go form; report the authored line.
			source, ok := f.sh.toSource(offset, len(name))
			if !ok {
				source = 0
			}
			offset, line = source, positionForOffset(f.text, source).Line+1
		}
		if !supplied[position.Filename+":"+strconv.Itoa(offset)] {
			found = filepath.Base(position.Filename) + ":" + strconv.Itoa(line)
		}
	}
	files := w.packageFiles(server.pkgPath, false)
	// Markup can read by name too, in any package that sees the key.
	for _, pkgPath := range w.routedScope(serverPath) {
		for _, f := range w.packageFiles(pkgPath, false) {
			if f.sh != nil && pkgPath != server.pkgPath {
				files = append(files, f)
			}
		}
	}
	for _, f := range files {
		ast.Inspect(f.ast, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.IndexExpr:
				check(n.Index)
			case *ast.CallExpr:
				for _, argument := range n.Args {
					check(argument)
				}
			}
			return true
		})
	}
	return found
}
