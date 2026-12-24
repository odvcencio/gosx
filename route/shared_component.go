package route

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"

	"m31labs.dev/gosx/internal/filepolicy"
	"m31labs.dev/gosx/internal/strictcomponent"
	"m31labs.dev/gosx/ir"
)

// sharedComponentTarget is one shared call's resolved target: the
// ir.Program that owns the component's BODY, and the ir.Component itself.
// writeLocalComponentWithChildren's own doc comment states why both travel
// together — a node ID means nothing outside the Nodes slice that owns it,
// so the renderer that executes comp.Root must be the one bound to prog.
type sharedComponentTarget struct {
	prog *ir.Program
	comp *ir.Component
	file string
}

// loadSharedDirComponents compiles every .gsx file in dir through the same
// stat-keyed cache (loadCachedGSXProgram) a file-routed page renders
// through, and returns every STRICT component and every island any of them
// declares, keyed by name. An island is included whatever its syntax,
// because a call to it must reach the island renderer and not the inline
// component path; its program is lowered from the target's own ir.Program. Only files whose package clause matches the alphabetically
// first .gsx file's package are included, mirroring
// transpile.LoadPackageDir's "one file selects the package" rule — the
// check seam (strictcheck) and this render seam must resolve the identical
// shared directory to the identical component set, or a call gosx check
// proved could render differently than it checked.
//
// No aggregate cache sits in front of this scan. It runs one os.ReadDir
// plus one loadCachedGSXProgram call per file in dir — the expensive part
// (parse and lower) is already cached there and skipped when a file is
// unchanged — on every render that reaches a shared call. That keeps a
// shared directory's hot-reload behavior identical to a page's own: add,
// edit, or remove a file under app/ui and the very next render sees it,
// with no second, harder-to-invalidate cache layer sitting in front of the
// first one.
func loadSharedDirComponents(dir string) (map[string]sharedComponentTarget, error) {
	return loadSharedDirComponentsExcept(dir, "", "", false)
}

// loadSharedDirComponentsExcept is loadSharedDirComponents with options for
// the sibling-file lookup. A file equal to self contributes no components,
// because the caller already resolved its own declarations. A non-empty
// wantPackage fixes the package to that name instead of the alphabetically
// first file's, so a sibling lookup follows the calling file's own package.
// With tolerant set, a file that does not compile is skipped instead of
// failing the whole directory.
func loadSharedDirComponentsExcept(dir, self, wantPackage string, tolerant bool) (map[string]sharedComponentTarget, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("read shared directory %s: %w", dir, err)
	}
	var names []string
	for _, entry := range entries {
		if entry.IsDir() || !strings.EqualFold(filepath.Ext(entry.Name()), ".gsx") {
			continue
		}
		names = append(names, entry.Name())
	}
	if len(names) == 0 {
		return nil, fmt.Errorf("shared directory %s has no .gsx files", dir)
	}
	sort.Strings(names)

	targets := make(map[string]sharedComponentTarget)
	targetPackage := wantPackage
	for _, name := range names {
		path := filepath.Join(dir, name)
		prog, err := loadCachedGSXProgram(path)
		if err != nil {
			if tolerant {
				continue
			}
			return nil, fmt.Errorf("compile %s: %w", path, err)
		}
		if targetPackage == "" {
			targetPackage = prog.Package
		} else if prog.Package != targetPackage {
			continue
		}
		if self != "" && filepath.Clean(path) == filepath.Clean(self) {
			continue
		}
		for c := range prog.Components {
			comp := &prog.Components[c]
			if comp.Syntax != ir.ComponentSyntaxStrict && !comp.IsIsland {
				continue
			}
			if _, exists := targets[comp.Name]; exists {
				// First declaration wins, in sorted file order — a defensive
				// tie-break for a same-named strict component declared twice
				// in one shared directory. gosx check independently rejects a
				// same-package Go redeclaration (validatePackageDeclCollisions'
				// sibling stage) long before a render ever reaches this.
				continue
			}
			targets[comp.Name] = sharedComponentTarget{prog: prog, comp: comp, file: path}
		}
	}
	return targets, nil
}

