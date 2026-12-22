package lsp

import (
	"bytes"
	"container/list"
	"context"
	"crypto/sha256"
	"fmt"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"m31labs.dev/gosx/internal/typeoracle"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/transpile"
)

type oracleCacheEntry struct {
	sourceHash [32]byte
	dirStamp   string
	session    *typeoracle.Session
	failed     bool
	lru        *list.Element
}

var (
	oracleCacheMu    sync.Mutex
	oracleCache      = make(map[string]oracleCacheEntry)
	oracleCacheOrder = list.New()
	stdlibFailUntil  = make(map[string]time.Time)
	stdlibImportWait = 400 * time.Millisecond
	oracleLoadWait   = 3 * time.Second
	stdlibImportFn   = func(path string) (*types.Package, error) {
		return importer.Default().Import(path)
	}
)

func loadOracleSession(path string, source []byte) *typeoracle.Session {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil
	}
	dir := filepath.Dir(abs)
	if !hasGoModAncestor(dir) {
		invalidateOracleDocument(abs)
		return nil
	}
	// Hash and check the same snapshot. A completion request commonly
	// arrives before the editor has saved its changes.
	gsx := strings.EqualFold(filepath.Ext(abs), ".gsx")
	if source == nil || !gsx {
		disk, err := os.ReadFile(abs)
		if err != nil || source != nil && !bytes.Equal(disk, source) {
			invalidateOracleDocument(abs)
			return nil
		}
		source = disk
	}
	sum := sha256.Sum256(source)
	stamp := directoryStamp(dir)

	oracleCacheMu.Lock()
	if cached, ok := oracleCache[abs]; ok && cached.sourceHash == sum && cached.dirStamp == stamp {
		if cached.lru != nil && oracleCacheOrder != nil {
			oracleCacheOrder.MoveToFront(cached.lru)
		}
		oracleCacheMu.Unlock()
		if cached.failed {
			return nil
		}
		return cached.session
	}
	if cached, ok := oracleCache[abs]; ok {
		if cached.dirStamp != stamp {
			invalidateOracleDirLocked(dir)
		} else {
			removeOracleCacheEntryLocked(abs)
		}
	}
	for cachedPath, cached := range oracleCache {
		if filepath.Dir(cachedPath) == dir && cached.dirStamp != stamp {
			removeOracleCacheEntryLocked(cachedPath)
		}
	}
	oracleCacheMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), oracleLoadWait)
	defer cancel()
	opts := typeoracle.Options{GOWORK: "off"}
	var sess *typeoracle.Session
	if gsx {
		var pkg *transpile.ParsedPackage
		pkg, err = transpile.LoadParsedPackageFromSource(abs, source)
		if err == nil {
			sess, err = typeoracle.LoadParsedPackage(ctx, dir, pkg, opts)
			pkg.Release()
		}
	} else {
		sess, err = typeoracle.LoadFileWithOptions(ctx, abs, opts)
	}
	if err != nil {
		oracleCacheMu.Lock()
		cacheOracleEntryLocked(abs, oracleCacheEntry{sourceHash: sum, dirStamp: stamp, failed: true})
		oracleCacheMu.Unlock()
		return nil
	}
	oracleCacheMu.Lock()
	cacheOracleEntryLocked(abs, oracleCacheEntry{sourceHash: sum, dirStamp: stamp, session: sess})
	oracleCacheMu.Unlock()
	return sess
}

const oracleCacheLimit = 64

// cacheOracleEntryLocked maintains an LRU list while oracleCacheMu is held.
func cacheOracleEntryLocked(path string, entry oracleCacheEntry) {
	if oracleCacheOrder == nil {
		oracleCacheOrder = list.New()
	}
	if existing, exists := oracleCache[path]; exists && existing.lru != nil {
		entry.lru = existing.lru
		oracleCacheOrder.MoveToFront(entry.lru)
	} else {
		entry.lru = oracleCacheOrder.PushFront(path)
	}
	oracleCache[path] = entry
	for oracleCacheOrder.Len() > oracleCacheLimit {
		oldest := oracleCacheOrder.Back()
		oldestPath := oldest.Value.(string)
		oracleCacheOrder.Remove(oldest)
		delete(oracleCache, oldestPath)
	}
}

func invalidateOracleDocument(path string) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return
	}
	oracleCacheMu.Lock()
	removeOracleCacheEntryLocked(abs)
	oracleCacheMu.Unlock()
}

func invalidateOracleDir(dir string) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return
	}
	oracleCacheMu.Lock()
	invalidateOracleDirLocked(abs)
	oracleCacheMu.Unlock()
}

func invalidateOracleDirLocked(dir string) {
	for path := range oracleCache {
		rel, err := filepath.Rel(dir, path)
		if err != nil || rel == ".." || filepath.IsAbs(rel) || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			continue
		}
		removeOracleCacheEntryLocked(path)
	}
}

func removeOracleCacheEntryLocked(path string) {
	if entry, ok := oracleCache[path]; ok {
		delete(oracleCache, path)
		if entry.lru != nil && oracleCacheOrder != nil {
			oracleCacheOrder.Remove(entry.lru)
		}
	}
}

