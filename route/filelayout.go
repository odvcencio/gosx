package route

import (
	"crypto/sha256"
	"fmt"
	"html"
	"log"
	"m31labs.dev/gosx/internal/filepolicy"
	"m31labs.dev/gosx/internal/htmlattr"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"

	"m31labs.dev/gosx"
	gosxcss "m31labs.dev/gosx/css"
	"m31labs.dev/gosx/internal/pageexpr"
	"m31labs.dev/gosx/internal/strictcomponent"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/markup"
)

// gsxCompileCache caches compiled .gsx IR programs.
//
// WHY two keys: the old cache keyed only on the content hash, so every request
// paid os.ReadFile plus fmt.Sprintf("%x", sha256.Sum256(data)) — a full file
// hash and a 64-byte hex allocation — just to look the program up. The `files`
// map keys on path plus modification time plus size, which one os.Stat
// supplies. The hash map stays as the fallback for callers that already hold
// the bytes and for the rare case where os.Stat fails but the read succeeds.
//
// Hot reload still works: an edit changes the modification time, the key misses
// and the template recompiles. The trade-off matches the Go build cache — an
// edit that keeps both the byte length and the modification time serves the
// stale program. Filesystems with one-second time resolution can hit that; ext4
// and APFS report nanoseconds and cannot.
var gsxCompileCache struct {
	mu sync.RWMutex
	// Distinct source hashes compile independently; same-hash misses share a flight.
	progs map[string]*ir.Program
	files map[string]gsxFileProgram
}

var gsxCompileFlights = struct {
	sync.Mutex
	calls map[string]*gsxCompileCall
}{calls: make(map[string]*gsxCompileCall)}

type gsxCompileCall struct {
	done chan struct{}
	prog *ir.Program
	err  error
}

// gsxFileProgram is one stat-keyed cache entry. It stores the compile error too
// so a broken template does not recompile on every request.
type gsxFileProgram struct {
	modTimeNano int64
	size        int64
	prog        *ir.Program
	err         error
	goSources   []goSourceStamp
}

func init() {
	gsxCompileCache.progs = make(map[string]*ir.Program)
	gsxCompileCache.files = make(map[string]gsxFileProgram)
}

// loadCachedGSXProgram returns the compiled program for a .gsx file, reading
// and compiling it only when the file changed since the last request.
func loadCachedGSXProgram(path string) (*ir.Program, error) {
	if filepolicy.Immutable() {
		gsxCompileCache.mu.RLock()
		entry, ok := gsxCompileCache.files[path]
		gsxCompileCache.mu.RUnlock()
		if ok {
			return entry.prog, entry.err
		}
	}
	info, statErr := os.Stat(path)
	if statErr != nil {
		// Stat failed. Read the bytes and fall back to the content hash.
		data, err := os.ReadFile(path)
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", path, err)
		}
		prog, err := compileCachedGSXFile(path, data)
		if err != nil {
			return nil, fmt.Errorf("compile %s:%w", path, err)
		}
		return prog, nil
	}

	modTimeNano := info.ModTime().UnixNano()
	size := info.Size()

	gsxCompileCache.mu.RLock()
	entry, ok := gsxCompileCache.files[path]
	gsxCompileCache.mu.RUnlock()
	if ok && entry.modTimeNano == modTimeNano && entry.size == size &&
		(entry.goSources == nil || slices.Equal(entry.goSources, companionGoStamps(path))) {
		return entry.prog, entry.err
	}

	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	goSources := companionGoStamps(path)
	prog, compileErr := compileCachedGSXFile(path, data)
	if compileErr != nil {
		compileErr = fmt.Errorf("compile %s:%w", path, compileErr)
	} else if prog.GoStructSchemas == nil {
		goSources = nil
	}

	gsxCompileCache.mu.Lock()
	gsxCompileCache.files[path] = gsxFileProgram{
		modTimeNano: modTimeNano,
		size:        size,
		prog:        prog,
		err:         compileErr,
		goSources:   goSources,
	}
	gsxCompileCache.mu.Unlock()

	return prog, compileErr
}

// htmlSourceCache caches the raw text of an .html layout or page.
//
// WHY: an .html file substitutes placeholders in its raw bytes, so it never
// reaches the compiled-program cache and every request re-read it from disk. The
// key is the path plus the modification time plus the size, which one os.Stat
// supplies, so an edit still reaches the next render.
var htmlSourceCache sync.Map

