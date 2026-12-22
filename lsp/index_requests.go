package lsp

import (
	"errors"
	"fmt"
	"go/ast"
	"go/scanner"
	"go/token"
	"go/types"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

type documentHighlight struct {
	Range Range `json:"range"`
	Kind  int   `json:"kind"` // 2 read, 3 write
}

type workspaceEdit struct {
	Changes map[string][]textEdit `json:"changes"`
}

type prepareRenameResult struct {
	Range       Range  `json:"range"`
	Placeholder string `json:"placeholder"`
}

type workspaceSymbol struct {
	Name          string   `json:"name"`
	Kind          int      `json:"kind"`
	Location      Location `json:"location"`
	ContainerName string   `json:"containerName,omitempty"`
}

type wsSymbol struct {
	name      string
	container string
	kind      int
	start     int
	end       int
}

func (w *wsIndex) offsetAt(file string, pos Position) (int, bool) {
	f := w.files[filepath.Clean(file)]
	if f == nil {
		return 0, false
	}
	return positionOffset(f.text, pos), true
}

func (w *wsIndex) lookup(file string, pos Position) (occurrence, bool) {
	offset, ok := w.offsetAt(file, pos)
	if !ok {
		return occurrence{}, false
	}
	return w.symbolAt(file, offset)
}

func (w *wsIndex) references(file string, pos Position, includeDeclaration bool) []Location {
	out := []Location{}
	at, ok := w.lookup(file, pos)
	if !ok {
		return out
	}
	if at.key.pkg == routerKeyPkg && includeDeclaration {
		out = append(out, w.routerNames(w.moduleDir(file))[at.key.name].decl)
	}
	for _, occ := range references(w.checkAll(w.scope(at.key)), at.key) {
		if occ.decl && !includeDeclaration {
			continue
		}
		out = append(out, Location{URI: pathToURI(occ.file.path), Range: occ.file.rangeAt(occ.start, occ.end)})
	}
	return out
}

func (w *wsIndex) highlights(file string, pos Position) []documentHighlight {
	out := []documentHighlight{}
	at, ok := w.lookup(file, pos)
	if !ok {
		return out
	}
	f := w.files[filepath.Clean(file)]
	res := w.check(f.pkgPath, true, checkRun{})
	for _, occ := range references([]*wsChecked{res}, at.key) {
		if occ.file.path != f.path {
			continue
		}
		kind := 2
		if occ.write {
			kind = 3
		}
		out = append(out, documentHighlight{Range: f.rangeAt(occ.start, occ.end), Kind: kind})
	}
	return out
}

// renameTarget resolves the symbol under the cursor and refuses the ones a
// rename cannot cover.
func (w *wsIndex) renameTarget(file string, pos Position) (occurrence, []*wsChecked, []occurrence, error) {
	at, ok := w.lookup(file, pos)
	if !ok {
		f := w.files[filepath.Clean(file)]
		if f != nil && f.broken {
			return at, nil, nil, fmt.Errorf("cannot rename: %s has a syntax error", filepath.Base(f.path))
		}
		return at, nil, nil, errors.New("cannot rename: there is no renameable symbol here")
	}
	switch {
	case at.key.pkg == routerKeyPkg:
		return at, nil, nil, fmt.Errorf("cannot rename %s: the file router binds this name", at.key.shortName())
	case strings.HasPrefix(at.key.pkg, openKeyPrefix):
		return at, nil, nil, fmt.Errorf("cannot rename %s: data in %s is built at run time, so the key that supplies data.%s is not known",
			at.key.shortName(), filepath.Base(at.file.path), at.key.shortName())
	}
	results := w.checkAll(w.scope(at.key))
	refs := references(results, at.key)
	for _, res := range results {
		if why := res.open[at.key]; why != "" {
			return at, nil, nil, fmt.Errorf("cannot rename %s: it may also be supplied by %s", at.key.shortName(), why)
		}
	}
	if server, ok := strings.CutPrefix(at.key.pkg, pageKeyPrefix); ok {
		if where := w.otherKeyUse(server, at.key.shortName(), refs); where != "" {
			return at, nil, nil, fmt.Errorf("cannot rename %s: %s reads it by name", at.key.shortName(), where)
		}
	}
	declared := false
	for _, ref := range refs {
		declared = declared || ref.decl
	}
	if !declared {
		return at, nil, nil, fmt.Errorf("cannot rename %s: it is declared outside the workspace or in a generated file", at.key.shortName())
	}
	for _, ref := range refs {
		if ref.file.generated {
			return at, nil, nil, fmt.Errorf("cannot rename %s: %s is a generated file that uses it", at.key.shortName(), filepath.Base(ref.file.path))
		}
	}
	return at, results, refs, nil
}

func (k symKey) shortName() string {
	if i := strings.LastIndex(k.name, "."); i >= 0 {
		return k.name[i+1:]
	}
	return k.name
}

func (w *wsIndex) prepareRename(file string, pos Position) (*prepareRenameResult, error) {
	at, _, _, err := w.renameTarget(file, pos)
	if err != nil {
		return nil, err
	}
	return &prepareRenameResult{Range: at.file.rangeAt(at.start, at.end), Placeholder: at.file.text[at.start:at.end]}, nil
}

func (w *wsIndex) rename(file string, pos Position, newName string) (*workspaceEdit, error) {
	at, results, refs, err := w.renameTarget(file, pos)
	if err != nil {
		return nil, err
	}
	old := at.key.shortName()
	edit := &workspaceEdit{Changes: map[string][]textEdit{}}
	if newName == old {
		return edit, nil
	}
	if !token.IsIdentifier(newName) || newName == "_" || types.Universe.Lookup(newName) != nil {
		return nil, fmt.Errorf("cannot rename: %q is not a valid name", newName)
	}
	if err := w.checkRename(at, results, refs, newName); err != nil {
		return nil, err
	}

	edits := map[string][]byteEdit{}
	for _, ref := range refs {
		text := newName
		if ref.attr && ref.file.text[ref.start:ref.end] != old {
			// Keep the author's lower-case attribute spelling.
			text = lowerCamel(newName)
		}
		edits[ref.file.path] = append(edits[ref.file.path], byteEdit{ref.start, ref.end, text})
	}
	if err := w.context().Err(); err != nil {
		return nil, err
	}
	if err := w.verifyRename(results, edits); err != nil {
		return nil, fmt.Errorf("cannot rename %s to %s: %w", old, newName, err)
	}
	for path, list := range edits {
		f := w.files[path]
		for _, e := range list {
			edit.Changes[pathToURI(path)] = append(edit.Changes[pathToURI(path)], textEdit{Range: f.rangeAt(e.start, e.end), NewText: e.text})
		}
	}
	return edit, nil
}

type byteEdit struct {
	start, end int
	text       string
}

// checkRename catches what type checking the result would not explain well.
func (w *wsIndex) checkRename(at occurrence, results []*wsChecked, refs []occurrence, newName string) error {
	old := at.key.shortName()
	member := strings.Contains(at.key.name, ".") && at.key.pkg != ""
	for _, ref := range refs {
		if ref.decl && ref.kind == "function" && isComponentTag(old) && ref.file.sh != nil && !isComponentTag(newName) {
			return fmt.Errorf("cannot rename: component %s must keep an upper-case first letter", old)
		}
	}
	for _, res := range results {
		if res.pkg == nil || res.pkg.Path() != at.key.pkg {
			continue
		}
		if member {
			owner := at.key.name[:strings.LastIndex(at.key.name, ".")]
			if typeName, ok := res.pkg.Scope().Lookup(strings.Split(owner, ".")[0]).(*types.TypeName); ok && !strings.Contains(owner, ".") {
				if obj, _, _ := types.LookupFieldOrMethod(typeName.Type(), true, res.pkg, newName); obj != nil {
					return fmt.Errorf("cannot rename: %s already has a field or method %s", owner, newName)
				}
			}
		} else if res.pkg.Scope().Lookup(newName) != nil {
			return fmt.Errorf("cannot rename: %s is already declared in package %s", newName, res.pkg.Name())
		}
	}
	local := at.key.pkg == ""
	server, pageKey := strings.CutPrefix(at.key.pkg, pageKeyPrefix)
	if pageKey {
		sibling := at.key
		sibling.name = at.key.name[:strings.LastIndex(at.key.name, ".")+1] + newName
		for _, res := range results {
			if len(references([]*wsChecked{res}, sibling)) > 0 {
				return fmt.Errorf("cannot rename: the data already has a key %s", newName)
			}
		}
	}
	scope := map[string]bool{}
	for _, pkgPath := range w.scope(at.key) {
		scope[pkgPath] = true
	}
	for _, res := range results {
		for _, f := range res.files {
			if f.broken {
				return fmt.Errorf("cannot rename: %s has a syntax error", filepath.Base(f.path))
			}
		}
		for _, missed := range res.unresolved {
			name := missed.key.name
			if local && missed.file.path != at.key.file {
				continue
			}
			// A page whose data does not come from this module is unrelated.
			// A layout may still read a page's data.
			if chain, routed := res.chains[missed.file.path]; pageKey && routed && filepath.Base(missed.file.path) != "layout.gsx" {
				supplies := false
				for _, f := range chain {
					supplies = supplies || f.path == server
				}
				if !supplies {
					continue
				}
			}
			if name == old || member && (name == lowerCamel(old) || missed.attr && upperInitial(name) == old) {
				line := positionForOffset(missed.file.text, missed.start).Line + 1
				return fmt.Errorf("cannot rename: %s:%d uses %s but it does not type check", filepath.Base(missed.file.path), line, name)
			}
		}
	}
	if local {
		return nil
	}
	for _, f := range w.files {
		if f.excluded && scope[f.pkgPath] && mentionsIdentifier(f.text, old) {
			return fmt.Errorf("cannot rename: %s mentions %s but its build constraints exclude it here", filepath.Base(f.path), old)
		}
	}
	return nil
}

func mentionsIdentifier(source, name string) bool {
	fset := token.NewFileSet()
	var s scanner.Scanner
	s.Init(fset.AddFile("", -1, len(source)), []byte(source), nil, 0)
	for {
		_, tok, literal := s.Scan()
		if tok == token.EOF {
			return false
		}
		if tok == token.IDENT && literal == name {
			return true
		}
	}
}

// verifyRename applies the edits to a copy of the index and type checks it.
// Every identifier must still refer to the declaration it referred to before,
// and no new type error may appear. That catches collisions and capture by a
// shadowing name, not only the ones that fail to compile.
func (w *wsIndex) verifyRename(before []*wsChecked, edits map[string][]byteEdit) error {
	fork := &wsIndex{roots: w.roots, fset: w.fset, ext: w.ext, gen: w.gen, ctx: w.ctx, routers: w.routers, files: map[string]*wsFile{}, cache: map[string]*wsChecked{}}
	for path, f := range w.files {
		fork.files[path] = f
	}
	for key, res := range w.cache {
		fork.cache[key] = res
	}
	for path, list := range edits {
		sort.Slice(list, func(i, j int) bool { return list[i].start < list[j].start })
		text := w.files[path].text
		for i := len(list) - 1; i >= 0; i-- {
			text = text[:list[i].start] + list[i].text + text[list[i].end:]
		}
		fork.setText(path, text, false)
	}
	moved := func(path string, offset int) string {
		delta := 0
		for _, e := range edits[path] {
			if e.start < offset {
				delta += len(e.text) - (e.end - e.start)
			}
		}
		return path + ":" + strconv.Itoa(offset+delta)
	}
	same := func(path string, offset int) string { return path + ":" + strconv.Itoa(offset) }

	var packages []string
	seen := map[string]bool{}
	for _, res := range before {
		if path := res.files[0].pkgPath; !seen[path] {
			seen[path] = true
			packages = append(packages, path)
		}
	}
	after := fork.checkAll(packages)
	if err := w.context().Err(); err != nil {
		return err
	}
	w.parsed, w.checked = w.parsed+fork.parsed, w.checked+fork.checked

	bindings := func(results []*wsChecked, at func(string, int) string) map[string]string {
		declarations := map[symKey]string{}
		for _, res := range results {
			for _, occ := range res.occurrences {
				if occ.decl {
					declarations[occ.key] = at(occ.file.path, occ.start)
				}
			}
		}
		out := map[string]string{}
		for _, res := range results {
			for _, occ := range res.occurrences {
				target, ok := declarations[occ.key]
				if !ok {
					target = fmt.Sprint(occ.key)
				}
				out[at(occ.file.path, occ.start)] = target
			}
		}
		return out
	}
	var errorsBefore, errorsAfter []string
	for _, res := range before {
		errorsBefore = append(errorsBefore, res.errors...)
	}
	for _, res := range after {
		errorsAfter = append(errorsAfter, res.errors...)
	}
	if len(errorsAfter) > len(errorsBefore) {
		known := map[string]bool{}
		for _, message := range errorsBefore {
			known[message] = true
		}
		for _, message := range errorsAfter {
			if !known[message] {
				return fmt.Errorf("the result would not type check: %s", message)
			}
		}
		return errors.New("the result would not type check")
	}
	was, is := bindings(before, moved), bindings(after, same)
	for where, target := range was {
		if is[where] != target {
			colon := strings.LastIndex(where, ":")
			path := where[:colon]
			offset, _ := strconv.Atoi(where[colon+1:])
			line := positionForOffset(fork.files[path].text, offset).Line + 1
			return fmt.Errorf("the new name collides: a reference at %s:%d would change what it means", filepath.Base(path), line)
		}
	}
	if len(is) != len(was) {
		return errors.New("the new name collides with another symbol")
	}
	return nil
}

// LSP SymbolKind values.
const (
	kindClass     = 5
	kindMethod    = 6
	kindField     = 8
	kindInterface = 11
	kindVariable  = 13
	kindConstant  = 14
	kindStruct    = 23
)

// fileSymbols lists the declarations of one parsed file.
func fileSymbols(fset *token.FileSet, f *wsFile) []wsSymbol {
	var out []wsSymbol
	add := func(id *ast.Ident, container string, kind int) {
		if id == nil || id.Name == "_" || id.Name == "" {
			return
		}
		if start, ok := f.sourceOffset(fset, id.Pos(), len(id.Name)); ok {
			out = append(out, wsSymbol{name: id.Name, container: container, kind: kind, start: start, end: start + len(id.Name)})
		}
	}
	for _, decl := range f.ast.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			if d.Recv != nil && len(d.Recv.List) > 0 {
				add(d.Name, strings.TrimPrefix(exprString(d.Recv.List[0].Type), "*"), kindMethod)
			} else {
				add(d.Name, "", symbolKindFunction)
			}
		case *ast.GenDecl:
			for _, spec := range d.Specs {
				switch s := spec.(type) {
				case *ast.TypeSpec:
					switch t := s.Type.(type) {
					case *ast.StructType:
						add(s.Name, "", kindStruct)
						for _, field := range t.Fields.List {
							for _, name := range field.Names {
								add(name, s.Name.Name, kindField)
							}
						}
					case *ast.InterfaceType:
						add(s.Name, "", kindInterface)
					default:
						add(s.Name, "", kindClass)
					}
				case *ast.ValueSpec:
					kind := kindVariable
					if d.Tok == token.CONST {
						kind = kindConstant
					}
					for _, name := range s.Names {
						add(name, "", kind)
					}
				}
			}
		}
	}
	return out
}