func hasGoModAncestor(dir string) bool {
	cur := dir
	for i := 0; i < 16 && cur != "" && cur != string(filepath.Separator); i++ {
		if _, err := os.Stat(filepath.Join(cur, "go.mod")); err == nil {
			return true
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return false
}

func directoryStamp(dir string) string {
	moduleRoot := dir
	for cur := dir; cur != ""; cur = filepath.Dir(cur) {
		if _, err := os.Stat(filepath.Join(cur, "go.mod")); err == nil {
			moduleRoot = cur
			break
		}
		if filepath.Dir(cur) == cur {
			break
		}
	}
	roots := map[string]struct{}{moduleRoot: {}}
	addReplacements := func(data []byte, base string) {
		inReplace := false
		for _, line := range strings.Split(string(data), "\n") {
			line = strings.TrimSpace(strings.SplitN(line, "//", 2)[0])
			if line == "replace (" {
				inReplace = true
				continue
			}
			if inReplace && line == ")" {
				inReplace = false
				continue
			}
			if strings.HasPrefix(line, "replace ") {
				line = strings.TrimSpace(strings.TrimPrefix(line, "replace "))
			} else if !inReplace {
				continue
			}
			fields := strings.Fields(line)
			for i, field := range fields {
				if field != "=>" || i+1 >= len(fields) {
					continue
				}
				candidate := strings.Trim(fields[i+1], "\"`")
				if filepath.IsAbs(candidate) || strings.HasPrefix(candidate, ".") {
					if !filepath.IsAbs(candidate) {
						candidate = filepath.Join(base, candidate)
					}
					if abs, err := filepath.Abs(candidate); err == nil {
						roots[filepath.Clean(abs)] = struct{}{}
					}
				}
				break
			}
		}
	}
	for cur := moduleRoot; cur != ""; cur = filepath.Dir(cur) {
		workPath := filepath.Join(cur, "go.work")
		data, err := os.ReadFile(workPath)
		if err == nil {
			roots[workPath] = struct{}{}
			inUse := false
			for _, line := range strings.Split(string(data), "\n") {
				line = strings.TrimSpace(strings.SplitN(line, "//", 2)[0])
				if line == "use (" {
					inUse = true
					continue
				}
				if inUse && line == ")" {
					inUse = false
					continue
				}
				if strings.HasPrefix(line, "use ") {
					line = strings.TrimSpace(strings.TrimPrefix(line, "use "))
				} else if !inUse {
					continue
				}
				fields := strings.Fields(line)
				if len(fields) == 0 {
					continue
				}
				root := fields[0]
				if !filepath.IsAbs(root) {
					root = filepath.Join(cur, root)
				}
				if abs, err := filepath.Abs(root); err == nil {
					roots[filepath.Clean(abs)] = struct{}{}
				}
			}
			addReplacements(data, cur)
			break
		}
		if !os.IsNotExist(err) {
			return fmt.Sprintf("unavailable:%d", time.Now().UnixNano())
		}
		if filepath.Dir(cur) == cur {
			break
		}
	}
	processedModules := make(map[string]bool)
	for {
		var pending []string
		for root := range roots {
			if filepath.Ext(root) != ".work" && !processedModules[root] {
				pending = append(pending, root)
			}
		}
		if len(pending) == 0 {
			break
		}
		sort.Strings(pending)
		for _, root := range pending {
			processedModules[root] = true
			data, err := os.ReadFile(filepath.Join(root, "go.mod"))
			if err != nil {
				if !os.IsNotExist(err) {
					return fmt.Sprintf("unavailable:%d", time.Now().UnixNano())
				}
				continue
			}
			addReplacements(data, root)
		}
	}
	var stamp strings.Builder
	rootPaths := make([]string, 0, len(roots))
	for root := range roots {
		rootPaths = append(rootPaths, root)
	}
	sort.Strings(rootPaths)
	for _, root := range rootPaths {
		if filepath.Ext(root) == ".work" {
			data, err := os.ReadFile(root)
			if err != nil {
				return fmt.Sprintf("unavailable:%d", time.Now().UnixNano())
			}
			fmt.Fprintf(&stamp, "%s:%x;", root, sha256.Sum256(data))
			continue
		}
		err := filepath.WalkDir(root, func(path string, entry os.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if entry.IsDir() {
				if entry.Name() == ".git" || entry.Name() == "node_modules" {
					return filepath.SkipDir
				}
				return nil
			}
			name := entry.Name()
			if filepath.Ext(name) != ".go" && filepath.Ext(name) != ".gsx" && name != "go.mod" && name != "go.sum" && name != "go.work.sum" {
				return nil
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			fmt.Fprintf(&stamp, "%s:%x;", path, sha256.Sum256(data))
			return nil
		})
		if err != nil {
			return fmt.Sprintf("unavailable:%d", time.Now().UnixNano())
		}
	}
	return stamp.String()
}

func pathToURI(path string) string {
	if path == "" {
		return ""
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		abs = path
	}
	return slashURI(filepath.ToSlash(abs))
}

func slashURI(path string) string {
	// A Windows drive letter is part of the path, not the host.
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	u := url.URL{Scheme: "file", Path: path}
	return u.String()
}

func chainAtOffset(text string, offset int) (chain []string, activeIdx int, wordStart int, wordEnd int) {
	if offset < 0 || offset > len(text) {
		return nil, -1, 0, 0
	}
	// Expand backward/forward over identifier + dots.
	start := offset
	for start > 0 && (isIdentChar(text[start-1]) || text[start-1] == '.') {
		start--
	}
	end := offset
	for end < len(text) && (isIdentChar(text[end]) || text[end] == '.') {
		end++
	}
	// Trim leading/trailing dots.
	for start < end && text[start] == '.' {
		start++
	}
	for end > start && text[end-1] == '.' {
		end--
	}
	if start >= end {
		return nil, -1, 0, 0
	}

	raw := text[start:end]
	parts := strings.Split(raw, ".")
	for _, p := range parts {
		if p == "" {
			return nil, -1, 0, 0
		}
	}

	// Determine which segment the cursor sits on.
	cur := start
	activeIdx = len(parts) - 1
	wordStart, wordEnd = start, end
	for idx, p := range parts {
		segStart := cur
		segEnd := segStart + len(p)
		if offset >= segStart && offset <= segEnd {
			activeIdx = idx
			wordStart, wordEnd = segStart, segEnd
			break
		}
		cur = segEnd + 1
	}
	return parts, activeIdx, wordStart, wordEnd
}

func enclosingComponentAtLine(idx sourceIndex, text string, line1Based int) *ir.Component {
	if idx.program != nil {
		var best *ir.Component
		bestStart := -1
		for i := range idx.program.Components {
			comp := &idx.program.Components[i]
			if comp.Span.StartLine > 0 && comp.Span.StartLine <= line1Based && (comp.Span.EndLine == 0 || line1Based <= comp.Span.EndLine) {
				if comp.Span.StartLine > bestStart {
					bestStart = comp.Span.StartLine
					best = comp
				}
			}
		}
		if best != nil {
			return best
		}
	}
	var best *ir.Component
	bestStart := -1
	for _, dc := range extractComponentsFallback(text) {
		if dc.Span.StartLine > 0 && dc.Span.StartLine <= line1Based && (dc.Span.EndLine == 0 || line1Based <= dc.Span.EndLine) {
			if dc.Span.StartLine > bestStart {
				bestStart = dc.Span.StartLine
				c := ir.Component{
					Name:      dc.Name,
					PropsName: dc.PropsName,
					PropsType: dc.PropsType,
					Span:      dc.Span,
				}
				best = &c
			}
		}
	}
	return best
}

func importAliasesFromProgram(idx sourceIndex, source string) map[string]string {
	out := make(map[string]string)
	if idx.program != nil {
		for _, imp := range idx.program.Imports {
			p := strings.Trim(imp.Path, `"`)
			if p == "" {
				continue
			}
			alias := imp.Alias
			if alias == "" {
				alias = filepath.Base(p)
			}
			if alias != "_" && alias != "." {
				out[alias] = p
			}
		}
	}
	if len(out) == 0 {
		for _, line := range strings.Split(source, "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "import ") || strings.HasPrefix(trimmed, `"`) {
				parts := strings.Fields(strings.TrimPrefix(trimmed, "import "))
				if len(parts) == 1 && strings.HasPrefix(parts[0], `"`) {
					p := strings.Trim(parts[0], `"`)
					out[filepath.Base(p)] = p
				} else if len(parts) == 2 && strings.HasPrefix(parts[1], `"`) && parts[0] != "_" && parts[0] != "." {
					out[parts[0]] = strings.Trim(parts[1], `"`)
				}
			}
		}
	}
	return out
}

var stdlibPkgCache = make(map[string]*types.Package)

func sessionPackage(sess *typeoracle.Session) *types.Package {
	if sess != nil {
		return sess.Package
	}
	return nil
}

func findImportedPackage(sess *typeoracle.Session, importPath string) *types.Package {
	if importPath == "" {
		return nil
	}
	if sess != nil && sess.Package != nil {
		for _, imp := range sess.Package.Imports() {
			if imp != nil && imp.Path() == importPath {
				return imp
			}
		}
	}
	if !strings.Contains(strings.Split(importPath, "/")[0], ".") {
		now := time.Now()
		oracleCacheMu.Lock()
		cached, ok := stdlibPkgCache[importPath]
		failUntil := stdlibFailUntil[importPath]
		oracleCacheMu.Unlock()
		if ok {
			return cached
		}
		if now.Before(failUntil) {
			return nil
		}
		if pkg := importStdlibBounded(importPath); pkg != nil {
			return pkg
		}
	}
	return nil
}

func importStdlibBounded(importPath string) *types.Package {
	type res struct {
		pkg *types.Package
		err error
	}
	oracleCacheMu.Lock()
	fn := stdlibImportFn
	wait := stdlibImportWait
	oracleCacheMu.Unlock()
	ch := make(chan res, 1)
	go func() {
		p, err := fn(importPath)
		ch <- res{pkg: p, err: err}
	}()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case out := <-ch:
		if out.err == nil && out.pkg != nil {
			oracleCacheMu.Lock()
			stdlibPkgCache[importPath] = out.pkg
			delete(stdlibFailUntil, importPath)
			oracleCacheMu.Unlock()
			return out.pkg
		}
		oracleCacheMu.Lock()
		stdlibFailUntil[importPath] = time.Now().Add(30 * time.Second)
		oracleCacheMu.Unlock()
		return nil
	case <-timer.C:
		oracleCacheMu.Lock()
		stdlibFailUntil[importPath] = time.Now().Add(30 * time.Second)
		oracleCacheMu.Unlock()
		return nil
	}
}