type htmlSourceEntry struct {
	modTimeNano int64
	size        int64
	source      string
}

func loadCachedHTMLSource(path string) (string, error) {
	if filepolicy.Immutable() {
		if entry, ok := htmlSourceCache.Load(path); ok {
			return entry.(htmlSourceEntry).source, nil
		}
	}
	info, statErr := os.Stat(path)
	if statErr != nil {
		data, err := os.ReadFile(path)
		if err != nil {
			return "", fmt.Errorf("read %s: %w", path, err)
		}
		return string(data), nil
	}

	modTimeNano := info.ModTime().UnixNano()
	size := info.Size()
	if cached, ok := htmlSourceCache.Load(path); ok {
		entry, _ := cached.(htmlSourceEntry)
		if entry.modTimeNano == modTimeNano && entry.size == size {
			return entry.source, nil
		}
	}

	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read %s: %w", path, err)
	}
	source := string(data)
	htmlSourceCache.Store(path, htmlSourceEntry{
		modTimeNano: modTimeNano,
		size:        size,
		source:      source,
	})
	return source, nil
}

type goSourceStamp struct {
	name    string
	size    int64
	modTime int64
}

func companionGoStamps(path string) []goSourceStamp {
	entries, _ := os.ReadDir(filepath.Dir(path))
	stamps := make([]goSourceStamp, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strictcomponent.IsCompanionGoFile(name) {
			continue
		}
		if info, err := entry.Info(); err == nil {
			stamps = append(stamps, goSourceStamp{name, info.Size(), info.ModTime().UnixNano()})
		}
	}
	return stamps
}

func compileCachedGSX(data []byte) (*ir.Program, error) {
	return compileCachedGSXFile("", data)
}

func compileCachedGSXFile(path string, data []byte) (*ir.Program, error) {
	hash := fmt.Sprintf("%x", sha256.Sum256(data))

	gsxCompileCache.mu.RLock()
	if prog, ok := gsxCompileCache.progs[hash]; ok {
		gsxCompileCache.mu.RUnlock()
		return prog, nil
	}
	gsxCompileCache.mu.RUnlock()

	call := &gsxCompileCall{done: make(chan struct{})}
	gsxCompileFlights.Lock()
	if existing := gsxCompileFlights.calls[hash]; existing != nil {
		gsxCompileFlights.Unlock()
		<-existing.done
		return existing.prog, existing.err
	}
	gsxCompileFlights.calls[hash] = call
	gsxCompileFlights.Unlock()

	defer func() {
		gsxCompileFlights.Lock()
		delete(gsxCompileFlights.calls, hash)
		close(call.done)
		gsxCompileFlights.Unlock()
	}()
	gsxCompileCache.mu.RLock()
	prog, cached := gsxCompileCache.progs[hash]
	gsxCompileCache.mu.RUnlock()
	if cached {
		call.prog = prog
		return prog, nil
	}

	tree, _, prog, err := gosx.ParseAndCompileFile(path, data)
	tree.Release()
	if err != nil {
		call.err = err
		return nil, err
	}
	// Lower every {expr} hole now. After this the render path never calls
	// go/parser for this program.
	prewarmFileProgramExprs(prog)

	gsxCompileCache.mu.Lock()
	if prog.GoStructSchemas == nil {
		gsxCompileCache.progs[hash] = prog
	}
	gsxCompileCache.mu.Unlock()

	call.prog = prog
	return prog, nil
}

var defaultLayoutSlotComponents = []string{"Slot", "Outlet"}
var defaultLayoutHTMLPlaceholders = []string{"{{slot}}", "{{outlet}}", "<!-- gosx:slot -->", "<!--gosx:slot-->"}

// FileLayoutOptions configures how a file-backed layout injects the page body.
type FileLayoutOptions struct {
	SlotComponents   []string
	HTMLPlaceholders []string
}

// FileLayout loads a .gsx or .html layout file and returns a LayoutFunc that
// injects page content into <Slot /> / <Outlet /> markers or HTML placeholders.
func FileLayout(file string) (LayoutFunc, error) {
	return FileLayoutWithOptions(file, FileLayoutOptions{})
}

// FileLayoutWithOptions loads a file-backed layout with custom slot markers.
func FileLayoutWithOptions(file string, opts FileLayoutOptions) (LayoutFunc, error) {
	return FileLayoutWithOptionsAndRegistry(file, DefaultFileModuleRegistry(), opts)
}

