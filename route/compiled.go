package route

// Compiled file-route pages.
//
// `gosx build` can turn a page's IR program into Go functions (see
// build.pages.compile in gosx.config.json). This file is the runtime those
// functions call. Every operation here reuses the function the interpreter in
// fileprogram.go calls, so a compiled page and an interpreted page write the
// same bytes. A generated function runs only when both the source hash and the
// digest of the loaded IR program match what it was generated from. Every other
// case is interpreted.
//
// The exported names exist for generated code. Do not call them by hand.

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"html"
	"io"
	"log"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"sync/atomic"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/htmlattr"
	"m31labs.dev/gosx/internal/strictcomponent"
	"m31labs.dev/gosx/ir"
)

// CompiledPage is one generated page function and the identity of the source it
// was generated from.
type CompiledPage struct {
	// SourceHash is the SHA-256 of the .gsx file.
	SourceHash string
	// IRDigest is CompiledProgramDigest of the program the generator read.
	IRDigest string
	// Component is the render entry, such as Page or Layout.
	Component string
	// Source names the file for logs.
	Source string
	// Render writes the entry component.
	Render func(*PageWriter)
	// Constant marks a page whose markup reads nothing from the request.
	Constant bool

	// labels names each node in error messages, built once per loaded program.
	labels []string
	// size is the last output length, so the next render allocates once.
	size *atomic.Int64
	// output holds a Constant page's node once it has been rendered.
	output *atomic.Pointer[constantPage]
}

// constantPage is the output of a Constant page under one CSS scope.
type constantPage struct {
	scopeID string
	node    gosx.Node
}

// compiledKey includes the digest: two identical files can lower differently,
// because a strict page takes its prop types from the Go files beside it.
type compiledKey struct{ hash, digest, component string }

type compiledProgramKey struct {
	prog      *ir.Program
	component string
}

const compiledBindingLimit = 1024

type compiledSource struct{ source, component string }

var compiledPages struct {
	sync.RWMutex
	registered map[compiledKey]CompiledPage
	// sources finds the page built from a file name, to say why it is unused.
	sources map[compiledSource]CompiledPage
	// warned holds the files already reported as unused.
	warned map[compiledSource]bool
	// bindings caches the lookup for one loaded program, including a miss.
	bindings map[compiledProgramKey]*CompiledPage
}

var (
	compiledPageCount   atomic.Int64
	compiledRenderCount atomic.Int64
)

// RegisterCompiledPage adds a generated page. Generated packages call it from
// init.
func RegisterCompiledPage(page CompiledPage) {
	compiledPages.Lock()
	defer compiledPages.Unlock()
	if compiledPages.registered == nil {
		compiledPages.registered = make(map[compiledKey]CompiledPage)
		compiledPages.sources = make(map[compiledSource]CompiledPage)
		compiledPages.warned = make(map[compiledSource]bool)
	}
	compiledPages.sources[compiledSource{page.Source, page.Component}] = page
	compiledPages.registered[compiledKey{page.SourceHash, page.IRDigest, page.Component}] = page
	compiledPages.bindings = nil
	compiledPageCount.Store(int64(len(compiledPages.registered)))
}

// CompiledPageRenders reports how many renders a generated function served.
func CompiledPageRenders() int64 { return compiledRenderCount.Load() }