func findDeclLineCol(source, name string) (int, int) {
	prefix := name + " := signal."
	for i, line := range strings.Split(source, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), prefix) {
			return i + 1, strings.Index(line, name) + 1
		}
	}
	return 0, 0
}

func signalDeclType(comp *ir.Component, source, name string, sess *typeoracle.Session, structs map[string][]propField) (valType string, declLine int, declCol int, ok bool) {
	declLine, declCol = findDeclLineCol(source, name)
	if comp != nil && comp.Scope != nil {
		for _, sig := range comp.Scope.Signals {
			if sig.Local == name || sig.Name == name {
				initExpr := strings.TrimSpace(sig.InitExpr)
				if typ := inferExprTypeString(comp, initExpr, sess, structs); typ != "" {
					valType = typ
				} else if sig.TypeHint != "" {
					valType = sig.TypeHint
				} else {
					valType = "any"
				}
				return valType, declLine, declCol, true
			}
		}
		for _, c := range comp.Scope.Computeds {
			if c.Name == name {
				valType = inferExprTypeString(comp, strings.TrimSpace(c.BodyExpr), sess, structs)
				if valType == "" && c.ReturnType != "" {
					valType = c.ReturnType
				}
				if valType == "" {
					valType = "any"
				}
				return valType, declLine, declCol, true
			}
		}
	}
	// Regex fallback for signal declarations when component scope hasn't populated signals.
	lines := strings.Split(source, "\n")
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		prefix := name + " := signal."
		if strings.HasPrefix(trimmed, prefix) {
			col := strings.Index(line, name) + 1
			rest := strings.TrimPrefix(trimmed, prefix)
			if open := strings.IndexByte(rest, '['); open >= 0 {
				if closeIdx := strings.IndexByte(rest[open:], ']'); closeIdx > 1 {
					return rest[open+1 : open+closeIdx], i + 1, col, true
				}
			}
			if open := strings.IndexByte(rest, '('); open >= 0 {
				if closeIdx := strings.LastIndexByte(rest, ')'); closeIdx > open {
					arg := strings.TrimSpace(rest[open+1 : closeIdx])
					if idxComma := strings.LastIndexByte(arg, ','); idxComma >= 0 && strings.Contains(rest[:open], "Shared") {
						arg = strings.TrimSpace(arg[idxComma+1:])
					}
					if typ := inferExprTypeString(comp, arg, sess, structs); typ != "" {
						return typ, i + 1, col, true
					}
				}
			}
			return "any", i + 1, col, true
		}
	}
	return "", 0, 0, false
}