// FileLayoutWithRegistry loads a file-backed layout using an explicit file
// module registry instead of the shared default registry.
func FileLayoutWithRegistry(file string, registry *FileModuleRegistry) (LayoutFunc, error) {
	return FileLayoutWithOptionsAndRegistry(file, registry, FileLayoutOptions{})
}

// FileLayoutWithOptionsAndRegistry loads a file-backed layout with custom slot
// markers and an explicit file module registry.
func FileLayoutWithOptionsAndRegistry(file string, registry *FileModuleRegistry, opts FileLayoutOptions) (LayoutFunc, error) {
	abs, err := filepath.Abs(file)
	if err != nil {
		return nil, fmt.Errorf("resolve %s: %w", file, err)
	}
	if _, err := os.Stat(abs); err != nil {
		return nil, fmt.Errorf("stat %s: %w", abs, err)
	}
	if registry == nil {
		registry = DefaultFileModuleRegistry()
	}
	return buildFileLayout(abs, layoutFilePage("", abs), resolveLayoutModule(registry, "", abs), opts), nil
}

func buildFileLayout(file string, page FilePage, module FileModule, opts FileLayoutOptions) LayoutFunc {
	return func(ctx *RouteContext, content gosx.Node) gosx.Node {
		node, err := renderFileLayout(file, ctx, content, page, module, opts)
		if err != nil {
			log.Printf("[gosx] file layout render error on %s: %v", file, err)
			ctx.SetStatus(http.StatusInternalServerError)
			ctx.dropFailedLayout(file)
			return defaultFileRouteError(err)
		}
		return node
	}
}

func renderFileLayout(file string, ctx *RouteContext, content gosx.Node, page FilePage, module FileModule, opts FileLayoutOptions) (gosx.Node, error) {
	var layoutOwn any
	var preloaded bool
	var parentProps any
	if ctx != nil && ctx.layoutData != nil {
		layoutOwn, preloaded = ctx.layoutData[file]
	}
	if ctx != nil && ctx.layoutParentProps != nil {
		parentProps = ctx.layoutParentProps[file]
	}
	if !preloaded && module.Load != nil {
		loaded, err := module.Load(ctx, page)
		if err != nil {
			return gosx.Node{}, err
		}
		layoutOwn = loaded
		if ctx != nil && loaded != nil {
			if ctx.layoutData == nil {
				ctx.layoutData = make(map[string]any)
			}
			ctx.layoutData[file] = loaded
		}
	}
	layoutCtx := ctx
	if ctx != nil && (ctx.layoutParentProps != nil || preloaded) {
		clone := *ctx
		clone.parentData = routeDataToMap(parentProps)
		// Layouts without a loader historically read the rendered page's data.
		// Only a layout with its own loader introduces an isolated data scope;
		// strict component props still flow forward through entryProps below.
		if module.Load != nil {
			clone.Data = mergeRouteLoadData(parentProps, layoutOwn)
		}
		clone.entryProps = nil
		layoutCtx = &clone
	}
	entryProps := forwardStrictStructProps(parentProps, layoutOwn)
	return renderFileNode(file, fileRenderOptions{
		ComponentReplacements: slotComponentReplacements("", opts),
		SlotContent:           content,
		HTMLPlaceholders:      htmlSlotPlaceholders(opts),
		EvalEnv:               filePageRenderEnv(layoutCtx, page, module),
		EntryProps:            entryProps,
		EntryChildren:         content,
		RequireReplacement:    true,
	})
}

func resolveLayoutModule(registry *FileModuleRegistry, root, file string) FileModule {
	if registry == nil {
		return FileModule{}
	}
	page := layoutFilePage(root, file)
	module, _ := resolveFileModule(registry, root, page)
	return module
}

func layoutFilePage(root, file string) FilePage {
	file = filepath.Clean(file)
	source := file
	if root != "" {
		root = filepath.Clean(root)
		if rel, err := filepath.Rel(root, file); err == nil && rel != "" && rel != "." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && rel != ".." {
			source = rel
		}
	}
	source = filepath.ToSlash(source)
	dir := filepath.ToSlash(filepath.Dir(source))
	if dir == "." {
		dir = ""
	}
	return FilePage{
		FilePath: file,
		Source:   source,
		Dir:      dir,
	}
}