// writeSharedComponent renders a call through a shared (./ or ../ prefixed)
// import: <alias.Component .../>. It resolves the target directory
// relative to r's own source file (opts.SourceDir) — the one piece of I/O
// ir.Lower cannot perform on the LSP's per-keystroke path (see
// isSharedComponentTag's doc comment in package ir); the file renderer runs
// once per request, not once per keystroke, so the cost is acceptable here.
//
// PR #246 gave every strict component a variadic children parameter, and
// set writeLocalComponentWithChildren's contract: render children on the
// PARENT renderer (r, which owns the call node), then hand the finished
// node to a renderer bound to the CALLEE's own ir.Program. This function is
// that contract's shared-call implementation.
//
// It reports handled=false only for a tag that names no shared import at
// all, so writeComponent's existing dispatch chain (builtins, bound
// components, the unresolved-tag fallback) continues past it unchanged.
// Once a tag IS a shared call, every failure from here on sets r.err and
// reports handled=true — a shared call that fails never falls through to
// defaultRenderedComponent's placeholder markup, the same fail-closed
// contract a same-file strict call already has.
func (r *fileProgramRenderer) writeSharedComponent(b *strings.Builder, node *ir.Node, env fileRenderEnv) bool {
	alias, name, ok := ir.SplitMemberTag(node.Tag)
	if !ok {
		return false
	}
	rawPath := ""
	isShared := false
	for _, imp := range r.prog.Imports {
		if imp.Alias == alias {
			isShared = ir.IsSharedImportPath(imp.Path)
			rawPath = imp.Path
			break
		}
	}
	if !isShared {
		return false
	}
	if strings.TrimSpace(r.opts.SourceDir) == "" {
		r.err = fmt.Errorf("render shared component %s: no source directory available to resolve %q; shared components render only through the file router", node.Tag, rawPath)
		return true
	}
	targetDir := filepath.Clean(filepath.Join(r.opts.SourceDir, rawPath))
	targets, err := loadSharedDirComponents(targetDir)
	if err != nil {
		r.err = fmt.Errorf("render shared component %s: %w", node.Tag, err)
		return true
	}
	target, ok := targets[name]
	if !ok {
		r.err = fmt.Errorf("render shared component %s: %s declares no strict component named %s", node.Tag, rawPath, name)
		return true
	}
	if target.comp.IsIsland {
		r.writeTargetIsland(b, name, target, node, env)
		return true
	}
	// Fail closed instead of truncating silently, the same guarantee
	// validateStrictCalleeChildren proves for a same-file call at compile
	// time. ir.Lower cannot prove this for a shared call (no I/O — see
	// isSharedComponentTag), and the Go compiler cannot catch it either
	// (every strict component projects a variadic children parameter that
	// accepts zero or more arguments unconditionally — see CHANGELOG
	// "every strict component projects a variadic children parameter"), so
	// this render-time check is where the shared call's own AcceptsChildren
	// finally gets proved, the first point that ever loads the target's
	// real ir.Component.
	if len(node.Children) > 0 && !target.comp.AcceptsChildren {
		r.err = fmt.Errorf("render shared component %s: %s renders no children; remove the child content or render {children} in %s's body", node.Tag, node.Tag, name)
		return true
	}
	// A named slot gets the same render-time proof the children check above
	// gets, and for the same reason: ir.Lower's validateStrictCalleeSlots
	// proves this at compile time for a same-file call, but it performs no
	// I/O and so never loads a shared target's ir.Component. Without this a
	// slot aimed at a callee that declares no such hole would be dropped in
	// silence.
	for slotName := range node.Slots {
		if !target.comp.AcceptsSlot(slotName) {
			r.err = fmt.Errorf("render shared component %s: %s declares no slot named %q; declare {%s} in its body or remove the slot=%q attribute", node.Tag, name, slotName, strictcomponent.SlotBindingName(slotName), slotName)
			return true
		}
	}
	childrenNode := r.renderChildrenNode(node.Children, env)
	// Children and slots are both rendered on r — the CALLER's renderer, in
	// the caller's env, against the caller's program — before the callee is
	// entered. A slot child's NodeID indexes the caller's program, so the
	// child renderer built below could not resolve it. See renderCallSlots.
	slotNodes := r.renderCallSlots(node.Slots, env)
	child := newFileProgramRenderer(target.prog, fileRenderOptions{Profile: r.opts.Profile, SourceFile: target.file, SourceDir: filepath.Dir(target.file)})
	child.record = r.record
	child.writeLocalComponentWithChildren(b, target.comp, node, env, childrenNode, slotNodes)
	if child.err != nil {
		r.err = child.err
	}
	if child.replaced {
		r.replaced = true
	}
	return true
}