func inferExprTypeString(comp *ir.Component, expr string, sess *typeoracle.Session, structs map[string][]propField) string {
	expr = strings.TrimSpace(expr)
	if expr == "" {
		return ""
	}
	if sess != nil {
		if comp != nil && comp.PropsType != "" {
			propsVar := comp.PropsName
			if propsVar == "" {
				propsVar = "props"
			}
			prefix := propsVar + "."
			if strings.HasPrefix(expr, prefix) {
				if typ, ok := resolvePropsFieldChainType(sess, comp.PropsType, strings.Split(strings.TrimPrefix(expr, prefix), ".")); ok {
					return types.TypeString(typ, relativeQualifier(sess.Package))
				}
			}
		}
		if t, err := sess.EvalExpr(expr); err == nil && t != nil {
			return types.TypeString(t, relativeQualifier(sess.Package))
		}
	}
	if comp != nil && comp.PropsType != "" {
		propsVar := comp.PropsName
		if propsVar == "" {
			propsVar = "props"
		}
		if strings.HasPrefix(expr, propsVar+".") {
			field := strings.Split(strings.TrimPrefix(expr, propsVar+"."), ".")[0]
			for _, pf := range structs[strings.TrimPrefix(comp.PropsType, "*")] {
				if pf.Name == field {
					return pf.Type
				}
			}
		}
	}
	switch {
	case strings.HasPrefix(expr, `"`) || strings.HasPrefix(expr, "`"):
		return "string"
	case expr == "true" || expr == "false":
		return "bool"
	case strings.Contains(expr, ".") && len(expr) > 0 && expr[0] >= '0' && expr[0] <= '9':
		return "float64"
	case len(expr) > 0 && expr[0] >= '0' && expr[0] <= '9':
		return "int"
	}
	return ""
}

func relativeQualifier(pkg *types.Package) types.Qualifier {
	return func(other *types.Package) string {
		if other == nil || (pkg != nil && other == pkg) {
			return ""
		}
		return other.Name()
	}
}

func resolvePropsFieldChainType(sess *typeoracle.Session, rootType string, fields []string) (types.Type, bool) {
	if sess == nil || rootType == "" {
		return nil, false
	}
	typeName := strings.TrimPrefix(strings.TrimSpace(rootType), "*")
	cur, ok := sess.LookupType(typeName)
	if !ok {
		st, ok := sess.StructType(typeName)
		if !ok {
			return nil, false
		}
		cur = st
	}
	for _, f := range fields {
		var fieldVar *types.Var
		fieldVar, ok = findStructFieldVar(cur, f)
		if ok {
			cur = fieldVar.Type()
			continue
		}
		if m := findMethodOnType(cur, f); m != nil {
			cur = m.Type()
			continue
		}
		return nil, false
	}
	return cur, true
}

func resolvePropsFieldChainVar(sess *typeoracle.Session, rootType string, fields []string) (*types.Var, *types.Func) {
	if sess == nil || rootType == "" || len(fields) == 0 {
		return nil, nil
	}
	typeName := strings.TrimPrefix(strings.TrimSpace(rootType), "*")
	cur, ok := sess.LookupType(typeName)
	if !ok {
		st, ok := sess.StructType(typeName)
		if !ok {
			return nil, nil
		}
		cur = st
	}
	for i, f := range fields {
		v, found := findStructFieldVar(cur, f)
		if found {
			if i == len(fields)-1 {
				return v, nil
			}
			cur = v.Type()
			continue
		}
		if m := findMethodOnType(cur, f); m != nil && i == len(fields)-1 {
			return nil, m
		}
		return nil, nil
	}
	return nil, nil
}

func findStructFieldVar(t types.Type, name string) (*types.Var, bool) {
	st := derefStructType(t)
	if st == nil {
		return nil, false
	}
	for i := 0; i < st.NumFields(); i++ {
		f := st.Field(i)
		if f.Name() == name {
			return f, true
		}
	}
	return nil, false
}

func findMethodOnType(t types.Type, name string) *types.Func {
	if t == nil {
		return nil
	}
	if obj, _, _ := types.LookupFieldOrMethod(t, true, nil, name); obj != nil {
		if fn, ok := obj.(*types.Func); ok {
			return fn
		}
	}
	return nil
}

func derefStructType(t types.Type) *types.Struct {
	for i := 0; i < 8 && t != nil; i++ {
		if ptr, ok := types.Unalias(t).(*types.Pointer); ok {
			t = ptr.Elem()
			continue
		}
		if named, ok := types.Unalias(t).(*types.Named); ok {
			t = named.Underlying()
			continue
		}
		break
	}
	st, _ := types.Unalias(t).(*types.Struct)
	return st
}