type fileRenderOptions struct {
	ComponentReplacements map[string]string
	// SlotContent is the page output a layout places at its slot.
	SlotContent      gosx.Node
	HTMLPlaceholders []string
	// ScopeID is the sidecar stylesheet scope written onto root elements.
	ScopeID            string
	EvalEnv            fileRenderEnv
	RequireReplacement bool
	Scene3DStyles      gosxcss.Scene3DStylesheet
	// Profile installs an EXPERIMENTAL render-profile hook (gosx#185). A nil
	// Profile reproduces today's rendering exactly, byte for byte. See
	// RenderProfile. Only RenderProgramComponent sets this field, from
	// ProgramRenderEnv.Profile: renderFileNode, the entry point a
	// file-routed page or layout renders through, has no Profile field of
	// its own to set it from, so a file-routed page or layout cannot
	// install a render profile today (gosx#185 m6).
	Profile *RenderProfile
	// EntryProps supplies the typed props value for a strict component
	// rendered as the render entry (gosx#226). Only RenderProgramComponent
	// sets this field, from ProgramRenderEnv.Props: renderFileNode, the
	// entry point a file-routed page or layout renders through, has no
	// Props field of its own to set it from, so a file-routed page or
	// layout still cannot render with typed root props — a file-routed
	// entry's data comes from ctx.Data and a DataLoader, not a Go-typed
	// caller. See renderFileProgramHTML's strict-entry branch.
	EntryProps any
	// CallerProps says that EntryProps came from Go code that rendered the
	// component, so a legacy entry reads them as props. On a file-routed page
	// they are what Load returned, which such an entry reads from data.
	CallerProps bool
	// SourceDir is the absolute directory of the .gsx file being rendered.
	// A shared (./ or ../ prefixed) import resolves relative to it — see
	// writeSharedComponent. ir.Program carries no reliable directory of its
	// own at render time (Program.Dir is empty unless the build pipeline
	// sets it, and the compiled-program cache keys on content hash alone,
	// so two files with byte-identical content could share one cached
	// Program and one wrong Dir — see loadCachedGSXProgram), so this field
	// is how renderGSXFile threads the one directory it actually knows.
	// Empty for a program rendered through RenderProgramComponent, which
	// has no file path of its own to set it from: a shared call inside such
	// a program fails clearly at render time rather than resolving against
	// the wrong directory.
	SourceDir string
	// SourceFile locates render failures without mutating the shared program.
	SourceFile string
	// ProgramFile is the file that LoadFileProgram read for a program without a
	// SourceFile. Only the lookup of the other files of its folder uses it.
	ProgramFile string
	// EntryChildren supplies the children node for a strict component
	// rendered as the render entry (gosx#226, gosx#246). Only
	// RenderProgramComponent sets this field, built from its own
	// children ...gosx.Node parameter with gosx.Fragment: renderFileNode
	// has no children parameter of its own to build it from, so a
	// file-routed page or layout still cannot accept Go-supplied
	// children — same limitation as EntryProps, for the same reason.
	//
	// The zero Node (EntryChildren.IsZero()) means "no children
	// supplied", not "an empty children node": renderFileProgramHTML
	// only binds the "children" scope value when this is non-zero, so a
	// caller that never sets it — every existing caller before this
	// field existed — reproduces the prior unresolved-identifier
	// behavior byte for byte, not a bound empty Fragment. See
	// renderFileProgramHTML's strict-entry branch.
	EntryChildren gosx.Node
	// EntrySlots supplies named-slot values for a strict component rendered
	// as the render entry (gosx#249). Only RenderProgramComponent sets this
	// field, from ProgramRenderEnv.Slots. Keyed by slot name ("Title", not
	// "slotTitle" — see strictcomponent.SlotBindingName for the reserved
	// identifier a name binds to).
	//
	// A nil or empty map means "no slots supplied", the same "take no new
	// branch" contract EntryChildren's zero-Node sentinel keeps: every
	// caller that predates this field reproduces prior behavior exactly.
	// A key naming a slot comp's body does not declare (ir.Component.
	// AcceptsSlot) fails closed with a descriptive error instead of
	// silently rendering nothing — see renderFileProgramHTML's strict-entry
	// branch, and validateStrictCalleeChildren's arity-rule precedent for
	// why an unrecognized supply is an error rather than a silent no-op. A
	// slot comp's body declares but this map does not supply stays
	// unresolved, rendering empty, exactly the way an unsupplied
	// {children} does today.
	EntrySlots map[string]gosx.Node
}