// writeTargetIsland renders a call to an island that another .gsx file
// declares. The call site's attributes evaluate against the caller's env, as
// for a same-file island; the island program is lowered from the target's own
// ir.Program, so the renderer that owns the island's body is the one bound to
// it. Children are not accepted: an island's markup comes from its own body.
func (r *fileProgramRenderer) writeTargetIsland(b *strings.Builder, name string, target sharedComponentTarget, node *ir.Node, env fileRenderEnv) {
	if len(node.Children) > 0 {
		r.err = fmt.Errorf("render island %s: an island renders no children; remove the child content", node.Tag)
		return
	}
	child := newFileProgramRenderer(target.prog, fileRenderOptions{Profile: r.opts.Profile, SourceFile: target.file})
	r.writeHTML(b, child.renderLocalIsland(name, node, env))
	if child.err != nil {
		r.err = child.err
	}
	if child.replaced {
		r.replaced = true
	}
}

// writeSiblingComponent resolves a capitalized tag that the current file does
// not declare against the other .gsx files of the same directory and package,
// the way Go resolves a name declared in another file of one package. Only
// strict components and islands resolve, the same set a shared (./ prefixed)
// import reaches. It reports handled=false when no sibling declares the name,
// so the caller's fallback (an unresolved-tag placeholder) is unchanged.
//
// A sibling that fails to compile is skipped here, unless it names the tag: the
// route or build that owns that file reports its error, and a page must not
// start failing because an unrelated neighbour is broken. A sibling that cannot
// be read fails the call, because nobody knows what it declares.
func (r *fileProgramRenderer) writeSiblingComponent(b *strings.Builder, node *ir.Node, env fileRenderEnv) bool {
	dir, self := r.sourceFolder()
	if dir == "" || strings.Contains(node.Tag, ".") {
		return false
	}
	if !r.siblingsLoaded {
		r.siblingsLoaded = true
		r.siblings, r.siblingsErr = loadSiblingComponents(dir, self, r.prog.Package)
	}
	if r.siblingsErr != nil {
		r.renderError(refusedRender{fmt.Errorf("render component %s: %w", node.Tag, r.siblingsErr)})
		return true
	}
	target, ok := r.siblings[node.Tag]
	if !ok {
		err := r.siblingRefusal(node, false)
		if err != nil {
			r.renderError(err)
		}
		return err != nil
	}
	if target.comp.IsIsland {
		r.writeTargetIsland(b, node.Tag, target, node, env)
		return true
	}
	if len(node.Children) > 0 && !target.comp.AcceptsChildren {
		r.err = fmt.Errorf("render component %s: %s renders no children; remove the child content or render {children} in %s's body", node.Tag, node.Tag, node.Tag)
		return true
	}
	for slotName := range node.Slots {
		if !target.comp.AcceptsSlot(slotName) {
			r.err = fmt.Errorf("render component %s: %s declares no slot named %q; declare {%s} in its body or remove the slot=%q attribute", node.Tag, node.Tag, slotName, strictcomponent.SlotBindingName(slotName), slotName)
			return true
		}
	}
	childrenNode := r.renderChildrenNode(node.Children, env)
	slotNodes := r.renderCallSlots(node.Slots, env)
	child := newFileProgramRenderer(target.prog, fileRenderOptions{Profile: r.opts.Profile, SourceFile: target.file, SourceDir: filepath.Dir(target.file)})
	child.record = r.record
	child.writeLocalComponentWithChildren(b, target.comp, node, env, childrenNode, slotNodes)
	if child.err != nil {
		r.err = child.err
	}
	if child.replaced {
		r.replaced = true
	}
	return true
}