func fieldsAndMethodsOfType(t types.Type, pkg *types.Package) []CompletionItem {
	var items []CompletionItem
	seen := make(map[string]struct{})
	if st := derefStructType(t); st != nil {
		for i := 0; i < st.NumFields(); i++ {
			f := st.Field(i)
			if !f.Exported() {
				continue
			}
			seen[f.Name()] = struct{}{}
			items = append(items, CompletionItem{
				Label:         f.Name(),
				Kind:          completionKindField,
				Detail:        types.TypeString(f.Type(), relativeQualifier(pkg)),
				Documentation: "struct field",
			})
		}
	}
	if t != nil {
		mset := types.NewMethodSet(types.NewPointer(t))
		if _, isPtr := types.Unalias(t).(*types.Pointer); isPtr {
			mset = types.NewMethodSet(t)
		}
		for i := 0; i < mset.Len(); i++ {
			fn := mset.At(i).Obj()
			if !fn.Exported() {
				continue
			}
			if _, dup := seen[fn.Name()]; dup {
				continue
			}
			seen[fn.Name()] = struct{}{}
			items = append(items, CompletionItem{
				Label:         fn.Name(),
				Kind:          completionKindFunction,
				Detail:        types.TypeString(fn.Type(), relativeQualifier(pkg)),
				Documentation: "method",
			})
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Label < items[j].Label })
	return items
}

func resolveWorkspaceFieldChain(structs map[string][]propField, rootType string, fields []string) (propField, bool) {
	cur := strings.TrimPrefix(strings.TrimSpace(rootType), "*")
	var found propField
	for _, name := range fields {
		matched := false
		for _, f := range structs[cur] {
			if f.Name == name {
				found = f
				cur = strings.TrimPrefix(strings.TrimSpace(f.Type), "*")
				matched = true
				break
			}
		}
		if !matched {
			return propField{}, false
		}
	}
	return found, len(fields) > 0
}

func oracleHoverAt(path string, source []byte, idx sourceIndex, pos Position) *Hover {
	text := string(source)
	offset := positionOffset(text, pos)
	chain, activeIdx, wStart, wEnd := chainAtOffset(text, offset)
	if len(chain) == 0 || activeIdx < 0 {
		return nil
	}
	sess := loadOracleSession(path, source)
	comp := enclosingComponentAtLine(idx, text, pos.Line+1)
	_, structs := collectWorkspaceSymbols(path, text, idx)
	imports := importAliasesFromProgram(idx, text)
	wordRange := rangeForOffset(text, wStart, wEnd-wStart)

	root := chain[0]
	// 1. Signal hover (`count`, `count.Get`, `count.Set`, `count.Update`).
	if valType, _, _, ok := signalDeclType(comp, text, root, sess, structs); ok {
		if activeIdx == 0 {
			return &Hover{
				Contents: markupContent{
					Kind:  "markdown",
					Value: fmt.Sprintf("```go\nvar %s signal.Signal[%s]\n```\n\nReactive signal", root, valType),
				},
				Range: wordRange,
			}
		}
		if activeIdx == 1 {
			var sig string
			switch chain[1] {
			case "Get":
				sig = fmt.Sprintf("func (s signal.Signal[%s]) Get() %s", valType, valType)
			case "Set":
				sig = fmt.Sprintf("func (s signal.Signal[%s]) Set(v %s)", valType, valType)
			case "Update":
				sig = fmt.Sprintf("func (s signal.Signal[%s]) Update(fn func(%s) %s)", valType, valType, valType)
			}
			if sig != "" {
				return &Hover{
					Contents: markupContent{Kind: "markdown", Value: "```go\n" + sig + "\n```"},
					Range:    wordRange,
				}
			}
		}
	}

	// 2. Props chain (`props`, `props.User`, `props.User.Email`).
	if comp != nil && comp.PropsType != "" {
		propsVar := comp.PropsName
		if propsVar == "" {
			propsVar = "props"
		}
		if root == propsVar || root == "props" {
			if activeIdx == 0 {
				return &Hover{
					Contents: markupContent{Kind: "markdown", Value: fmt.Sprintf("```go\nvar %s %s\n```\n\nComponent props", root, comp.PropsType)},
					Range:    wordRange,
				}
			}
			subChain := chain[1 : activeIdx+1]
			if sess != nil {
				if typ, ok := resolvePropsFieldChainType(sess, comp.PropsType, subChain); ok {
					return &Hover{
						Contents: markupContent{
							Kind:  "markdown",
							Value: fmt.Sprintf("```go\n(field) %s %s\n```", chain[activeIdx], types.TypeString(typ, relativeQualifier(sess.Package))),
						},
						Range: wordRange,
					}
				}
			}
			if fld, ok := resolveWorkspaceFieldChain(structs, comp.PropsType, subChain); ok {
				return &Hover{
					Contents: markupContent{Kind: "markdown", Value: fmt.Sprintf("```go\n(field) %s %s\n```", fld.Name, fld.Type)},
					Range:    wordRange,
				}
			}
		}
	}

	// 3. Imported package symbol (`signal.New`, `fmt.Sprintf`, etc.).
	if impPath, ok := imports[root]; ok {
		if activeIdx == 0 {
			return &Hover{
				Contents: markupContent{Kind: "markdown", Value: fmt.Sprintf("```go\npackage %s (%q)\n```", root, impPath)},
				Range:    wordRange,
			}
		}
		if pkg := findImportedPackage(sess, impPath); pkg != nil {
			if obj := pkg.Scope().Lookup(chain[1]); obj != nil {
				detail := types.ObjectString(obj, relativeQualifier(sessionPackage(sess)))
				return &Hover{
					Contents: markupContent{Kind: "markdown", Value: "```go\n" + detail + "\n```\n\nFrom `" + impPath + "`"},
					Range:    wordRange,
				}
			}
		}
	}

	// 4. Package-scope Go symbols via typeoracle (`type`, `func`, `var`, `const`).
	if sess != nil && sess.Package != nil {
		if obj := sess.Package.Scope().Lookup(chain[0]); obj != nil {
			if activeIdx == 0 {
				detail := types.ObjectString(obj, relativeQualifier(sessionPackage(sess)))
				return &Hover{
					Contents: markupContent{Kind: "markdown", Value: "```go\n" + detail + "\n```"},
					Range:    wordRange,
				}
			}
			curType := obj.Type()
			for _, f := range chain[1 : activeIdx+1] {
				if fv, ok := findStructFieldVar(curType, f); ok {
					curType = fv.Type()
					continue
				}
				if m := findMethodOnType(curType, f); m != nil {
					curType = m.Type()
					continue
				}
				curType = nil
				break
			}
			if curType != nil {
				return &Hover{
					Contents: markupContent{Kind: "markdown", Value: fmt.Sprintf("```go\n%s %s\n```", chain[activeIdx], types.TypeString(curType, relativeQualifier(sess.Package)))},
					Range:    wordRange,
				}
			}
		}
	}

	// 5. Same-file component / sibling Go symbol fallback.
	if path != "" {
		if hover := siblingGoSymbolHover(filepath.Dir(path), chain[0], wordRange); hover != nil {
			return hover
		}
	}
	if comps, _ := collectWorkspaceSymbols(path, text, idx); len(comps) > 0 {
		if c, ok := comps[chain[0]]; ok {
			return &Hover{
				Contents: markupContent{Kind: "markdown", Value: "```go\ncomponent " + c.Name + "\n```"},
				Range:    wordRange,
			}
		}
	}
	return nil
}