func renderFileNode(path string, opts fileRenderOptions) (gosx.Node, error) {
	css := sidecarCSSFile(path)
	scopeID := fileCSSScopeID(css.path)
	opts.Scene3DStyles = opts.Scene3DStyles.Merge(fileScene3DStyles(css))

	switch filepath.Ext(path) {
	case ".html":
		// HTML layouts substitute placeholders in the raw bytes. The source
		// text now comes from a stat-keyed cache, so a request re-reads the file
		// only after an edit.
		source, err := loadCachedHTMLSource(path)
		if err != nil {
			return gosx.Node{}, err
		}
		node, used := renderHTMLFile(source, opts, scopeID)
		if opts.RequireReplacement && !used {
			return gosx.Node{}, fmt.Errorf("layout %s is missing a slot placeholder", path)
		}
		return node, nil
	case ".gsx":
		return renderGSXFile(path, opts, scopeID)
	default:
		return gosx.Node{}, fmt.Errorf("unsupported page extension: %s", path)
	}
}

func renderGSXFile(path string, opts fileRenderOptions, scopeID string) (gosx.Node, error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			panic(renderErrorFile(panicError(recovered), path))
		}
	}()
	prog, err := loadCachedGSXProgram(path)
	if err != nil {
		return gosx.Node{}, err
	}

	component, err := preferredGSXRenderComponent(path, prog)
	if err != nil {
		return gosx.Node{}, err
	}

	// opts.SourceDir resolves a shared (./ or ../ prefixed) import; see
	// writeSharedComponent and fileRenderOptions.SourceDir's doc comment.
	// path is absolute here (every caller of renderFileNode already resolves
	// one — FileLayoutWithOptionsAndRegistry, and the file router's own page
	// resolution), so filepath.Dir needs no further Abs call.
	opts.SourceDir = filepath.Dir(path)
	opts.SourceFile = path

	opts.ScopeID = scopeID
	node, replaced, err := renderGSXProgram(path, prog, component, opts)
	if err != nil {
		// Programs are shared by content hash; filenames belong to this
		// request's error rather than to the cached program.
		return gosx.Node{}, renderErrorFile(err, path)
	}
	if opts.RequireReplacement && !replaced {
		for _, name := range []string{"Slot", "Outlet"} {
			if hasComponent(prog, name) {
				return gosx.Node{}, fmt.Errorf("layout %s is missing a <Slot /> or <Outlet /> component; its own component %s takes the place of that tag", path, name)
			}
		}
		return gosx.Node{}, fmt.Errorf("layout %s is missing a <Slot /> or <Outlet /> component", path)
	}
	return node, nil
}

func preferredGSXRenderComponent(path string, prog *ir.Program) (string, error) {
	preferred := pageexpr.EntryNames(path)
	if refused := prog.UnrenderedEntries(preferred...); len(refused) > 0 {
		if !slices.Contains(preferred, refused[0].Name) {
			refused[0].Diagnostic.Hint += "; if another component is the page, name that one " + preferred[0]
		}
		return "", unrenderedError(refused[0], path)
	}
	for _, name := range preferred {
		if hasComponent(prog, name) {
			return name, nil
		}
	}
	if len(prog.Components) == 0 {
		return "", fmt.Errorf("no components found in %s", path)
	}
	// Without such a name the first component is the page. If another one is
	// refused, that may be the page instead, and the first its helper.
	for i := range prog.Components {
		if comp := &prog.Components[i]; !comp.IsIsland && !comp.IsEngine {
			if err := componentUnexecutedBodyError(comp, path); err != nil {
				return "", err
			}
		}
	}
	return prog.Components[0].Name, nil
}

func slotComponentReplacements(slotHTML string, opts FileLayoutOptions) map[string]string {
	names := opts.SlotComponents
	if len(names) == 0 {
		names = defaultLayoutSlotComponents
	}
	replacements := make(map[string]string, len(names))
	for _, name := range names {
		replacements[name] = slotHTML
	}
	return replacements
}

func htmlSlotPlaceholders(opts FileLayoutOptions) []string {
	if len(opts.HTMLPlaceholders) > 0 {
		return append([]string(nil), opts.HTMLPlaceholders...)
	}
	return append([]string(nil), defaultLayoutHTMLPlaceholders...)
}