// sourceFolder returns the folder of the program's file and the file itself.
// Both are empty for a program that was compiled from text.
func (r *fileProgramRenderer) sourceFolder() (dir, self string) {
	if dir = strings.TrimSpace(r.opts.SourceDir); dir != "" {
		return dir, r.opts.SourceFile
	}
	if self = r.opts.ProgramFile; self != "" {
		dir = filepath.Dir(self)
	}
	return dir, self
}

// siblingKind says what the other .gsx files of a package declare under a name.
type siblingKind uint8

const (
	siblingRuns      siblingKind = iota + 1 // a strict component or an island
	siblingCannotRun                        // a component that this page cannot run
)

// siblingDeclares tells whether another .gsx file of this package declares a
// component called tag.
func (r *fileProgramRenderer) siblingDeclares(tag string) (siblingKind, error) {
	if !r.siblingDeclsLoaded {
		r.siblingDeclsLoaded = true
		dir, self := r.sourceFolder()
		r.siblingDecls, r.siblingDeclsErr = siblingDeclarations(dir, self, r.prog.Package)
	}
	return r.siblingDecls[tag], r.siblingDeclsErr
}

// siblingDeclCache holds siblingDeclarations by calling file. It serves
// production, where files do not change and most renders ask.
var siblingDeclCache = struct {
	sync.RWMutex
	files map[string]map[string]siblingKind
}{files: make(map[string]map[string]siblingKind)}

// siblingDeclarations returns the components that the other .gsx files in dir
// declare in package pkg. For a file that does not compile these are the ones it
// appears to declare. The error says that a file could not be read, so nobody
// knows what it declares.
func siblingDeclarations(dir, self, pkg string) (map[string]siblingKind, error) {
	if dir == "" || self == "" {
		return nil, nil
	}
	if filepolicy.Immutable() {
		siblingDeclCache.RLock()
		kinds, ok := siblingDeclCache.files[self]
		siblingDeclCache.RUnlock()
		if ok {
			return kinds, nil
		}
	}
	paths, err := siblingFiles(dir, self)
	if err != nil {
		return nil, err
	}
	kinds := make(map[string]siblingKind)
	cannotRun := func(name string) {
		if kinds[name] == 0 {
			kinds[name] = siblingCannotRun
		}
	}
	for _, path := range paths {
		prog, source, err := loadSibling(path)
		if err != nil {
			return nil, err
		}
		if prog == nil {
			for _, match := range topLevelComponent.FindAllSubmatch(source, -1) {
				cannotRun(string(match[1]))
			}
			continue
		}
		if prog.Package != pkg {
			continue
		}
		for _, decl := range prog.Unrendered {
			if decl.Entry {
				cannotRun(decl.Name)
			}
		}
		for i := range prog.Components {
			comp := &prog.Components[i]
			if (comp.Syntax == ir.ComponentSyntaxStrict || comp.IsIsland) && len(comp.UnexecutedBody) == 0 {
				kinds[comp.Name] = siblingRuns
			} else {
				cannotRun(comp.Name)
			}
		}
	}
	if filepolicy.Immutable() {
		siblingDeclCache.Lock()
		siblingDeclCache.files[self] = kinds
		siblingDeclCache.Unlock()
	}
	return kinds, nil
}

// topLevelComponent finds what may declare a component in a file that does not
// compile. A const, a type or a method cannot be one.
var topLevelComponent = regexp.MustCompile(`(?m)^[ \t]*(?:func|component|var)[ \t]+([\pL_][\pL\pN_]*)`)

// siblingFiles lists the .gsx files in dir other than self.
func siblingFiles(dir, self string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, refusedRender{fmt.Errorf("read the files beside %s: %w", self, err)}
	}
	var paths []string
	for _, entry := range entries {
		path := filepath.Join(dir, entry.Name())
		if !entry.IsDir() && strings.EqualFold(filepath.Ext(path), ".gsx") && (self == "" || path != filepath.Clean(self)) {
			paths = append(paths, path)
		}
	}
	return paths, nil
}