func siblingGoSymbolHover(dir, symName string, wordRange Range) *Hover {
	if dir == "" || symName == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	fset := token.NewFileSet()
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		full := filepath.Join(dir, e.Name())
		f, err := parser.ParseFile(fset, full, nil, 0)
		if err != nil {
			continue
		}
		for _, decl := range f.Decls {
			if fn, ok := decl.(*ast.FuncDecl); ok && fn.Name != nil && fn.Name.Name == symName {
				var sig strings.Builder
				sig.WriteString("func ")
				sig.WriteString(fn.Name.Name)
				sig.WriteByte('(')
				if fn.Type.Params != nil {
					for i, p := range fn.Type.Params.List {
						if i > 0 {
							sig.WriteString(", ")
						}
						for j, n := range p.Names {
							if j > 0 {
								sig.WriteString(", ")
							}
							sig.WriteString(n.Name)
						}
						if len(p.Names) > 0 {
							sig.WriteByte(' ')
						}
						sig.WriteString(exprString(p.Type))
					}
				}
				sig.WriteByte(')')
				if fn.Type.Results != nil && len(fn.Type.Results.List) > 0 {
					sig.WriteByte(' ')
					if len(fn.Type.Results.List) == 1 && len(fn.Type.Results.List[0].Names) == 0 {
						sig.WriteString(exprString(fn.Type.Results.List[0].Type))
					}
				}
				return &Hover{
					Contents: markupContent{Kind: "markdown", Value: "```go\n" + sig.String() + "\n```"},
					Range:    wordRange,
				}
			}
		}
	}
	return nil
}

func locationFromFsetPos(fset *token.FileSet, pos token.Pos, name string) *Location {
	if fset == nil || !pos.IsValid() {
		return nil
	}
	tp := fset.Position(pos)
	if tp.Filename == "" || tp.Line <= 0 {
		return nil
	}
	if _, err := os.Stat(tp.Filename); err != nil {
		return nil
	}
	line := tp.Line - 1
	col := max(tp.Column-1, 0)
	length := max(len(name), 1)
	return &Location{
		URI: pathToURI(tp.Filename),
		Range: Range{
			Start: Position{Line: line, Character: col},
			End:   Position{Line: line, Character: col + length},
		},
	}
}

func siblingGoSymbolLocation(dir, symName, fieldName string) *Location {
	if dir == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	fset := token.NewFileSet()
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		full := filepath.Join(dir, e.Name())
		f, err := parser.ParseFile(fset, full, nil, 0)
		if err != nil {
			continue
		}
		for _, decl := range f.Decls {
			switch d := decl.(type) {
			case *ast.FuncDecl:
				if d.Name != nil && d.Name.Name == symName && fieldName == "" {
					return locationFromFsetPos(fset, d.Name.Pos(), symName)
				}
			case *ast.GenDecl:
				for _, spec := range d.Specs {
					switch s := spec.(type) {
					case *ast.TypeSpec:
						if s.Name != nil && s.Name.Name == symName {
							if fieldName == "" {
								return locationFromFsetPos(fset, s.Name.Pos(), symName)
							}
							if st, ok := s.Type.(*ast.StructType); ok && st.Fields != nil {
								for _, fld := range st.Fields.List {
									for _, n := range fld.Names {
										if n.Name == fieldName {
											return locationFromFsetPos(fset, n.Pos(), fieldName)
										}
									}
								}
							}
						}
					case *ast.ValueSpec:
						if fieldName == "" {
							for _, n := range s.Names {
								if n.Name == symName {
									return locationFromFsetPos(fset, n.Pos(), symName)
								}
							}
						}
					}
				}
			}
		}
	}
	return nil
}