// compiledPageFor returns the generated function for a loaded program, or nil.
func compiledPageFor(path string, prog *ir.Program, component string) *CompiledPage {
	if compiledPageCount.Load() == 0 || os.Getenv("GOSX_COMPILED_PAGES") == "off" {
		return nil
	}
	key := compiledProgramKey{prog, component}
	compiledPages.RLock()
	page, known := compiledPages.bindings[key]
	compiledPages.RUnlock()
	if known {
		return page
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	hash := CompiledSourceHash(data)
	digest := CompiledProgramDigest(prog)
	lookup := compiledKey{hash, digest, component}
	compiledPages.Lock()
	defer compiledPages.Unlock()
	if found, ok := compiledPages.registered[lookup]; ok {
		found.labels, found.size = compiledNodeLabels(prog), new(atomic.Int64)
		found.output = new(atomic.Pointer[constantPage])
		page = &found
		if os.Getenv("GOSX_COMPILED_PAGES") == "log" {
			// Identical files share a registration; name the one loaded.
			name := compiledSourceName(path, component)
			if name == "" {
				name = found.Source
			}
			log.Printf("gosx: serving compiled page %s (%s)", name, component)
		}
	} else {
		warnUnusedCompiledPage(path, component, hash, digest)
	}
	if compiledPages.bindings == nil || len(compiledPages.bindings) >= compiledBindingLimit {
		compiledPages.bindings = make(map[compiledProgramKey]*CompiledPage)
	}
	compiledPages.bindings[key] = page
	return page
}

// warnUnusedCompiledPage logs, once per file, why the page built from it is not
// used. The caller holds the lock.
func warnUnusedCompiledPage(path, component, hash, digest string) {
	name := compiledSourceName(path, component)
	key := compiledSource{name, component}
	if name == "" || compiledPages.warned[key] {
		return
	}
	if reason := compiledMismatch(compiledPages.sources[key], hash, digest); reason != "" {
		compiledPages.warned[key] = true
		log.Printf("gosx: warning: compiled page %s is not used: %s; it is interpreted", name, reason)
	}
}

// compiledSourceName is the registered name of the file at path. The build
// names a file relative to the project, so the longest match wins. The caller
// holds the lock.
func compiledSourceName(path, component string) string {
	path = filepath.ToSlash(path)
	name := ""
	for key := range compiledPages.sources {
		if key.component == component && len(key.source) > len(name) &&
			(path == key.source || strings.HasSuffix(path, "/"+key.source)) {
			name = key.source
		}
	}
	return name
}

func compiledMismatch(page CompiledPage, hash, digest string) string {
	switch {
	case page.SourceHash != hash:
		return "the source file differs from the one the build compiled"
	case page.IRDigest != digest:
		return "this program's gosx lowers the source differently from the gosx that ran the build"
	default:
		return ""
	}
}

// VerifyCompiledPages reports each registered page that would not serve the
// file of the same name under root, with the reason. gosx build runs it against
// the deployment it wrote.
func VerifyCompiledPages(root string) []string {
	compiledPages.RLock()
	pages := make([]CompiledPage, 0, len(compiledPages.sources))
	for _, page := range compiledPages.sources {
		pages = append(pages, page)
	}
	compiledPages.RUnlock()
	var out []string
	for _, page := range pages {
		path := filepath.Join(root, filepath.FromSlash(page.Source))
		data, err := os.ReadFile(path)
		if err != nil {
			out = append(out, page.Source+": "+err.Error())
			continue
		}
		prog, _, err := CompilePageSource(path, data)
		if err != nil {
			out = append(out, page.Source+": "+err.Error())
			continue
		}
		if reason := compiledMismatch(page, CompiledSourceHash(data), CompiledProgramDigest(prog)); reason != "" {
			out = append(out, page.Source+": "+reason)
		}
	}
	sort.Strings(out)
	return out
}

// CompiledPageFiles lists the .gsx files the file router renders: pages, their
// layouts, and not-found and error pages.
func CompiledPageFiles(routes FileRoutes) []string {
	seen := map[string]bool{}
	var out []string
	var add func(FilePage)
	add = func(page FilePage) {
		if page.ErrorPage != nil {
			add(*page.ErrorPage)
		}
		for _, path := range append([]string{page.FilePath}, page.Layouts...) {
			if filepath.Ext(path) == ".gsx" && !seen[path] {
				seen[path] = true
				out = append(out, path)
			}
		}
	}
	for _, page := range routes.Pages {
		add(page)
	}
	for _, page := range []*FilePage{routes.NotFound, routes.Error} {
		if page != nil {
			add(*page)
		}
	}
	for _, scope := range routes.NotFoundScopes {
		add(scope.Page)
	}
	sort.Strings(out)
	return out
}

// checkCompiledPages binds every routed file when the router is built, so a
// page that will be interpreted is logged at startup.
func checkCompiledPages(routes FileRoutes) {
	if compiledPageCount.Load() == 0 {
		return
	}
	for _, path := range CompiledPageFiles(routes) {
		prog, err := loadCachedGSXProgram(path)
		if err != nil {
			continue
		}
		if component, err := preferredGSXRenderComponent(path, prog); err == nil {
			compiledPageFor(path, prog, component)
		}
	}
}

// compiledNodeLabels is the expression text writeNode records for each node,
// precomputed so a render does not build it again.
func compiledNodeLabels(prog *ir.Program) []string {
	labels := make([]string, len(prog.Nodes))
	for i := range prog.Nodes {
		node := &prog.Nodes[i]
		labels[i] = node.Text
		if node.Text == "" && node.Tag != "" {
			labels[i] = "<" + node.Tag + ">"
		}
	}
	return labels
}

// CompiledSourceHash is the registry hash of a .gsx file's bytes.
func CompiledSourceHash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// CompiledProgramDigest hashes everything in prog that a generated function
// depends on. It changes when the compiler lowers the same source differently.
func CompiledProgramDigest(prog *ir.Program) string {
	h := sha256.New()
	fmt.Fprintf(h, "%q %q %q\n", prog.Package, prog.Imports, prog.GoDecls)
	for _, fn := range prog.Unrendered {
		fmt.Fprintf(h, "U %q %t\n", fn.Name, fn.Entry)
	}
	for i := range prog.Components {
		c := &prog.Components[i]
		fmt.Fprintf(h, "C %q %d %t %t %t %q %d %d %q", c.Name, c.Syntax, c.IsIsland, c.IsEngine, c.AcceptsChildren, c.PropsType, c.Root, len(c.UnexecutedBody), c.UnboundParams)
		writeSortedDigest(h, c.PropsFields)
	}
	for i := range prog.Nodes {
		n := &prog.Nodes[i]
		fmt.Fprintf(h, "N %d %t %q %q %v", n.Kind, n.IsSyntheticConditional(), n.Tag, n.Text, n.Children)
		for _, a := range n.Attrs {
			fmt.Fprintf(h, "A %d %q %q %q", a.Kind, a.Name, a.Value, a.Expr)
		}
		writeSortedDigest(h, n.Slots)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func writeSortedDigest[V any](w io.Writer, values map[string]V) {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		fmt.Fprintf(w, " %q=%v", key, values[key])
	}
	io.WriteString(w, "\n")
}

// CompilePageSource compiles one .gsx file the way the file router does and
// names the component the router renders from it.
func CompilePageSource(path string, data []byte) (*ir.Program, string, error) {
	prog, err := compileCachedGSXFile(path, data)
	if err != nil {
		return nil, "", err
	}
	component, err := preferredGSXRenderComponent(path, prog)
	if err != nil {
		return nil, "", err
	}
	return prog, component, nil
}

// CompiledEscapedText is a text node as the interpreter writes it.
func CompiledEscapedText(text string) string {
	var b strings.Builder
	appendHTMLEscaped(&b, text)
	return b.String()
}

// CompiledStaticAttr is a static or boolean attribute as the interpreter
// writes it.
func CompiledStaticAttr(attr ir.Attr) string {
	var b strings.Builder
	renderFileAttr(&b, attr, fileRenderEnv{}, "")
	return b.String()
}

// PageWriter is the state one generated function writes through. It writes into
// the builder the renderer records, so CSS scopes, companion markers and large
// slot nodes are handled exactly as in an interpreted render.
type PageWriter struct {
	r      *fileProgramRenderer
	env    fileRenderEnv
	b      *strings.Builder
	labels []string
	// start is where the element being opened began.
	start int
}

// with returns a writer for another scope and builder.
func (w *PageWriter) with(env fileRenderEnv, b *strings.Builder) *PageWriter {
	return &PageWriter{r: w.r, env: env, b: b, labels: w.labels}
}

// renderGSXProgram runs the generated function for a page when one matches, and
// interprets the program otherwise.
func renderGSXProgram(path string, prog *ir.Program, component string, opts fileRenderOptions) (gosx.Node, bool, error) {
	page := compiledPageFor(path, prog, component)
	if page == nil || opts.Profile != nil || len(opts.EntrySlots) > 0 {
		return renderFileProgram(prog, component, opts)
	}
	// A constant page needs no renderer once its node exists. The conditions
	// keep it away from renders that bind children or must use a slot.
	constant := page.Constant && opts.EntryChildren.IsZero() && !opts.RequireReplacement && len(opts.ComponentReplacements) == 0
	if constant {
		if cached := page.output.Load(); cached != nil && cached.scopeID == opts.ScopeID {
			compiledRenderCount.Add(1)
			return cached.node, false, nil
		}
	}
	renderer := newFileProgramRenderer(prog, opts)
	comp, ok := renderer.components[component]
	if !ok {
		return renderFileProgram(prog, component, opts)
	}
	// The entry checks below mirror renderFileProgram. Whenever that function
	// would refuse, hand it the render so the error is its own.
	env := opts.EvalEnv.enterPage(renderer, comp)
	strict := comp.Syntax == ir.ComponentSyntaxStrict
	if strict && strings.TrimSpace(comp.PropsType) != "" {
		if opts.EntryProps == nil {
			return renderFileProgram(prog, component, opts)
		}
		if rv, ok := indirectReflectValue(reflect.ValueOf(opts.EntryProps)); ok && rv.Kind() == reflect.Map {
			return renderFileProgram(prog, component, opts)
		}
		props, err := strictSpreadProps(comp, opts.EntryProps)
		if err != nil {
			return renderFileProgram(prog, component, opts)
		}
		env = env.withValue("props", props)
	}
	if !opts.EntryChildren.IsZero() {
		if strict {
			env = env.withValue("children", opts.EntryChildren)
			renderer.replaced = renderer.replaced || comp.AcceptsChildren
		} else if len(opts.ComponentReplacements) == 0 {
			return renderFileProgram(prog, component, opts)
		}
	}
	node, replaced, err := runCompiledPage(page, renderer, comp, env)
	if constant && err == nil && !replaced {
		page.output.Store(&constantPage{opts.ScopeID, node})
	}
	return node, replaced, err
}

func runCompiledPage(page *CompiledPage, r *fileProgramRenderer, comp *ir.Component, env fileRenderEnv) (output gosx.Node, replaced bool, renderErr error) {
	compiledRenderCount.Add(1)
	defer func() {
		if recovered := recover(); recovered != nil {
			err, ok := recovered.(error)
			if !ok {
				err = fmt.Errorf("%v", recovered)
			}
			renderErr = locateRenderError(err, r.currentSpan, r.expression())
			output, replaced = gosx.Node{}, r.replaced
		}
		// Checked first: locating even a nil error allocates.
		if renderErr == nil {
			return
		}
		renderErr = locateRenderError(renderErr, comp.Span, comp.Name)
		if r.opts.SourceFile != "" {
			renderErr = renderErrorFile(renderErr, r.opts.SourceFile)
		}
	}()
	var b strings.Builder
	hint := int(page.size.Load())
	if hint == 0 {
		hint = fileProgramRenderSizeHint(r.prog)
	}
	b.Grow(hint)
	r.record.start(&b, r.opts.ScopeID)
	page.Render(&PageWriter{r: r, env: env, b: &b, labels: page.labels})
	if r.err != nil {
		return gosx.Node{}, r.replaced, r.err
	}
	if b.Len() <= compiledSizeKeep {
		page.size.Store(int64(b.Len()))
	}
	return r.record.finish(), r.replaced, nil
}

// compiledSizeKeep bounds the output length remembered for the next render.
const compiledSizeKeep = 1 << 20

// compiledOpenHint holds most opening tags the interpreter writes for Open.
const compiledOpenHint = 512

// at records the node being rendered for error messages.
func (w *PageWriter) at(id ir.NodeID) *ir.Node {
	node := &w.r.prog.Nodes[id]
	span := node.Span
	span.File = w.r.opts.SourceFile
	w.r.currentSpan, w.r.currentExpression, w.r.currentTag = span, w.labels[id], node.Tag
	return node
}

func (w *PageWriter) check() {
	if w.r.err != nil {
		w.r.err = locateRenderError(w.r.err, w.r.currentSpan, w.r.expression())
	}
}

// Raw writes markup the generator already escaped. It must hold no complete
// tag; elements go through Start and OpenTag.
func (w *PageWriter) Raw(markup string) { w.b.WriteString(markup) }

// Start begins an element's opening tag.
func (w *PageWriter) Start(markup string) {
	w.start = w.b.Len()
	w.b.WriteString(markup)
}

// OpenTag ends the opening tag begun by Start with end, ">" or " />".
func (w *PageWriter) OpenTag(tag, end string) { w.r.openTag(w.b, w.start, tag, end) }

// CloseTag writes an element's end tag.
func (w *PageWriter) CloseTag(tag string) { w.r.closeTag(w.b, tag) }

// HTML writes a raw HTML node.
func (w *PageWriter) HTML(markup string) { w.r.writeHTML(w.b, markup) }

// Text writes a string expression value.
func (w *PageWriter) Text(value string) { appendHTMLEscaped(w.b, value) }

// At names the node whose expression is evaluated next.
func (w *PageWriter) At(id ir.NodeID) { w.at(id) }

// AtAttr names the attribute whose expression is evaluated next.
func (w *PageWriter) AtAttr(id ir.NodeID, index int) {
	attr := &w.at(id).Attrs[index]
	if attr.Span.StartLine != 0 {
		w.r.currentSpan, w.r.currentExpression = attr.Span, attr.Expr
		w.r.currentSpan.File = w.r.opts.SourceFile
	}
}

// Value writes an expression value the way the interpreter writes it.
func (w *PageWriter) Value(value any) {
	w.check()
	if text, ok := value.(string); ok {
		appendHTMLEscaped(w.b, text)
		return
	}
	w.r.writeValue(w.b, value)
}

// Attr writes an attribute whose value came from an expression.
func (w *PageWriter) Attr(name string, value any) {
	w.check()
	renderFileEvaluatedAttr(w.b, name, value)
}

// AttrString is Attr for a typed string field, which needs no boxing. It
// mirrors renderFileEvaluatedAttr for a string value.
func (w *PageWriter) AttrString(name, value string) {
	w.check()
	if htmlattr.SafeAuthoredName(name) {
		writeFileAttrPair(w.b, html.EscapeString(name), htmlattr.FilterURL(name, value))
	}
}

// Eval evaluates an expression that is only shown, through the interpreter's
// evaluator. Ident and Select are for shown values too; whatever decides
// something goes through If, Each, Call or Node.
func (w *PageWriter) Eval(expr string) any {
	env := w.env
	env.shown = true
	return evalFileExpr(expr, env)
}

// Ident resolves a name in the current scope.
func (w *PageWriter) Ident(name string) any {
	env := w.env
	env.shown = true
	return evalIdent(name, env)
}

// Select reads target.name.
func (w *PageWriter) Select(target any, name string) any {
	if values, ok := target.(map[string]any); ok {
		if value, found := values[name]; found {
			return value
		}
	}
	env := w.env
	env.shown = true
	return env.selectMember(target, name)
}

// Node interprets one node, children included.
func (w *PageWriter) Node(id ir.NodeID) { w.r.writeNode(w.b, id, w.env) }

// Open writes the opening tag of an element, <Link>, <Form> or <ActionForm>
// whose attributes need the interpreter. The generated code writes the
// children and calls CloseTag.
func (w *PageWriter) Open(id ir.NodeID) {
	node := *w.at(id)
	node.Children, node.Slots = nil, nil
	tag := node.Tag
	// The interpreter writes the whole childless element to a builder of its
	// own; its opening tag then goes through the record like any other.
	var whole strings.Builder
	whole.Grow(compiledOpenHint)
	switch {
	case node.Kind == ir.NodeElement:
		w.r.writeElement(&whole, &node, w.env)
	default:
		if tag == "Link" {
			tag = "a"
		} else {
			tag = "form"
		}
		w.r.writeBuiltinComponent(&whole, &node, w.env)
	}
	w.check()
	open := strings.TrimSuffix(whole.String(), "</"+html.EscapeString(tag)+">")
	end := ">"
	if strings.HasSuffix(open, " />") {
		end = " />"
	}
	w.Start(strings.TrimSuffix(open, end))
	w.OpenTag(tag, end)
}

// Unreplaced runs compiled unless this node's tag is not the built-in: the
// render replaces it, as a layout does for <Slot />, or another file of the
// package declares it.
func (w *PageWriter) Unreplaced(id ir.NodeID, compiled func(*PageWriter)) {
	tag := w.r.prog.Nodes[id].Tag
	_, replaced := w.r.opts.ComponentReplacements[tag]
	if kind, err := w.r.siblingDeclares(tag); replaced || kind != 0 || err != nil {
		w.Node(id)
		return
	}
	compiled(w)
}

// If renders <If>, <Show>, <When> and JSX conditionals.
func (w *PageWriter) If(id ir.NodeID, body func(*PageWriter)) {
	node := w.at(id)
	if w.env.condition(node.Attrs) {
		body(w)
	} else {
		env := w.env
		env.shown = true
		w.r.writeValue(w.b, attrValue(node.Attrs, env, "fallback", "else"))
	}
	w.check()
}

// Each renders <Each> and <For>. It mirrors writeEach.
func (w *PageWriter) Each(id ir.NodeID, body func(*PageWriter)) {
	node := w.at(id)
	outer := w.env
	env := outer
	env.shown = true
	collection := attrValue(node.Attrs, env, "of", "each", "items")
	if collection == nil {
		w.check()
		return
	}
	itemName := strings.TrimSpace(stringValue(attrValue(node.Attrs, env, "as", "item")))
	if itemName == "" {
		itemName = "item"
	}
	indexName := strings.TrimSpace(stringValue(attrValue(node.Attrs, env, "index")))
	items := fileEachEntries(collection)
	if len(items) == 0 {
		w.r.writeValue(w.b, attrValue(node.Attrs, env, "fallback", "empty"))
		w.check()
		return
	}
	keyName := itemName + "Key"
	arena := make(fileScopeArena, 0, len(items)*fileEachBindingsPerItem(items, indexName))
	for _, entry := range items {
		scope := arena.push(env.scope, itemName, entry.Value)
		if indexName != "" {
			scope = arena.push(scope, indexName, entry.Index)
		}
		if entry.Key != nil {
			scope = arena.push(scope, keyName, entry.Key)
		}
		w.env = outer.withScope(scope)
		body(w)
	}
	w.env = outer
}

// childNode renders a call's children into a node the callee places. It mirrors
// renderChildrenNode.
func (w *PageWriter) childNode(children func(*PageWriter)) gosx.Node {
	if children == nil {
		return gosx.RawHTML("")
	}
	var b strings.Builder
	saved := *w.r.record
	w.r.record.start(&b, "")
	children(w.with(w.env, &b))
	node := w.r.record.finish()
	*w.r.record = saved
	return node
}

// Call renders a component declared in the same file. body writes the callee
// and children, which may be nil, writes the call's children. It mirrors
// writeLocalComponentWithChildren for a call without named slots.
func (w *PageWriter) Call(id ir.NodeID, body, children func(*PageWriter)) {
	node := w.at(id)
	comp := w.r.components[node.Tag]
	if _, replaced := w.r.opts.ComponentReplacements[node.Tag]; replaced && comp.Syntax != ir.ComponentSyntaxStrict {
		w.Node(id) // the <Slot> of a layout
		return
	}
	if err := w.env.depthError(comp); err != nil {
		w.r.renderError(err)
	}
	if w.r.err != nil {
		w.check()
		return
	}
	childrenNode := w.childNode(children)
	env := w.env
	env.renderer = w.r
	env = env.withSpreadFrame()
	props, rawSource, err := localComponentProps(comp, node.Attrs, env, childrenNode)
	if w.r.err != nil {
		w.check()
		return
	}
	var binding any = props
	if failure, ok := err.(*componentSpreadError); ok {
		failure.renderer = w.r
		binding = failure
	} else if err != nil {
		w.r.renderError(fmt.Errorf("render strict component %s: %w", comp.Name, err))
		w.check()
		return
	}
	if frame := env.sceneFrame(props); err == nil && frame.composition != nil {
		binding = &scenePropsBinding{props: props, frame: *frame}
	}
	scope := env.enter(w.r, comp, props, binding)
	scope.spreadFrame = nil
	scope = scope.withValue("children", childrenNode)
	if env.islandPreloadHints != nil && comp.AcceptsSlot("PreloadHints") {
		scope = scope.withValue(strictcomponent.SlotBindingName("PreloadHints"), env.islandPreloadHints())
	}
	if env.islandPageHead != nil && comp.AcceptsSlot("PageHead") {
		scope = scope.withValue(strictcomponent.SlotBindingName("PageHead"), env.islandPageHead())
	}
	scope.strictSpreadSource = rawSource
	scope.propsFrame = componentPropsFrameKind(comp)
	outer := w.env
	w.env = scope
	body(w)
	w.env = outer
}

// Props returns the current component's props map. Generated code for a typed
// component copies it into a struct and reads fields from that.
func (w *PageWriter) Props() (map[string]any, bool) {
	value, _ := w.env.lookupValue("props")
	props, ok := value.(map[string]any)
	return props, ok
}