// loadSibling compiles the .gsx file at path. A file that does not compile gives
// its source and no program, because the page that owns it reports the mistake.
// The error says that the file could not be read.
func loadSibling(path string) (*ir.Program, []byte, error) {
	prog, err := loadCachedGSXProgram(path)
	if err == nil {
		return prog, nil, nil
	}
	var source []byte
	var unreadable *fs.PathError
	if !errors.As(err, &unreadable) {
		source, err = os.ReadFile(path)
	}
	if errors.As(err, &unreadable) && !errors.Is(err, fs.ErrNotExist) {
		return nil, nil, refusedRender{err}
	}
	return nil, source, nil
}

// loadSiblingComponents returns the strict components and islands that the
// other .gsx files in dir declare, keyed by name. Only files in the calling
// file's package count. It skips the calling file and any file that does not
// compile.
func loadSiblingComponents(dir, self, pkg string) (map[string]sharedComponentTarget, error) {
	targets, err := loadSharedDirComponentsExcept(dir, self, pkg, true)
	var unreadable *fs.PathError
	if errors.As(err, &unreadable) {
		return nil, refusedRender{fmt.Errorf("read the files beside %s: %w", self, unreadable)}
	}
	return targets, nil
}

// siblingTag is a tag as siblingRefusal sees it.
type siblingTag struct {
	name       string
	hasContent bool
	builtin    bool
}

// siblingRefusal is the function siblingRefusal for node, once per render.
func (r *fileProgramRenderer) siblingRefusal(node *ir.Node, builtin bool) error {
	tag := siblingTag{node.Tag, len(node.Children) > 0 || len(node.Slots) > 0, builtin}
	err, known := r.siblingErrs[tag]
	if !known {
		dir, self := r.sourceFolder()
		err = siblingRefusal(dir, self, r.prog.Package, tag)
		if r.siblingErrs == nil {
			r.siblingErrs = map[siblingTag]error{}
		}
		r.siblingErrs[tag] = err
	}
	return err
}

// siblingRefusal explains why tag, which no sibling can render, must not become
// a placeholder or a built-in: a sibling declares it as something this renderer
// cannot run, or does not compile and names it. Tag's content is what a
// component of that name was to guard, so a func component counts only then.
func siblingRefusal(dir, self, pkg string, tag siblingTag) error {
	name := tag.name
	paths, err := siblingFiles(dir, self)
	if err != nil {
		return err
	}
	for _, path := range paths {
		prog, source, err := loadSibling(path)
		if err != nil {
			return err
		}
		if prog == nil {
			named := namedOutsideTags(source, name)
			if tag.builtin {
				named = slices.ContainsFunc(topLevelComponent.FindAllSubmatch(source, -1), func(match [][]byte) bool { return string(match[1]) == name })
			}
			if named {
				_, err := loadCachedGSXProgram(path)
				return refusedRender{fmt.Errorf("render component %s: compile %s: %w", name, path, err)}
			}
			continue
		}
		same := prog.Package == pkg
		if !same && (tag.builtin || !tag.hasContent) {
			continue
		}
		if decl, ok := prog.UnrenderedByName(name); ok && (decl.Entry || !tag.builtin) {
			return unrenderedError(decl, path)
		}
		reason := ""
		for i := range prog.Components {
			comp := &prog.Components[i]
			if comp.Name != name {
				continue
			}
			if err := componentUnexecutedBodyError(comp, path); err != nil {
				return err
			}
			reason = "declares it as a func component, which this page cannot run; bind it through route.FileModuleOptions.Bindings or declare it with component"
			if !same {
				reason = fmt.Sprintf("declares it in package %s, but this page is in package %s", prog.Package, pkg)
			}
		}
		if reason != "" && tag.hasContent {
			return refusedRender{fmt.Errorf("render component %s: %s %s", name, path, reason)}
		}
	}
	return nil
}

// namedOutsideTags reports whether source holds name other than as a tag or a
// member. In a file that does not compile, that may be a declaration.
func namedOutsideTags(source []byte, name string) bool {
	return regexp.MustCompile(`(^|[^\pL\pN_<./])` + regexp.QuoteMeta(name) + `([^\pL\pN_]|$)`).Match(source)
}