func oracleDefinitionAt(uri, path string, source []byte, idx sourceIndex, pos Position) *Location {
	text := string(source)
	offset := positionOffset(text, pos)
	chain, activeIdx, _, _ := chainAtOffset(text, offset)
	if len(chain) == 0 || activeIdx < 0 {
		return nil
	}
	sess := loadOracleSession(path, source)
	comp := enclosingComponentAtLine(idx, text, pos.Line+1)
	_, structs := collectWorkspaceSymbols(path, text, idx)
	root := chain[0]
	dir := ""
	if path != "" {
		dir = filepath.Dir(path)
	}

	// 1. Signal definition in current component.
	if _, line, col, ok := signalDeclType(comp, text, root, sess, structs); ok && activeIdx == 0 && line > 0 {
		l := line - 1
		c := max(col-1, 0)
		return &Location{
			URI:   uri,
			Range: Range{Start: Position{Line: l, Character: c}, End: Position{Line: l, Character: c + len(root)}},
		}
	}

	// 2. Props field definition (`props.Title` or `props.User.Email`) -> sibling .go or current .gsx.
	if comp != nil && comp.PropsType != "" {
		propsVar := comp.PropsName
		if propsVar == "" {
			propsVar = "props"
		}
		if root == propsVar || root == "props" {
			if activeIdx == 0 {
				if loc := siblingGoSymbolLocation(dir, strings.TrimPrefix(comp.PropsType, "*"), ""); loc != nil {
					return loc
				}
			} else if sess != nil {
				fv, fn := resolvePropsFieldChainVar(sess, comp.PropsType, chain[1:activeIdx+1])
				if fv != nil {
					if loc := locationFromFsetPos(sess.Fset, fv.Pos(), fv.Name()); loc != nil {
						return loc
					}
				}
				if fn != nil {
					if loc := locationFromFsetPos(sess.Fset, fn.Pos(), fn.Name()); loc != nil {
						return loc
					}
				}
			}
			if activeIdx == 1 {
				if loc := siblingGoSymbolLocation(dir, strings.TrimPrefix(comp.PropsType, "*"), chain[1]); loc != nil {
					return loc
				}
			}
		}
	}

	// 3. Imported package symbol (`signal.New`, `helpers.Foo`).
	imports := importAliasesFromProgram(idx, text)
	if impPath, ok := imports[root]; ok && activeIdx >= 1 {
		if pkg := findImportedPackage(sess, impPath); pkg != nil {
			if obj := pkg.Scope().Lookup(chain[1]); obj != nil {
				if loc := locationFromFsetPos(sess.Fset, obj.Pos(), obj.Name()); loc != nil {
					return loc
				}
			}
		}
	}

	// 4. Package-scope Go symbols (`sess.Package.Scope()` + sibling .go files).
	if sess != nil && sess.Package != nil {
		if obj := sess.Package.Scope().Lookup(root); obj != nil {
			if activeIdx == 0 {
				if loc := locationFromFsetPos(sess.Fset, obj.Pos(), root); loc != nil {
					return loc
				}
			} else if fv, ok := findStructFieldVar(obj.Type(), chain[1]); ok && activeIdx == 1 {
				if loc := locationFromFsetPos(sess.Fset, fv.Pos(), fv.Name()); loc != nil {
					return loc
				}
			}
		}
	}
	if loc := siblingGoSymbolLocation(dir, root, ""); loc != nil && activeIdx == 0 {
		return loc
	}

	// 5. Sibling .gsx component definition.
	if dir != "" && activeIdx == 0 {
		entries, err := os.ReadDir(dir)
		if err == nil {
			for _, e := range entries {
				if e.IsDir() || !strings.HasSuffix(e.Name(), ".gsx") {
					continue
				}
				full := filepath.Join(dir, e.Name())
				if absFull, err := filepath.Abs(full); err == nil {
					if absPath, err2 := filepath.Abs(path); err2 == nil && absFull == absPath {
						continue
					}
				}
				raw, err := os.ReadFile(full)
				if err != nil {
					continue
				}
				sibIdx, _ := indexSource(full, raw)
				if sym, ok := sibIdx.components[root]; ok {
					return &Location{URI: pathToURI(full), Range: sym.selectionRange}
				}
			}
		}
	}
	return nil
}

func oracleDotCompletions(path string, source []byte, offset int, idx sourceIndex, comps map[string]discoveredComponent, structs map[string][]propField) ([]CompletionItem, bool) {
	text := string(source)
	chain, prefix, ok := detectChainDotContext(text, offset)
	if !ok || len(chain) == 0 {
		return nil, false
	}
	// Replace the unfinished selector with a string at the same byte
	// offsets. Leaving just the receiver would render a struct, signal or
	// package in strict GSX and reject the snapshot before type lookup.
	input := source
	dot := offset - len(prefix) - 1
	start := dot - len(strings.Join(chain, "."))
	if start >= 0 && offset <= len(source) && source[dot] == '.' {
		input = bytes.Clone(source)
		input[start], input[start+1] = '"', '"'
		for i := start + 2; i < offset; i++ {
			input[i] = ' '
		}
	}
	sess := loadOracleSession(path, input)
	cursorLine := strings.Count(text[:offset], "\n") + 1
	comp := enclosingComponentAtLine(idx, text, cursorLine)
	root := chain[0]

	// 1. Signal dot completion (`count.<cursor>`).
	if valType, _, _, isSig := signalDeclType(comp, text, root, sess, structs); isSig && len(chain) == 1 {
		methods := []CompletionItem{
			{Label: "Get", Kind: completionKindFunction, Detail: fmt.Sprintf("func() %s", valType), Documentation: "Read current signal value"},
			{Label: "Set", Kind: completionKindFunction, Detail: fmt.Sprintf("func(%s)", valType), Documentation: "Update signal value"},
			{Label: "Update", Kind: completionKindFunction, Detail: fmt.Sprintf("func(func(%s) %s)", valType, valType), Documentation: "Transform signal value"},
		}
		var out []CompletionItem
		for _, m := range methods {
			if matchesPrefix(m.Label, prefix) {
				out = append(out, m)
			}
		}
		return out, true
	}

	// 2. Props chain completion (`props.<cursor>` and nested `props.User.<cursor>`).
	if comp != nil && comp.PropsType != "" {
		propsVar := comp.PropsName
		if propsVar == "" {
			propsVar = "props"
		}
		if root == propsVar || root == "props" {
			if len(chain) == 1 && sess != nil {
				if st, ok := sess.PropsType(comp.Name); ok {
					items := filterCompletions(fieldsAndMethodsOfType(st, sess.Package), prefix)
					if len(items) > 0 {
						return items, true
					}
				}
			}
			if len(chain) > 1 && sess != nil {
				if typ, ok := resolvePropsFieldChainType(sess, comp.PropsType, chain[1:]); ok {
					return filterCompletions(fieldsAndMethodsOfType(typ, sess.Package), prefix), true
				}
			}
		}
	}

	// 3. Imported package completions (`signal.<cursor>`, `fmt.<cursor>`, `helpers.<cursor>`).
	imports := importAliasesFromProgram(idx, text)
	if impPath, isImp := imports[root]; isImp && len(chain) == 1 {
		if pkg := findImportedPackage(sess, impPath); pkg != nil {
			var pkgItems []CompletionItem
			scope := pkg.Scope()
			for _, name := range scope.Names() {
				obj := scope.Lookup(name)
				if obj == nil || !obj.Exported() || !matchesPrefix(name, prefix) {
					continue
				}
				kind := completionKindField
				switch obj.(type) {
				case *types.Func:
					kind = completionKindFunction
				case *types.TypeName:
					kind = completionKindClass
				}
				pkgItems = append(pkgItems, CompletionItem{
					Label:         name,
					Kind:          kind,
					Detail:        types.ObjectString(obj, relativeQualifier(sessionPackage(sess))),
					Documentation: impPath,
				})
			}
			if len(pkgItems) > 0 {
				return pkgItems, true
			}
		}
	}

	// 4. Local Go package symbol dot completion (`pkgSym.<cursor>`).
	if sess != nil && sess.Package != nil {
		if obj := sess.Package.Scope().Lookup(root); obj != nil {
			curType := obj.Type()
			for _, f := range chain[1:] {
				if fv, ok := findStructFieldVar(curType, f); ok {
					curType = fv.Type()
				} else {
					curType = nil
					break
				}
			}
			if curType != nil {
				items := filterCompletions(fieldsAndMethodsOfType(curType, sess.Package), prefix)
				if len(items) > 0 {
					return items, true
				}
			}
		}
	}
	return nil, false
}