// renderHTMLFile places the slot content into an .html layout. Without a CSS
// scope the content node is placed as is; scoping rewrites the whole text.
func renderHTMLFile(source string, opts fileRenderOptions, scopeID string) (gosx.Node, bool) {
	slot := opts.SlotContent
	if strings.TrimSpace(scopeID) != "" || !markup.HasHTML(slot) {
		replacements := opts.ComponentReplacements
		if markup.HasHTML(slot) {
			replacements = map[string]string{"Slot": gosx.RenderHTML(slot)}
		}
		rendered, used := replaceHTMLPlaceholders(source, replacements, opts.HTMLPlaceholders)
		return gosx.RawHTML(scopeHTMLFragmentRoots(rendered, scopeID)), used
	}
	var parts []gosx.Node
	used := false
	for {
		// The earliest placeholder wins, then the first listed, as with
		// strings.Replacer.
		at, size := -1, 0
		for _, placeholder := range opts.HTMLPlaceholders {
			if placeholder == "" {
				continue
			}
			if i := strings.Index(source, placeholder); i >= 0 && (at < 0 || i < at) {
				at, size = i, len(placeholder)
			}
		}
		if at < 0 {
			break
		}
		used = true
		parts = append(parts, gosx.RawHTML(source[:at]), slot)
		source = source[at+size:]
	}
	return gosx.Fragment(append(parts, gosx.RawHTML(source))...), used
}

func replaceHTMLPlaceholders(input string, replacements map[string]string, placeholders []string) (string, bool) {
	replacement := replacements["Slot"]
	if replacement == "" {
		replacement = replacements["Outlet"]
	}

	// One pass over the original layout: inserted page content must not be
	// rescanned for further placeholders.
	pairs := make([]string, 0, len(placeholders)*2)
	seen := make(map[string]bool, len(placeholders))
	used := false
	for _, placeholder := range placeholders {
		if placeholder == "" || seen[placeholder] {
			continue
		}
		seen[placeholder] = true
		if strings.Contains(input, placeholder) {
			used = true
		}
		pairs = append(pairs, placeholder, replacement)
	}
	if len(pairs) == 0 {
		return input, used
	}
	return strings.NewReplacer(pairs...).Replace(input), used
}

func scopeHTMLFragmentRoots(fragment, scopeID string) string {
	scopeID = strings.TrimSpace(scopeID)
	if fragment == "" || scopeID == "" {
		return fragment
	}
	var out strings.Builder
	out.Grow(len(fragment) + 64)
	walk := htmlWalk{attr: html.EscapeString(scopeID)}
	walk.feed(&out, fragment)
	return out.String()
}

// htmlWalk follows element depth through HTML written in pieces. With an attr
// it also copies each piece to out, adding the scope to root elements.
type htmlWalk struct {
	attr  string // escaped scope ID, or "" to only measure
	depth int
	// low is the least depth since a caller last set it.
	low int
	// split: a tag or comment ran past the end of its piece.
	split bool
	// underflow: an end tag had no element to close.
	underflow bool
	// added holds the spans of out where the scope was written.
	added [][2]int
}

const scopeAttrName = "data-gosx-s"

// htmlWalkHook, when a test sets it, sees the length of each piece walked.
var htmlWalkHook func(int)

func (w *htmlWalk) feed(out *strings.Builder, fragment string) {
	if htmlWalkHook != nil {
		htmlWalkHook(len(fragment))
	}
	write := func(s string) {
		if w.attr != "" {
			out.WriteString(s)
		}
	}
	for i := 0; i < len(fragment); {
		if fragment[i] != '<' {
			next := strings.IndexByte(fragment[i:], '<')
			if next < 0 {
				write(fragment[i:])
				return
			}
			write(fragment[i : i+next])
			i += next
			continue
		}
		switch {
		case strings.HasPrefix(fragment[i:], "<!--"):
			end := strings.Index(fragment[i+4:], "-->")
			if end < 0 {
				w.split = true
				write(fragment[i:])
				return
			}
			end += i + 7
			write(fragment[i:end])
			i = end
			continue
		}
		end := findHTMLTagEnd(fragment, i+1)
		if fragment[end-1] != '>' {
			w.split = true
		}
		tagText := fragment[i:end]
		added := false
		switch {
		case strings.HasPrefix(tagText, "</"):
			w.close()
		case strings.HasPrefix(tagText, "<!") || strings.HasPrefix(tagText, "<?"):
		default:
			if name := htmlTagName(tagText); name != "" {
				added = w.attr != "" && w.depth == 0 && !strings.Contains(tagText, scopeAttrName+"=")
				w.open(name, htmlTagSelfClosing(tagText))
			}
		}
		if added {
			w.addScope(out, tagText)
		} else {
			write(tagText)
		}
		i = end
	}
}