const workspaceSymbolLimit = 500

// workspaceSymbols needs only parsed files, never type checking.
func (w *wsIndex) workspaceSymbols(query string) []workspaceSymbol {
	out := []workspaceSymbol{}
	paths := make([]string, 0, len(w.files))
	for path := range w.files {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	query = strings.ToLower(query)
	for _, path := range paths {
		f := w.files[path]
		for _, symbol := range f.symbols {
			if !subsequence(strings.ToLower(symbol.name), query) {
				continue
			}
			out = append(out, workspaceSymbol{
				Name: symbol.name, Kind: symbol.kind, ContainerName: symbol.container,
				Location: Location{URI: pathToURI(path), Range: f.rangeAt(symbol.start, symbol.end)},
			})
			if len(out) == workspaceSymbolLimit {
				return out
			}
		}
	}
	return out
}

func subsequence(name, query string) bool {
	i := 0
	for _, r := range name {
		if i < len(query) && strings.HasPrefix(query[i:], string(r)) {
			i += len(string(r))
		}
	}
	return i == len(query)
}

// definition is where the symbol under the cursor is declared, if the index
// knows.
func (w *wsIndex) definition(file string, pos Position) *Location {
	at, ok := w.lookup(file, pos)
	if !ok {
		return nil
	}
	if at.key.pkg == routerKeyPkg {
		decl := w.routerNames(w.moduleDir(file))[at.key.name].decl
		return &decl
	}
	for _, res := range w.checkAll(w.scope(at.key)) {
		for _, occ := range references([]*wsChecked{res}, at.key) {
			if occ.decl {
				return &Location{URI: pathToURI(occ.file.path), Range: occ.file.rangeAt(occ.start, occ.end)}
			}
		}
	}
	return nil
}