func oracleHoleIdentifierCompletions(path string, source []byte, offset int, idx sourceIndex) ([]CompletionItem, bool) {
	text := string(source)
	// Must be inside `{...}` and NOT immediately after `.`
	i := offset
	for i > 0 && isIdentChar(text[i-1]) {
		i--
	}
	if i > 0 && text[i-1] == '.' {
		return nil, false
	}
	prefix := text[i:offset]
	if !insideExpressionBraces(text, i) {
		return nil, false
	}
	cursorLine := strings.Count(text[:offset], "\n") + 1
	comp := enclosingComponentAtLine(idx, text, cursorLine)
	sess := loadOracleSession(path, source)
	_, structs := collectWorkspaceSymbols(path, text, idx)

	seen := make(map[string]struct{})
	var out []CompletionItem
	add := func(label string, kind int, detail, doc string) {
		if !matchesPrefix(label, prefix) {
			return
		}
		if _, dup := seen[label]; dup {
			return
		}
		seen[label] = struct{}{}
		out = append(out, CompletionItem{Label: label, Kind: kind, Detail: detail, Documentation: doc})
	}

	if comp != nil {
		if comp.PropsName != "" && comp.PropsType != "" {
			add(comp.PropsName, completionKindField, comp.PropsType, "component props")
		}
		if comp.Scope != nil {
			for _, sig := range comp.Scope.Signals {
				valType, _, _, _ := signalDeclType(comp, text, sig.Local, sess, structs)
				add(sig.Local, completionKindField, "signal.Signal["+valType+"]", "signal")
			}
			for _, c := range comp.Scope.Computeds {
				add(c.Name, completionKindField, "computed", "derived signal")
			}
		}
	}
	for alias, impPath := range importAliasesFromProgram(idx, text) {
		add(alias, completionKindClass, "package "+impPath, "imported package")
	}
	if sess != nil && sess.Package != nil {
		scope := sess.Package.Scope()
		for _, name := range scope.Names() {
			if obj := scope.Lookup(name); obj != nil {
				add(name, completionKindFunction, types.ObjectString(obj, relativeQualifier(sess.Package)), "package symbol")
			}
		}
	}
	return out, len(out) > 0
}

func detectChainDotContext(text string, offset int) (chain []string, prefix string, ok bool) {
	i := offset
	for i > 0 && isIdentChar(text[i-1]) {
		i--
	}
	prefix = text[i:offset]
	if i == 0 || text[i-1] != '.' {
		return nil, "", false
	}
	end := i - 1
	start := end
	for start > 0 && (isIdentChar(text[start-1]) || text[start-1] == '.') {
		start--
	}
	for start < end && text[start] == '.' {
		start++
	}
	raw := text[start:end]
	if raw == "" || strings.Contains(raw, "..") {
		return nil, "", false
	}
	if !insideExpressionBraces(text, start) {
		return nil, "", false
	}
	return strings.Split(raw, "."), prefix, true
}

func insideExpressionBraces(text string, pos int) bool {
	braceDepth := 0
	inQuote := byte(0)
	for k := 0; k < pos && k < len(text); k++ {
		c := text[k]
		if inQuote != 0 {
			if c == inQuote && (k == 0 || text[k-1] != '\\') {
				inQuote = 0
			}
			continue
		}
		switch c {
		case '"', '\'', '`':
			inQuote = c
		case '{':
			braceDepth++
		case '}':
			if braceDepth > 0 {
				braceDepth--
			}
		}
	}
	return inQuote == 0 && braceDepth > 0
}

func filterCompletions(items []CompletionItem, prefix string) []CompletionItem {
	var out []CompletionItem
	for _, it := range items {
		if matchesPrefix(it.Label, prefix) {
			out = append(out, it)
		}
	}
	return out
}