// addScope writes tag with the scope attribute before its closing delimiter.
func (w *htmlWalk) addScope(out *strings.Builder, tag string) {
	at := len(tag) - 1
	if at > 0 && tag[at-1] == '/' {
		at--
	}
	out.WriteString(tag[:at])
	w.writeScope(out)
	out.WriteString(tag[at:])
}

func (w *htmlWalk) writeScope(out *strings.Builder) {
	from := out.Len()
	out.WriteString(" " + scopeAttrName + `="`)
	out.WriteString(w.attr)
	out.WriteByte('"')
	w.added = append(w.added, [2]int{from, out.Len()})
}

func (w *htmlWalk) open(name string, selfClosing bool) {
	if !selfClosing && !ir.VoidElements[strings.ToLower(name)] {
		w.depth++
	}
}

func (w *htmlWalk) close() {
	if w.depth > 0 {
		w.depth--
		w.low = min(w.low, w.depth)
	} else {
		w.underflow = true
	}
}

func findHTMLTagEnd(fragment string, start int) int {
	quote := byte(0)
	for i := start; i < len(fragment); i++ {
		ch := fragment[i]
		if quote != 0 {
			if ch == '\\' {
				i++
				continue
			}
			if ch == quote {
				quote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			quote = ch
			continue
		}
		if ch == '>' {
			return i + 1
		}
	}
	return len(fragment)
}

func htmlTagName(tag string) string {
	if len(tag) < 3 || tag[0] != '<' || tag[1] == '/' || tag[1] == '!' || tag[1] == '?' {
		return ""
	}
	start := 1
	for start < len(tag) && (tag[start] == ' ' || tag[start] == '\t' || tag[start] == '\n' || tag[start] == '\r') {
		start++
	}
	end := start
	for end < len(tag) {
		ch := tag[end]
		if ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r' || ch == '/' || ch == '>' {
			break
		}
		end++
	}
	if start == end {
		return ""
	}
	return tag[start:end]
}

func htmlTagSelfClosing(tag string) bool {
	trimmed := strings.TrimSpace(tag)
	return strings.HasSuffix(trimmed, "/>")
}

type fileComponentHTMLAttrs struct {
	values        map[string]any
	authoredNames map[string]bool
}

// defaultRenderedComponent emits the fallback markup for an unresolved
// component reference: a <div data-gosx-component="Tag"> carrying every
// attribute the reference supplied, so client-side hydration can find and
// mount the real component.
//
// attrs iterates in sorted name order (gosx#188): Go's map iteration order
// is randomized per run, so two renders of the same input previously
// differed only in attribute order — byte-identity goldens, HTTP ETags, and
// caches all churn on content that has not actually changed. Sorting names
// before emission makes the output deterministic across runs and processes.
func defaultRenderedComponent(tag string, attrs fileComponentHTMLAttrs, childrenHTML string) string {
	var b strings.Builder
	fmt.Fprintf(&b, `<div data-gosx-component="%s"`, html.EscapeString(tag))
	names := make([]string, 0, len(attrs.values))
	for name := range attrs.values {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if attrs.authoredNames[name] {
			if !htmlattr.SafeAuthoredName(name) {
				continue
			}
		} else if !htmlattr.SafeSpreadName(name) {
			continue
		}
		value := attrs.values[name]
		safeName := html.EscapeString(name)
		switch v := value.(type) {
		case bool:
			if v {
				fmt.Fprintf(&b, " %s", safeName)
			}
		case string:
			fmt.Fprintf(&b, ` %s="%s"`, safeName, html.EscapeString(htmlattr.FilterURL(name, v)))
		default:
			fmt.Fprintf(&b, ` %s="%s"`, safeName, html.EscapeString(htmlattr.FilterURL(name, fmt.Sprint(v))))
		}
	}
	b.WriteByte('>')
	b.WriteString(childrenHTML)
	b.WriteString("</div>")
	return b.String()
}
