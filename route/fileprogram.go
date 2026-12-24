package route

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/constant"
	"go/parser"
	"html"
	"math"
	"net/http"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"m31labs.dev/gosx/internal/sceneprobe"

	"m31labs.dev/gosx"
	gosxcss "m31labs.dev/gosx/css"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/exprsem"
	"m31labs.dev/gosx/internal/exprvalue"
	"m31labs.dev/gosx/internal/htmlattr"
	"m31labs.dev/gosx/internal/islandartifact"
	"m31labs.dev/gosx/internal/pageexpr"
	"m31labs.dev/gosx/internal/strictcomponent"
	"m31labs.dev/gosx/ir"
	islandprogram "m31labs.dev/gosx/island/program"
	"m31labs.dev/gosx/markup"
	gosxscene "m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/server"
	"m31labs.dev/gosx/textlayout"
)

type fileProgramRenderer struct {
	goNames           *fileGoNames
	fileExprs         *fileProgramExprTable
	refuses           bool
	prog              *ir.Program
	components        map[string]*ir.Component
	componentIndex    map[string]int
	islandPrograms    map[string]*islandprogram.Program
	islandLower       func(int) (*islandprogram.Program, error)
	opts              fileRenderOptions
	replaced          bool
	err               error
	currentSpan       ir.Span
	currentExpression string
	// currentTag names the node when it has no expression; see expression.
	currentTag string
	// size remembers the program's last output length.
	size *atomic.Int64

	// record tracks the builder being written. Renderers of other files that
	// write into the same builder share it.
	record *htmlRecord
	// overlayEngines collects the comments of the workers inside the <Html> of
	// the scene being rendered.
	overlayEngines string
	// ownRecord and root are the storage of a render's entry renderer, so that
	// recording costs no allocation of its own.
	ownRecord htmlRecord
	root      strings.Builder

	// siblings holds the components of the other .gsx files in this file's
	// directory, loaded on the first unresolved tag of one render.
	siblings       map[string]sharedComponentTarget
	siblingsErr    error
	siblingsLoaded bool
	// siblingErrs keeps siblingRefusal's answers for this render.
	siblingErrs map[siblingTag]error
	// siblingDecls holds the names those files declare, loaded with the first
	// built-in tag.
	siblingDecls       map[string]siblingKind
	siblingDeclsErr    error
	siblingDeclsLoaded bool
}

func renderFileProgramHTML(prog *ir.Program, component string, opts fileRenderOptions) (string, bool, error) {
	node, replaced, err := renderFileProgram(prog, component, opts)
	if err != nil {
		return "", replaced, err
	}
	return gosx.RenderHTML(node), replaced, nil
}

func renderFileProgram(prog *ir.Program, component string, opts fileRenderOptions) (output gosx.Node, replaced bool, renderErr error) {
	// gosx#185: a render profile's validation pass runs before anything is
	// written, over the whole compiled program, not just the component
	// being rendered. A non-empty diagnostic list aborts the render here —
	// fail closed, no output written at all — rather than after the
	// component below has already produced partial HTML. It also runs
	// before the "component not found" check just below: a bad component
	// name and a Validate refusal can both apply to one call, and Validate
	// wins the race, reporting its diagnostics instead of the not-found
	// error (gosx#185 n2).
	if opts.Profile != nil && opts.Profile.Validate != nil {
		diags, err := runProfileValidate(opts.Profile.Validate, prog)
		if err != nil {
			return gosx.Node{}, false, err
		}
		if len(diags) > 0 {
			return gosx.Node{}, false, &RenderProfileError{Diagnostics: diags}
		}
	}
	renderer := newFileProgramRenderer(prog, opts)
	comp, ok := renderer.components[component]
	if !ok {
		return gosx.Node{}, false, fmt.Errorf("component %q not found", component)
	}
	if err := componentUnexecutedBodyError(comp, opts.SourceFile); err != nil {
		return gosx.Node{}, false, err
	}
	defer func() {
		if recovered := recover(); recovered != nil {
			var err error
			if recoveredErr, ok := recovered.(error); ok {
				err = recoveredErr
			} else {
				err = fmt.Errorf("%v", recovered)
			}
			renderErr = locateRenderError(err, renderer.currentSpan, renderer.expression())
			output = gosx.Node{}
			replaced = renderer.replaced
		}
		renderErr = locateRenderError(renderErr, comp.Span, component)
		if renderErr != nil && opts.SourceFile != "" {
			renderErr = renderErrorFile(renderErr, opts.SourceFile)
		}
	}()
	entryEnv := opts.EvalEnv.enterPage(renderer, comp)
	if comp.Syntax == ir.ComponentSyntaxStrict && strings.TrimSpace(comp.PropsType) != "" {
		// gosx#226: a strict component rendered as the render entry (not as a
		// nested <Component/> call inside some other component's body) has no
		// caller-side attribute list for localComponentProps to prove props
		// from. opts.EntryProps is the only other place a typed value can
		// come from — RenderProgramComponent sets it from
		// ProgramRenderEnv.Props. A nil EntryProps reproduces the original,
		// unconditional refusal byte-for-byte: this render entry always
		// required a props binding, and until a caller supplies one there is
		// still none to prove.
		if opts.EntryProps == nil {
			return gosx.Node{}, false, fmt.Errorf("strict render entry %s accepts props %s, but the file renderer has no root props binding; use a zero-props Page/Layout entry", comp.Name, comp.PropsType)
		}
		// gosx#248: a file-routed Load hook returns `any`, and every
		// existing app returns map[string]any from it — the shape
		// strictSpreadProps below always rejects, because a map cannot
		// prove field coverage the way a struct's declared fields can. Name
		// that specific, expected mistake here, before strictSpreadProps'
		// generic struct-kind check, so the message tells the author what
		// to return instead of just what was wrong: return a %s value (a
		// struct or *%s) from Load, not a map. A legacy entry never reaches
		// this branch (see comp.Syntax above), so a legacy Load hook
		// returning map[string]any keeps rendering unchanged.
		if rv, ok := indirectReflectValue(reflect.ValueOf(opts.EntryProps)); ok && rv.Kind() == reflect.Map {
			return gosx.Node{}, false, fmt.Errorf("strict render entry %s accepts props %s, but Load returned %s; return a %s value (a struct or *%s) instead of a map — the strict boundary proves declared struct fields, which a map cannot provide", comp.Name, comp.PropsType, rv.Type(), comp.PropsType, comp.PropsType)
		}
		// strictSpreadProps is the exact same boundary proof a nested
		// <Component {...props}/> call re-runs on every render (see
		// localComponentProps): reflect kind must be exactly Struct (a map
		// is rejected — it cannot prove field coverage), and every rendered
		// field is re-checked against its declared leaf type. Rendering a
		// strict component as an entry point goes through this same proof,
		// never around it.
		props, err := strictSpreadProps(comp, opts.EntryProps)
		if err != nil {
			return gosx.Node{}, false, locateEntryRenderError(fmt.Errorf("render strict entry %s (props %s): %w", comp.Name, comp.PropsType, err), prog, comp)
		}
		entryEnv = entryEnv.withValue("props", props)
	} else if comp.Syntax != ir.ComponentSyntaxStrict && opts.CallerProps && opts.EntryProps != nil {
		entryEnv = entryEnv.withValue("props", opts.EntryProps)
	}
	// gosx#226, gosx#246: a strict component rendered as the render entry has
	// no caller-side <Component>...</Component> children for writeLocalComponent
	// to render, the same gap EntryProps closes for props. opts.EntryChildren is
	// the only other place a children node can come from — RenderProgramComponent
	// builds it from its own children ...gosx.Node parameter. Checked
	// independently of the props branch above: a bare strict component (no
	// PropsType at all) can still declare {children} in its body and accept
	// them.
	//
	// A zero EntryChildren means "no children supplied" (see its doc comment),
	// so every caller that predates this field — including every file-routed
	// page and layout, which never sets it — takes no new branch here and
	// reproduces the prior unresolved-identifier "children" behavior
	// byte-for-byte, not a bound empty Fragment.
	if !opts.EntryChildren.IsZero() {
		if comp.Syntax != ir.ComponentSyntaxStrict {
			if len(opts.ComponentReplacements) == 0 {
				return gosx.Node{}, false, fmt.Errorf("render entry %s is not a strict component; children only bind to a strict render entry (see RenderProgramComponent)", comp.Name)
			}
		} else {
			entryEnv = entryEnv.withValue("children", opts.EntryChildren)
			if comp.AcceptsChildren {
				renderer.replaced = true
			}
		}
	}
	// gosx#249: a strict component rendered as the render entry has no
	// caller-side slot="Name" markup for writeLocalComponent to partition,
	// the same gap EntryChildren closes for the anonymous children hole.
	// opts.EntrySlots is the only other place a named-slot value can come
	// from — RenderProgramComponent builds it from ProgramRenderEnv.Slots.
	//
	// A nil or empty EntrySlots means "no slots supplied" — see its doc
	// comment — so every caller that predates this field takes no new
	// branch here. A key naming a slot comp's body does not declare fails
	// closed instead of silently doing nothing, the same arity-rule
	// precedent validateStrictCalleeChildren (ir/lower.go) sets for a
	// caller-side children supply the callee cannot place.
	if len(opts.EntrySlots) > 0 {
		if comp.Syntax != ir.ComponentSyntaxStrict {
			return gosx.Node{}, false, fmt.Errorf("render entry %s is not a strict component; slots only bind to a strict render entry (see RenderProgramComponent)", comp.Name)
		}
		names := make([]string, 0, len(opts.EntrySlots))
		for name := range opts.EntrySlots {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			if !comp.AcceptsSlot(name) {
				return gosx.Node{}, false, fmt.Errorf("render entry %s declares no slot named %q; declare {%s} in its body or remove this slot from ProgramRenderEnv.Slots", comp.Name, name, strictcomponent.SlotBindingName(name))
			}
			entryEnv = entryEnv.withValue(strictcomponent.SlotBindingName(name), opts.EntrySlots[name])
		}
	}
	// One builder carries the whole document. The renderer used to allocate a
	// fresh strings.Builder per element and let the parent copy the child's
	// string, which cost O(nodes x depth) byte traffic — a depth-100 page
	// allocated 1,085,241 B to emit 5,556 bytes.
	b := &renderer.root
	// The last render's length avoids growing the buffer in steps. The node
	// count covers the first render.
	if last := int(renderer.size.Load()); last > 0 {
		b.Grow(last + last/16)
	} else {
		b.Grow(fileProgramRenderSizeHint(prog))
	}
	renderer.record.start(b, opts.ScopeID)
	renderer.writeNode(b, comp.Root, entryEnv)
	if renderer.err != nil {
		return gosx.Node{}, renderer.replaced, renderer.err
	}
	// One very large render must not size every small one after it.
	if b.Len() <= compiledSizeKeep {
		renderer.size.Store(int64(b.Len()))
	}
	return renderer.record.finish(), renderer.replaced, nil
}

// runProfileValidate calls validate and recovers a panic instead of letting
// it unwind out of RenderProgramComponent and crash the caller's process
// (gosx#185 m5): a profile is trusted code, but "trusted" should not mean "a
// bug here takes down the whole render," any more than an AttrWriter bug
// should (see callAttrWriterSafely). A panic becomes a *RenderProfileError
// naming the Validate hook, the same fail-closed shape as an ordinary
// diagnostic refusal.
func runProfileValidate(validate func(*ir.Program) []ir.Diagnostic, prog *ir.Program) (diags []ir.Diagnostic, err error) {
	defer func() {
		if rec := recover(); rec != nil {
			err = &RenderProfileError{Diagnostics: []ir.Diagnostic{{
				Message: fmt.Sprintf("render profile: Validate panicked: %v", rec),
			}}}
		}
	}()
	return validate(prog), nil
}

// fileProgramRenderSizeHint estimates the output size from the node count so the
// top-level builder starts near its final capacity. A strings.Builder that grows
// from zero doubles its buffer, so it allocates about log2(N) times and copies
// about 2N bytes. The estimate stays static: it needs no per-program state, so
// it cannot retain a stale ir.Program after a hot reload.
func fileProgramRenderSizeHint(prog *ir.Program) int {
	const (
		bytesPerNode = 32
		minHint      = 256
		maxHint      = 64 << 10
	)
	size := len(prog.Nodes) * bytesPerNode
	if size < minHint {
		return minHint
	}
	if size > maxHint {
		return maxHint
	}
	return size
}

var fileProgramLookups sync.Map // immutable lookups keyed by compiled program pointer

const fileProgramLookupLimit = 128

var fileProgramLookupCache struct {
	mu    sync.Mutex
	fifo  [fileProgramLookupLimit]*ir.Program
	next  int
	count int
}

type fileProgramLookup struct {
	components map[string]*ir.Component
	indices    map[string]int
	size       *atomic.Int64
	goNames    *fileGoNames
	fileExprs  *fileProgramExprTable
	// refuses is set when the file declares something that must not render.
	refuses bool
}

func newFileProgramRenderer(prog *ir.Program, opts fileRenderOptions) *fileProgramRenderer {
	lookup, ok := fileProgramLookups.Load(prog)
	if !ok {
		fileExprs := fileProgramExprTableFor(prog) // may parse, so not under the lock
		fileProgramLookupCache.mu.Lock()
		lookup, ok = fileProgramLookups.Load(prog)
		if !ok {
			created := fileProgramLookup{
				components: make(map[string]*ir.Component, len(prog.Components)),
				indices:    make(map[string]int, len(prog.Components)),
				size:       new(atomic.Int64),
				goNames:    newFileGoNames(prog),
				fileExprs:  fileExprs,
				refuses:    len(prog.Unrendered) > 0,
			}
			for i := range prog.Components {
				created.components[prog.Components[i].Name] = &prog.Components[i]
				created.indices[prog.Components[i].Name] = i
				created.refuses = created.refuses || len(prog.Components[i].UnexecutedBody) > 0
			}
			if fileProgramLookupCache.count == fileProgramLookupLimit {
				oldest := fileProgramLookupCache.fifo[fileProgramLookupCache.next]
				fileProgramLookups.Delete(oldest)
			} else {
				fileProgramLookupCache.count++
			}
			fileProgramLookupCache.fifo[fileProgramLookupCache.next] = prog
			fileProgramLookupCache.next = (fileProgramLookupCache.next + 1) % fileProgramLookupLimit
			fileProgramLookups.Store(prog, created)
			lookup = created
		}
		fileProgramLookupCache.mu.Unlock()
	}
	cached := lookup.(fileProgramLookup)
	r := &fileProgramRenderer{
		prog:           prog,
		components:     cached.components,
		componentIndex: cached.indices,
		size:           cached.size,
		goNames:        cached.goNames,
		fileExprs:      cached.fileExprs,
		refuses:        cached.refuses,
		islandPrograms: make(map[string]*islandprogram.Program),
		opts:           opts,
	}
	r.record = &r.ownRecord
	return r
}

// expression names the source being rendered, for errors. It is built only
// when there is an error: most nodes are elements with no expression text.
func (r *fileProgramRenderer) expression() string {
	if r.currentExpression == "" && r.currentTag != "" {
		return "<" + r.currentTag + ">"
	}
	return r.currentExpression
}

// writeNode appends one IR node's HTML to b.
//
// Every function on the render spine takes the shared builder instead of
// returning a string. Leaf builtins that must hand their children to a helper
// (Motion, Video, TextBlock, bound components) still call renderChildren, which
// allocates its own builder.
func (r *fileProgramRenderer) writeNode(b *strings.Builder, nodeID ir.NodeID, env fileRenderEnv) {
	node := r.prog.NodeAt(nodeID)
	if node == nil || r.err != nil {
		return // nothing is shown of a failed render
	}
	span := node.Span
	span.File = r.opts.SourceFile
	r.currentSpan, r.currentExpression, r.currentTag = span, node.Text, node.Tag
	env.shown = node.Kind == ir.NodeExpr
	switch node.Kind {
	case ir.NodeElement:
		r.writeElement(b, node, env)
	case ir.NodeComponent:
		r.writeComponent(b, node, env)
	case ir.NodeText:
		appendHTMLEscaped(b, node.Text)
	case ir.NodeExpr:
		r.writeValue(b, evalFileExpr(node.Text, env))
	case ir.NodeFragment:
		r.writeChildren(b, node.Children, env)
	case ir.NodeRawHTML:
		r.writeHTML(b, node.Text)
	}
	if r.err != nil {
		r.err = locateRenderError(r.err, span, r.expression())
	}
}

func appendHTMLEscaped(b *strings.Builder, value string) {
	// Most rendered text contains no escapable bytes. This fast path avoids
	// scanning each byte and writes the original string without intermediates.
	if !strings.ContainsAny(value, "&'<>\"") {
		b.WriteString(value)
		return
	}
	start := 0
	for i := 0; i < len(value); i++ {
		var escaped string
		switch value[i] {
		case '&':
			escaped = "&amp;"
		case '\'':
			escaped = "&#39;"
		case '<':
			escaped = "&lt;"
		case '>':
			escaped = "&gt;"
		case '"':
			escaped = "&#34;"
		}
		if escaped != "" {
			b.WriteString(value[start:i])
			b.WriteString(escaped)
			start = i + 1
		}
	}
	b.WriteString(value[start:])
}

func (r *fileProgramRenderer) writeElement(b *strings.Builder, node *ir.Node, env fileRenderEnv) {
	if !htmlattr.ValidTag(node.Tag) {
		return
	}
	env.shown = true // the attributes; writeNode resets it for the children
	tag := html.EscapeString(node.Tag)
	isForm := strings.EqualFold(node.Tag, "form")
	formContract := fileAutoManagedFormContract(node.Attrs, env, isForm)
	// gosx#179: a <form data-gosx-managed> shorthand attribute expands the
	// same way here as it does through node.go's RenderHTML (Go Node API
	// path) and the island package's resolved-tree renderer — see
	// fileManagedFormShorthandTruthy and gosx.ManagedFormShorthandTruthy,
	// the shared truthy rule all three render paths call. Unlike the
	// method-based auto-detection above, the shorthand does not set a
	// mode: the HTML method attribute, if present, stays authoritative
	// for the navigation runtime.
	shorthandManaged := isForm && fileManagedFormShorthandTruthy(node.Attrs, env)
	if shorthandManaged {
		formContract.Managed = true
	}
	start := b.Len()
	b.WriteByte('<')
	b.WriteString(tag)
	attrs := node.Attrs
	// excludeSpreadKey filters the shorthand key back out of a
	// {...extra}-supplied spread map, matching stripManagedFormShorthandAttr's
	// removal of a directly-written shorthand attribute above (gosx#179 F4).
	// Only set once the shorthand has actually expanded — an opted-out or
	// absent shorthand must stay visible in the output exactly as authored.
	excludeSpreadKey := ""
	if shorthandManaged {
		attrs = stripManagedFormShorthandAttr(attrs)
		excludeSpreadKey = gosx.ManagedFormShorthandAttr
	}
	if formContract.Managed {
		attrs = managedFormAttrs(attrs, formContract.Mode)
	}
	// gosx#185: a render profile's AttrWriter, when set, sees this same
	// attrs slice — after the managed-form shorthand attribute is removed
	// (the hook never sees the shorthand itself, or the runtime-contract
	// attributes it expands into: those are added afterward, in
	// writeManagedFormContract, outside AttrWriter's reach entirely),
	// before renderAttrs' own escaping — and can rewrite, veto, or append
	// entries. Any author-written copy of a #179 contract attribute name
	// that IS present here (see renderProfileContractAttrNames) still goes
	// to the hook, but renderAttrsWithProfile discards whatever the hook's
	// output does to it and restores the original (gosx#185 B1) — that
	// reconciled, effective list is what writeManagedFormContractPostHook
	// below computes contract presence from. No profile, or a profile with
	// no AttrWriter, takes the original renderAttrs/writeManagedFormContract
	// path unchanged.
	if writer := r.profileAttrWriter(); writer != nil {
		effective := r.renderAttrsWithProfile(b, node.Tag, attrs, env, excludeSpreadKey, writer)
		r.writeManagedFormContractPostHook(b, effective, formContract)
	} else {
		r.renderAttrs(b, attrs, env, excludeSpreadKey)
		r.writeManagedFormContract(b, node.Attrs, env, formContract)
	}
	// Match node.go's renderNodeHTML: only self-close a void element that has
	// no children. The old branch dropped children silently.
	if ir.VoidElements[node.Tag] && len(node.Children) == 0 {
		r.openTag(b, start, node.Tag, " />")
		return
	}
	r.openTag(b, start, node.Tag, ">")
	r.writeChildren(b, node.Children, env)
	r.closeTag(b, node.Tag)
}

func (r *fileProgramRenderer) writeComponent(b *strings.Builder, node *ir.Node, env fileRenderEnv) {
	// JSX conditional expressions lower to a compiler-owned <If> shape. The
	// marker distinguishes that control flow from an authored <If/> reference,
	// so a same-file component named If only shadows authored calls.
	if node.IsSyntheticConditional() {
		r.writeConditional(b, node, env)
		return
	}

	if r.writeDeclaredComponent(b, node, env) {
		return
	}

	if replacement, ok := r.opts.ComponentReplacements[node.Tag]; ok {
		r.replaced = true
		if slot := r.opts.SlotContent; markup.HasHTML(slot) {
			r.writeNodeValue(b, slot)
			return
		}
		if replacement != "" {
			r.writeHTML(b, replacement)
			return
		}
		r.writeChildren(b, node.Children, env)
		return
	}

	if err := r.descendantRefusal(node, env); err != nil {
		r.renderError(err)
		return
	}

	if r.writeBuiltinComponent(b, node, env) {
		return
	}

	if r.writeSharedComponent(b, node, env) {
		return
	}

	if r.writeBoundComponent(b, node, env) {
		return
	}

	if r.writeSiblingComponent(b, node, env) {
		return
	}

	// The placeholder shows the children. An engine, a component of the file's Go
	// code or one of another package may guard them, so those need a binding.
	if len(node.Children) > 0 || len(node.Slots) > 0 {
		if strings.Contains(node.Tag, ".") || r.components[node.Tag] != nil || env.goNames.declares(node.Tag) || env.goNames.kind(node.Tag) != 0 {
			r.renderError(refusedRender{fmt.Errorf("render component %s: no binding provides it, so its children cannot be shown; bind it through route.FileModuleOptions.Bindings", node.Tag)})
			return
		}
		unknown := env.locate(fmt.Errorf("nothing declares or binds component %s, so a placeholder shows its children to everyone", node.Tag))
		logOnce(fmt.Sprint(r.opts.SourceFile, unknown), unknown)
	}

	env.shown = true
	r.writeHTML(b, defaultRenderedComponent(node.Tag, r.componentHTMLAttrs(node.Attrs, env), r.renderChildren(node.Children, env)))
}

// writeDeclaredComponent renders a tag that the page's file declares, or, for the
// name of a built-in, another file of the folder. That declaration comes before
// the layout tags, the built-ins and the bindings, as it does in the Go that gosx
// compile writes. Otherwise file rendering would run another component, and a
// guard could be replaced by markup that shows its children.
//
// It reports false for a tag that the package does not declare.
func (r *fileProgramRenderer) writeDeclaredComponent(b *strings.Builder, node *ir.Node, env fileRenderEnv) bool {
	var refusal error
	_, replaced := r.opts.ComponentReplacements[node.Tag]
	builtin := pageexpr.Builtin(node.Tag)
	if comp := r.components[node.Tag]; comp != nil {
		switch {
		case comp.IsEngine, env.wrapsBuiltin(comp):
			return false
		case len(comp.UnexecutedBody) > 0:
			refusal = componentUnexecutedBodyError(comp, r.opts.SourceFile)
		case replaced && (comp.IsIsland || comp.Syntax != ir.ComponentSyntaxStrict):
			return false // the <Slot> of a layout
		case comp.IsIsland:
			// An island must not go through writeLocalComponent, which would
			// write its body as ordinary server HTML and skip env.island: no
			// hydration script, no client VM program, no props payload.
			r.writeHTML(b, r.renderLocalIsland(node.Tag, node, env))
			return true
		default:
			r.writeLocalComponent(b, comp, node, env)
			return true
		}
	} else if replaced {
		return false
	} else if decl, ok := r.prog.UnrenderedByName(node.Tag); ok {
		refusal = unrenderedError(decl, r.opts.SourceFile)
	} else if builtin {
		switch kind, err := r.siblingDeclares(node.Tag); {
		case err != nil:
			refusal = err
		case kind == siblingRuns:
			return r.writeSiblingComponent(b, node, env)
		case kind == siblingCannotRun:
			refusal = r.siblingRefusal(node, true)
		}
	}
	// A binding of the name is that declaration, compiled to Go.
	if refusal != nil && !r.writeBoundComponent(b, node, env) {
		r.renderError(refusal)
	}
	return refusal != nil
}

// writeBuiltinComponent renders the tags that pageexpr.Builtin names.
func (r *fileProgramRenderer) writeBuiltinComponent(b *strings.Builder, node *ir.Node, env fileRenderEnv) bool {
	env.shown = true // all but conditions, which env.condition evaluates
	switch node.Tag {
	case "If", "Show", "When":
		r.writeConditional(b, node, env)
	case "Each", "For":
		r.writeEach(b, node, env)
	case "Link":
		r.writeLink(b, node, env)
	case "Form":
		r.writeManagedForm(b, node, env, managedFormOptions{})
	case "ActionForm":
		r.writeManagedForm(b, node, env, managedFormOptions{
			defaultMethod: strings.ToLower(http.MethodPost),
			defaultAction: fileRenderActionPath(env, stringValue(attrValue(node.Attrs, env, "actionName"))),
		})
	case "Image":
		r.writeHTML(b, r.renderImage(node, env))
	case "Motion":
		r.writeHTML(b, r.renderMotion(node, env))
	case "Video":
		r.writeHTML(b, r.renderVideo(node, env))
	case "TextBlock":
		r.writeHTML(b, r.renderTextBlock(node, env))
	case "Stylesheet":
		r.writeHTML(b, r.renderStylesheet(node, env))
	case "Surface":
		r.writeHTML(b, r.renderSurface(node, env))
	case "Worker":
		r.writeHTML(b, r.renderWorker(node, env))
	case "Scene3D":
		r.writeHTML(b, r.renderScene3D(node, env))
	default:
		return false
	}
	return true
}

func (r *fileProgramRenderer) writeConditional(b *strings.Builder, node *ir.Node, env fileRenderEnv) {
	if env.condition(node.Attrs) {
		r.writeChildren(b, node.Children, env)
		return
	}
	env.shown = true
	fallback := attrValue(node.Attrs, env, "fallback", "else")
	r.writeValue(b, fallback)
}

// condition evaluates the test of an <If>, <Show> or <When>. It decides what is
// shown, so it is never merely shown itself.
func (env fileRenderEnv) condition(attrs []ir.Attr) bool {
	env.shown = false
	value := attrValue(attrs, env, conditionAttrs...)
	_, failed := value.(error)
	return truthy(env.answer(value, failed && conditionCalls(attrs)))
}

var conditionAttrs = []string{"when", "if", "cond", "test"}

// conditionCalls reports whether the test comes straight from a call.
func conditionCalls(attrs []ir.Attr) bool {
	for _, name := range conditionAttrs {
		for i := range attrs {
			if attrs[i].Name == name {
				return attrs[i].Kind == ir.AttrExpr && isCallSource(attrs[i].Expr)
			}
		}
	}
	return false
}

func (r *fileProgramRenderer) writeEach(b *strings.Builder, node *ir.Node, env fileRenderEnv) {
	collection := attrValue(node.Attrs, env, "of", "each", "items")
	if collection == nil {
		return
	}

	itemName := strings.TrimSpace(stringValue(attrValue(node.Attrs, env, "as", "item")))
	if itemName == "" {
		itemName = "item"
	}
	indexName := strings.TrimSpace(stringValue(attrValue(node.Attrs, env, "index")))

	items := fileEachEntries(collection)
	if len(items) == 0 {
		fallback := attrValue(node.Attrs, env, "fallback", "empty")
		r.writeValue(b, fallback)
		return
	}

	// Build the key binding name once instead of once per item, and take every
	// per-item binding from one arena.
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
		r.writeChildren(b, node.Children, env.withScope(scope))
	}
}

// fileEachBindingsPerItem sizes the loop scope arena. It is a capacity hint, so
// an inexact answer stays correct.
func fileEachBindingsPerItem(items []fileEachEntry, indexName string) int {
	count := 1
	if indexName != "" {
		count++
	}
	if len(items) > 0 && items[0].Key != nil {
		count++
	}
	return count
}

func (r *fileProgramRenderer) writeLink(b *strings.Builder, node *ir.Node, env fileRenderEnv) {
	start := b.Len()
	b.WriteString("<a")
	contract := fileManagedLinkContractForAttrs(node.Attrs, env)
	r.renderLinkAttrs(b, node.Attrs, env)
	r.writeManagedLinkContract(b, node.Attrs, env, contract)
	r.openTag(b, start, "a", ">")
	r.writeChildren(b, node.Children, env)
	r.closeTag(b, "a")
}

func (r *fileProgramRenderer) renderLinkAttrs(b *strings.Builder, attrs []ir.Attr, env fileRenderEnv) {
	for _, attr := range attrs {
		if linkReservedAttr(attr.Name) || (attr.Kind != ir.AttrSpread && !htmlattr.SafeAuthoredName(normalizeFileAttrName(attr.Name))) {
			continue
		}
		switch attr.Kind {
		case ir.AttrStatic:
			writeFileAttrPair(b, html.EscapeString(normalizeFileAttrName(attr.Name)), htmlattr.FilterURL(attr.Name, attr.Value))
		case ir.AttrExpr:
			renderFileEvaluatedAttr(b, normalizeFileAttrName(attr.Name), evalFileExpr(attr.Expr, env))
		case ir.AttrBool:
			writeFileAttrName(b, html.EscapeString(normalizeFileAttrName(attr.Name)))
		case ir.AttrSpread:
			for _, entry := range sortedSpreadProps(evalFileExpr(attr.Expr, env)) {
				key := entry.Key
				value := entry.Value
				normalized := normalizeFileAttrName(key)
				// gosx#189: drop an invalid spread key inertly, same rule
				// and same shared helper as renderFileSpreadAttrs.
				if normalized == "" || linkReservedAttr(normalized) || !htmlattr.SafeSpreadName(normalized) {
					continue
				}
				renderFileEvaluatedAttr(b, normalized, value)
			}
		}
	}
}

func normalizedLinkPrefetchValue(attrs []ir.Attr, env fileRenderEnv) (string, bool) {
	return server.NormalizeNavigationLinkPrefetch(stringValue(attrValue(attrs, env, server.NavigationLinkPrefetchAttr, "prefetch")))
}

func linkReservedAttr(name string) bool {
	switch normalizeFileAttrName(strings.TrimSpace(name)) {
	case "prefetch", server.NavigationLinkPrefetchAttr, "current", server.NavigationLinkCurrentAttr, server.NavigationLinkCurrentPolicyAttr:
		return true
	default:
		return false
	}
}

type fileManagedLinkContract struct {
	Current          string
	CurrentPolicy    string
	Prefetch         string
	PrefetchProvided bool
}

type fileManagedLinkPresence struct {
	Navigation       bool
	LinkState        bool
	PrefetchState    bool
	Enhancement      bool
	EnhancementLayer bool
	Fallback         bool
	AriaCurrent      bool
}

func fileCurrentRequestPath(env fileRenderEnv) string {
	pageBinding, _ := env.lookupValue("page")
	if pageValue, ok := pageBinding.(map[string]any); ok {
		if current := strings.TrimSpace(stringValue(pageValue["target"])); current != "" {
			return current
		}
		if current := strings.TrimSpace(stringValue(pageValue["path"])); current != "" {
			return current
		}
	}
	requestBinding, _ := env.lookupValue("request")
	if requestValue, ok := requestBinding.(map[string]any); ok {
		if current := strings.TrimSpace(stringValue(requestValue["target"])); current != "" {
			return current
		}
		if current := strings.TrimSpace(stringValue(requestValue["path"])); current != "" {
			return current
		}
	}
	return "/"
}

func fileManagedLinkContractForAttrs(attrs []ir.Attr, env fileRenderEnv) fileManagedLinkContract {
	currentPolicy := normalizedLinkCurrentPolicy(attrs, env)
	prefetch, prefetchProvided := normalizedLinkPrefetchValue(attrs, env)
	return fileManagedLinkContract{
		Current:          server.ResolveNavigationLinkCurrent(stringValue(attrValue(attrs, env, "href")), fileCurrentRequestPath(env), currentPolicy),
		CurrentPolicy:    currentPolicy,
		Prefetch:         prefetch,
		PrefetchProvided: prefetchProvided,
	}
}

func fileManagedLinkPresenceForAttrs(attrs []ir.Attr, env fileRenderEnv) fileManagedLinkPresence {
	return fileManagedLinkPresence{
		Navigation:       attrValue(attrs, env, server.NavigationLinkAttr) != nil,
		LinkState:        attrValue(attrs, env, server.NavigationLinkStateAttr) != nil,
		PrefetchState:    attrValue(attrs, env, server.NavigationLinkPrefetchStateAttr) != nil,
		Enhancement:      attrValue(attrs, env, server.NavigationEnhanceAttr) != nil,
		EnhancementLayer: attrValue(attrs, env, server.NavigationEnhanceLayerAttr) != nil,
		Fallback:         attrValue(attrs, env, server.NavigationFallbackAttr) != nil,
		AriaCurrent:      attrValue(attrs, env, "aria-current", "ariaCurrent") != nil,
	}
}

func (r *fileProgramRenderer) writeManagedLinkContract(b *strings.Builder, attrs []ir.Attr, env fileRenderEnv, contract fileManagedLinkContract) {
	presence := fileManagedLinkPresenceForAttrs(attrs, env)
	r.writeManagedLinkBaseAttrs(b, presence)
	r.writeManagedLinkCurrentAttrs(b, contract)
	r.writeManagedLinkPrefetchAttrs(b, presence, contract)
	r.writeManagedLinkA11yAttrs(b, presence, contract)
}

func (r *fileProgramRenderer) writeManagedLinkBaseAttrs(b *strings.Builder, presence fileManagedLinkPresence) {
	if !presence.Navigation {
		b.WriteString(" " + server.NavigationLinkAttr)
	}
	if !presence.LinkState {
		fmt.Fprintf(b, ` %s="idle"`, server.NavigationLinkStateAttr)
	}
	if !presence.Enhancement {
		fmt.Fprintf(b, ` %s="navigation"`, server.NavigationEnhanceAttr)
	}
	if !presence.EnhancementLayer {
		fmt.Fprintf(b, ` %s="bootstrap"`, server.NavigationEnhanceLayerAttr)
	}
	if !presence.Fallback {
		fmt.Fprintf(b, ` %s="native-link"`, server.NavigationFallbackAttr)
	}
}

func (r *fileProgramRenderer) writeManagedLinkCurrentAttrs(b *strings.Builder, contract fileManagedLinkContract) {
	fmt.Fprintf(b, ` %s="%s"`, server.NavigationLinkCurrentPolicyAttr, html.EscapeString(contract.CurrentPolicy))
	fmt.Fprintf(b, ` %s="%s"`, server.NavigationLinkCurrentAttr, html.EscapeString(contract.Current))
}

func (r *fileProgramRenderer) writeManagedLinkPrefetchAttrs(b *strings.Builder, presence fileManagedLinkPresence, contract fileManagedLinkContract) {
	if !presence.PrefetchState {
		fmt.Fprintf(b, ` %s="idle"`, server.NavigationLinkPrefetchStateAttr)
	}
	if contract.PrefetchProvided {
		fmt.Fprintf(b, ` %s="%s"`, server.NavigationLinkPrefetchAttr, html.EscapeString(contract.Prefetch))
	}
}

func (r *fileProgramRenderer) writeManagedLinkA11yAttrs(b *strings.Builder, presence fileManagedLinkPresence, contract fileManagedLinkContract) {
	if contract.Current == "page" && !presence.AriaCurrent {
		fmt.Fprintf(b, ` aria-current="page" %s="true"`, server.NavigationLinkManagedCurrentAttr)
	}
}

func normalizedLinkCurrentPolicy(attrs []ir.Attr, env fileRenderEnv) string {
	return server.NormalizeNavigationLinkCurrentPolicy(stringValue(attrValue(
		attrs,
		env,
		server.NavigationLinkCurrentPolicyAttr,
		server.NavigationLinkCurrentAttr,
		"current",
	)))
}

type managedFormOptions struct {
	defaultMethod string
	defaultAction string
}

type fileManagedFormContract struct {
	Managed bool
	Mode    string
}

type fileManagedFormPresence struct {
	Form             bool
	State            bool
	Enhancement      bool
	EnhancementLayer bool
	Fallback         bool
}

func (r *fileProgramRenderer) writeManagedForm(b *strings.Builder, node *ir.Node, env fileRenderEnv, opts managedFormOptions) {
	contract := fileBuiltinManagedFormContract(node.Attrs, env, opts.defaultMethod)
	start := b.Len()
	b.WriteString("<form")
	if method := strings.TrimSpace(opts.defaultMethod); method != "" && attrValue(node.Attrs, env, "method") == nil {
		fmt.Fprintf(b, ` method="%s"`, html.EscapeString(method))
	}
	if action := strings.TrimSpace(opts.defaultAction); action != "" && attrValue(node.Attrs, env, "action") == nil {
		fmt.Fprintf(b, ` action="%s"`, html.EscapeString(action))
	}
	// The <Form>/<ActionForm> builtins are always managed, so an author-
	// written data-gosx-managed shorthand alongside them is always noise —
	// strip it (both a directly-written and a {...extra}-supplied copy)
	// instead of rendering it beside the full contract it did nothing to
	// produce (gosx#179 F9).
	attrs := stripManagedFormShorthandAttr(node.Attrs)
	r.renderAttrs(b, managedFormAttrs(attrs, contract.Mode), env, gosx.ManagedFormShorthandAttr)
	r.writeManagedFormContract(b, node.Attrs, env, contract)
	r.openTag(b, start, "form", ">")
	r.writeChildren(b, node.Children, env)
	r.closeTag(b, "form")
}

// renderImage renders the <Image> builtin tag. It emits a manifest-backed
// <picture> (gosx#201) when gosx build's imagepipe stage (gosx#200)
// recorded build-time variants for this src; otherwise it falls straight
// through, unchanged, to the #199-fixed server.Image path — the runtime
// optimizer URL, or a plain passthrough <img> for a source server.Image
// does not optimize. Dev mode (no prior `gosx build`) always takes the
// fallback: there is no manifest to read yet, so nothing here ever blocks
// or changes dev-mode rendering.
//
// The format allowlist check runs once, here, before either path, so a bad
// Format value panics identically regardless of which one a given src
// would otherwise take (buildManifestImagePicture also declines a src that
// names an explicit Format, but that decision must never depend on whether
// the value was valid first).
func (r *fileProgramRenderer) renderImage(node *ir.Node, env fileRenderEnv) string {
	props := server.ImageProps{
		Src:           stringValue(attrValue(node.Attrs, env, "src")),
		Alt:           stringValue(attrValue(node.Attrs, env, "alt")),
		Width:         int(numericValue(attrValue(node.Attrs, env, "width"))),
		Height:        int(numericValue(attrValue(node.Attrs, env, "height"))),
		Widths:        intSliceValue(attrValue(node.Attrs, env, "widths")),
		Responsive:    truthy(attrValue(node.Attrs, env, "responsive")),
		Sizes:         stringValue(attrValue(node.Attrs, env, "sizes")),
		Loading:       stringValue(attrValue(node.Attrs, env, "loading")),
		Decoding:      stringValue(attrValue(node.Attrs, env, "decoding")),
		FetchPriority: stringValue(attrValue(node.Attrs, env, "fetchpriority", "fetchPriority")),
		Priority:      truthy(attrValue(node.Attrs, env, "priority")),
		Quality:       int(numericValue(attrValue(node.Attrs, env, "quality"))),
		Format:        stringValue(attrValue(node.Attrs, env, "format")),
		Sources:       imageSourceListValue(attrValue(node.Attrs, env, "sources")),
		PictureAttrs:  imagePictureAttrsValue(attrValue(node.Attrs, env, "pictureAttrs", "pictureattrs")),
	}
	if err := server.ValidateProducibleImageFormat(props.Format); err != nil {
		panic(err)
	}

	extra := imageExtraAttrs(node.Attrs, env)
	args := make([]any, 0, len(extra))
	if len(extra) > 0 {
		args = append(args, gosx.Attrs(extra...))
	}

	if picture, ok := buildManifestImagePicture(props, args); ok {
		return gosx.RenderHTML(picture)
	}
	return gosx.RenderHTML(server.Image(props, args...))
}

func (r *fileProgramRenderer) renderMotion(node *ir.Node, env fileRenderEnv) string {
	props := server.MotionProps{
		Tag:                  firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "as", "tag")), "div"),
		Preset:               server.MotionPreset(stringValue(attrValue(node.Attrs, env, "preset"))),
		Trigger:              server.MotionTrigger(stringValue(attrValue(node.Attrs, env, "trigger"))),
		Duration:             int(numericValue(attrValue(node.Attrs, env, "duration", "durationMs", "duration_ms"))),
		Delay:                int(numericValue(attrValue(node.Attrs, env, "delay", "delayMs", "delay_ms"))),
		Easing:               stringValue(attrValue(node.Attrs, env, "easing")),
		Distance:             numericValue(attrValue(node.Attrs, env, "distance")),
		RespectReducedMotion: boolPointerValue(firstNonEmptyValue(attrValue(node.Attrs, env, "respectReducedMotion"), attrValue(node.Attrs, env, "respect_reduced_motion"))),
	}
	if env.enableBootstrap != nil {
		env.enableBootstrap()
	}
	extra := fileExtraNodeAttrs(node.Attrs, env, fileAttrNameSet(
		"as", "tag",
		"preset",
		"trigger",
		"duration", "durationMs", "duration_ms",
		"delay", "delayMs", "delay_ms",
		"easing",
		"distance",
		"respectReducedMotion", "respect_reduced_motion",
	))
	args := make([]any, 0, 2)
	if len(extra) > 0 {
		args = append(args, gosx.Attrs(extra...))
	}
	childrenHTML := r.renderChildren(node.Children, env)
	if childrenHTML != "" {
		args = append(args, gosx.RawHTML(childrenHTML))
	}
	return gosx.RenderHTML(server.Motion(props, args...))
}

func (r *fileProgramRenderer) renderVideo(node *ir.Node, env fileRenderEnv) string {
	props := server.VideoProps{
		EngineName:    stringValue(attrValue(node.Attrs, env, "engineName", "name", "component")),
		Src:           stringValue(attrValue(node.Attrs, env, "src")),
		Sources:       videoSourceListValue(attrValue(node.Attrs, env, "sources")),
		Poster:        stringValue(attrValue(node.Attrs, env, "poster")),
		Preload:       stringValue(attrValue(node.Attrs, env, "preload")),
		CrossOrigin:   firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "crossOrigin")), stringValue(attrValue(node.Attrs, env, "crossorigin"))),
		AutoPlay:      truthy(attrValue(node.Attrs, env, "autoPlay", "autoplay")),
		Controls:      truthy(attrValue(node.Attrs, env, "controls")),
		Loop:          truthy(attrValue(node.Attrs, env, "loop")),
		Muted:         truthy(attrValue(node.Attrs, env, "muted")),
		PlaysInline:   truthy(attrValue(node.Attrs, env, "playsInline", "playsinline")),
		Width:         int(numericValue(attrValue(node.Attrs, env, "width"))),
		Height:        int(numericValue(attrValue(node.Attrs, env, "height"))),
		Volume:        numericValue(attrValue(node.Attrs, env, "volume")),
		Rate:          numericValue(attrValue(node.Attrs, env, "rate")),
		Sync:          stringValue(attrValue(node.Attrs, env, "sync")),
		SyncMode:      firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "syncMode")), stringValue(attrValue(node.Attrs, env, "sync_mode"))),
		SyncStrategy:  firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "syncStrategy")), stringValue(attrValue(node.Attrs, env, "sync_strategy"))),
		SyncTuning:    videoSyncTuningValue(firstNonEmptyValue(attrValue(node.Attrs, env, "syncTuning"), attrValue(node.Attrs, env, "sync_tuning"))),
		HLS:           mapStringAnyValue(attrValue(node.Attrs, env, "hls")),
		HLSConfig:     mapStringAnyValue(attrValue(node.Attrs, env, "hlsConfig", "hls_config")),
		AudioTrack:    firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "audioTrack")), stringValue(attrValue(node.Attrs, env, "audio_track"))),
		AudioTracks:   videoAudioTrackListValue(firstNonEmptyValue(attrValue(node.Attrs, env, "audioTracks"), attrValue(node.Attrs, env, "audio_tracks"))),
		AudioSource:   videoAudioSourceOptionsValue(firstNonEmptyValue(attrValue(node.Attrs, env, "audioSource"), attrValue(node.Attrs, env, "audio_source"))),
		SubtitleBase:  firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "subtitleBase")), stringValue(attrValue(node.Attrs, env, "subtitle_base"))),
		SubtitleTrack: firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "subtitleTrack")), stringValue(attrValue(node.Attrs, env, "subtitle_track"))),
		SubtitleTracks: videoTrackListValue(firstNonEmptyValue(
			attrValue(node.Attrs, env, "subtitleTracks"),
			attrValue(node.Attrs, env, "subtitle_tracks"),
			attrValue(node.Attrs, env, "tracks"),
		)),
		Subtitles:    videoSubtitleOptionsValue(firstNonEmptyValue(attrValue(node.Attrs, env, "subtitles"), attrValue(node.Attrs, env, "subtitleOptions"), attrValue(node.Attrs, env, "subtitle_options"))),
		Fullscreen:   videoFullscreenOptionsValue(firstNonEmptyValue(attrValue(node.Attrs, env, "fullscreen"), attrValue(node.Attrs, env, "fullscreenOptions"), attrValue(node.Attrs, env, "fullscreen_options"))),
		Telemetry:    videoTelemetryOptionsValue(firstNonEmptyValue(attrValue(node.Attrs, env, "telemetry"), attrValue(node.Attrs, env, "videoTelemetry"), attrValue(node.Attrs, env, "video_telemetry"))),
		PersistPrefs: truthy(attrValue(node.Attrs, env, "persistPrefs", "persist_prefs")),
		PersistKey:   firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "persistKey")), stringValue(attrValue(node.Attrs, env, "persist_key"))),
		LockInput:    truthy(attrValue(node.Attrs, env, "lockInput", "lock_input")),
	}
	extra := fileExtraNodeAttrs(node.Attrs, env, fileAttrNameSet(
		"engineName", "name", "component",
		"src", "sources",
		"poster", "preload",
		"crossOrigin", "crossorigin",
		"autoPlay", "autoplay",
		"controls",
		"loop",
		"muted",
		"playsInline", "playsinline",
		"width", "height",
		"volume", "rate",
		"sync", "syncMode", "sync_mode", "syncStrategy", "sync_strategy",
		"syncTuning", "sync_tuning", "SyncTuning",
		"hls", "hlsConfig", "hls_config",
		"audioTrack", "audio_track",
		"audioTracks", "audio_tracks",
		"audioSource", "audio_source", "AudioSource",
		"subtitleBase", "subtitle_base",
		"subtitleTrack", "subtitle_track",
		"subtitleTracks", "subtitle_tracks",
		"tracks",
		"subtitles", "subtitleOptions", "subtitle_options", "Subtitles",
		"fullscreen", "fullscreenOptions", "fullscreen_options", "Fullscreen",
		"telemetry", "videoTelemetry", "video_telemetry", "Telemetry",
		"persistPrefs", "persist_prefs", "PersistPrefs",
		"persistKey", "persist_key", "PersistKey",
		"lockInput", "lock_input", "LockInput",
	))
	args := make([]any, 0, 2)
	if len(extra) > 0 {
		args = append(args, gosx.Attrs(extra...))
	}
	childrenHTML := r.renderChildren(node.Children, env)
	if childrenHTML != "" {
		args = append(args, gosx.RawHTML(childrenHTML))
	}
	fallback := server.Video(props, args...)
	return gosx.RenderHTML(env.engine(engineInMarkup(server.VideoEngineConfig(props)), fallback))
}

func (r *fileProgramRenderer) renderTextBlock(node *ir.Node, env fileRenderEnv) string {
	props := server.TextBlockProps{
		Mode:          server.TextBlockMode(stringValue(attrValue(node.Attrs, env, "mode"))),
		Tag:           firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "as", "tag")), "div"),
		Text:          stringValue(attrValue(node.Attrs, env, "text")),
		Font:          stringValue(attrValue(node.Attrs, env, "font")),
		Lang:          firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "lang", "locale")), ""),
		Direction:     firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "dir", "direction")), ""),
		Align:         stringValue(attrValue(node.Attrs, env, "align", "textAlign", "text-align")),
		WhiteSpace:    textlayout.WhiteSpace(stringValue(attrValue(node.Attrs, env, "whiteSpace", "whitespace"))),
		LineHeight:    numericValue(attrValue(node.Attrs, env, "lineHeight")),
		MaxWidth:      numericValue(attrValue(node.Attrs, env, "maxWidth")),
		MaxLines:      int(numericValue(attrValue(node.Attrs, env, "maxLines"))),
		Overflow:      textlayout.OverflowMode(stringValue(attrValue(node.Attrs, env, "overflow"))),
		HeightHint:    numericValue(attrValue(node.Attrs, env, "heightHint")),
		LineCountHint: int(numericValue(attrValue(node.Attrs, env, "lineCountHint"))),
		Static:        truthy(attrValue(node.Attrs, env, "static")),
		Source:        firstNonEmptyString(stringValue(attrValue(node.Attrs, env, "source")), r.textContentChildren(node.Children, env)),
	}
	if env.enableBootstrap != nil && server.TextBlockRequiresBootstrap(props) {
		env.enableBootstrap()
	}
	childrenHTML := r.renderChildren(node.Children, env)
	if strings.TrimSpace(childrenHTML) == "" && props.Text != "" {
		childrenHTML = ""
	}
	extra := fileExtraNodeAttrs(node.Attrs, env, fileAttrNameSet(
		"mode",
		"as", "tag",
		"text",
		"font",
		"lang", "locale",
		"dir", "direction",
		"align", "textAlign", "text-align",
		"whiteSpace", "whitespace",
		"lineHeight",
		"maxWidth",
		"maxLines",
		"overflow",
		"heightHint",
		"lineCountHint",
		"source",
		"static",
	))
	args := make([]any, 0, 2)
	if len(extra) > 0 {
		args = append(args, gosx.Attrs(extra...))
	}
	if childrenHTML != "" {
		args = append(args, gosx.RawHTML(childrenHTML))
	}
	return gosx.RenderHTML(server.TextBlock(props, args...))
}

func (r *fileProgramRenderer) renderStylesheet(node *ir.Node, env fileRenderEnv) string {
	href, opts := stylesheetContractForAttrs(node.Attrs, env)
	extra := fileExtraNodeAttrs(node.Attrs, env, fileAttrNameSet("href", "src", "rel", "layer", "owner", "source"))
	args := []any{}
	if len(extra) > 0 {
		args = append(args, gosx.Attrs(extra...))
	}
	return gosx.RenderHTML(server.DocumentStylesheet(href, opts, args...))
}

type fileEngineDefaults struct {
	Name                 string
	WASMPath             string
	Capabilities         []engine.Capability
	RequiredCapabilities []engine.Capability
	Runtime              engine.Runtime
	MountAttrs           map[string]any
}

type fileEngineTransport struct {
	Name                 any
	WASMPath             any
	MountID              any
	Capabilities         any
	RequiredCapabilities any
	Runtime              any
}

func (r *fileProgramRenderer) renderSurface(node *ir.Node, env fileRenderEnv) string {
	return r.renderEngineComponent(node, env, engine.KindSurface, fileEngineDefaults{})
}

func (r *fileProgramRenderer) renderWorker(node *ir.Node, env fileRenderEnv) string {
	return r.renderEngineComponent(node, env, engine.KindWorker, fileEngineDefaults{})
}

func (r *fileProgramRenderer) renderScene3D(node *ir.Node, env fileRenderEnv) string {
	return r.renderEngineComponent(node, env, engine.KindSurface, fileEngineDefaults{
		Name: "GoSXScene3D",
		Capabilities: []engine.Capability{
			engine.CapCanvas,
			engine.CapWebGPU,
			engine.CapWebGL,
			engine.CapAnimation,
		},
		MountAttrs: map[string]any{
			"data-gosx-scene3d": true,
		},
	})
}

func (r *fileProgramRenderer) renderEngineComponent(node *ir.Node, env fileRenderEnv, kind engine.Kind, defaults fileEngineDefaults) string {
	outer := r.overlayEngines
	r.overlayEngines = ""
	defer func() { r.overlayEngines = outer }()
	cfg, fallback := r.engineComponentConfig(node, env, kind, defaults)
	if r.err != nil {
		return ""
	}
	return gosx.RenderHTML(env.engine(engineInMarkup(cfg), fallback)) + r.overlayEngines
}

// engineInMarkup says that a tag of the page declared the engine. The server
// then sends it only with the markup in which the tag stands.
func engineInMarkup(cfg engine.Config) engine.Config {
	if cfg.MountAttrs == nil {
		cfg.MountAttrs = make(map[string]any, 1)
	}
	cfg.MountAttrs[htmlattr.EngineInMarkup] = true
	return cfg
}

// takeOverlayEngines moves the comments of the workers inside a scene's <Html>
// next to the scene's element. The overlay travels in the scene's props, where
// the server does not look for them.
func (r *fileProgramRenderer) takeOverlayEngines(overlay string) string {
	for {
		before, rest, ok := strings.Cut(overlay, htmlattr.EngineMark)
		if !ok {
			return overlay
		}
		number, after, _ := strings.Cut(rest, "-->")
		r.overlayEngines += htmlattr.EngineMark + number + "-->"
		overlay = before + after
	}
}

func normalizeScene3DScalarValues(props map[string]any) {
	if _, exists := props["controlTarget"]; !exists {
		_, hasX := props["controlTargetX"]
		_, hasY := props["controlTargetY"]
		_, hasZ := props["controlTargetZ"]
		if hasX || hasY || hasZ {
			props["controlTarget"] = map[string]any{
				"x": numericValue(props["controlTargetX"]),
				"y": numericValue(props["controlTargetY"]),
				"z": numericValue(props["controlTargetZ"]),
			}
		}
	}
	delete(props, "controlTargetX")
	delete(props, "controlTargetY")
	delete(props, "controlTargetZ")
}

func (r *fileProgramRenderer) renderError(err error) string {
	if err != nil && r.err == nil {
		r.err = err
	}
	return ""
}

func (r *fileProgramRenderer) engineComponentConfig(node *ir.Node, env fileRenderEnv, kind engine.Kind, defaults fileEngineDefaults) (engine.Config, gosx.Node) {
	// One checked-spread evaluation per spread attribute for this
	// component render: every attrValue lookup below (identity, mount,
	// wasm path, capabilities, runtime) reads the same spreads.
	scoped := env.withSpreadFrame()
	scoped.spreadCache = &spreadAttrCache{byAttr: make(map[*ir.Attr]spreadCacheEntry)}
	props, mountAttrs, spreadErr := engineComponentProps(node.Attrs, scoped, kind == engine.KindSurface)
	if spreadErr != nil || r.err != nil {
		r.renderError(spreadErr)
		return engine.Config{}, gosx.Node{}
	}
	props, transport := splitEngineTransportProps(props)
	name := engineComponentIdentity(node.Attrs, scoped, defaults, transport)
	mountID := firstNonEmptyString(
		stringValue(attrValue(node.Attrs, scoped, "mountId", "id")),
		stringValue(transport.MountID),
	)
	if kind == engine.KindSurface {
		mountAttrs = withDefaultMountAttrs(mountAttrs, defaults.MountAttrs)
	}

	scene3D := kind == engine.KindSurface && name == "GoSXScene3D"
	wireProps := props
	if scene3D {
		wireProps = nil
	}
	cfg, cfgErr := engineComponentConfigValue(node.Attrs, scoped, kind, defaults, transport, name, mountID, wireProps, mountAttrs)
	r.renderError(cfgErr)
	if scene3D {
		var err error
		scoped.spreadFrame = scoped.sceneFrame(props)
		// Compile named scenes before canonicalization erases typed nils.
		// Only the scene payload belongs here, not the spread's settings.
		switch value := props["scene"].(type) {
		case gosxscene.Props, *gosxscene.Props:
			scoped.spreadFrame = new(componentSpreadFrame)
			values, err := scoped.checkedProps(value)
			if err != nil {
				r.renderError(fmt.Errorf("scene3d: scene attribute: %w", err))
				return cfg, gosx.Node{}
			}
			setComponentProp(props, "scene", values["scene"])
		}
		props, err = canonicalizeEnginePropsMap(props)
		if err != nil {
			r.renderError(fmt.Errorf("scene3d: props serialization failed: %w", err))
			return cfg, gosx.Node{}
		}
		if props == nil {
			props = map[string]any{}
		}
		normalizeScene3DScalarValues(props)
		// Children have their own bindings. Only repeated reads of this
		// invocation's attributes may reuse the engine spread cache.
		r.applyScene3DComposableValues(props, node, env, scoped.spreadFrame)
		if r.err != nil {
			return cfg, gosx.Node{}
		}
		defaultScene3DValues(props, cfg.WASMPath)
		// The final marshal is checked too: an unserializable override
		// (NaN attr, channel value, ...) must fail the render instead of
		// silently losing the whole scene payload.
		wire, wireErr := marshalEnginePropsChecked(props)
		if wireErr != nil {
			r.renderError(wireErr)
			return cfg, gosx.Node{}
		}
		cfg.Props = r.applyScene3DStyles(wire, node, scoped)
		cfg.Scene3DProbe = sceneprobe.Decode(cfg.Props)
		if cfg.Scene3DProbe.Err == nil {
			cfg.RequiredCapabilities = scene3DRequiredCapabilitiesValue(cfg.Scene3DProbe.RequireWebGL, cfg.RequiredCapabilities)
			if err := validateScene3DProbeCapabilities(cfg.Scene3DProbe, mergedEngineCapabilities(cfg.Capabilities, cfg.RequiredCapabilities)); err != nil {
				r.renderError(err)
			}
		} else {
			// Preserve permissive legacy props and validation on malformed probe fields.
			cfg.RequiredCapabilities = scene3DRequiredCapabilities(cfg.Props, cfg.RequiredCapabilities)
			if err := validateScene3DCompilerCapabilities(cfg.Props, mergedEngineCapabilities(cfg.Capabilities, cfg.RequiredCapabilities)); err != nil {
				r.renderError(err)
			}
		}
	}
	if cfg.Runtime == engine.RuntimeNone && scene3D && cfg.WASMPath != "" {
		cfg.Runtime = engine.RuntimeShared
	}

	var fallback gosx.Node
	if kind == engine.KindSurface {
		childrenHTML := strings.TrimSpace(r.renderEngineFallbackChildren(node, env, name))
		if childrenHTML != "" {
			fallback = gosx.RawHTML(childrenHTML)
		}
	}
	return cfg, fallback
}

func (r *fileProgramRenderer) renderEngineFallbackChildren(node *ir.Node, env fileRenderEnv, engineName string) string {
	if engineName != "GoSXScene3D" {
		return r.renderChildren(node.Children, env)
	}
	return r.renderScene3DFallbackChildren(node.Children, env)
}

// renderScene3DFallbackChildren renders the DOM fallback for a Scene3D subtree.
// It skips composable scene tags, which lower into the engine props instead.
// The caller trims the result and wraps it in gosx.RawHTML, so this walk keeps
// its own builder.
func (r *fileProgramRenderer) renderScene3DFallbackChildren(children []ir.NodeID, env fileRenderEnv) string {
	var b strings.Builder
	r.writeScene3DFallbackChildren(&b, children, env)
	return b.String()
}

func (r *fileProgramRenderer) writeScene3DFallbackChildren(b *strings.Builder, children []ir.NodeID, env fileRenderEnv) {
	for _, childID := range children {
		child := r.prog.NodeAt(childID)
		if child == nil {
			continue
		}
		if child.Kind == ir.NodeComponent {
			switch child.Tag {
			case "Each", "For":
				r.writeScene3DFallbackEach(b, child, env)
				continue
			case "If", "Show", "When":
				r.writeScene3DFallbackConditional(b, child, env)
				continue
			}
			if isScene3DComposableTag(child.Tag) {
				continue
			}
		}
		r.writeNode(b, childID, env)
	}
}

func (r *fileProgramRenderer) writeScene3DFallbackConditional(b *strings.Builder, node *ir.Node, env fileRenderEnv) {
	if env.condition(node.Attrs) {
		r.writeScene3DFallbackChildren(b, node.Children, env)
		return
	}
	fallback := attrValue(node.Attrs, env, "fallback", "else")
	r.writeValue(b, fallback)
}

func (r *fileProgramRenderer) writeScene3DFallbackEach(b *strings.Builder, node *ir.Node, env fileRenderEnv) {
	collection := attrValue(node.Attrs, env, "of", "each", "items")
	if collection == nil {
		return
	}

	itemName := strings.TrimSpace(stringValue(attrValue(node.Attrs, env, "as", "item")))
	if itemName == "" {
		itemName = "item"
	}
	indexName := strings.TrimSpace(stringValue(attrValue(node.Attrs, env, "index")))

	items := fileEachEntries(collection)
	if len(items) == 0 {
		fallback := attrValue(node.Attrs, env, "fallback", "empty")
		r.writeValue(b, fallback)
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
		r.writeScene3DFallbackChildren(b, node.Children, env.withScope(scope))
	}
}

func engineComponentIdentity(attrs []ir.Attr, env fileRenderEnv, defaults fileEngineDefaults, transport fileEngineTransport) string {
	return firstNonEmptyString(
		stringValue(attrValue(attrs, env, "name", "component")),
		stringValue(transport.Name),
		defaults.Name,
	)
}

func withDefaultMountAttrs(mountAttrs map[string]any, defaults map[string]any) map[string]any {
	if len(defaults) == 0 {
		return mountAttrs
	}
	if mountAttrs == nil {
		mountAttrs = map[string]any{}
	}
	for _, entry := range sortedStringAnyMap(defaults) {
		if _, exists := mountAttrs[entry.Key]; exists {
			continue
		}
		mountAttrs[entry.Key] = entry.Value
	}
	return mountAttrs
}

func engineComponentConfigValue(attrs []ir.Attr, env fileRenderEnv, kind engine.Kind, defaults fileEngineDefaults, transport fileEngineTransport, name, mountID string, props, mountAttrs map[string]any) (engine.Config, error) {
	wireProps, wireErr := marshalEnginePropsChecked(props)
	return engine.Config{
		Name:         name,
		Kind:         kind,
		WASMPath:     firstNonEmptyString(stringValue(attrValue(attrs, env, "wasmPath", "wasm", "programRef", "program")), stringValue(transport.WASMPath), defaults.WASMPath),
		MountID:      mountID,
		MountAttrs:   mountAttrs,
		Props:        wireProps,
		Capabilities: engineCapabilitiesValue(firstNonEmptyValue(attrValue(attrs, env, "capabilities"), transport.Capabilities), defaults.Capabilities),
		RequiredCapabilities: engineCapabilitiesValue(firstNonEmptyValue(
			attrValue(attrs, env, "requiredCapabilities", "requireCapabilities", "requires"),
			transport.RequiredCapabilities,
		), defaults.RequiredCapabilities),
		Runtime: engine.Runtime(firstNonEmptyString(stringValue(attrValue(attrs, env, "runtime")), stringValue(transport.Runtime), string(defaults.Runtime))),
	}, wireErr
}

func splitEngineTransportProps(props map[string]any) (map[string]any, fileEngineTransport) {
	if len(props) == 0 {
		return props, fileEngineTransport{}
	}

	clean := cloneSpreadProps(props)
	transport := fileEngineTransport{
		Name:                 extractEngineTransportValue(clean, "name", "component"),
		WASMPath:             extractEngineTransportValue(clean, "wasmPath", "wasm", "programRef", "program"),
		MountID:              extractEngineTransportValue(clean, "mountId", "id"),
		Capabilities:         extractEngineTransportValue(clean, "capabilities"),
		RequiredCapabilities: extractEngineTransportValue(clean, "requiredCapabilities", "requireCapabilities", "requires"),
		Runtime:              extractEngineTransportValue(clean, "runtime"),
	}
	if len(clean) == 0 {
		clean = nil
	}
	return clean, transport
}

func extractEngineTransportValue(props map[string]any, names ...string) any {
	if len(props) == 0 {
		return nil
	}
	for _, name := range names {
		if value, ok := lookupTemplatePropValue(props, name); ok {
			for _, candidate := range names {
				deleteTemplatePropValue(props, candidate)
			}
			return value
		}
	}
	return nil
}

func deleteTemplatePropValue(props map[string]any, name string) {
	if len(props) == 0 {
		return
	}
	for _, candidate := range []string{name, exportedPropAlias(name), unexportedPropAlias(name), strings.ToLower(name)} {
		if candidate == "" {
			continue
		}
		delete(props, candidate)
	}
}

// writeBoundComponent renders a tag that the page's module or a file module
// binds to a Go component. It reports false when nothing binds the tag.
func (r *fileProgramRenderer) writeBoundComponent(b *strings.Builder, node *ir.Node, env fileRenderEnv) bool {
	component, ok := env.component(node.Tag)
	if ok {
		r.writeHTML(b, r.renderBoundComponent(component, node, env))
	}
	return ok
}

func (r *fileProgramRenderer) renderBoundComponent(component any, node *ir.Node, env fileRenderEnv) string {
	childrenHTML := r.renderChildren(node.Children, env)
	childrenNode := gosx.RawHTML(childrenHTML)
	props, err := componentProps(node.Attrs, env, childrenNode)
	if err != nil || r.err != nil {
		return r.renderError(err)
	}
	candidates := [][]any{
		componentCallArgs(node.Attrs, env),
		{props},
	}
	if single, ok := singleComponentPropValue(props); ok {
		candidates = append(candidates, []any{single})
	}
	if !childrenNode.IsZero() {
		explicitArgs := componentCallArgs(node.Attrs, env)
		candidates = append(candidates,
			append(append([]any(nil), explicitArgs...), childrenNode),
			[]any{props, childrenNode},
		)
		if single, ok := singleComponentPropValue(props); ok {
			candidates = append(candidates, []any{single, childrenNode})
		}
	}

	rendered, err := renderBoundComponentValue(component, candidates)
	if err != nil {
		return r.renderError(fmt.Errorf("render component %s: %w", node.Tag, err))
	}
	return rendered
}

// writeLocalComponent renders a strict component whose BODY and whose CALL
// NODE both belong to r.prog — every same-file call today.
//
// It renders the children first, on r, and then hands the resulting node to
// writeLocalComponentWithChildren. The split is not cosmetic. node.Children
// are ir.NodeID values, and writeNode resolves each one through
// r.prog.NodeAt: a node ID is an index into ONE program's Nodes slice and
// means nothing in another. Any caller whose call node and callee body live
// in different programs must therefore render the children on the renderer
// that owns the CALL node, and pass the finished node across, rather than
// hand the whole node to a renderer bound to the callee's program — that
// would index the wrong slice and render unrelated markup, or panic on an
// out-of-range index.
//
// Attribute expressions carry no such hazard: localComponentProps evaluates
// them through env, which holds values, funcs, and a scope chain, and no node
// IDs.
func (r *fileProgramRenderer) writeLocalComponent(b *strings.Builder, comp *ir.Component, node *ir.Node, env fileRenderEnv) {
	// Children render into their own string because the component body may
	// reference them through the `children` binding.
	childrenNode := r.renderChildrenNode(node.Children, env)
	// gosx#249's caller-side supply: each named slot the lowerer
	// partitioned out of node.Children (a static slot="Name" attribute on
	// a direct child — ir/lower.go's partitionCallSlots) renders here too,
	// on the SAME renderer that owns the call node, for the identical
	// reason childrenNode does — see this function's own doc comment: a
	// slot child's NodeID is an index into the CALLER's program, and only
	// r (bound to that program at this call) can resolve it; the callee's
	// own renderer, in the cross-program case, cannot.
	slotNodes := r.renderCallSlots(node.Slots, env)
	// Rendering the children moved the error position; the call's own
	// attributes are evaluated next.
	span := node.Span
	span.File = r.opts.SourceFile
	r.currentSpan, r.currentExpression, r.currentTag = span, node.Text, node.Tag
	r.writeLocalComponentWithChildren(b, comp, node, env, childrenNode, slotNodes)
}

// renderCallSlots renders each named-slot child in slots — keyed by slot
// name, valued by a NodeID into r's own program — into its own gosx.Node,
// the same way renderChildren renders the default children group: markup
// the CALLER owns, rendered by the caller's renderer, in the caller's env,
// against the caller's program, before the callee is entered.
func (r *fileProgramRenderer) renderCallSlots(slots map[string]ir.NodeID, env fileRenderEnv) map[string]gosx.Node {
	if len(slots) == 0 {
		return nil
	}
	out := make(map[string]gosx.Node, len(slots))
	for name, childID := range slots {
		out[name] = r.renderChildrenNode([]ir.NodeID{childID}, env)
	}
	return out
}

// componentUnexecutedBodyError reports the first statement in comp's body that
// this renderer would skip. Skipping it could show markup that the source
// guards, so the caller must fail instead of rendering.
func componentUnexecutedBodyError(comp *ir.Component, sourceFile string) error {
	if comp == nil || len(comp.UnexecutedBody) == 0 {
		return nil
	}
	diag := comp.UnexecutedBody[0]
	msg := diag.Message
	if diag.Hint != "" {
		msg += " (" + diag.Hint + ")"
	}
	return refusalError(msg, diag.Span, comp.Name, sourceFile)
}

// refusedRender is a render this package will not perform. Its text names
// source files, so a response outside development shows PublicMessage.
type refusedRender struct{ error }

func (refusedRender) PublicMessage() string { return "The server could not finish this section." }

func (e refusedRender) Unwrap() error { return e.error }

// fileError keeps the source files that err names from visitors, as
// refusedRender does. A RenderProfileError keeps its type.
func fileError(err error) error {
	var public server.PublicError
	var profile *RenderProfileError
	if err == nil || errors.As(err, &public) || errors.As(err, &profile) {
		return err
	}
	return refusedRender{err}
}

func refusalError(msg string, span ir.Span, component, sourceFile string) error {
	err := locateRenderError(refusedRender{errors.New(msg)}, span, component)
	if sourceFile != "" {
		err = renderErrorFile(err, sourceFile)
	}
	return err
}

func unrenderedError(decl ir.UnrenderedDecl, sourceFile string) error {
	return refusalError(decl.Diagnostic.Message+" ("+decl.Diagnostic.Hint+")", decl.Diagnostic.Span, decl.Name, sourceFile)
}

// descendantRefusal reports a declaration of this file that cannot render and
// that a tag inside node, a Scene3D or a Surface, names. Those two read their
// descendants' tags themselves.
func (r *fileProgramRenderer) descendantRefusal(node *ir.Node, env fileRenderEnv) error {
	if !r.refuses || node.Tag != "Scene3D" && node.Tag != "Surface" {
		return nil
	}
	pending := append([]ir.NodeID(nil), node.Children...)
	for len(pending) > 0 {
		child := r.prog.NodeAt(pending[len(pending)-1])
		pending = append(pending[:len(pending)-1], child.Children...)
		if child.Kind != ir.NodeComponent {
			continue
		}
		var err error
		if comp := r.components[child.Tag]; comp != nil {
			err = componentUnexecutedBodyError(comp, r.opts.SourceFile)
		} else if decl, ok := r.prog.UnrenderedByName(child.Tag); ok {
			err = unrenderedError(decl, r.opts.SourceFile)
		}
		if err == nil {
			continue
		}
		// Those two never look a tag of their own up among the bindings.
		own := pageexpr.Builtin(child.Tag) || isScene3DComposableTag(child.Tag)
		if _, bound := env.component(child.Tag); own || !bound {
			return err
		}
	}
	return nil
}

// writeLocalComponentWithChildren renders comp's body with childrenNode
// and slotNodes already rendered by whichever renderer owns the call node.
// r must own comp's BODY, because writeNode resolves comp.Root against
// r.prog.
//
// childrenNode is one opaque gosx.Node. The callee places it and does nothing
// else with it: it cannot read a field of it, count it, or branch on it.
// Children are not a prop — they are bound beside props, never inside it, and
// no boundary proof reads them. slotNodes (gosx#249) is childrenNode's
// named-plural counterpart, keyed by slot name ("Title", not "slotTitle"):
// each entry is one opaque gosx.Node the caller already rendered, bound the
// same way and proved nothing about, the same way.

func (r *fileProgramRenderer) writeLocalComponentWithChildren(b *strings.Builder, comp *ir.Component, node *ir.Node, env fileRenderEnv, childrenNode gosx.Node, slotNodes map[string]gosx.Node) {
	if err := cmp.Or(componentUnexecutedBodyError(comp, r.opts.SourceFile), env.depthError(comp)); err != nil {
		r.renderError(err)
		return
	}
	env.renderer = r
	env = env.withSpreadFrame()
	// The call's attributes belong to the calling file, so its Go names count
	// until the body is entered.
	props, rawSource, err := localComponentProps(comp, node.Attrs, env, childrenNode)
	if r.err != nil {
		return
	}
	var binding any = props
	if failure, ok := err.(*componentSpreadError); ok {
		// A generic wrapper may ignore its input entirely. Bind the failure
		// instead of a partial map so any read (including a selector or an
		// index) reports the original cause before forwarding the value.
		failure.renderer = r
		binding = failure
	} else if err != nil {
		r.renderError(fmt.Errorf("render strict component %s: %w", comp.Name, err))
		return
	}
	if frame := env.sceneFrame(props); err == nil && frame.composition != nil {
		binding = &scenePropsBinding{props: props, frame: *frame}
	}
	scope := env.enter(r, comp, props, binding)
	scope.spreadFrame = nil
	scope = scope.withValue("children", childrenNode)
	// gosx#249: each caller-supplied named slot, bound beside children.
	// validateStrictCalleeSlots (ir/lower.go) already proved every key here
	// names a slot comp's body declares, so no runtime re-check is needed
	// — unlike the Go-entry EntrySlots path, which has no compile-time
	// visibility into a Go caller's map and re-proves it at render time.
	//
	// Bound BEFORE the two framework-filled slots below, on purpose: a
	// later binding shadows an earlier one (fileRenderScope's own doc
	// comment), so if a caller's markup ever supplies slot="PreloadHints"
	// or slot="PageHead" — the two reserved, framework-computed names — the
	// framework's own value still wins. Those two names are never
	// caller-suppliable in practice (nothing renders such a call from
	// authored .gsx source), but this ordering keeps the invariant true
	// regardless.
	for name, value := range slotNodes {
		scope = scope.withValue(strictcomponent.SlotBindingName(name), value)
	}
	// gosx#249: the two framework-filled named slots, bound only for a
	// callee that actually declares them (AcceptsSlot) and only when env
	// carries an island-capable runtime (islandPreloadHints/islandPageHead
	// non-nil — see newFileRenderEnv). childrenNode above is already fully
	// rendered by the time this function runs (writeLocalComponent renders
	// the call site's children BEFORE calling this function — see its own
	// doc comment), so any island the caller's children registered through
	// env.renderIsland has already reached the page runtime's manifest.
	// Computing these two values HERE, after childrenNode but before
	// r.writeNode walks comp.Root below, is what lets a pure .gsx-to-.gsx
	// nested call (<Layout>{page content with an island}</Layout>, all in
	// one compiled program, no Go glue) place an end-of-body island
	// manifest that reflects every island its children rendered: the
	// renderer computes and binds the value, the same way it binds
	// children, so no strict expression ever has to compute a value that
	// depends on a sibling's render order.
	if env.islandPreloadHints != nil && comp.AcceptsSlot("PreloadHints") {
		scope = scope.withValue(strictcomponent.SlotBindingName("PreloadHints"), env.islandPreloadHints())
	}
	if env.islandPageHead != nil && comp.AcceptsSlot("PageHead") {
		scope = scope.withValue(strictcomponent.SlotBindingName("PageHead"), env.islandPageHead())
	}
	// Always overwrite, never inherit from env: rawSource is nil unless
	// THIS call just proved it (single-spread shape), so an explicit-attrs
	// call correctly clears whatever an enclosing strict frame left set,
	// rather than leaking it into this unrelated component's own body. The
	// frame kind is overwritten for the same reason.
	scope.strictSpreadSource = rawSource
	scope.propsFrame = componentPropsFrameKind(comp)
	r.writeNode(b, comp.Root, scope)
}

func (r *fileProgramRenderer) renderLocalIsland(name string, node *ir.Node, env fileRenderEnv) string {
	if comp := r.components[name]; comp != nil {
		if err := componentUnexecutedBodyError(comp, r.opts.SourceFile); err != nil {
			return r.renderError(err)
		}
	}
	if env.renderIsland == nil {
		return defaultRenderedComponent(node.Tag, r.componentHTMLAttrs(node.Attrs, env), r.renderChildren(node.Children, env))
	}

	prog, err := r.islandProgram(name)
	if err != nil {
		return gosx.RenderHTML(gosx.El("div",
			gosx.Attrs(gosx.Attr("class", "gosx-error")),
			gosx.Text(fmt.Sprintf("island error: %v", err)),
		))
	}

	var props map[string]any
	if comp := r.components[name]; comp != nil && comp.Syntax == ir.ComponentSyntaxStrict {
		converted, _, err := localComponentProps(comp, node.Attrs, env, gosx.Node{})
		if err != nil {
			r.err = fmt.Errorf("render strict island %s: %w", name, err)
			return ""
		}
		props = clientIslandProps(comp, prog, converted)
	} else {
		props = r.componentAttrMap(node.Attrs, env)
	}
	return gosx.RenderHTML(env.island(prog, props))
}

func (r *fileProgramRenderer) islandProgram(name string) (*islandprogram.Program, error) {
	if prog, ok := r.islandPrograms[name]; ok {
		return prog, nil
	}

	idx, ok := r.componentIndex[name]
	if !ok {
		return nil, fmt.Errorf("component %q not found", name)
	}
	if compiled, found, err := islandartifact.Load(r.opts.SourceFile, name); found || err != nil {
		if err != nil {
			return nil, err
		}
		r.islandPrograms[name] = compiled
		return compiled, nil
	}

	// Cached IR is shared by content across directories. Give this render a
	// shallow copy with its actual package directory for type resolution,
	// lazily initializing one lowering session reused for remaining
	// source islands in this render (artifacts load first, above).
	if r.islandLower == nil {
		source := *r.prog
		if r.opts.SourceFile != "" {
			source.Dir = filepath.Dir(r.opts.SourceFile)
		} else if r.opts.SourceDir != "" {
			source.Dir = r.opts.SourceDir
		}
		r.islandLower = ir.NewIslandLoweringSession(&source)
	}
	prog, err := r.islandLower(idx)
	if err != nil {
		return nil, err
	}
	r.islandPrograms[name] = prog
	return prog, nil
}

func (r *fileProgramRenderer) writeChildren(b *strings.Builder, children []ir.NodeID, env fileRenderEnv) {
	for _, child := range children {
		r.writeNode(b, child, env)
	}
}

// renderChildren renders children into their own string. Use writeChildren on
// the render spine; use this only when a helper needs the child HTML as a value.
func (r *fileProgramRenderer) renderChildren(children []ir.NodeID, env fileRenderEnv) string {
	if len(children) == 0 {
		return ""
	}
	var b strings.Builder
	r.writeChildren(&b, children, env)
	return b.String()
}

// renderAttrs writes attrs as HTML attribute text. excludeSpreadKey, when
// non-empty, drops a matching key out of any {...spread} attribute's
// evaluated map before it renders (gosx#179 F4) — used to keep an already-
// expanded data-gosx-managed shorthand from surviving into the output when
// it was only supplied through a spread instead of written directly.
func (r *fileProgramRenderer) renderAttrs(b *strings.Builder, attrs []ir.Attr, env fileRenderEnv, excludeSpreadKey string) {
	for _, attr := range attrs {
		if attr.Span.StartLine != 0 {
			r.currentSpan, r.currentExpression = attr.Span, attr.Expr
			r.currentSpan.File = r.opts.SourceFile
		}
		renderFileAttr(b, attr, env, excludeSpreadKey)
	}
}

// profileAttrWriter returns the active render profile's AttrWriter, or nil
// when there is no profile or the profile leaves AttrWriter unset. writeElement
// uses a nil return to fall through to the original, profile-unaware
// renderAttrs path — the byte-identical-with-nil-profile guarantee holds for
// an empty *RenderProfile{} too, not only for a nil *RenderProfile.
func (r *fileProgramRenderer) profileAttrWriter() AttrWriter {
	if r.opts.Profile == nil {
		return nil
	}
	return r.opts.Profile.AttrWriter
}

// renderAttrsWithProfile resolves attrs the same way renderAttrs's
// per-attribute helpers do — {expr} evaluation, {...spread} expansion and
// flattening, and the excludeSpreadKey filter all run first — then hands the
// fully resolved, unescaped list to writer. writer's return goes through
// resolveContractProtectedAttrs, which discards any add, change, or removal
// it made to a #179 managed-form contract attribute name and restores the
// original (gosx#185 B1), before renderResolvedAttrs emits it.
// renderResolvedAttrs is the only place a RenderAttr produced by writer
// reaches output, and it escapes every Name and Value unconditionally, so
// writer cannot inject unescaped HTML through a returned value.
//
// The returned []RenderAttr is the same effective, post-reconciliation list
// that rendered — the caller passes it to writeManagedFormContractPostHook
// so contract presence is computed from what actually rendered, not from
// the pre-hook node.Attrs (gosx#185 B1(b)).
func (r *fileProgramRenderer) renderAttrsWithProfile(b *strings.Builder, tag string, attrs []ir.Attr, env fileRenderEnv, excludeSpreadKey string, writer AttrWriter) []RenderAttr {
	resolved := resolveFileAttrs(attrs, env, excludeSpreadKey)
	hookOut, err := callAttrWriterSafely(writer, tag, resolved)
	if err != nil {
		// A panicking AttrWriter is a bug in trusted profile code, not a
		// process-fatal event (gosx#185 m5) — same fail-closed shape as an
		// invalid returned Name (see renderResolvedAttrs) or a refused
		// Validate pass: the whole render is discarded by the r.err check
		// in renderFileProgramHTML, so what this call renders here does
		// not matter; resolved is returned only to keep the type honest.
		r.profileError(err)
		return resolved
	}
	effective := resolveContractProtectedAttrs(resolved, hookOut)
	r.renderResolvedAttrs(b, tag, effective)
	return effective
}

// callAttrWriterSafely calls writer and recovers a panic instead of letting
// it unwind into the renderer and crash the process (gosx#185 m5): a
// profile is trusted code, but a bug in it should fail this one render
// closed, the same as a reported Validate diagnostic does, not take down
// whatever process is calling RenderProgramComponent.
func callAttrWriterSafely(writer AttrWriter, tag string, attrs []RenderAttr) (out []RenderAttr, err error) {
	defer func() {
		if rec := recover(); rec != nil {
			err = &RenderProfileError{Diagnostics: []ir.Diagnostic{{
				Message: fmt.Sprintf("render profile: AttrWriter panicked for <%s>: %v", tag, rec),
			}}}
		}
	}()
	return writer(tag, attrs), nil
}

// resolveContractProtectedAttrs enforces the gosx#185 B1 rule documented on
// RenderProfile: an AttrWriter call may see a #179 managed-form contract
// attribute (see renderProfileContractAttrNames) in original, its resolved,
// pre-hook input, but its returned copy in hookOut never reaches output
// unchanged from what the hook did to it. This filters every protected name
// out of hookOut, then reinserts each one's ORIGINAL RenderAttr value from
// original at the index it held there: a hook's rewrite or veto of a
// protected name is discarded and replaced with the true original, and a
// hook's freshly appended, conflicting copy of a protected name — one with
// no original in original to restore — is simply dropped, so it can never
// render at all, let alone before the contract's own copy.
func resolveContractProtectedAttrs(original, hookOut []RenderAttr) []RenderAttr {
	if !attrsContainProtectedName(original) && !attrsContainProtectedName(hookOut) {
		return hookOut
	}
	filtered := make([]RenderAttr, 0, len(hookOut))
	for _, attr := range hookOut {
		if renderProfileContractAttrNames[attr.Name] {
			continue
		}
		filtered = append(filtered, attr)
	}
	for i, attr := range original {
		if !renderProfileContractAttrNames[attr.Name] {
			continue
		}
		idx := i
		if idx > len(filtered) {
			idx = len(filtered)
		}
		filtered = append(filtered, RenderAttr{})
		copy(filtered[idx+1:], filtered[idx:])
		filtered[idx] = attr
	}
	return filtered
}

func attrsContainProtectedName(attrs []RenderAttr) bool {
	for _, attr := range attrs {
		if renderProfileContractAttrNames[attr.Name] {
			return true
		}
	}
	return false
}

// renderProfileContractAttrNames is the gosx#179 managed-form runtime-
// contract attribute vocabulary an AttrWriter cannot weaken (gosx#185 B1):
// data-gosx-form, its -state/-mode/-project variants, the client-runtime
// -form-error-describedby wiring attribute, the shared data-gosx-enhance/
// -enhance-layer/-fallback progressive-enhancement attributes, and the
// data-gosx-managed shorthand. See resolveContractProtectedAttrs for the
// enforcement and RenderProfile's doc comment for the full rule.
var renderProfileContractAttrNames = map[string]bool{
	server.NavigationFormAttr:         true, // data-gosx-form
	server.NavigationFormStateAttr:    true, // data-gosx-form-state
	server.NavigationFormModeAttr:     true, // data-gosx-form-mode
	server.NavigationFormProjectAttr:  true, // data-gosx-form-project
	formErrorDescribedbyAttr:          true, // data-gosx-form-error-describedby
	server.NavigationEnhanceAttr:      true, // data-gosx-enhance
	server.NavigationEnhanceLayerAttr: true, // data-gosx-enhance-layer
	server.NavigationFallbackAttr:     true, // data-gosx-fallback
	gosx.ManagedFormShorthandAttr:     true, // data-gosx-managed
}

// formErrorDescribedbyAttr names the client runtime's form-level error
// aria-describedby wiring attribute (client/runtime/host/navigation.ts's
// FORM_ERROR_DESCRIPTION_ATTR — "data-gosx-form-error-describedby"). No
// Go code in this repository emits or reads it today, and no Go constant
// for it exists outside this file, but it is part of the #179 contract
// vocabulary an author can write by hand, so AttrWriter is barred from
// touching it the same as every other contract attribute name.
const formErrorDescribedbyAttr = "data-gosx-form-error-describedby"

// resolveFileAttrs evaluates and flattens attrs into RenderAttr values,
// mirroring renderFileAttr/renderFileSpreadAttrs' coercion rules exactly but
// building a slice instead of writing bytes, so a RenderProfile's AttrWriter
// can inspect and rewrite the list before anything is escaped or emitted.
//
// WHY the allocation: this slice is built only on the profile-active path
// writeElement takes when an AttrWriter is set — the plain, no-profile
// renderAttrs path below never calls this function, so an inactive profile
// costs nothing extra (benchmarked; see gosx#185's byte-identity and
// zero-cost golden tests). A scratch slice reused across sibling elements
// was considered to cut this allocation further, but writer can retain the
// slice it is handed past the call (nothing in AttrWriter's contract says
// it cannot), so reusing a backing array across calls would risk a profile
// silently reading or corrupting a later element's attributes through a
// stale reference. Not worth it until profiling on a real profile shows
// this allocation matters relative to itself.
func resolveFileAttrs(attrs []ir.Attr, env fileRenderEnv, excludeSpreadKey string) []RenderAttr {
	out := make([]RenderAttr, 0, len(attrs))
	for _, attr := range attrs {
		// Authored dispatch names are inert data; only names introduced by a
		// trusted AttrWriter can fail the profile render.
		if attr.Kind != ir.AttrSpread && htmlattr.ReservedDispatchName(attr.Name) {
			continue
		}
		switch attr.Kind {
		case ir.AttrStatic:
			out = append(out, RenderAttr{Name: attr.Name, Value: attr.Value})
		case ir.AttrExpr:
			out = appendResolvedAttr(out, attr.Name, evalFileExpr(attr.Expr, env))
		case ir.AttrBool:
			out = append(out, RenderAttr{Name: attr.Name, Boolean: true})
		case ir.AttrSpread:
			for _, entry := range sortedSpreadProps(evalFileExpr(attr.Expr, env)) {
				normalized := normalizeFileAttrName(entry.Key)
				// gosx#189: drop an invalid spread key here, before it ever
				// reaches the render profile's AttrWriter, so spread data
				// cannot trigger renderResolvedAttrs's fail-closed
				// *RenderProfileError — that path is reserved for a name
				// the profile itself introduces or mangles.
				if normalized == "" || normalized == excludeSpreadKey || !htmlattr.SafeSpreadName(normalized) {
					continue
				}
				out = appendResolvedAttr(out, normalized, entry.Value)
			}
		}
	}
	return out
}

// appendResolvedAttr coerces one evaluated attribute value into a RenderAttr
// using the same rules renderFileEvaluatedAttr applies when writing directly:
// nil drops the attribute, a bool becomes a presence-only Boolean attribute
// when the name uses HTML boolean semantics (htmlattr.IsBoolean) and
// "true"/"false" text otherwise, and every other value takes the same
// scalar/Stringer/fmt.Sprint fallback chain the non-profile path uses.
func appendResolvedAttr(out []RenderAttr, name string, value any) []RenderAttr {
	switch v := value.(type) {
	case nil:
		return out
	case bool:
		if htmlattr.IsBoolean(name) {
			if v {
				return append(out, RenderAttr{Name: name, Boolean: true})
			}
			return out
		}
		return append(out, RenderAttr{Name: name, Value: strconv.FormatBool(v)})
	case fmt.Stringer:
		return append(out, RenderAttr{Name: name, Value: v.String()})
	default:
		if text, ok := fileScalarText(value); ok {
			return append(out, RenderAttr{Name: name, Value: text})
		}
		return append(out, RenderAttr{Name: name, Value: fmt.Sprint(v)})
	}
}

// renderResolvedAttrs emits attrs as HTML attribute text, escaping every
// Name and Value unconditionally. See RenderAttr and RenderProfile.AttrWriter
// for the escape-after-the-hook guarantee this function completes.
//
// It also validates every Name before escaping it (gosx#185 M1):
// html.EscapeString does not escape a space or an "=", so an AttrWriter
// that returns RenderAttr{Name: "x onmouseover=alert(1) y"} would otherwise
// smuggle three attributes past one Name field, none of them named
// anything the profile author wrote down. A profile is trusted code, so an
// invalid Name is a bug in that profile, not untrusted input to sanitize
// around: the render fails closed with a *RenderProfileError naming the
// tag and the offending Name, the same way a reported Validate diagnostic
// does, instead of emitting whatever the parser would make of it.
//
// The identical hole in the {...spread} attribute-name path —
// normalizeFileAttrName does not reject a name with these characters
// either — is gosx#189, fixed by sharing this function's validRenderAttrName
// with every {...spread} call site (renderFileSpreadAttrs,
// renderLinkAttrs's spread branch, and resolveFileAttrs). The two paths
// disagree on purpose about what happens next: an invalid Name here is a bug
// in trusted profile code, so this function still fails the render closed;
// an invalid name from a spread is commonly untrusted request or database
// data, so the spread call sites drop it inertly instead — one bad key does
// not take out the rest of an otherwise-valid render.
func (r *fileProgramRenderer) renderResolvedAttrs(b *strings.Builder, tag string, attrs []RenderAttr) {
	for _, attr := range attrs {
		if !validRenderAttrName(attr.Name) {
			r.profileErrorf("render profile: AttrWriter for <%s> returned an invalid attribute name %q", tag, attr.Name)
			continue
		}
		name := html.EscapeString(attr.Name)
		if attr.Boolean {
			writeFileAttrName(b, name)
			continue
		}
		writeFileAttrPair(b, name, htmlattr.FilterURL(attr.Name, attr.Value))
	}
}

// validRenderAttrName applies the shared HTML name validator to profile output.
func validRenderAttrName(name string) bool {
	return htmlattr.SafeAuthoredName(name)
}

// profileError records the first error a render profile hook causes,
// mirroring renderError's first-error-wins rule: the whole render is
// discarded once r.err is non-nil (see renderFileProgramHTML), so only the
// first failure's message is worth keeping.
func (r *fileProgramRenderer) profileError(err error) {
	if err != nil && r.err == nil {
		r.err = err
	}
}

// profileErrorf builds a single-diagnostic *RenderProfileError and records
// it through profileError.
func (r *fileProgramRenderer) profileErrorf(format string, args ...any) {
	r.profileError(&RenderProfileError{Diagnostics: []ir.Diagnostic{{
		Message: fmt.Sprintf(format, args...),
	}}})
}

func (r *fileProgramRenderer) componentAttrMap(attrs []ir.Attr, env fileRenderEnv) map[string]any {
	values := make(map[string]any, len(attrs))
	for i := range attrs {
		attr := &attrs[i]
		switch attr.Kind {
		case ir.AttrStatic:
			values[attr.Name] = attr.Value
		case ir.AttrExpr:
			values[attr.Name] = evalFileExpr(attr.Expr, env)
		case ir.AttrBool:
			values[attr.Name] = true
		case ir.AttrSpread:
			entry := env.checkedSpreadForAttr(attr)
			if entry.err != nil {
				r.renderError(locateAttrError(entry.err, *attr))
				return nil
			}
			for key, item := range entry.props {
				setComponentProp(values, key, item)
			}
		}
	}
	return values
}

// Keep authored attribute provenance until fallback HTML is emitted. Spread
// filtering happens before merging, so spreads cannot replace trusted attributes.
func (r *fileProgramRenderer) componentHTMLAttrs(attrs []ir.Attr, env fileRenderEnv) fileComponentHTMLAttrs {
	out := fileComponentHTMLAttrs{values: make(map[string]any, len(attrs))}
	for _, attr := range attrs {
		switch attr.Kind {
		case ir.AttrSpread:
			for key, value := range spreadProps(evalFileExpr(attr.Expr, env)) {
				if htmlattr.SafeSpreadName(key) {
					setComponentProp(out.values, key, value)
				}
			}
		case ir.AttrStatic, ir.AttrExpr, ir.AttrBool:
			out.values[attr.Name] = attrValue([]ir.Attr{attr}, env, attr.Name)
			if out.authoredNames == nil {
				out.authoredNames = make(map[string]bool)
			}
			out.authoredNames[attr.Name] = true
		}
	}
	return out
}

// writeFileAttrPair appends ` name="value"` without fmt.
//
// WHY: fmt.Fprintf boxes both arguments into an []any and runs the printer, so
// it cost two to three allocations per attribute. After the shared-builder
// change, renderFileAttr held 48.5% of the remaining allocated objects on a
// depth-100 page. Direct writes cost none.
func writeFileAttrPair(b *strings.Builder, name, value string) {
	if !htmlattr.SafeAuthoredName(name) {
		return
	}
	b.WriteByte(' ')
	b.WriteString(name)
	b.WriteString(`="`)
	appendHTMLEscaped(b, value)
	b.WriteByte('"')
}

func writeFileAttrName(b *strings.Builder, name string) {
	if !htmlattr.SafeAuthoredName(name) {
		return
	}
	b.WriteByte(' ')
	b.WriteString(name)
}

func renderFileAttr(b *strings.Builder, attr ir.Attr, env fileRenderEnv, excludeSpreadKey string) {
	if attr.Kind != ir.AttrSpread && !htmlattr.SafeAuthoredName(attr.Name) {
		return
	}
	name := html.EscapeString(attr.Name)
	switch attr.Kind {
	case ir.AttrStatic:
		writeFileAttrPair(b, name, htmlattr.FilterURL(attr.Name, attr.Value))
	case ir.AttrExpr:
		renderFileEvaluatedAttr(b, attr.Name, evalFileExpr(attr.Expr, env))
	case ir.AttrBool:
		writeFileAttrName(b, name)
	case ir.AttrSpread:
		renderFileSpreadAttrs(b, evalFileExpr(attr.Expr, env), excludeSpreadKey)
	}
}

// renderFileSpreadAttrs expands a {...spread} attribute's evaluated map into
// HTML attribute text.
//
// Every key is validated with validRenderAttrName before it renders
// (gosx#189): html.EscapeString does not escape a space or an "=", so a map
// key like "x onmouseover=alert(1) y" would otherwise smuggle three
// attributes past one map entry, the same hole gosx#185 M1 closed on the
// render-profile hook path. A spread key fails INERT here — it is dropped
// silently, with no attribute emitted and no logger call (nothing in this
// render path holds a logger) — unlike the profile path's fail-closed
// *RenderProfileError. The profile path treats an invalid Name as a bug in
// trusted profile code, worth stopping the whole render over; a spread key
// commonly carries request or database data an author never wrote down, so
// one bad key must not take out an otherwise-valid render.
func renderFileSpreadAttrs(b *strings.Builder, value any, excludeKey string) {
	for _, entry := range sortedSpreadProps(value) {
		normalized := normalizeFileAttrName(entry.Key)
		if normalized == "" || normalized == excludeKey || !htmlattr.SafeSpreadName(normalized) {
			continue
		}
		renderFileEvaluatedAttr(b, normalized, entry.Value)
	}
}

// fileScalarText formats scalar values through the shared expression kernel.
func fileScalarText(value any) (string, bool) {
	scalar := exprvalue.Scalar(value)
	if scalar.Kind <= exprsem.String {
		return exprsem.Format(scalar), true
	}
	return "", false
}

func renderFileEvaluatedExpr(value any) string {
	switch v := value.(type) {
	case nil:
		return ""
	case gosx.Node:
		return gosx.RenderHTML(v)
	case *gosx.Node:
		if v == nil {
			return ""
		}
		return gosx.RenderHTML(*v)
	case []gosx.Node:
		var b strings.Builder
		for _, node := range v {
			b.WriteString(gosx.RenderHTML(node))
		}
		return b.String()
	case fmt.Stringer:
		return html.EscapeString(v.String())
	}
	if text, ok := fileScalarText(value); ok {
		return html.EscapeString(text)
	}
	if text, ok := listText(value, renderFileEvaluatedExpr); ok {
		return text
	}
	return html.EscapeString(exprvalue.Format(value))
}

// listText is a list in a text position. A list of nodes renders its nodes. Any
// other list prints as islands and ToString() print it, "[a, b]". A nil list is
// missing data and renders nothing.
func listText(value any, render func(any) string) (string, bool) {
	list, ok := listValue(value)
	if !ok {
		return "", false
	}
	if isNilFileValue(value) {
		return "", true
	}
	if items, ok := value.([]any); ok && holdsNode(items) {
		var b strings.Builder
		for _, item := range items {
			b.WriteString(render(item))
		}
		return b.String(), true
	}
	text := methodString(list.Interface(), 0)
	return render(text), true
}

func plainTextFileEvaluatedExpr(value any) string {
	switch v := value.(type) {
	case nil:
		return ""
	case gosx.Node:
		return gosx.PlainText(v)
	case *gosx.Node:
		if v == nil {
			return ""
		}
		return gosx.PlainText(*v)
	case []gosx.Node:
		var b strings.Builder
		for _, node := range v {
			b.WriteString(gosx.PlainText(node))
		}
		return b.String()
	case fmt.Stringer:
		return v.String()
	default:
		if text, ok := listText(value, plainTextFileEvaluatedExpr); ok {
			return text
		}
		return exprvalue.Format(v)
	}
}

func renderFileEvaluatedAttr(b *strings.Builder, name string, value any) {
	if !htmlattr.SafeAuthoredName(name) {
		return
	}
	safeName := html.EscapeString(name)
	switch v := value.(type) {
	case nil:
		return
	case bool:
		if htmlattr.IsBoolean(name) {
			if v {
				writeFileAttrName(b, safeName)
			}
			return
		}
		writeFileAttrPair(b, safeName, strconv.FormatBool(v))
	case fmt.Stringer:
		writeFileAttrPair(b, safeName, htmlattr.FilterURL(name, v.String()))
	default:
		if text, ok := fileScalarText(value); ok {
			writeFileAttrPair(b, safeName, htmlattr.FilterURL(name, text))
			return
		}
		writeFileAttrPair(b, safeName, htmlattr.FilterURL(name, exprvalue.Format(v)))
	}
}

func attrValue(attrs []ir.Attr, env fileRenderEnv, names ...string) any {
	for _, name := range names {
		for _, attr := range attrs {
			if attr.Name != name {
				continue
			}
			switch attr.Kind {
			case ir.AttrStatic:
				return attr.Value
			case ir.AttrExpr:
				return evalFileExpr(attr.Expr, env)
			case ir.AttrBool:
				return true
			}
		}
		// Filter spread names before using their values to activate framework
		// behavior, as well as before writing their HTML attributes.
		if !htmlattr.SafeSpreadName(normalizeFileAttrName(name)) {
			continue
		}
		for i := range attrs {
			attr := &attrs[i]
			if attr.Kind != ir.AttrSpread {
				continue
			}
			if env.spreadCache != nil {
				entry := env.checkedSpreadForAttr(attr)
				if len(entry.props) > 0 {
					if item, ok := lookupTemplatePropValue(entry.props, name); ok {
						return item
					}
				}
				if value, ok := spreadValueFallback(entry.value, name); ok {
					return value
				}
				continue
			}
			if value, ok := spreadValue(evalFileExpr(attr.Expr, env), name); ok {
				return value
			}
		}
	}
	return nil
}

func stringValue(value any) string {
	switch v := value.(type) {
	case nil:
		return ""
	case string:
		return v
	case fmt.Stringer:
		return v.String()
	default:
		return exprvalue.Format(v)
	}
}

func intSliceValue(value any) []int {
	rv := reflect.ValueOf(value)
	for rv.IsValid() && rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return nil
		}
		rv = rv.Elem()
	}
	if !rv.IsValid() {
		return nil
	}
	if rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array {
		return nil
	}
	out := make([]int, 0, rv.Len())
	for i := 0; i < rv.Len(); i++ {
		out = append(out, int(numericValue(rv.Index(i).Interface())))
	}
	return out
}

func componentProps(attrs []ir.Attr, env fileRenderEnv, children gosx.Node) (map[string]any, error) {
	var firstErr error
	props := make(map[string]any, len(attrs)+4)
	for _, attr := range attrs {
		if attr.Kind == ir.AttrSpread {
			if err := mergeComponentProps(env, props, evalFileExpr(attr.Expr, env)); err != nil && firstErr == nil {
				firstErr = err
			}
			continue
		}
		value := attrValue([]ir.Attr{attr}, env, attr.Name)
		setComponentProp(props, attr.Name, value)
	}
	if !children.IsZero() {
		setComponentProp(props, "children", children)
		setComponentProp(props, "Children", children)
	}
	return props, firstErr
}

// componentPropsFrameKind classifies the render frame a local component
// call is about to open (gosx#240). See propsFrameKind.
func componentPropsFrameKind(comp *ir.Component) propsFrameKind {
	switch {
	case comp == nil:
		return propsFrameNone
	case comp.Syntax == ir.ComponentSyntaxStrict:
		return propsFrameStrict
	case comp.PropsTyped:
		return propsFrameTypedLegacy
	default:
		return propsFrameNone
	}
}

// typedLegacyComponentProps builds a legacy callee's render-time props map.
// The map itself is byte-for-byte what componentProps has always built, for
// a typed and an untyped legacy callee alike: every legacy body reads its
// props through that map, so gosx#240 widens which compositions compile
// without changing how any legacy body observes its props.
//
// What a TYPED legacy callee gains is the second return value. A
// single-spread call site hands the raw source value on, so a BARE
// {...props} forward inside this callee's own body can be proved against
// the value that built the frame instead of against the flattened map —
// the same reuse a strict frame has had since gosx#182/#184 M-1. Before
// this the lowerer rejected that forward outright (gosx#229), so nothing
// that renders today reaches this.
//
// A bare {...props} spread that came from a STRICT caller is retargeted at
// that caller's raw source, and fails closed when there is none. A strict
// frame's own props map holds only the fields that frame renders
// (strictSpreadProps), so forwarding the map itself would hand this callee
// a value that is silently short of fields rather than one that is wrong in
// a way anyone can see.
func typedLegacyComponentProps(comp *ir.Component, attrs []ir.Attr, env fileRenderEnv, children gosx.Node) (map[string]any, any, error) {
	if !comp.PropsTyped || len(attrs) != 1 || attrs[0].Kind != ir.AttrSpread {
		props, err := componentProps(attrs, env, children)
		return props, nil, err
	}
	source := evalFileExpr(attrs[0].Expr, env)
	if strings.TrimSpace(attrs[0].Expr) == "props" && env.propsFrame == propsFrameStrict {
		if env.strictSpreadSource == nil {
			return nil, nil, fmt.Errorf("typed legacy component %s: the enclosing strict frame's props came from named attributes, so its whole props value is not available to forward; call the enclosing strict component with one {...source} spread", comp.Name)
		}
		source = env.strictSpreadSource
	}
	props := make(map[string]any, 8)
	err := mergeComponentProps(env, props, source)
	if !children.IsZero() {
		setComponentProp(props, "children", children)
		setComponentProp(props, "Children", children)
	}
	return props, structSpreadSource(source), err
}

// structSpreadSource returns value when it indirects to a Go struct, and nil
// otherwise. A legacy call site may spread a map, a slice, or a scalar —
// none of which the strict boundary can prove — so only a struct is worth
// carrying forward as this frame's raw source. Returning nil for the rest
// sends a bare {...props} forward to strictSpreadPropsFromTypedFrame, which
// proves the frame's own flattened map instead of failing on the kind check
// with a value that was never going to satisfy it. A strict frame's raw
// source is already always a struct, because strictSpreadProps rejects
// every other kind before the frame opens.
func structSpreadSource(value any) any {
	if value == nil {
		return nil
	}
	rv, ok := indirectReflectValue(reflect.ValueOf(value))
	if !ok || rv.Kind() != reflect.Struct {
		return nil
	}
	return value
}

// localComponentProps builds a strict callee's render-time props map, and
// also returns the raw source value a single-spread call proved it from —
// nil for an explicit-attrs call. The caller (writeLocalComponent) threads
// that raw value into the render env as strictSpreadSource, purely so a
// BARE {...props} forward inside THIS callee's own body (if it has one) can
// reuse it — see fileRenderEnv.strictSpreadSource's doc comment
// (gosx#182/#184 M-1). A legacy callee answers to
// typedLegacyComponentProps instead.
func localComponentProps(comp *ir.Component, attrs []ir.Attr, env fileRenderEnv, children gosx.Node) (map[string]any, any, error) {
	if comp == nil {
		props, err := componentProps(attrs, env, children)
		return props, nil, err
	}
	if comp.Syntax != ir.ComponentSyntaxStrict {
		return typedLegacyComponentProps(comp, attrs, env, children)
	}
	// The single-spread shape (design spec section 3.1) is the only spread
	// shape validateStrictComponentCall admits at a strict callee, for
	// both E2 tiers. strictSpreadProps re-proves it structurally at run
	// time regardless of which tier produced it: a tier-1 spread's static
	// proof only guarantees this re-proof can fail closed, not that it is
	// skippable. This branch runs even when comp.PropsFields is empty
	// (gosx#182/#184 m-2): a strict callee that reads nothing of its own
	// still declares a props type, and spec section 3.4 requires a nil,
	// wrong-kind (e.g. a map or a scalar), or otherwise malformed source
	// to fail closed here — an empty read set makes every per-field proof
	// vacuous, not the nil/kind checks themselves.
	if len(attrs) == 1 && attrs[0].Kind == ir.AttrSpread {
		bareProps := strings.TrimSpace(attrs[0].Expr) == "props"
		if bareProps && env.strictSpreadSource == nil && env.propsFrame == propsFrameTypedLegacy {
			// gosx#240: a TYPED legacy frame reached by named attributes
			// has no raw source, but it does have a declared struct type,
			// and the lowerer proved at that declaration that the type
			// carries every field this callee renders
			// (validateTypedLegacyPropsForward). The frame's own map is
			// therefore a faithful reading of a value of that type, so it
			// is proved key by key here instead of failing the struct-kind
			// check. This is what keeps the retrofit unconditional: the
			// same body renders whether its caller spread a struct into it
			// or named its attributes one by one.
			frame, _ := evalFileExpr("props", env).(map[string]any)
			props, err := strictSpreadPropsFromTypedFrame(comp, frame)
			if err != nil {
				return nil, nil, locateAttrError(err, attrs[0])
			}
			setStrictComponentChildren(comp, props, children)
			return props, nil, nil
		}
		source := evalFileExpr(attrs[0].Expr, env)
		if bareProps && env.strictSpreadSource != nil {
			// A bare props forward: "props" in scope is always the reduced
			// map[string]any this function built for the CURRENT frame,
			// which strictSpreadProps below always rejects on the struct-
			// kind check — even when every field this callee needs was
			// itself proved into that map. Re-prove against the raw value
			// that built the current frame's own props instead (see
			// fileRenderEnv.strictSpreadSource); still fully re-checked by
			// strictSpreadProps below, so this never skips a proof, only
			// retargets it at the value that can actually satisfy it.
			source = env.strictSpreadSource
		}
		props, err := strictSpreadProps(comp, source)
		if err != nil {
			return nil, nil, locateAttrError(err, attrs[0])
		}
		setStrictComponentChildren(comp, props, children)
		return props, source, nil
	}
	if len(comp.PropsFields) == 0 {
		// A strict callee with nothing of its own to prove, called by name
		// (not spread). Known, narrow residual gap: if this callee's own
		// body bare-forwards {...props} to another same-typed strict
		// component, strictSpreadSource is nil here (this frame's props
		// came from N separate attr expressions, not one struct value), so
		// that forward falls through to the pre-fix map-kind rejection
		// instead of rendering. Closing it needs the callee's forwarded
		// requirements folded back into ITS OWN required-props set at
		// lowering time (cross-component, and potentially cyclic) — out of
		// scope for this fix. It still fails closed (a clear boundary
		// error), never silently wrong; no test exercises this shape.
		props, err := componentProps(attrs, env, children)
		return props, nil, err
	}
	props := make(map[string]any, len(attrs)+4)
	for _, attr := range attrs {
		field, fieldType, rendered := resolvePropsFieldAlias(comp.PropsFields, attr.Name)
		var value any
		if rendered {
			resolved := attr
			resolved.Name = field
			converted, err := strictComponentAttrValue(comp, resolved, env, fieldType)
			if err != nil {
				return nil, nil, locateAttrError(fmt.Errorf("prop %s (%s): %w", attr.Name, fieldType, err), attr)
			}
			value = converted
		} else {
			value = attrValue([]ir.Attr{attr}, env, attr.Name)
		}
		setComponentProp(props, attr.Name, value)
	}
	setStrictComponentChildren(comp, props, children)
	return props, nil, nil
}

// setStrictComponentChildren writes the children node into a STRICT callee's
// runtime props map, and refuses to overwrite a field that callee's schema
// proves.
//
// Why the refusal. The "children"/"Children" map keys are the LEGACY
// components' contract (componentProps). A strict body never reads them:
// writeLocalComponent binds the node in the render SCOPE, beside props, and
// {children} resolves there. So for a strict callee this write can never
// serve the body — it can only collide.
//
// The collision is a real proof loss. A callee that declares and reads
// `Children string` has that field proved against comp.PropsFields, and the
// unguarded write replaced the proved string with a gosx.Node. The defect
// predates children (the write ran with an empty RawHTML node even when the
// call passed none, so the field rendered empty), but admitting children
// would upgrade it from "renders empty" to "renders the caller's markup
// where a proved string belongs". Children are not a prop, and this is what
// makes that statement true rather than nearly true.
//
// All three strict props-map builders route through here: the single-spread
// shape, the explicit-attrs shape, and gosx#240's typed-frame shape. It is
// deliberately NOT used by componentProps or typedLegacyComponentProps. A
// LEGACY callee's props.Children is the children, by an older contract that
// gosx#240 kept on purpose (TestTypedLegacyComponentKeepsItsMapBinding), and
// componentProps injects that key for the named-attribute shape too — so
// guarding only the spread shape would make one legacy call shape disagree
// with the other, which is the opposite of what the retrofit promises.
func setStrictComponentChildren(comp *ir.Component, props map[string]any, children gosx.Node) {
	if children.IsZero() {
		return
	}
	for _, name := range []string{"children", "Children"} {
		if _, _, proved := resolvePropsFieldAlias(comp.PropsFields, name); proved {
			return
		}
	}
	setComponentProp(props, "children", children)
	setComponentProp(props, "Children", children)
}

func strictComponentAttrValue(comp *ir.Component, attr ir.Attr, env fileRenderEnv, fieldType string) (any, error) {
	if schema := comp.ClientProps[attr.Name]; comp.IsIsland && schema != nil {
		if strictScalarFieldType(fieldType) {
			plain := *comp
			plain.ClientProps = nil
			return strictComponentAttrValue(&plain, attr, env, fieldType)
		}
		if attr.Kind != ir.AttrExpr {
			return nil, fmt.Errorf("client data %s requires an expression", fieldType)
		}
		if strings.TrimSpace(attr.Expr) == "nil" && (schema.Type == "slice" || schema.Type == "map") {
			return nil, nil
		}
		return projectClientValue(evalFileExpr(attr.Expr, env), schema, comp.ClientTypes)
	}
	if fieldType == "map[string]string" && attr.Kind == ir.AttrExpr {
		return requireStrictStringMap(evalFileExpr(attr.Expr, env))
	}
	if !strictScalarFieldType(fieldType) {
		if strings.HasPrefix(strings.TrimSpace(fieldType), "[]") {
			// A rendered field whose declared type is "[]T" is an <Each of>
			// loop source (ir.Component.PropsSlices, design spec section
			// 2.7): T is a same-file element struct, provable at the
			// boundary type-level (requireStrictSliceValue) without
			// walking every element.
			return strictComponentSliceAttrValue(comp, attr, env, fieldType)
		}
		// A rendered field whose declared type is not one of the renderer's
		// exact scalar builtins is a nested-selector root (ir.Component.
		// PropsPaths): a same-file struct, provable at every strict-call
		// boundary but not renderable directly (ir/lower.go's
		// validateStrictRenderedProps only ever admits a struct-typed root
		// when at least one nested path under it resolves to a scalar leaf).
		return strictComponentStructAttrValue(comp, attr, env, fieldType)
	}
	var value any
	switch attr.Kind {
	case ir.AttrStatic:
		value = attr.Value
	case ir.AttrBool:
		value = true
	case ir.AttrExpr:
		if literal, ok := strictGoConstant(attr.Expr); ok {
			return convertStrictConstant(literal, fieldType)
		}
		value = evalFileExpr(attr.Expr, env)
	case ir.AttrSpread:
		return nil, fmt.Errorf("spread attributes are not supported")
	}
	return requireStrictScalarType(value, fieldType)
}

// strictScalarFieldType reports whether fieldType is one of the renderer's
// exact scalar builtins. Duplicated from ir.strictRendererScalarType (an
// unexported ir-package function route cannot import) rather than exported,
// since it is a small, stable, closed set and this is its only other
// reference point.
func strictScalarFieldType(fieldType string) bool {
	switch fieldType {
	case "string", "bool",
		"int", "int8", "int16", "int32", "int64",
		"uint", "uint8", "uint16", "uint32", "uint64", "uintptr",
		"byte", "rune", "float32", "float64":
		return true
	default:
		return false
	}
}

// resolvePropsFieldAlias resolves attr's rendered-prop name against
// comp.PropsFields, trying an exact match first and then the
// lowerCamelInitialism alias the lowerer accepts at a same-file strict call
// site (ir/lower.go's normalizeStrictComponentAttrs and
// validateStrictComponentCall). A program the lowerer itself compiled
// already carries the canonical spelling by the time it reaches this
// boundary — normalizeStrictComponentAttrs rewrites it during lowering —
// but ir.Program is plain data a generated-Go caller or a hand-built
// program can also produce directly, without ever running through that
// rewrite. Without this fallback, an alias-spelled attribute misses the
// exact-key lookup, rendered comes back false, and the value skips
// strictComponentAttrValue's whole type-checked boundary (conversion,
// requireStrictScalarType, requireStrictStructValue) while still landing in
// the runtime props map under both spellings via setComponentProp — this
// closes that gap by resolving the alias before the lookup instead.
func resolvePropsFieldAlias(fields map[string]string, name string) (field, fieldType string, ok bool) {
	if fieldType, exact := fields[name]; exact {
		return name, fieldType, true
	}
	for candidate, candidateType := range fields {
		if lowerCamelInitialism(candidate) != name {
			continue
		}
		if field != "" {
			// Ambiguous: two declared fields alias to the same name. Fail
			// closed the same way an unresolved attribute already does,
			// rather than guessing.
			return "", "", false
		}
		field, fieldType = candidate, candidateType
	}
	return field, fieldType, field != ""
}

// lowerCamelInitialism lower-cases a leading initialism run (HTMLFor ->
// htmlFor, URL -> url) the same way ir's unexported function of the same
// name does for a strict call site's alias-named attributes. Duplicated
// rather than exported for the same reason strictScalarFieldType is: a
// small, stable transform route needs at exactly one other boundary and
// cannot import from ir (unexported).
func lowerCamelInitialism(value string) string {
	if value == "" || value[0] < 'A' || value[0] > 'Z' {
		return value
	}
	end := 1
	for end < len(value) && value[end] >= 'A' && value[end] <= 'Z' {
		if end+1 < len(value) && value[end+1] >= 'a' && value[end+1] <= 'z' {
			break
		}
		end++
	}
	return strings.ToLower(value[:end]) + value[end:]
}

// strictComponentStructAttrValue handles a rendered prop whose declared type
// is a same-file struct. A struct value can only arrive through an AttrExpr
// — there is no static or boolean spelling for one — so every other
// attribute kind fails closed with the same shape of error a type mismatch
// would produce.
func strictComponentStructAttrValue(comp *ir.Component, attr ir.Attr, env fileRenderEnv, fieldType string) (any, error) {
	if attr.Kind != ir.AttrExpr {
		return nil, fmt.Errorf("value has no struct spelling, want exact struct %s", fieldType)
	}
	value := evalFileExpr(attr.Expr, env)
	return requireStrictStructValue(value, fieldType, strictStructPropsPaths(comp, attr.Name))
}

// strictStructPropsPaths filters comp.PropsPaths — keyed by the full
// dot-joined path including its root, e.g. "Player.Name" — down to the
// sub-paths under one root field, with the root segment removed (e.g.
// "Name"), for requireStrictStructValue to walk.
func strictStructPropsPaths(comp *ir.Component, root string) map[string]string {
	if comp == nil || len(comp.PropsPaths) == 0 {
		return nil
	}
	prefix := root + "."
	var out map[string]string
	for path, leafType := range comp.PropsPaths {
		if sub, ok := strings.CutPrefix(path, prefix); ok {
			if out == nil {
				out = make(map[string]string, len(comp.PropsPaths))
			}
			out[sub] = leafType
		}
	}
	return out
}

// requireStrictStructValue is requireStrictScalarType's counterpart for a
// nested-selector root: value's runtime type must match typeName by name
// (not a pointer, not an anonymous struct, not a map — PkgPath must be
// non-empty), and every read path this component resolves under that root
// (paths, keyed by the dot-joined sub-path with the root segment removed)
// must resolve to a value of its declared leaf type. The name check is
// nominal only: it does not compare package paths against this file's own
// package, since a rendered program's caller can live in any package; the
// per-path leaf-type walk below is what actually proves the value shape a
// same-file .gsx struct declares. A mismatch anywhere fails closed; the
// caller (strictComponentAttrValue, through localComponentProps) wraps the
// error with the attribute name and field type, matching the scalar
// boundary's existing error shape.
func requireStrictStructValue(value any, typeName string, paths map[string]string) (any, error) {
	if value == nil {
		return nil, fmt.Errorf("value is nil")
	}
	rv := reflect.ValueOf(value)
	rt := rv.Type()
	frameworkForm := rt == reflect.TypeFor[FormState]() && (typeName == "FormState" || strings.HasSuffix(typeName, ".FormState"))
	if rt.Kind() != reflect.Struct || rt.PkgPath() == "" || rt.Name() != typeName && !frameworkForm {
		return nil, fmt.Errorf("runtime value has type %s, want exact struct %s", rt, typeName)
	}
	return proveStrictStructPaths(rv, typeName, paths)
}

func requireStrictStringMap(value any) (any, error) {
	if _, ok := value.(map[string]string); !ok {
		return nil, fmt.Errorf("runtime value has type %T, want exact map[string]string", value)
	}
	return value, nil
}

// requireStrictSpreadStructField is requireStrictStructValue's structural
// counterpart, and gosx#230's relaxation: it proves a nested struct-typed
// field of a SPREAD source by the fields the renderer reads, not by the
// declared type's name.
//
// Why the two differ. A named attribute at a strict call site has a
// generated-Go twin — transpile emits CalleeProps{Team: expr}, and the Go
// compiler proves expr's type is exactly the declared field type. Keeping
// the nominal check in requireStrictStructValue therefore costs nothing and
// keeps the file renderer and that twin in step. A spread from a LEGACY
// caller has no twin at all: full transpile refuses a spread at a strict
// callee (emitTypedAttrsForType), so this boundary is the only authority,
// and the declared nested type name proves nothing about the value it is
// compared against. A spread from a strict caller already had its whole
// source type proved identical to the callee's props type at compile time
// (validateStrictToStrictSpreadCall), so every nested field type is
// identical by construction and the name check is a no-op there.
//
// The nominal check was not merely useless for a legacy source; it was a
// contradiction (gosx#230). A strict component's nested struct type must be
// declared in its own .gsx file (walkStrictHops resolves hops through the
// same-file schema only), while this check demanded the runtime value carry
// that same type name — which only the sibling .go converter can construct.
// No single type satisfied both rules, so authors flattened nested models
// into scalar fields to avoid the rule entirely. Proving the nested value by
// the fields the renderer actually reads removes the contradiction without
// weakening the proof: paths carries every leaf the renderer reads under
// this root, each already resolved to its exact declared scalar type, and
// every one of them must still resolve on the runtime value. A root with no
// leaves under it is a spread-forward source (the callee, not this read
// tracker, owns which fields it needs); the strict callee it forwards into
// re-proves the same value against its own fields at its own boundary, so
// nothing is accepted unproved, only proved by its consumer.
func requireStrictSpreadStructField(value any, typeName string, paths map[string]string) (any, error) {
	if value == nil {
		return nil, fmt.Errorf("value is nil")
	}
	rv := reflect.ValueOf(value)
	rt := rv.Type()
	if rt.Kind() != reflect.Struct {
		return nil, fmt.Errorf("runtime value has type %s, want a struct carrying the fields %s declares", rt, typeName)
	}
	return proveStrictStructPaths(rv, typeName, paths)
}

// proveStrictStructPaths walks every read path under one struct-typed root
// and proves its leaf against the declared scalar type. It is the shared
// half of the nominal (requireStrictStructValue) and structural
// (requireStrictSpreadStructField) boundaries: the two differ only in what
// they demand of the root value's own type, never in how they prove the
// fields under it.
func proveStrictStructPaths(rv reflect.Value, typeName string, paths map[string]string) (any, error) {
	for subPath, leafType := range paths {
		fv := rv
		for _, segment := range strings.Split(subPath, ".") {
			if key, isKey := strictcomponent.MapKey(segment); isKey {
				if fv.Type() != reflect.TypeFor[map[string]string]() {
					return nil, fmt.Errorf("path %s.%s: value has type %s, want map[string]string", typeName, subPath, fv.Type())
				}
				fv = fv.MapIndex(reflect.ValueOf(key))
				if !fv.IsValid() {
					fv = reflect.ValueOf("")
				}
				continue
			}
			if fv.Kind() != reflect.Struct {
				return nil, fmt.Errorf("path %s.%s: value has type %s, want struct", typeName, subPath, fv.Type())
			}
			// Resolve through the TYPE first, not Value.FieldByName: the
			// latter also walks embedded-field promotion and indirects
			// through any pointer along the way, which panics when that
			// pointer is nil ("reflect: indirection through nil pointer to
			// embedded struct") for a value whose runtime shape does not
			// match what the .gsx schema declared. sf.Index has length 1
			// for a field declared directly on the struct and length >1 for
			// a promoted field reached through one or more embeddings — the
			// lowerer already rejects a promoted field at this same path
			// shape (ir/lower.go's resolveStrictSelectorPath), so a length
			// other than 1 here only reaches a caller that fed a struct
			// value the lowerer never validated.
			sf, ok := fv.Type().FieldByName(segment)
			if !ok || !sf.IsExported() {
				return nil, fmt.Errorf("path %s.%s: field %s not found", typeName, subPath, segment)
			}
			if len(sf.Index) != 1 {
				return nil, fmt.Errorf("path %s.%s: field %s is a promoted (embedded) field; only fields declared directly on the struct resolve here", typeName, subPath, segment)
			}
			fv = fv.Field(sf.Index[0])
		}
		if _, err := requireStrictScalarType(fv.Interface(), leafType); err != nil {
			return nil, fmt.Errorf("path %s.%s: %w", typeName, subPath, err)
		}
	}
	return rv.Interface(), nil
}

// strictComponentSliceAttrValue handles a rendered prop whose declared type
// is "[]T" (an <Each of> loop source, ir.Component.PropsSlices). A slice
// value can only arrive through an AttrExpr — there is no static or
// boolean spelling for one.
//
// Unreachable from any source the lowerer admits (gosx#182/#184 minor
// m-1): a "[]T" PropsFields root is only ever the of source of a strict
// <Each>, and that source is always consumed as a spread's or a same-
// component <Each of> read, never as a NAMED attribute at a call site —
// validateStrictComponentCall never routes a named attr into a slice-typed
// field. This stays reachable only from a hand-built ir.Program (this
// package's own boundary-defensive tests, and any other caller that
// constructs IR directly instead of compiling .gsx source); kept for that
// coverage, not deleted.
func strictComponentSliceAttrValue(comp *ir.Component, attr ir.Attr, env fileRenderEnv, fieldType string) (any, error) {
	if attr.Kind != ir.AttrExpr {
		return nil, fmt.Errorf("value has no slice spelling, want exact %s", fieldType)
	}
	schema, ok := comp.PropsSlices[attr.Name]
	if !ok {
		return nil, fmt.Errorf("strict component %s has no loop schema for slice field %s", comp.Name, attr.Name)
	}
	value := evalFileExpr(attr.Expr, env)
	return requireStrictSliceValue(value, schema)
}

// requireStrictSliceValue is E1's renderer-boundary check (design spec
// section 2.7): value's runtime type must be a slice whose element type is
// structurally compatible with the same-file struct schema.Elem, and
// every read path schema.Reads names must resolve, by FieldByName on the
// element TYPE (not each element's value), to its exact declared leaf
// type. The check is O(read paths) once per call, not O(elements): a
// well-typed Go slice's elements all share one type, so proving the type
// once proves every element's field access is total. A typed nil slice
// passes (its Kind is still Slice) and iterates zero times, matching Go.
//
// Each hop rejects a promoted field the same way requireStrictStructValue
// does (gosx#183's M2 fix, applied here to E1's own element walk):
// reflect.Type.FieldByName also resolves embedded-field promotion, so a
// bare found check alone would let a promoted field cross this boundary
// even though the lowerer's walkStrictHops already refuses to compile a
// loop-binding read through one (gosx#182/#184's generalized B1 fix). This
// walk is type-level only (never Value.FieldByName), so there is no nil-
// embedded-pointer panic vector here the way there was for
// requireStrictStructValue's per-element instance would have had — but the
// silent-promotion gap is the same, and closes the same way.
func requireStrictSliceValue(value any, schema ir.SlicePropSchema) (any, error) {
	if value == nil {
		return nil, fmt.Errorf("value is nil")
	}
	rt := reflect.TypeOf(value)
	if rt.Kind() != reflect.Slice {
		return nil, fmt.Errorf("runtime value has type %s, want a slice of structs carrying the fields %s declares", rt, schema.Elem)
	}
	// This checks Kind(), not Name(): a named slice type (type Rows
	// []BreakdownRow) passes here exactly as the bare []BreakdownRow the
	// .gsx source declares would (gosx#182/#184 minor m-5) — deliberate
	// widening, checked below on the ELEMENT type only, never on the
	// slice type itself. A tier-1 (strict-caller) source has no way to
	// reach this with a named slice type at all: <Each of> only admits an
	// exact "[]T" declared field text (admitStrictEachElemType), so a
	// named slice type never gets this far from a compiled tier-1 call. A
	// tier-2 (legacy) source has no compiled Go call to compare against —
	// there is no "twin" a named slice type could diverge from — so this
	// widening cannot desync the file renderer from generated Go the way
	// an unchecked element type would; it is accepted, not tightened.
	elemType := rt.Elem()
	if elemType.Kind() != reflect.Struct {
		return nil, fmt.Errorf("runtime value has type %s, want a slice of structs carrying the fields %s declares", rt, schema.Elem)
	}
	paths := make([]string, 0, len(schema.Reads))
	for path := range schema.Reads {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, path := range paths {
		leafType := schema.Reads[path]
		ft := elemType
		var field reflect.StructField
		found := false
		for _, segment := range strings.Split(path, ".") {
			if _, isKey := strictcomponent.MapKey(segment); isKey {
				if ft != reflect.TypeFor[map[string]string]() {
					return nil, fmt.Errorf("slice element %s: field %s has type %s, want map[string]string", schema.Elem, path, ft)
				}
				ft = reflect.TypeFor[string]()
				continue
			}
			if ft.Kind() != reflect.Struct {
				return nil, fmt.Errorf("slice element %s: field %s is not a struct", schema.Elem, path)
			}
			field, found = ft.FieldByName(segment)
			if !found || !field.IsExported() {
				return nil, fmt.Errorf("slice element %s has no field %s (%s) required by the renderer", schema.Elem, path, leafType)
			}
			if len(field.Index) != 1 {
				return nil, fmt.Errorf("slice element %s field %s is a promoted (embedded) field; only fields declared directly on the struct resolve here", schema.Elem, path)
			}
			ft = field.Type
		}
		if want := strictScalarWantName(leafType); ft.PkgPath() != "" || ft.Name() != want {
			return nil, fmt.Errorf("slice element field %s has type %s, want exact %s", path, ft, leafType)
		}
	}
	return value, nil
}

// strictSpreadProps re-proves a single spread attribute's source at the
// strict-callee boundary (design spec section 3.4). It is the render-time
// authority for both E2 tiers: a tier-1 spread (a strict caller; the
// lowerer already proved the source's declared type is exactly the
// callee's props type) can only fail here on caller-side data corruption
// between compile and render, and a tier-2 spread (a legacy caller,
// unprovable at compile time because legacy expressions have no declared
// type) is proved here for the first time. Failure order matches the spec:
//  1. non-nil after pointer indirection;
//  2. reflect kind is exactly Struct — map[string]any and every other map
//     are rejected: a map can omit keys where the generated-Go twin
//     synthesizes a typed zero value (the same divergence the
//     explicit-supply rule exists to close); map keys have no canonical
//     mapping to Go fields; a map has no field types to check ahead of the
//     values; and no generated-Go call can be spelled from a map, so no
//     twin exists to match;
//  3. every rendered read (PropsFields' roots, dispatched by their own
//     declared type — scalar, "[]T" loop source, or nested-selector
//     struct) is present on the source with a matching value, never
//     zero-filled. A nested-selector struct root is proved STRUCTURALLY,
//     by the leaves the renderer reads under it rather than by the
//     declared type's name (gosx#230) — see
//     requireStrictSpreadStructField;
//  4. the proved values are written through setComponentProp, so body-side
//     alias resolution behaves exactly as an explicit call does.
func strictSpreadProps(comp *ir.Component, value any) (map[string]any, error) {
	rv := reflect.ValueOf(value)
	rv, ok := indirectReflectValue(rv)
	if !ok {
		return nil, fmt.Errorf("spread source is nil")
	}
	if rv.Kind() != reflect.Struct {
		return nil, fmt.Errorf("spread source has type %s; the strict boundary proves struct values with declared fields, and maps cannot prove field coverage", rv.Type())
	}

	fields := make([]string, 0, len(comp.PropsFields))
	for field := range comp.PropsFields {
		fields = append(fields, field)
	}
	sort.Strings(fields)

	props := make(map[string]any, len(fields)+4)
	for _, field := range fields {
		fieldType := comp.PropsFields[field]
		// Resolve through the TYPE first, not Value.FieldByName: the latter
		// also walks embedded-field promotion and indirects through any
		// pointer along the way, which panics on a nil embedded pointer
		// (gosx#183's M2 bug, reproduced here for a tier-2 spread source: a
		// legacy caller's spread value has no declared type at compile
		// time, so this render-time boundary is the only place a promoted
		// field on the source struct is ever caught). sf.Index has length 1
		// for a field declared directly on the struct and length >1 for a
		// promoted field reached through one or more embeddings — reject
		// before ever touching the value, the same way
		// requireStrictStructValue does for a nested-selector root.
		sf, found := rv.Type().FieldByName(field)
		if !found || !sf.IsExported() {
			return nil, fmt.Errorf("spread source %s has no field %s (%s); the renderer reads props.%s", rv.Type(), field, fieldType, field)
		}
		if len(sf.Index) != 1 {
			return nil, fmt.Errorf("spread source %s field %s is a promoted (embedded) field; only fields declared directly on the struct resolve here", rv.Type(), field)
		}
		fv := rv.Field(sf.Index[0])
		raw := fv.Interface()
		var proved any
		var err error
		switch {
		case comp.IsIsland && comp.ClientProps[field] != nil:
			proved, err = projectClientValue(raw, comp.ClientProps[field], comp.ClientTypes)
		case strictScalarFieldType(fieldType):
			proved, err = requireStrictScalarType(raw, fieldType)
		case fieldType == "map[string]string":
			proved, err = requireStrictStringMap(raw)
		case strings.HasPrefix(strings.TrimSpace(fieldType), "[]"):
			if schema, hasSchema := comp.PropsSlices[field]; hasSchema {
				proved, err = requireStrictSliceValue(raw, schema)
			} else {
				err = fmt.Errorf("strict component %s has no loop schema for slice field %s", comp.Name, field)
			}
		default:
			// gosx#230: a nested struct field of a spread source is proved
			// structurally, the same way this loop already proves every
			// top-level field — see requireStrictSpreadStructField for why a
			// spread and a named attribute answer to different rules here.
			proved, err = requireStrictSpreadStructField(raw, fieldType, strictStructPropsPaths(comp, field))
		}
		if err != nil {
			return nil, fmt.Errorf("prop %s (%s): %w", field, fieldType, err)
		}
		setComponentProp(props, field, proved)
	}
	return props, nil
}

// strictSpreadPropsFromTypedFrame is strictSpreadProps' counterpart for the
// one map source the strict boundary accepts (gosx#240): the flattened
// props map of an enclosing TYPED legacy frame, forwarded whole by a bare
// {...props} spread.
//
// strictSpreadProps rejects every map because a map can omit a key where
// the generated-Go twin synthesizes a typed zero, and because a map carries
// no field types to check ahead of its values. Both objections are answered
// here, and only here:
//
//   - The enclosing frame's props parameter has a struct type declared in
//     the same .gsx file, and the lowerer proved at that declaration that
//     the type declares every field this callee renders, with the callee's
//     own declared type (ir/lower.go's validateTypedLegacyPropsForward). An
//     absent key therefore means the frame's own caller omitted the
//     attribute, which is exactly the case where Go supplies the zero
//     value — so zero-filling a builtin scalar here reproduces the twin
//     rather than diverging from it.
//   - Every value present is proved against the callee's declared type by
//     the same three dispatches strictSpreadProps uses.
//
// A field whose declared type is not a builtin scalar cannot be
// zero-synthesized from a type name alone, so an absent one fails closed
// with a message that names the field and the remedy. That is the single
// residual gap, and it is narrower than the strict frame's own
// (localComponentProps' PropsFields-empty branch): it needs a non-scalar
// field AND an omitted attribute, not merely a named-attribute call.
func strictSpreadPropsFromTypedFrame(comp *ir.Component, frame map[string]any) (map[string]any, error) {
	fields := make([]string, 0, len(comp.PropsFields))
	for field := range comp.PropsFields {
		fields = append(fields, field)
	}
	sort.Strings(fields)

	props := make(map[string]any, len(fields)+4)
	for _, field := range fields {
		fieldType := comp.PropsFields[field]
		raw, supplied := lookupTemplatePropValue(frame, field)
		if !supplied {
			zero, ok := strictScalarZeroValue(fieldType)
			if !ok {
				return nil, fmt.Errorf("prop %s (%s): the enclosing typed legacy frame did not receive this field, and only a builtin scalar has a zero value this boundary can synthesize; call the enclosing component with one {...source} spread, or pass %s explicitly", field, fieldType, field)
			}
			setComponentProp(props, field, zero)
			continue
		}
		var proved any
		var err error
		switch {
		case comp.IsIsland && comp.ClientProps[field] != nil:
			proved, err = projectClientValue(raw, comp.ClientProps[field], comp.ClientTypes)
		case strictScalarFieldType(fieldType):
			proved, err = requireStrictScalarType(raw, fieldType)
		case fieldType == "map[string]string":
			proved, err = requireStrictStringMap(raw)
		case strings.HasPrefix(strings.TrimSpace(fieldType), "[]"):
			if schema, hasSchema := comp.PropsSlices[field]; hasSchema {
				proved, err = requireStrictSliceValue(raw, schema)
			} else {
				err = fmt.Errorf("strict component %s has no loop schema for slice field %s", comp.Name, field)
			}
		default:
			proved, err = requireStrictSpreadStructField(raw, fieldType, strictStructPropsPaths(comp, field))
		}
		if err != nil {
			return nil, fmt.Errorf("prop %s (%s): %w", field, fieldType, err)
		}
		setComponentProp(props, field, proved)
	}
	return props, nil
}

// strictScalarZeroValue returns the Go zero value of one of the renderer's
// exact scalar builtins, typed the way requireStrictScalarType demands it.
// It reports false for every other type name, including a slice or a
// same-file struct: those have a zero value in Go, but not one this
// boundary can build from a type NAME, and guessing would be worse than
// failing closed.
func strictScalarZeroValue(fieldType string) (any, bool) {
	switch strings.TrimSpace(fieldType) {
	case "string":
		return "", true
	case "bool":
		return false, true
	case "int":
		return int(0), true
	case "int8":
		return int8(0), true
	case "int16":
		return int16(0), true
	case "int32", "rune":
		return int32(0), true
	case "int64":
		return int64(0), true
	case "uint":
		return uint(0), true
	case "uint8", "byte":
		return uint8(0), true
	case "uint16":
		return uint16(0), true
	case "uint32":
		return uint32(0), true
	case "uint64":
		return uint64(0), true
	case "uintptr":
		return uintptr(0), true
	case "float32":
		return float32(0), true
	case "float64":
		return float64(0), true
	default:
		return nil, false
	}
}

func strictGoConstant(source string) (constant.Value, bool) {
	expr, err := parser.ParseExpr(source)
	if err != nil {
		return nil, false
	}
	for {
		paren, ok := expr.(*ast.ParenExpr)
		if !ok {
			break
		}
		expr = paren.X
	}
	switch node := expr.(type) {
	case *ast.BasicLit:
		value := constant.MakeFromLiteral(node.Value, node.Kind, 0)
		return value, value.Kind() != constant.Unknown
	case *ast.Ident:
		switch node.Name {
		case "true":
			return constant.MakeBool(true), true
		case "false":
			return constant.MakeBool(false), true
		}
	}
	return nil, false
}

func convertStrictConstant(value constant.Value, fieldType string) (any, error) {
	switch fieldType {
	case "string":
		if value.Kind() != constant.String {
			return nil, fmt.Errorf("constant is %s, not string", value.Kind())
		}
		return constant.StringVal(value), nil
	case "bool":
		if value.Kind() != constant.Bool {
			return nil, fmt.Errorf("constant is %s, not bool", value.Kind())
		}
		return constant.BoolVal(value), nil
	case "float32":
		if value.Kind() != constant.Int && value.Kind() != constant.Float {
			return nil, fmt.Errorf("constant is %s, not numeric", value.Kind())
		}
		converted, _ := constant.Float32Val(value)
		if math.IsInf(float64(converted), 0) {
			return nil, fmt.Errorf("constant overflows float32")
		}
		return converted, nil
	case "float64":
		if value.Kind() != constant.Int && value.Kind() != constant.Float {
			return nil, fmt.Errorf("constant is %s, not numeric", value.Kind())
		}
		converted, _ := constant.Float64Val(value)
		if math.IsInf(converted, 0) {
			return nil, fmt.Errorf("constant overflows float64")
		}
		return converted, nil
	}

	integer := constant.ToInt(value)
	if integer.Kind() == constant.Unknown {
		return nil, fmt.Errorf("constant is not an exact integer")
	}
	switch fieldType {
	case "int":
		value, ok := constant.Int64Val(integer)
		if !ok || (strconv.IntSize == 32 && (value < math.MinInt32 || value > math.MaxInt32)) {
			return nil, fmt.Errorf("constant overflows int")
		}
		return int(value), nil
	case "int8":
		value, ok := constant.Int64Val(integer)
		if !ok || value < math.MinInt8 || value > math.MaxInt8 {
			return nil, fmt.Errorf("constant overflows int8")
		}
		return int8(value), nil
	case "int16":
		value, ok := constant.Int64Val(integer)
		if !ok || value < math.MinInt16 || value > math.MaxInt16 {
			return nil, fmt.Errorf("constant overflows int16")
		}
		return int16(value), nil
	case "int32", "rune":
		value, ok := constant.Int64Val(integer)
		if !ok || value < math.MinInt32 || value > math.MaxInt32 {
			return nil, fmt.Errorf("constant overflows %s", fieldType)
		}
		return int32(value), nil
	case "int64":
		value, ok := constant.Int64Val(integer)
		if !ok {
			return nil, fmt.Errorf("constant overflows int64")
		}
		return value, nil
	case "uint":
		value, ok := constant.Uint64Val(integer)
		if !ok || (strconv.IntSize == 32 && value > math.MaxUint32) {
			return nil, fmt.Errorf("constant overflows uint")
		}
		return uint(value), nil
	case "uint8", "byte":
		value, ok := constant.Uint64Val(integer)
		if !ok || value > math.MaxUint8 {
			return nil, fmt.Errorf("constant overflows %s", fieldType)
		}
		return uint8(value), nil
	case "uint16":
		value, ok := constant.Uint64Val(integer)
		if !ok || value > math.MaxUint16 {
			return nil, fmt.Errorf("constant overflows uint16")
		}
		return uint16(value), nil
	case "uint32":
		value, ok := constant.Uint64Val(integer)
		if !ok || value > math.MaxUint32 {
			return nil, fmt.Errorf("constant overflows uint32")
		}
		return uint32(value), nil
	case "uint64":
		value, ok := constant.Uint64Val(integer)
		if !ok {
			return nil, fmt.Errorf("constant overflows uint64")
		}
		return value, nil
	case "uintptr":
		value, ok := constant.Uint64Val(integer)
		if !ok || (strconv.IntSize == 32 && value > math.MaxUint32) {
			return nil, fmt.Errorf("constant overflows uintptr")
		}
		return uintptr(value), nil
	default:
		return nil, fmt.Errorf("type %s is not renderer-safe", fieldType)
	}
}

// strictScalarWantName maps a declared field type to the reflect.Type.Name
// the runtime value must match exactly: byte and rune are aliases (uint8,
// int32), so a runtime value that alias-resolves to the same underlying
// predeclared type must show that name, not the alias spelling.
func strictScalarWantName(fieldType string) string {
	switch fieldType {
	case "byte":
		return "uint8"
	case "rune":
		return "int32"
	default:
		return fieldType
	}
}

func requireStrictScalarType(value any, fieldType string) (any, error) {
	want := strictScalarWantName(fieldType)
	if value == nil {
		return nil, fmt.Errorf("value is nil")
	}
	actual := reflect.TypeOf(value)
	if actual.PkgPath() != "" || actual.Name() != want {
		return nil, fmt.Errorf("runtime value has type %s, want exact %s", actual, fieldType)
	}
	return value, nil
}

func componentCallArgs(attrs []ir.Attr, env fileRenderEnv) []any {
	args := make([]any, 0, len(attrs))
	for _, attr := range attrs {
		switch attr.Kind {
		case ir.AttrStatic:
			args = append(args, attr.Value)
		case ir.AttrExpr:
			args = append(args, evalFileExpr(attr.Expr, env))
		case ir.AttrBool:
			args = append(args, true)
		}
	}
	return args
}

func singleComponentPropValue(props map[string]any) (any, bool) {
	canonical := make(map[string]any)
	for key, value := range props {
		if key == "children" || key == "Children" {
			continue
		}
		name := strings.ToLower(strings.TrimSpace(key))
		if name == "" {
			continue
		}
		if _, exists := canonical[name]; exists {
			continue
		}
		canonical[name] = value
	}
	if len(canonical) != 1 {
		return nil, false
	}
	for _, value := range canonical {
		return value, true
	}
	return nil, false
}

// renderBoundComponentValue calls a bound component with the first argument
// list that fits it. The component's own error, and no fitting list, both fail
// the render: a placeholder would show the children it was asked to guard.
func renderBoundComponentValue(component any, candidates [][]any) (string, error) {
	switch component.(type) {
	case gosx.Node, *gosx.Node, []gosx.Node, string, fmt.Stringer:
		return renderFileEvaluatedExpr(component), nil
	}

	rv, ok := callableValue(component)
	if !ok {
		return "", fmt.Errorf("bound value of type %T is not a component", component)
	}

	for _, candidate := range candidates {
		if opensScalar(rv.Type(), candidate) {
			continue
		}
		callArgs, ok := buildCallArgs(rv.Type(), candidate)
		if !ok {
			continue
		}
		results := rv.Call(callArgs)
		if len(results) == 2 {
			if err, ok := results[1].Interface().(error); ok && err != nil {
				return "", err
			}
		}
		value, _ := unwrapCallResults(results)
		return renderFileEvaluatedExpr(value), nil
	}
	return "", fmt.Errorf("no argument list from this tag fits %s; pass the attributes it needs", rv.Type())
}

// opensScalar reports whether args would give a bool, a number or a string a
// value made from something else. Attributes are matched by position, so a role
// such as "guest" can land on a bool, and conversion would make it true.
func opensScalar(typ reflect.Type, args []any) bool {
	for i, arg := range args {
		var param reflect.Type
		switch {
		case typ.IsVariadic() && i >= typ.NumIn()-1:
			param = typ.In(typ.NumIn() - 1).Elem()
		case i < typ.NumIn():
			param = typ.In(i)
		default:
			return false
		}
		for param.Kind() == reflect.Pointer {
			param = param.Elem()
		}
		value, ok := indirectValueOf(arg)
		if !ok {
			continue // a missing value converts to the zero value
		}
		switch kind := param.Kind(); {
		case kind == reflect.Bool && !boolLike(value),
			kind > reflect.Bool && kind <= reflect.Complex128 && !numberLike(value),
			kind == reflect.String && value.Kind() == reflect.Map:
			return true
		}
	}
	return false
}

func boolLike(value reflect.Value) bool {
	if value.Kind() != reflect.String {
		return value.Kind() == reflect.Bool
	}
	switch strings.TrimSpace(value.String()) {
	case "", "true", "false", "1", "0":
		return true
	}
	return false
}

func numberLike(value reflect.Value) bool {
	if value.Kind() != reflect.String {
		return value.CanInt() || value.CanUint() || value.CanFloat()
	}
	text := strings.TrimSpace(value.String())
	_, err := strconv.ParseFloat(text, 64)
	return text == "" || err == nil
}

func setComponentProp(props map[string]any, name string, value any) {
	if props == nil || strings.TrimSpace(name) == "" {
		return
	}
	props[name] = value
	if alt := exportedPropAlias(name); alt != "" {
		props[alt] = value
	}
	if alt := unexportedPropAlias(name); alt != "" {
		props[alt] = value
	}
}

func normalizeFileAttrName(name string) string {
	name = strings.TrimSpace(name)
	switch name {
	case "":
		return ""
	case "className":
		return "class"
	default:
		return name
	}
}

// managedFormAttrs drops the attributes the managed-form contract writes
// itself so they are not duplicated: actionName (an ActionForm prop, never
// real HTML) always, and server.NavigationFormModeAttr only when the
// contract computed its own mode (contractMode != ""), because that mode
// is about to be written by writeManagedFormContract. When contractMode is
// "" — the common case for the data-gosx-managed shorthand, which never
// computes a mode of its own (gosx#179 F1) — an author-written
// data-gosx-form-mode is left in attrs untouched, so it survives into the
// output instead of silently disappearing.
func managedFormAttrs(attrs []ir.Attr, contractMode string) []ir.Attr {
	out := make([]ir.Attr, 0, len(attrs))
	for _, attr := range attrs {
		switch strings.TrimSpace(attr.Name) {
		case "actionName":
			continue
		case server.NavigationFormModeAttr:
			if contractMode != "" {
				continue
			}
		}
		out = append(out, attr)
	}
	return out
}

// fileManagedFormShorthandTruthy reports whether attrs carries a truthy
// gosx.ManagedFormShorthandAttr (data-gosx-managed). attrValue already
// resolves a static value, a dynamic {expr} attribute expression, an
// AttrBool presence attribute, and a spread attribute to the same "value
// present or not" shape, so this covers every way the shorthand can appear
// in a .gsx template. attrValue returns nil when the attribute is absent,
// or when a dynamic expression evaluated to nil; gosx.ManagedFormShorthandTruthy
// treats a nil value as "not present" and returns false — the same rule
// node.go and the island renderer apply, so this function delegates the
// whole judgment (including the nil case) to the one shared definition
// instead of special-casing nil here too.
func fileManagedFormShorthandTruthy(attrs []ir.Attr, env fileRenderEnv) bool {
	return gosx.ManagedFormShorthandTruthy(false, attrValue(attrs, env, gosx.ManagedFormShorthandAttr))
}

// stripManagedFormShorthandAttr removes the data-gosx-managed attribute
// from attrs. Called only once the shorthand has expanded, matching
// node.go's rule that the shorthand attribute itself does not survive into
// the rendered output.
func stripManagedFormShorthandAttr(attrs []ir.Attr) []ir.Attr {
	out := make([]ir.Attr, 0, len(attrs))
	for _, attr := range attrs {
		if attr.Name == gosx.ManagedFormShorthandAttr {
			continue
		}
		out = append(out, attr)
	}
	return out
}

// An invocation collects scene provenance while evaluating its attributes.
// A wrapper binds that provenance alongside its props, so named and whole
// forwards can both reuse it without leaking it to unrelated children.
type scenePropsBinding struct {
	props map[string]any
	frame componentSpreadFrame
}

type componentSpreadFrame struct {
	wire        json.RawMessage
	composition *gosxscene.Composition
}

func (env fileRenderEnv) withSpreadFrame() fileRenderEnv {
	env.spreadFrame = new(componentSpreadFrame)
	return env
}

// Resolve named and spread forwards against the effective scene after all
// attributes have been evaluated. Reading a sibling setting cannot select it.
func (env fileRenderEnv) sceneFrame(props map[string]any) *componentSpreadFrame {
	if scene, present := props["scene"]; present {
		value, _ := env.lookupValue("props")
		if binding, ok := value.(*scenePropsBinding); ok && binding.frame.compiled(scene) != nil {
			return &binding.frame
		}
	}
	return env.spreadFrame
}

func (frame *componentSpreadFrame) compiled(value any) *gosxscene.Composition {
	// A graph of flattened groups alone may have anchors but no wire records.
	if value == nil && frame.wire == nil {
		return frame.composition
	}
	raw, ok := value.(json.RawMessage)
	if ok && len(raw) > 0 && len(raw) == len(frame.wire) && &raw[0] == &frame.wire[0] {
		return frame.composition
	}
	return nil
}

// A failed spread stays local to the props binding that consumed it.
type componentSpreadError struct {
	cause    error
	renderer *fileProgramRenderer
}

func (e *componentSpreadError) Error() string { return e.cause.Error() }
func (e *componentSpreadError) Unwrap() error { return e.cause }

func (env fileRenderEnv) checkedProps(value any) (map[string]any, error) {
	if frame := env.spreadFrame; frame != nil {
		switch p := value.(type) {
		case map[string]any:
			// Flattened groups can have no scene field. In that case only
			// spreading the wrapper's actual props map forwards its anchors.
			parent, _ := env.lookupValue("props")
			if binding, ok := parent.(*scenePropsBinding); ok && binding.frame.wire == nil && frame.wire == nil &&
				reflect.ValueOf(p).Pointer() == reflect.ValueOf(binding.props).Pointer() {
				*frame = binding.frame
			}
		case gosxscene.Props:
			return frame.compile(p)
		case *gosxscene.Props:
			if p != nil {
				return frame.compile(*p)
			}
		}
	}
	return spreadPropsChecked(value)
}

func (frame *componentSpreadFrame) compile(p gosxscene.Props) (map[string]any, error) {
	props, composition, err := gosxscene.CompileSpread(p)
	if err != nil {
		return nil, err
	}
	// A settings-only spread doesn't replace the scene in the merged props.
	// Keep its namespace too, including anchors with no serialized records.
	wire, _ := props["scene"].(json.RawMessage)
	if wire != nil || frame.composition == nil || (frame.wire == nil && len(p.Graph.Nodes) != 0) {
		frame.wire = wire
		frame.composition = composition
	}
	return props, nil
}

func mergeComponentProps(env fileRenderEnv, props map[string]any, value any) error {
	values, err := env.checkedProps(value)
	if err != nil {
		return &componentSpreadError{cause: err}
	}
	for key, item := range values {
		setComponentProp(props, key, item)
	}
	return nil
}

func fileRenderActionPath(env fileRenderEnv, name string) string {
	name = strings.TrimSpace(name)
	bound, ok := env.funcs["actionPath"]
	if !ok {
		bound = pageFuncs["actionPath"]
	}
	actionPath, ok := bound.(func(string) string)
	if !ok || name == "" {
		return ""
	}
	return actionPath(name)
}

func fileAutoFormEnhancementMode(attrs []ir.Attr, env fileRenderEnv) string {
	mode := managedFormMode(attrs, env, "")
	if mode != http.MethodGet {
		return ""
	}
	return mode
}

func fileBuiltinManagedFormContract(attrs []ir.Attr, env fileRenderEnv, defaultMethod string) fileManagedFormContract {
	return fileManagedFormContract{
		Managed: true,
		Mode:    managedFormMode(attrs, env, defaultMethod),
	}
}

func fileAutoManagedFormContract(attrs []ir.Attr, env fileRenderEnv, isForm bool) fileManagedFormContract {
	if !isForm {
		return fileManagedFormContract{}
	}
	mode := fileAutoFormEnhancementMode(attrs, env)
	if mode == "" {
		return fileManagedFormContract{}
	}
	return fileManagedFormContract{
		Managed: true,
		Mode:    mode,
	}
}

func fileManagedFormPresenceForAttrs(attrs []ir.Attr, env fileRenderEnv) fileManagedFormPresence {
	return fileManagedFormPresence{
		Form:             attrValue(attrs, env, server.NavigationFormAttr) != nil,
		State:            attrValue(attrs, env, server.NavigationFormStateAttr) != nil,
		Enhancement:      attrValue(attrs, env, server.NavigationEnhanceAttr) != nil,
		EnhancementLayer: attrValue(attrs, env, server.NavigationEnhanceLayerAttr) != nil,
		Fallback:         attrValue(attrs, env, server.NavigationFallbackAttr) != nil,
	}
}

// fileManagedFormPresenceForRenderAttrs computes the same presence shape
// fileManagedFormPresenceForAttrs does, but from the POST-AttrWriter
// effective []RenderAttr list instead of the pre-hook []ir.Attr (gosx#185
// B1(b)). resolveContractProtectedAttrs has already reinserted every
// contract-owned name's untouched pre-hook value into that list, so a name
// match here is a plain string comparison — no expression evaluation is
// needed, unlike attrValue's []ir.Attr walk.
func fileManagedFormPresenceForRenderAttrs(attrs []RenderAttr) fileManagedFormPresence {
	var presence fileManagedFormPresence
	for _, attr := range attrs {
		switch attr.Name {
		case server.NavigationFormAttr:
			presence.Form = true
		case server.NavigationFormStateAttr:
			presence.State = true
		case server.NavigationEnhanceAttr:
			presence.Enhancement = true
		case server.NavigationEnhanceLayerAttr:
			presence.EnhancementLayer = true
		case server.NavigationFallbackAttr:
			presence.Fallback = true
		}
	}
	return presence
}

func (r *fileProgramRenderer) writeManagedFormContract(b *strings.Builder, attrs []ir.Attr, env fileRenderEnv, contract fileManagedFormContract) {
	if !contract.Managed {
		return
	}
	r.writeManagedFormContractBody(b, fileManagedFormPresenceForAttrs(attrs, env), contract)
}

// writeManagedFormContractPostHook is writeManagedFormContract's
// render-profile counterpart (gosx#185 B1(b)): it computes contract
// presence from the POST-AttrWriter effective attribute list instead of the
// pre-hook node.Attrs. Because resolveContractProtectedAttrs has already
// reinserted every contract-owned name's untouched pre-hook value into
// effective, this reads exactly what rendered a moment ago — so an
// AttrWriter veto of a contract attribute can never make this believe the
// contract is already satisfied when the actual output no longer has it,
// and an AttrWriter append of a conflicting copy can never make this skip
// writing the real one.
func (r *fileProgramRenderer) writeManagedFormContractPostHook(b *strings.Builder, effective []RenderAttr, contract fileManagedFormContract) {
	if !contract.Managed {
		return
	}
	r.writeManagedFormContractBody(b, fileManagedFormPresenceForRenderAttrs(effective), contract)
}

// writeManagedFormContractBody writes the managed-form runtime-contract
// attributes gosx#179 defines, given a presence already computed for
// whichever attribute list actually rendered. Both writeManagedFormContract
// and writeManagedFormContractPostHook are thin presence-computation
// wrappers around this one writer, so the two callers cannot drift apart on
// what they emit — only on where presence comes from.
func (r *fileProgramRenderer) writeManagedFormContractBody(b *strings.Builder, presence fileManagedFormPresence, contract fileManagedFormContract) {
	if !presence.Form {
		b.WriteString(" " + server.NavigationFormAttr)
	}
	if contract.Mode != "" {
		fmt.Fprintf(b, ` %s="%s"`, server.NavigationFormModeAttr, html.EscapeString(contract.Mode))
	}
	if !presence.State {
		fmt.Fprintf(b, ` %s="idle"`, server.NavigationFormStateAttr)
	}
	if !presence.Enhancement {
		fmt.Fprintf(b, ` %s="form"`, server.NavigationEnhanceAttr)
	}
	if !presence.EnhancementLayer {
		fmt.Fprintf(b, ` %s="bootstrap"`, server.NavigationEnhanceLayerAttr)
	}
	if !presence.Fallback {
		fmt.Fprintf(b, ` %s="native-form"`, server.NavigationFallbackAttr)
	}
}

func managedFormMode(attrs []ir.Attr, env fileRenderEnv, defaultMethod string) string {
	return server.NormalizeNavigationFormMode(
		stringValue(attrValue(attrs, env, "method")),
		stringValue(attrValue(attrs, env, "action")),
		stringValue(attrValue(attrs, env, "target")),
		defaultMethod,
	)
}

func exportedPropAlias(name string) string {
	if name == "" {
		return ""
	}
	return strings.ToUpper(name[:1]) + name[1:]
}

func unexportedPropAlias(name string) string {
	if name == "" {
		return ""
	}
	return strings.ToLower(name[:1]) + name[1:]
}

type fileEachEntry struct {
	Index int
	Key   any
	Value any
}

func fileEachEntries(value any) []fileEachEntry {
	rv := reflect.ValueOf(value)
	for rv.IsValid() && rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return nil
		}
		rv = rv.Elem()
	}
	if !rv.IsValid() {
		return nil
	}

	switch rv.Kind() {
	case reflect.Array, reflect.Slice:
		out := make([]fileEachEntry, 0, rv.Len())
		for i := 0; i < rv.Len(); i++ {
			item := rv.Index(i)
			if item.IsValid() && item.CanInterface() {
				out = append(out, fileEachEntry{Index: i, Key: i, Value: item.Interface()})
			}
		}
		return out
	case reflect.Map:
		keys := rv.MapKeys()
		sort.Slice(keys, func(i, j int) bool {
			return fmt.Sprint(keys[i].Interface()) < fmt.Sprint(keys[j].Interface())
		})
		out := make([]fileEachEntry, 0, len(keys))
		for i, key := range keys {
			item := rv.MapIndex(key)
			if !item.IsValid() || !item.CanInterface() {
				continue
			}
			entry := fileEachEntry{Index: i, Value: item.Interface()}
			if key.CanInterface() {
				entry.Key = key.Interface()
			}
			out = append(out, entry)
		}
		return out
	default:
		return nil
	}
}

func imageExtraAttrs(attrs []ir.Attr, env fileRenderEnv) []any {
	consumed := map[string]struct{}{
		"src":           {},
		"alt":           {},
		"width":         {},
		"height":        {},
		"widths":        {},
		"responsive":    {},
		"sizes":         {},
		"loading":       {},
		"decoding":      {},
		"fetchpriority": {},
		"fetchPriority": {},
		"priority":      {},
		"quality":       {},
		"format":        {},
		"sources":       {},
		"pictureAttrs":  {},
		"pictureattrs":  {},
	}
	out := []any{}
	for _, attr := range attrs {
		if _, ok := consumed[attr.Name]; ok {
			continue
		}
		switch attr.Kind {
		case ir.AttrStatic:
			out = append(out, gosx.Attr(attr.Name, attr.Value))
		case ir.AttrExpr:
			out = append(out, gosx.Attr(attr.Name, evalFileExpr(attr.Expr, env)))
		case ir.AttrBool:
			out = append(out, gosx.BoolAttr(attr.Name))
		case ir.AttrSpread:
			for _, entry := range sortedSpreadProps(evalFileExpr(attr.Expr, env)) {
				if _, ok := consumed[entry.Key]; ok {
					continue
				}
				normalized := normalizeFileAttrName(entry.Key)
				if !htmlattr.SafeSpreadName(normalized) {
					continue
				}
				if rendered, ok := fileNodeAttr(normalized, entry.Value); ok {
					out = append(out, rendered)
				}
			}
		}
	}
	return out
}

// engineComponentProps collects an engine component's props. Spreads are
// read through the checked spread path: a checked provider
// such as scene.Props is validated and serialized there,
// and a failure is returned instead of silently losing the spread's
// content. The first such error wins; other spreads still collect.
func engineComponentProps(attrs []ir.Attr, env fileRenderEnv, surface bool) (map[string]any, map[string]any, error) {
	props := map[string]any{}
	mountAttrs := map[string]any{}
	var firstErr error
	noteErr := func(err error) {
		if firstErr == nil {
			firstErr = err
		}
	}
	initial, err := env.checkedProps(attrValue(attrs, env, "props"))
	noteErr(err)
	for _, entry := range sortedStringAnyMap(initial) {
		setComponentProp(props, entry.Key, entry.Value)
	}

	for i := range attrs {
		attr := &attrs[i]
		if attr.Kind == ir.AttrSpread {
			entry := env.checkedSpreadForAttr(attr)
			noteErr(entry.err)
			entries := sortedStringAnyMap(entry.props)
			for _, entry := range entries {
				key := entry.Key
				value := entry.Value
				normalized := normalizeSurfaceMountAttr(key)
				if surface && normalized != "" {
					if htmlattr.SafeSpreadName(normalized) {
						mountAttrs[normalized] = value
					}
					continue
				}
				if isEngineReservedAttr(key) {
					continue
				}
				setComponentProp(props, key, value)
			}
			continue
		}

		if isEngineReservedAttr(attr.Name) {
			continue
		}

		value := attrValue([]ir.Attr{*attr}, env, attr.Name)
		if surface {
			if normalized := normalizeSurfaceMountAttr(attr.Name); normalized != "" {
				mountAttrs[normalized] = value
				continue
			}
		}
		setComponentProp(props, attr.Name, value)
	}

	if len(props) == 0 {
		props = nil
	}
	if len(mountAttrs) == 0 {
		mountAttrs = nil
	}
	return props, mountAttrs, firstErr
}

func stylesheetContractForAttrs(attrs []ir.Attr, env fileRenderEnv) (string, server.StylesheetOptions) {
	href := stringValue(attrValue(attrs, env, "href", "src"))
	layer := server.CSSLayer(firstNonEmptyString(stringValue(attrValue(attrs, env, "layer")), string(server.CSSLayerPage)))
	return href, server.StylesheetOptions{
		Layer:  layer,
		Owner:  firstNonEmptyString(stringValue(attrValue(attrs, env, "owner")), server.FileStylesheetOwner(layer)),
		Source: stringValue(attrValue(attrs, env, "source")),
	}
}

func fileAttrNameSet(names ...string) map[string]struct{} {
	out := make(map[string]struct{}, len(names))
	for _, name := range names {
		normalized := normalizeFileAttrName(name)
		if normalized == "" {
			continue
		}
		out[normalized] = struct{}{}
	}
	return out
}

func fileExtraNodeAttrs(attrs []ir.Attr, env fileRenderEnv, consumed map[string]struct{}) []any {
	out := []any{}
	for _, attr := range attrs {
		out = appendFileExtraNodeAttr(out, attr, env, consumed)
	}
	return out
}

func appendFileExtraNodeAttr(out []any, attr ir.Attr, env fileRenderEnv, consumed map[string]struct{}) []any {
	if attr.Kind == ir.AttrSpread {
		for _, entry := range sortedSpreadProps(evalFileExpr(attr.Expr, env)) {
			normalized := normalizeFileAttrName(entry.Key)
			if normalized == "" || fileAttrConsumed(consumed, normalized) || !htmlattr.SafeSpreadName(normalized) {
				continue
			}
			if rendered, ok := fileNodeAttr(normalized, entry.Value); ok {
				out = append(out, rendered)
			}
		}
		return out
	}

	normalized := normalizeFileAttrName(attr.Name)
	if normalized == "" || fileAttrConsumed(consumed, normalized) {
		return out
	}

	switch attr.Kind {
	case ir.AttrStatic:
		out = append(out, gosx.Attr(normalized, attr.Value))
	case ir.AttrExpr:
		if rendered, ok := fileNodeAttr(normalized, evalFileExpr(attr.Expr, env)); ok {
			out = append(out, rendered)
		}
	case ir.AttrBool:
		out = append(out, gosx.BoolAttr(normalized))
	}
	return out
}

func fileAttrConsumed(consumed map[string]struct{}, name string) bool {
	if len(consumed) == 0 {
		return false
	}
	_, ok := consumed[name]
	return ok
}

func fileNodeAttr(name string, value any) (any, bool) {
	switch v := value.(type) {
	case nil:
		return nil, false
	case bool:
		if htmlattr.IsBoolean(name) {
			if !v {
				return nil, false
			}
			return gosx.BoolAttr(name), true
		}
		return gosx.Attr(name, v), true
	default:
		return gosx.Attr(name, value), true
	}
}

type fileStringAnyEntry struct {
	Key   string
	Value any
}

func sortedSpreadProps(value any) []fileStringAnyEntry {
	return sortedStringAnyMap(spreadProps(value))
}

func sortedStringAnyMap(values map[string]any) []fileStringAnyEntry {
	if len(values) == 0 {
		return nil
	}
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	out := make([]fileStringAnyEntry, 0, len(keys))
	for _, key := range keys {
		out = append(out, fileStringAnyEntry{Key: key, Value: values[key]})
	}
	return out
}

func isEngineReservedAttr(name string) bool {
	switch strings.TrimSpace(name) {
	case "name", "component", "kind", "wasmPath", "wasm", "programRef", "program", "mountId", "capabilities", "requiredCapabilities", "requireCapabilities", "requires", "runtime", "props", "id":
		return true
	default:
		return false
	}
}

func (r *fileProgramRenderer) textContentChildren(children []ir.NodeID, env fileRenderEnv) string {
	var b strings.Builder
	for _, child := range children {
		b.WriteString(r.textContentNode(child, env))
	}
	return b.String()
}

func (r *fileProgramRenderer) textContentNode(nodeID ir.NodeID, env fileRenderEnv) string {
	node := r.prog.NodeAt(nodeID)
	env.shown = node.Kind == ir.NodeExpr
	switch node.Kind {
	case ir.NodeText:
		return node.Text
	case ir.NodeExpr:
		return plainTextFileEvaluatedExpr(evalFileExpr(node.Text, env))
	case ir.NodeFragment, ir.NodeElement:
		return r.textContentChildren(node.Children, env)
	case ir.NodeComponent:
		if node.IsSyntheticConditional() {
			if env.condition(node.Attrs) {
				return r.textContentChildren(node.Children, env)
			}
			env.shown = true
			return plainTextFileEvaluatedExpr(attrValue(node.Attrs, env, "fallback", "else"))
		}
		comp, ok := r.components[node.Tag]
		if !ok || comp.IsIsland || comp.IsEngine || env.wrapsBuiltin(comp) {
			return ""
		}
		if err := cmp.Or(componentUnexecutedBodyError(comp, r.opts.SourceFile), env.depthError(comp)); err != nil {
			return r.renderError(err)
		}
		childrenHTML := r.renderChildren(node.Children, env)
		childrenNode := gosx.RawHTML(childrenHTML)
		props, err := componentProps(node.Attrs, env, childrenNode)
		if err != nil || r.err != nil {
			return r.renderError(err)
		}
		scope := env.enter(r, comp, props, props).withValue("children", childrenNode)
		return r.textContentNode(comp.Root, scope)
	default:
		return ""
	}
}

func normalizeSurfaceMountAttr(name string) string {
	name = strings.TrimSpace(name)
	switch name {
	case "className":
		return "class"
	case "class", "style", "role", "title":
		return name
	}
	if strings.HasPrefix(name, "data-") || strings.HasPrefix(name, "aria-") {
		return name
	}
	return ""
}

func firstNonEmptyString(values ...string) string {
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value != "" {
			return value
		}
	}
	return ""
}

func firstNonEmptyValue(values ...any) any {
	for _, value := range values {
		if value == nil {
			continue
		}
		switch typed := value.(type) {
		case string:
			if strings.TrimSpace(typed) == "" {
				continue
			}
		}
		return value
	}
	return nil
}

func boolPointerValue(value any) *bool {
	if value == nil {
		return nil
	}
	result := truthy(value)
	return &result
}

// hoistEngineSceneShaderLib deduplicates repeated shader source in a scene that
// was assembled from JSX children rather than from a typed SceneIR.
//
// It runs after canonicalizeEnginePropsMap for two reasons: that pass deep-
// copies every nested map and slice, so the scene map here is owned by this
// call and safe to mutate, and it rewrites prop keys, which would otherwise
// rename the "shaderLib" key this pass adds.
//
// A json.RawMessage scene is left alone. Those bytes come from
// SceneIR.marshalWire, which has already run the typed hoisting pass, so
// decoding them here would cost a full parse of the largest value in the
// manifest to discover there is nothing left to hoist.
func hoistEngineSceneShaderLib(normalized map[string]any) {
	sceneMap, ok := normalized["scene"].(map[string]any)
	if !ok {
		return
	}
	gosxscene.ApplyShaderLib(sceneMap)
}

func marshalEngineProps(props map[string]any) json.RawMessage {
	data, _ := marshalEnginePropsChecked(props)
	return data
}

// marshalEnginePropsChecked is marshalEngineProps with the serialization
// failure reported: returning nil on a marshal error would silently drop
// the whole engine payload (a valid checked scene plus one unserializable
// override attribute lost everything). Engine component paths propagate
// the error through renderError instead.
func marshalEnginePropsChecked(props map[string]any) (json.RawMessage, error) {
	if len(props) == 0 {
		return nil, nil
	}
	normalized, err := canonicalizeEnginePropsMap(props)
	if err != nil {
		return nil, fmt.Errorf("scene3d: props serialization failed: %w", err)
	}
	if len(normalized) == 0 {
		return nil, nil
	}
	hoistEngineSceneShaderLib(normalized)
	data, err := json.Marshal(normalized)
	if err != nil {
		return nil, fmt.Errorf("scene3d: props serialization failed: %w", err)
	}
	return data, nil
}

// Track the original container before making a copy. A shared value is
// legal once the first branch has returned, as are shorter subslices.
type enginePropRef struct {
	typ    reflect.Type
	ptr    uintptr
	length int
}

type enginePropStack map[enginePropRef]bool

func canonicalizeEnginePropsMap(props map[string]any) (map[string]any, error) {
	return make(enginePropStack).canonicalMap(props, 0)
}

// A nil stack canonicalizes only the keys. Composable children need those
// names before lowering, while helper inputs still have their authored types.
func (active enginePropStack) canonicalMap(props map[string]any, depth int) (map[string]any, error) {
	groups := map[string]map[string]any{}
	for key, value := range props {
		key = strings.TrimSpace(key)
		if key == "" {
			continue
		}
		canonical := canonicalEnginePropKey(key)
		if groups[canonical] == nil {
			groups[canonical] = map[string]any{}
		}
		if active != nil {
			item, err := active.canonicalValue(value, depth+1)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", key, err)
			}
			value = item
		}
		groups[canonical][key] = value
	}
	if len(groups) == 0 && active != nil {
		return nil, nil
	}
	out := make(map[string]any, len(groups))
	for canonical, candidates := range groups {
		if value, ok := candidates[canonical]; ok {
			out[canonical] = value
			continue
		}
		if exported := exportedPropAlias(canonical); exported != "" {
			if value, ok := candidates[exported]; ok {
				out[canonical] = value
				continue
			}
		}
		if bestKey, ok := firstSortedMapKey(candidates); ok {
			out[canonical] = candidates[bestKey]
		}
	}
	return out, nil
}

func (active enginePropStack) canonicalValue(value any, depth int) (any, error) {
	// A typed scene has already been serialized. Never expand it into bytes.
	if _, ok := value.(json.RawMessage); ok {
		return value, nil
	}
	const maxEnginePropDepth = 256
	rv := reflect.ValueOf(value)
	for rv.Kind() == reflect.Pointer || rv.Kind() == reflect.Interface {
		if rv.IsNil() {
			return nil, nil
		}
		if depth >= maxEnginePropDepth {
			return nil, fmt.Errorf("property depth exceeds %d", maxEnginePropDepth)
		}
		depth++
		rv = rv.Elem()
	}
	if depth > maxEnginePropDepth {
		return nil, fmt.Errorf("property depth exceeds %d", maxEnginePropDepth)
	}
	switch rv.Kind() {
	case reflect.Map, reflect.Slice:
		key := enginePropRef{rv.Type(), rv.Pointer(), rv.Len()}
		if active[key] {
			return nil, fmt.Errorf("property cycle through %s", rv.Type())
		}
		active[key] = true
		defer delete(active, key)
	}
	switch rv.Kind() {
	case reflect.Map:
		if rv.Type().Key().Kind() != reflect.String {
			return value, nil
		}
		// Preserve empty objects as writable merge destinations. A nil map
		// would serialize as null and fail Scene3D composition.
		if rv.Len() == 0 && !rv.IsNil() {
			return map[string]any{}, nil
		}
		m, ok := rv.Interface().(map[string]any)
		if !ok {
			m = mapStringAnyValue(rv.Interface())
		}
		return active.canonicalMap(m, depth)
	case reflect.Array, reflect.Slice:
		out := make([]any, rv.Len())
		for i := range out {
			item, err := active.canonicalValue(rv.Index(i).Interface(), depth+1)
			if err != nil {
				return nil, fmt.Errorf("[%d]: %w", i, err)
			}
			out[i] = item
		}
		return out, nil
	default:
		return value, nil
	}
}

func canonicalEnginePropKey(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return ""
	}
	if alias := unexportedPropAlias(name); alias != "" {
		return alias
	}
	return name
}

func firstSortedMapKey(values map[string]any) (string, bool) {
	if len(values) == 0 {
		return "", false
	}
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys[0], true
}

func mapStringAnyValue(value any) map[string]any {
	rv := reflect.ValueOf(value)
	for rv.IsValid() && rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return nil
		}
		rv = rv.Elem()
	}
	if !rv.IsValid() || rv.Kind() != reflect.Map || rv.Type().Key().Kind() != reflect.String {
		return nil
	}
	out := make(map[string]any, rv.Len())
	iter := rv.MapRange()
	for iter.Next() {
		out[iter.Key().String()] = iter.Value().Interface()
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func videoSourceListValue(value any) []server.VideoSource {
	return decodeListValue[server.VideoSource](value)
}

func imageSourceListValue(value any) []server.ImageSource {
	return decodeListValue[server.ImageSource](value)
}

// imagePictureAttrsValue maps file-route data onto the wrapper's distinct
// attribute channel. An AttrList keeps authored order; string-keyed maps use
// the same deterministic ordering, name normalization, invalid-name filter,
// boolean semantics, and gosx.Attr rendering path as ordinary spread attrs.
func imagePictureAttrsValue(value any) gosx.AttrList {
	if attrs, ok := value.(gosx.AttrList); ok {
		return attrs
	}
	values := mapStringAnyValue(value)
	if len(values) == 0 {
		return nil
	}
	attrs := make([]any, 0, len(values))
	for _, entry := range sortedStringAnyMap(values) {
		name := normalizeFileAttrName(entry.Key)
		if name == "" || !htmlattr.SafeSpreadName(name) {
			continue
		}
		if attr, ok := fileNodeAttr(name, entry.Value); ok {
			attrs = append(attrs, attr)
		}
	}
	return gosx.Attrs(attrs...)
}

func videoAudioTrackListValue(value any) []server.VideoAudioTrack {
	return decodeListValue[server.VideoAudioTrack](value)
}

func videoTrackListValue(value any) []server.VideoTrack {
	return decodeListValue[server.VideoTrack](value)
}

func videoSyncTuningValue(value any) *server.SyncTuning {
	if value == nil {
		return nil
	}
	switch typed := value.(type) {
	case server.SyncTuning:
		return &typed
	case *server.SyncTuning:
		return typed
	case string:
		if strings.TrimSpace(typed) == "" {
			return nil
		}
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	var tuning server.SyncTuning
	if err := json.Unmarshal(data, &tuning); err != nil {
		return nil
	}
	if tuning == (server.SyncTuning{}) {
		return nil
	}
	return &tuning
}

func videoSubtitleOptionsValue(value any) *server.SubtitleOptions {
	return decodeVideoStructPointerValue[server.SubtitleOptions](value)
}

func videoAudioSourceOptionsValue(value any) *server.AudioSourceOptions {
	return decodeVideoStructPointerValue[server.AudioSourceOptions](value)
}

func videoFullscreenOptionsValue(value any) *server.FullscreenOptions {
	return decodeVideoStructPointerValue[server.FullscreenOptions](value)
}

func videoTelemetryOptionsValue(value any) *server.VideoTelemetryOptions {
	return decodeVideoStructPointerValue[server.VideoTelemetryOptions](value)
}

func decodeVideoStructPointerValue[T comparable](value any) *T {
	if value == nil {
		return nil
	}
	if typed, ok := value.(T); ok {
		if typed == *new(T) {
			return nil
		}
		return &typed
	}
	if typed, ok := value.(*T); ok {
		return typed
	}
	caseString, ok := value.(string)
	if ok && strings.TrimSpace(caseString) == "" {
		return nil
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	var out T
	if err := json.Unmarshal(data, &out); err != nil {
		return nil
	}
	if out == *new(T) {
		return nil
	}
	return &out
}

func decodeListValue[T any](value any) []T {
	if value == nil {
		return nil
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	var list []T
	if err := json.Unmarshal(data, &list); err == nil && len(list) > 0 {
		return list
	}
	var single T
	if err := json.Unmarshal(data, &single); err == nil {
		return []T{single}
	}
	return nil
}

func engineCapabilitiesValue(value any, fallback []engine.Capability) []engine.Capability {
	if value == nil {
		if len(fallback) == 0 {
			return nil
		}
		return append([]engine.Capability(nil), fallback...)
	}

	normalized := []engine.Capability{}
	appendCapability := func(raw string) {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			return
		}
		normalized = append(normalized, engine.Capability(raw))
	}

	switch v := value.(type) {
	case string:
		for _, part := range strings.Fields(strings.NewReplacer(",", " ", "|", " ").Replace(v)) {
			appendCapability(part)
		}
	case []string:
		for _, item := range v {
			appendCapability(item)
		}
	case []engine.Capability:
		if len(v) == 0 {
			return nil
		}
		return append([]engine.Capability(nil), v...)
	default:
		rv := reflect.ValueOf(value)
		for rv.IsValid() && rv.Kind() == reflect.Pointer {
			if rv.IsNil() {
				return nil
			}
			rv = rv.Elem()
		}
		if rv.IsValid() && (rv.Kind() == reflect.Array || rv.Kind() == reflect.Slice) {
			for i := 0; i < rv.Len(); i++ {
				appendCapability(fmt.Sprint(rv.Index(i).Interface()))
			}
		}
	}

	if len(normalized) == 0 {
		return nil
	}
	return normalized
}

func (r *fileProgramRenderer) applyScene3DStyles(raw json.RawMessage, node *ir.Node, env fileRenderEnv) json.RawMessage {
	if len(r.opts.Scene3DStyles.Rules) == 0 {
		return raw
	}
	props := map[string]any{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &props)
	}
	if props == nil {
		props = map[string]any{}
	}

	rootAttrs := map[string]any{}
	if node != nil {
		rootAttrs = r.componentAttrMap(node.Attrs, env)
	}
	sceneMap := mapStringAnyValue(props["scene"])
	sceneChanged := false
	propsChanged := false

	for _, rule := range r.opts.Scene3DStyles.Rules {
		if scene3DStyleSelectorMatches(rule.Selector, "Scene3D", rootAttrs) {
			for _, declaration := range rule.Declarations {
				if applyScene3DRootDeclaration(props, &sceneMap, &sceneChanged, declaration) {
					propsChanged = true
				}
			}
		}
	}

	if sceneMap != nil {
		for _, target := range scene3DStyleTargets(sceneMap) {
			records := scene3DRecordList(sceneMap[target.key])
			if len(records) == 0 {
				continue
			}
			recordsChanged := false
			for index := range records {
				for _, rule := range r.opts.Scene3DStyles.Rules {
					if !scene3DStyleSelectorMatchesAny(rule.Selector, target.tags(records[index]), records[index]) {
						continue
					}
					for _, declaration := range rule.Declarations {
						if applyScene3DRecordDeclaration(records[index], declaration) {
							recordsChanged = true
						}
					}
				}
			}
			if recordsChanged {
				sceneMap[target.key] = records
				sceneChanged = true
			}
		}
	}

	if sceneChanged && sceneMap != nil {
		props["scene"] = sceneMap
		propsChanged = true
	}
	if !propsChanged {
		return raw
	}
	styled, err := marshalEnginePropsChecked(props)
	if err != nil {
		r.renderError(err)
		return raw
	}
	return styled
}

type scene3DStyleTarget struct {
	key  string
	tags func(map[string]any) []string
}

func scene3DStyleTargets(sceneMap map[string]any) []scene3DStyleTarget {
	return []scene3DStyleTarget{
		{key: "objects", tags: func(map[string]any) []string { return []string{"Mesh"} }},
		{key: "models", tags: func(map[string]any) []string { return []string{"Model"} }},
		{key: "points", tags: func(map[string]any) []string { return []string{"Points"} }},
		{key: "instancedMeshes", tags: func(map[string]any) []string { return []string{"InstancedMesh"} }},
		{key: "computeParticles", tags: func(map[string]any) []string { return []string{"ComputeParticles"} }},
		{key: "waterSystems", tags: func(map[string]any) []string { return []string{"WaterSystem"} }},
		{key: "lights", tags: scene3DLightStyleTags},
		{key: "materials", tags: func(map[string]any) []string { return []string{"Material"} }},
		{key: "postEffects", tags: scene3DPostEffectStyleTags},
	}
}

func scene3DLightStyleTags(record map[string]any) []string {
	switch strings.ToLower(strings.TrimSpace(scene3DStyleAttrString(record["kind"]))) {
	case "directional":
		return []string{"Light", "DirectionalLight"}
	case "point":
		return []string{"Light", "PointLight"}
	case "ambient":
		return []string{"Light", "AmbientLight"}
	case "spot":
		return []string{"Light", "SpotLight"}
	case "hemisphere":
		return []string{"Light", "HemisphereLight"}
	default:
		return []string{"Light"}
	}
}

func scene3DPostEffectStyleTags(record map[string]any) []string {
	switch strings.ToLower(strings.TrimSpace(scene3DStyleAttrString(record["kind"]))) {
	case "bloom":
		return []string{"PostFX", "Bloom"}
	case "vignette":
		return []string{"PostFX", "Vignette"}
	case "color-grade", "colorgrading", "color-grading":
		return []string{"PostFX", "ColorGrading"}
	default:
		return []string{"PostFX"}
	}
}

func applyScene3DRootDeclaration(props map[string]any, sceneMapRef *map[string]any, sceneChanged *bool, declaration gosxcss.Scene3DDeclaration) bool {
	switch declaration.Name {
	case "background", "scene-background":
		props["background"] = scene3DCSSStringValue(declaration.Value)
		return true
	case "auto-rotate":
		return scene3DSetBool(props, "autoRotate", declaration.Value)
	case "camera-x":
		return scene3DSetNestedNumber(props, "camera", "x", declaration.Value)
	case "camera-y":
		return scene3DSetNestedNumber(props, "camera", "y", declaration.Value)
	case "camera-z":
		return scene3DSetNestedNumber(props, "camera", "z", declaration.Value)
	case "camera-fov":
		return scene3DSetNestedNumber(props, "camera", "fov", declaration.Value)
	case "environment-ambient-color":
		return scene3DSetSceneNestedString(sceneMapRef, sceneChanged, "environment", "ambientColor", declaration.Value)
	case "environment-ambient-intensity":
		return scene3DSetSceneNestedNumber(sceneMapRef, sceneChanged, "environment", "ambientIntensity", declaration.Value)
	case "environment-fog-color":
		return scene3DSetSceneNestedString(sceneMapRef, sceneChanged, "environment", "fogColor", declaration.Value)
	case "environment-fog-density":
		return scene3DSetSceneNestedNumber(sceneMapRef, sceneChanged, "environment", "fogDensity", declaration.Value)
	case "environment-sky-color":
		return scene3DSetSceneNestedString(sceneMapRef, sceneChanged, "environment", "skyColor", declaration.Value)
	case "environment-ground-color":
		return scene3DSetSceneNestedString(sceneMapRef, sceneChanged, "environment", "groundColor", declaration.Value)
	case "postfx-bloom-intensity":
		return scene3DSetPostEffectNumber(sceneMapRef, sceneChanged, "bloom", "intensity", declaration.Value)
	case "postfx-bloom-threshold":
		return scene3DSetPostEffectNumber(sceneMapRef, sceneChanged, "bloom", "threshold", declaration.Value)
	case "postfx-vignette-intensity":
		return scene3DSetPostEffectNumber(sceneMapRef, sceneChanged, "vignette", "intensity", declaration.Value)
	case "scene-filter":
		return scene3DSetSceneFilter(sceneMapRef, sceneChanged, declaration.Value)
	default:
		return false
	}
}

func applyScene3DRecordDeclaration(record map[string]any, declaration gosxcss.Scene3DDeclaration) bool {
	switch declaration.Name {
	case "color", "material-color", "point-color", "light-color":
		record["color"] = scene3DCSSStringValue(declaration.Value)
		return true
	case "material-kind":
		record["materialKind"] = scene3DCSSStringValue(declaration.Value)
		return true
	case "blend-mode":
		record["blendMode"] = scene3DCSSStringValue(declaration.Value)
		return true
	case "render-pass":
		record["renderPass"] = scene3DCSSStringValue(declaration.Value)
		return true
	case "x":
		return scene3DSetNumber(record, "x", declaration.Value)
	case "y":
		return scene3DSetNumber(record, "y", declaration.Value)
	case "z":
		return scene3DSetNumber(record, "z", declaration.Value)
	case "width":
		return scene3DSetNumber(record, "width", declaration.Value)
	case "height":
		return scene3DSetNumber(record, "height", declaration.Value)
	case "depth":
		return scene3DSetNumber(record, "depth", declaration.Value)
	case "size", "point-size":
		return scene3DSetNumber(record, "size", declaration.Value)
	case "radius":
		return scene3DSetNumber(record, "radius", declaration.Value)
	case "segments":
		return scene3DSetNumber(record, "segments", declaration.Value)
	case "opacity", "material-opacity":
		return scene3DSetNumber(record, "opacity", declaration.Value)
	case "roughness", "material-roughness":
		return scene3DSetNumber(record, "roughness", declaration.Value)
	case "metalness", "material-metalness":
		return scene3DSetNumber(record, "metalness", declaration.Value)
	case "emissive", "material-emissive":
		return scene3DSetNumber(record, "emissive", declaration.Value)
	case "light-intensity":
		return scene3DSetNumber(record, "intensity", declaration.Value)
	case "rotation-x", "rotate-x":
		return scene3DSetNumber(record, "rotationX", declaration.Value)
	case "rotation-y", "rotate-y":
		return scene3DSetNumber(record, "rotationY", declaration.Value)
	case "rotation-z", "rotate-z":
		return scene3DSetNumber(record, "rotationZ", declaration.Value)
	case "spin-x":
		return scene3DSetNumber(record, "spinX", declaration.Value)
	case "spin-y":
		return scene3DSetNumber(record, "spinY", declaration.Value)
	case "spin-z":
		return scene3DSetNumber(record, "spinZ", declaration.Value)
	case "line-width":
		return scene3DSetNumber(record, "lineWidth", declaration.Value)
	case "cast-shadow":
		return scene3DSetBool(record, "castShadow", declaration.Value)
	case "receive-shadow":
		return scene3DSetBool(record, "receiveShadow", declaration.Value)
	case "depth-write":
		return scene3DSetBool(record, "depthWrite", declaration.Value)
	case "wireframe":
		return scene3DSetBool(record, "wireframe", declaration.Value)
	case "pickable":
		return scene3DSetBool(record, "pickable", declaration.Value)
	case "attenuation", "size-attenuation":
		return scene3DSetBool(record, "attenuation", declaration.Value)
	default:
		return false
	}
}

func scene3DSetNestedNumber(parent map[string]any, key, childKey, value string) bool {
	child := mapStringAnyValue(parent[key])
	if child == nil {
		child = map[string]any{}
	}
	if !scene3DSetNumber(child, childKey, value) {
		return false
	}
	parent[key] = child
	return true
}

func scene3DSetSceneNestedString(sceneMapRef *map[string]any, changed *bool, key, childKey, value string) bool {
	sceneMap := scene3DEnsureMap(sceneMapRef)
	child := mapStringAnyValue(sceneMap[key])
	if child == nil {
		child = map[string]any{}
	}
	child[childKey] = scene3DCSSStringValue(value)
	sceneMap[key] = child
	*changed = true
	return true
}

func scene3DSetSceneNestedNumber(sceneMapRef *map[string]any, changed *bool, key, childKey, value string) bool {
	sceneMap := scene3DEnsureMap(sceneMapRef)
	child := mapStringAnyValue(sceneMap[key])
	if child == nil {
		child = map[string]any{}
	}
	if !scene3DSetNumber(child, childKey, value) {
		return false
	}
	sceneMap[key] = child
	*changed = true
	return true
}

func scene3DSetPostEffectNumber(sceneMapRef *map[string]any, changed *bool, kind, key, value string) bool {
	number, ok := scene3DCSSNumber(value)
	if !ok {
		return false
	}
	sceneMap := scene3DEnsureMap(sceneMapRef)
	effects := scene3DRecordList(sceneMap["postEffects"])
	for index := range effects {
		if strings.EqualFold(scene3DStyleAttrString(effects[index]["kind"]), kind) {
			effects[index][key] = number
			sceneMap["postEffects"] = effects
			*changed = true
			return true
		}
	}
	effects = append(effects, map[string]any{
		"kind": kind,
		key:    number,
	})
	sceneMap["postEffects"] = effects
	*changed = true
	return true
}

func scene3DSetSceneFilter(sceneMapRef *map[string]any, changed *bool, value string) bool {
	effects := scene3DParseSceneFilter(value)
	if len(effects) == 0 {
		return false
	}
	sceneMap := scene3DEnsureMap(sceneMapRef)
	sceneMap["postEffects"] = effects
	*changed = true
	return true
}

func scene3DParseSceneFilter(value string) []map[string]any {
	text := strings.TrimSpace(value)
	if text == "" || strings.EqualFold(text, "none") {
		return nil
	}
	effects := []map[string]any{}
	for {
		open := strings.IndexByte(text, '(')
		if open < 0 {
			break
		}
		kind := scene3DSceneFilterKind(strings.TrimSpace(text[:open]))
		rest := text[open+1:]
		close := strings.IndexByte(rest, ')')
		if close < 0 {
			break
		}
		if kind != "" {
			effect := map[string]any{"kind": kind}
			body := strings.NewReplacer(",", " ", ":", " ", "=", " ").Replace(rest[:close])
			parts := strings.Fields(body)
			for i := 0; i+1 < len(parts); i += 2 {
				key := scene3DSceneFilterKey(parts[i])
				if key == "" {
					continue
				}
				if number, ok := scene3DCSSNumber(parts[i+1]); ok {
					effect[key] = number
				}
			}
			effects = append(effects, effect)
		}
		text = strings.TrimSpace(rest[close+1:])
	}
	return effects
}

func scene3DSceneFilterKind(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "bloom", "vignette":
		return strings.ToLower(strings.TrimSpace(kind))
	case "color-grade", "color-grading", "colorgrade":
		return "color-grade"
	default:
		return ""
	}
}

func scene3DSceneFilterKey(key string) string {
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "threshold", "intensity", "radius", "scale", "saturation", "contrast", "exposure":
		return strings.ToLower(strings.TrimSpace(key))
	default:
		return ""
	}
}

func scene3DEnsureMap(ref *map[string]any) map[string]any {
	if *ref == nil {
		*ref = map[string]any{}
	}
	return *ref
}

func scene3DSetNumber(record map[string]any, key, value string) bool {
	if scene3DCSSVarExpression(value) {
		record[key] = strings.TrimSpace(value)
		return true
	}
	number, ok := scene3DCSSNumber(value)
	if !ok {
		return false
	}
	record[key] = number
	return true
}

func scene3DSetBool(record map[string]any, key, value string) bool {
	boolean, ok := scene3DCSSBool(value)
	if !ok {
		return false
	}
	record[key] = boolean
	return true
}

func scene3DCSSStringValue(value string) string {
	value = strings.TrimSpace(value)
	if len(value) >= 2 {
		if (value[0] == '"' && value[len(value)-1] == '"') || (value[0] == '\'' && value[len(value)-1] == '\'') {
			return value[1 : len(value)-1]
		}
	}
	return value
}

func scene3DCSSNumber(value string) (float64, bool) {
	value = strings.TrimSpace(value)
	value = strings.TrimSuffix(value, "px")
	if scene3DCSSVarExpression(value) {
		return 0, false
	}
	var number float64
	if _, err := fmt.Sscanf(value, "%f", &number); err != nil {
		return 0, false
	}
	return number, true
}

func scene3DCSSVarExpression(value string) bool {
	value = strings.TrimSpace(value)
	return strings.HasPrefix(value, "var(") && strings.Contains(value, "--") && strings.HasSuffix(value, ")")
}

func scene3DCSSBool(value string) (bool, bool) {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "true", "1", "yes", "on":
		return true, true
	case "false", "0", "no", "off":
		return false, true
	default:
		return false, false
	}
}

func scene3DStyleSelectorMatchesAny(selector string, tags []string, attrs map[string]any) bool {
	for _, tag := range tags {
		if scene3DStyleSelectorMatches(selector, tag, attrs) {
			return true
		}
	}
	return false
}

func scene3DStyleSelectorMatches(selector, tag string, attrs map[string]any) bool {
	for _, part := range splitScene3DSelectorList(selector) {
		if scene3DStyleSimpleSelectorMatches(part, tag, attrs) {
			return true
		}
	}
	return false
}

func splitScene3DSelectorList(selector string) []string {
	parts := []string{}
	start := 0
	for pos := 0; pos <= len(selector); pos++ {
		if pos < len(selector) && selector[pos] != ',' {
			continue
		}
		if part := strings.TrimSpace(selector[start:pos]); part != "" {
			parts = append(parts, part)
		}
		start = pos + 1
	}
	return parts
}

func scene3DStyleSimpleSelectorMatches(selector, tag string, attrs map[string]any) bool {
	selector = strings.TrimSpace(selector)
	if selector == "" || strings.ContainsAny(selector, " >+~[:") {
		return false
	}
	pos := 0
	for pos < len(selector) && selector[pos] != '.' && selector[pos] != '#' {
		pos++
	}
	typeName := selector[:pos]
	if typeName != "" && typeName != "*" && !strings.EqualFold(typeName, tag) {
		return false
	}
	if typeName == "" && (pos >= len(selector) || selector[pos] != '.' && selector[pos] != '#') {
		return false
	}
	for pos < len(selector) {
		prefix := selector[pos]
		if prefix != '.' && prefix != '#' {
			return false
		}
		pos++
		start := pos
		for pos < len(selector) && selector[pos] != '.' && selector[pos] != '#' {
			pos++
		}
		value := strings.TrimSpace(selector[start:pos])
		if value == "" {
			return false
		}
		if prefix == '#' {
			if scene3DStyleAttrString(attrs["id"]) != value {
				return false
			}
			continue
		}
		if !scene3DStyleHasClass(attrs, value) {
			return false
		}
	}
	return true
}

func scene3DStyleHasClass(attrs map[string]any, className string) bool {
	for _, source := range []any{attrs["class"], attrs["className"]} {
		for _, class := range strings.Fields(scene3DStyleAttrString(source)) {
			if class == className {
				return true
			}
		}
	}
	return false
}

func scene3DStyleAttrString(value any) string {
	if value == nil {
		return ""
	}
	switch v := value.(type) {
	case string:
		return strings.TrimSpace(v)
	case []string:
		return strings.TrimSpace(strings.Join(v, " "))
	case []any:
		parts := make([]string, 0, len(v))
		for _, item := range v {
			if text := scene3DStyleAttrString(item); text != "" {
				parts = append(parts, text)
			}
		}
		return strings.Join(parts, " ")
	default:
		return strings.TrimSpace(fmt.Sprint(v))
	}
}

func defaultScene3DValues(props map[string]any, programRef string) {
	if _, ok := lookupTemplatePropValue(props, "width"); !ok {
		props["width"] = 720
	}
	if _, ok := lookupTemplatePropValue(props, "height"); !ok {
		props["height"] = 420
	}
	if _, ok := lookupTemplatePropValue(props, "background"); !ok {
		props["background"] = "#08151f"
	}
	if _, ok := lookupTemplatePropValue(props, "camera"); !ok {
		props["camera"] = map[string]any{
			"z":   6,
			"fov": 75,
		}
	}
	if _, ok := lookupTemplatePropValue(props, "scene"); !ok && strings.TrimSpace(programRef) == "" {
		props["scene"] = map[string]any{
			"objects": []map[string]any{
				{
					"kind":  "cube",
					"size":  1.8,
					"x":     -1.2,
					"y":     0.2,
					"z":     0,
					"color": "#8de1ff",
				},
				{
					"kind":  "cube",
					"size":  1.1,
					"x":     1.7,
					"y":     -0.8,
					"z":     1.4,
					"color": "#ffd48f",
				},
			},
		}
	}
}

func scene3DRequiredCapabilities(raw json.RawMessage, existing []engine.Capability) []engine.Capability {
	props := map[string]any{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &props)
	}
	requireWebGL := false
	if value, ok := lookupTemplatePropValue(props, "requireWebGL"); ok {
		requireWebGL = truthy(value)
	}
	return scene3DRequiredCapabilitiesValue(requireWebGL, existing)
}

func scene3DRequiredCapabilitiesValue(requireWebGL bool, existing []engine.Capability) []engine.Capability {
	if !requireWebGL {
		return existing
	}

	out := append([]engine.Capability(nil), existing...)
	seen := map[engine.Capability]struct{}{}
	for _, capability := range out {
		seen[capability] = struct{}{}
	}
	for _, capability := range []engine.Capability{engine.CapCanvas, engine.CapWebGL} {
		if _, exists := seen[capability]; exists {
			continue
		}
		seen[capability] = struct{}{}
		out = append(out, capability)
	}
	return out
}

func mergedEngineCapabilities(primary, secondary []engine.Capability) []engine.Capability {
	if len(primary) == 0 && len(secondary) == 0 {
		return nil
	}
	out := make([]engine.Capability, 0, len(primary)+len(secondary))
	seen := map[engine.Capability]struct{}{}
	appendCapability := func(capability engine.Capability) {
		normalized := engine.Capability(strings.ToLower(strings.TrimSpace(string(capability))))
		if normalized == "" {
			return
		}
		if _, exists := seen[normalized]; exists {
			return
		}
		seen[normalized] = struct{}{}
		out = append(out, normalized)
	}
	for _, capability := range primary {
		appendCapability(capability)
	}
	for _, capability := range secondary {
		appendCapability(capability)
	}
	return out
}

func validateScene3DCompilerCapabilities(raw json.RawMessage, capabilities []engine.Capability) error {
	if len(raw) == 0 {
		return nil
	}
	props := map[string]any{}
	if err := json.Unmarshal(raw, &props); err != nil {
		return fmt.Errorf("decode Scene3D props for capability validation: %w", err)
	}

	nodes := scene3DCapabilityNodes(props)
	if sceneMap := mapStringAnyValue(props["scene"]); sceneMap != nil {
		nodes = append(nodes, scene3DCapabilityNodes(sceneMap)...)
	}
	if len(nodes) == 0 {
		return nil
	}

	caps := make([]string, 0, len(capabilities))
	for _, capability := range capabilities {
		caps = append(caps, string(capability))
	}
	if err := gosxscene.ValidateCapabilities(gosxscene.IR{
		Version: gosxscene.IRVersion,
		Nodes:   nodes,
	}, caps); err != nil {
		return fmt.Errorf("Scene3D capability validation failed: %w", err)
	}
	return nil
}

func scene3DCapabilityNodes(values map[string]any) []gosxscene.IRNode {
	if len(values) == 0 {
		return nil
	}
	nodes := []gosxscene.IRNode{}
	for _, record := range scene3DRecordList(values["computeParticles"]) {
		nodes = append(nodes, gosxscene.IRNode{
			Kind:         "compute-particles",
			ID:           strings.TrimSpace(fmt.Sprint(record["id"])),
			Capabilities: []string{"compute"},
			Compute:      &gosxscene.IRComputeNode{},
		})
	}
	for _, record := range scene3DRecordList(values["waterSystems"]) {
		nodes = append(nodes, gosxscene.IRNode{
			Kind:         "water-system",
			ID:           strings.TrimSpace(fmt.Sprint(record["id"])),
			Capabilities: []string{"webgpu"},
			Compute:      &gosxscene.IRComputeNode{},
		})
	}
	for _, record := range scene3DRecordList(values["nodes"]) {
		kind := strings.TrimSpace(fmt.Sprint(record["kind"]))
		if kind == "compute-particles" {
			nodes = append(nodes, gosxscene.IRNode{
				Kind:         kind,
				ID:           strings.TrimSpace(fmt.Sprint(record["id"])),
				Capabilities: []string{"compute"},
				Compute:      &gosxscene.IRComputeNode{},
			})
		}
	}
	return nodes
}

func (r *fileProgramRenderer) applyScene3DComposableValues(props map[string]any, node *ir.Node, env fileRenderEnv, frame *componentSpreadFrame) {
	value := props["scene"]
	typed := frame.compiled(value)
	var sceneMap map[string]any
	var err error
	if typed == nil && value != nil {
		sceneMap, err = scene3DMergeScene(value)
		if err != nil {
			r.renderError(fmt.Errorf("scene3d: merging scene: %w", err))
			return
		}
	}
	children := scene3DChildren{typed: typed, base: sceneMap, records: map[string]any{}}
	if node != nil && len(node.Children) > 0 {
		r.lowerScene3DChildList(node.Children, env, &children)
		if r.err != nil {
			return
		}
	}
	if children.camera != nil {
		if err := mergeStringAnyMapValue(props, "camera", children.camera); err != nil {
			r.renderError(fmt.Errorf("scene3d: merging camera: %w", err))
			return
		}
	}
	if len(children.records) == 0 && sceneMap == nil {
		return
	}
	// Keep the pre-serialized typed scene untouched until a child actually
	// contributes records. Controls can use the compiler's anchors directly.
	if sceneMap == nil {
		sceneMap, err = scene3DMergeScene(value)
	}
	if err == nil {
		err = gosxscene.MergeMaterialMotion(sceneMap, children.records)
	}
	if err == nil {
		err = mergeScene3DSceneMap(sceneMap, &children)
	}
	if err != nil {
		r.renderError(fmt.Errorf("scene3d: merging scene: %w", err))
		return
	}
	if len(children.records) > 0 {
		if err := children.annotateBackendCaps(sceneMap); err != nil {
			r.renderError(fmt.Errorf("scene3d: computing backend capabilities: %w", err))
			return
		}
		props["scene"] = sceneMap
	}
}

// Decode only additions to a checked scene. Its composition already has
// the lowered records, including buffers that can be expensive to decode.
func (children *scene3DChildren) annotateBackendCaps(merged map[string]any) error {
	source := merged
	if children.typed != nil {
		source = children.records
	}
	// Declarative records also carry CSS expressions and geometry aliases
	// (for example, a helper's segments is an array, not a segment count).
	// Project the inputs read by the IR capability checks without changing
	// the records sent to the runtime.
	input := map[string]any{}
	for _, key := range []string{"backendCaps", "modelTemplates"} {
		if v := source[key]; v != nil {
			input[key] = v
		}
	}
	env, err := scene3DMergeMapValue(merged["environment"])
	if err != nil {
		return err
	}
	input["environment"] = scene3DCapFields(env, "envMap", "ibl", "probes", "clusteredLighting", "sky", "ocean")
	materials := map[string]map[string]any{}
	for _, m := range scene3DRecordList(source["materials"]) {
		for _, key := range []string{"id", "name"} {
			if name := stringValue(m[key]); name != "" {
				materials[name] = m
			}
		}
	}
	for _, key := range []string{"objects", "models", "instancedMeshes", "instancedGLBMeshes", "lights", "postEffects", "computeParticles", "points", "sprites", "waterSystems"} {
		items, err := scene3DMergeRecords(source[key])
		if err != nil {
			return err
		}
		if len(items) == 0 {
			continue
		}
		var records []map[string]any
		for _, item := range items {
			if key == "points" || key == "sprites" || key == "computeParticles" {
				// Only the presence of these collections matters.
				records = append(records, map[string]any{})
				break
			}
			m, err := scene3DMergeMapValue(item)
			if err != nil {
				return err
			}
			switch key {
			case "waterSystems":
				// Only the object texture and mesh shadow passes affect the verdict.
				records = append(records, scene3DCapFields(m,
					"objectTextureResolution", "objectTextureResolutionMode", "objectTexturePixelBudget", "objectShadowResolution",
					"objectKind", "activeObject", "interactionObject", "objectDisplacementSpheres", "objectDisplacementEvents",
					"objectMeshShadowVertexWGSL", "objectMeshShadowFragmentWGSL", "objectMeshShadowVertexWGSLRef", "objectMeshShadowFragmentWGSLRef"))
			case "lights":
				records = append(records, scene3DCapFields(m, "kind"))
			case "postEffects":
				if m["kind"] == gosxscene.PostEffectKindTAA {
					records = append(records, scene3DCapFields(m, "kind", "upscale"))
				}
			default:
				material := materials[stringValue(m["material"])]
				record := scene3DMaterialCapFields(m, material)
				records = append(records, record)
			}
		}
		input[key] = records
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return err
	}
	var records gosxscene.SceneIR
	if err := json.Unmarshal(raw, &records); err != nil {
		return err
	}
	merged["backendCaps"] = children.typed.MergedBackendCaps(records)
	return nil
}

func scene3DMaterialCapFields(m, material map[string]any) map[string]any {
	record := scene3DCapFields(m, "src", "template", "pickable", "cullKernelWGSL", "cullKernelWGSLRef")
	for _, field := range []string{
		"transmission", "lineDash", "shaderLayout", "customUniforms",
		"customVertex", "customFragment", "customVertexWGSL", "customFragmentWGSL",
		"customVertexRef", "customFragmentRef", "customVertexWGSLRef", "customFragmentWGSLRef",
	} {
		if v, ok := material[field]; ok {
			record[field] = scene3DCapScalar(field, v)
		} else if v, ok := m[field]; ok {
			record[field] = scene3DCapScalar(field, v)
		}
	}
	// Only custom data surfaces need the distinction between lines and solids.
	if record["customUniforms"] != nil {
		for _, field := range []string{"points", "lineSegments"} {
			if v, ok := m[field]; ok {
				record[field] = v
			}
		}
	}
	return record
}

func scene3DCapFields(src map[string]any, keys ...string) map[string]any {
	out := map[string]any{}
	for _, key := range keys {
		if v, ok := src[key]; ok {
			out[key] = scene3DCapScalar(key, v)
		}
	}
	return out
}

// Quoted JSX attributes are strings. Convert only the capability projection,
// leaving the manifest unchanged and unsupported values for the IR decoder.
func scene3DCapScalar(key string, value any) any {
	s, ok := value.(string)
	if !ok {
		return value
	}
	switch key {
	case "objectTextureResolution", "objectTexturePixelBudget", "objectShadowResolution", "transmission":
		if n, ok := parseFloatOK(strings.TrimSpace(s)); ok {
			return n
		}
	case "pickable", "lineDash", "clusteredLighting", "upscale":
		if b, ok := scene3DCSSBool(s); ok {
			return b
		}
	}
	return value
}

// The typed graph or override precedes every child. The records map only
// contains earlier siblings, including those produced by Each and If.
type scene3DChildren struct {
	helperIDs             map[string]string
	helperCounts          map[string]int
	typed                 *gosxscene.Composition
	base, records, camera map[string]any
}

func (r *fileProgramRenderer) lowerScene3DChildList(children []ir.NodeID, env fileRenderEnv, dst *scene3DChildren) {
	for _, childID := range children {
		if r.err != nil {
			return
		}
		child := r.prog.NodeAt(childID)
		if child == nil {
			continue
		}
		// Handle control-flow builtins by evaluating and recursing
		// into their children so <Each>/<If> work inside <Scene3D>.
		if child.Kind == ir.NodeComponent {
			switch child.Tag {
			case "Each", "For":
				r.lowerScene3DEach(child, env, dst)
				continue
			case "If", "Show", "When":
				if env.condition(child.Attrs) {
					r.lowerScene3DChildList(child.Children, env, dst)
				}
				continue
			}
			if !isScene3DComposableTag(child.Tag) {
				continue
			}
			r.lowerScene3DComposableNode(child, env, dst)
		}
	}
}

func (r *fileProgramRenderer) lowerScene3DEach(node *ir.Node, env fileRenderEnv, dst *scene3DChildren) {
	collection := attrValue(node.Attrs, env, "of", "each", "items")
	if collection == nil {
		return
	}
	itemName := strings.TrimSpace(stringValue(attrValue(node.Attrs, env, "as", "item")))
	if itemName == "" {
		itemName = "item"
	}
	indexName := strings.TrimSpace(stringValue(attrValue(node.Attrs, env, "index")))
	for _, entry := range fileEachEntries(collection) {
		scope := env.withValue(itemName, entry.Value)
		if indexName != "" {
			scope = scope.withValue(indexName, entry.Index)
		}
		if entry.Key != nil {
			scope = scope.withValue(itemName+"Key", entry.Key)
		}
		r.lowerScene3DChildList(node.Children, scope, dst)
		if r.err != nil {
			return
		}
	}
}

func (r *fileProgramRenderer) lowerScene3DComposableNode(child *ir.Node, env fileRenderEnv, dst *scene3DChildren) {
	sceneMap := dst.records
	attrs := r.componentAttrMap(child.Attrs, env)
	if r.err != nil {
		return
	}
	attrs, _ = enginePropStack(nil).canonicalMap(attrs, 0)
	// These helpers emit suffixed mesh IDs instead of a record for their
	// own name. Check the base name as well as the generated records.
	if child.Tag == "AxesHelper" || child.Tag == "TransformControls" {
		if id := strings.TrimSpace(stringValue(attrs["id"])); id != "" {
			if dst.helperIDs == nil {
				dst.helperIDs = make(map[string]string)
			}
			if first, exists := dst.helperIDs[id]; exists || (dst.typed != nil && dst.typed.Reserved(id)) {
				if !exists {
					first = "typed scene"
				}
				r.renderError(fmt.Errorf("scene3d: duplicate node id %q in %s and %s", id, first, child.Tag))
				return
			}
			dst.helperIDs[id] = child.Tag
		}
	}
	switch child.Tag {
	case "Mesh":
		appendScene3DSceneRecord(sceneMap, "objects", attrs)
	case "Decal":
		appendScene3DSceneRecord(sceneMap, "objects", scene3DDecalAttrs(attrs))
	case "Model":
		appendScene3DSceneRecord(sceneMap, "models", attrs)
	case "Points":
		appendScene3DSceneRecord(sceneMap, "points", attrs)
	case "InstancedMesh":
		appendScene3DSceneRecord(sceneMap, "instancedMeshes", attrs)
	case "ComputeParticles":
		appendScene3DSceneRecord(sceneMap, "computeParticles", attrs)
	case "WaterSystem":
		appendScene3DSceneRecord(sceneMap, "waterSystems", attrs)
	case "Html", "HTML":
		attrs = cloneStringAnyMap(attrs)
		if _, ok := attrs["html"]; !ok {
			if _, ok := attrs["markup"]; !ok {
				if _, ok := attrs["content"]; !ok {
					if childrenHTML := strings.TrimSpace(r.takeOverlayEngines(r.renderChildren(child.Children, env))); childrenHTML != "" {
						attrs["html"] = childrenHTML
					}
				}
			}
		}
		appendScene3DSceneRecord(sceneMap, "html", attrs)
	case "DirectionalLight", "PointLight", "AmbientLight", "SpotLight", "HemisphereLight", "RectAreaLight", "LightProbe":
		attrs = cloneStringAnyMap(attrs)
		if _, ok := attrs["kind"]; !ok {
			attrs["kind"] = scene3DLightKind(child.Tag)
		}
		appendScene3DSceneRecord(sceneMap, "lights", attrs)
	case "Environment":
		r.renderError(mergeStringAnyMapValue(sceneMap, "environment", attrs))
	case "Camera":
		dst.camera = attrs
	case "Material":
		appendScene3DSceneRecord(sceneMap, "materials", attrs)
	case "LineBasicMaterial":
		appendScene3DSceneRecord(sceneMap, "materials", scene3DMaterialAttrs(attrs, "line-basic"))
	case "LineDashedMaterial":
		appendScene3DSceneRecord(sceneMap, "materials", scene3DMaterialAttrs(attrs, "line-dashed"))
	case "CustomMaterial":
		appendScene3DSceneRecord(sceneMap, "materials", scene3DMaterialAttrs(attrs, "custom"))
	case "AxesHelper":
		lowerScene3DAxesHelper(sceneMap, attrs, dst.helperID(attrs, "scene-axes-helper"))
	case "GridHelper":
		dst.lowerScene3DGridHelper(attrs)
	case "BoxHelper":
		dst.lowerScene3DBoxHelper(attrs)
	case "BoundingBoxHelper":
		dst.lowerScene3DBoundingBoxHelper(attrs)
	case "SkeletonHelper":
		dst.lowerScene3DSkeletonHelper(attrs)
	case "TransformControls":
		r.renderError(dst.lowerTransformControls(attrs))
	case "PostFX.SSAO":
		appendScene3DSceneRecord(sceneMap, "postEffects", withDefaultKind(attrs, "ssao"))
	case "PostFX.DOF":
		appendScene3DSceneRecord(sceneMap, "postEffects", withDefaultKind(attrs, "dof"))
	case "PostFX.Bloom":
		appendScene3DSceneRecord(sceneMap, "postEffects", withDefaultKind(attrs, "bloom"))
	case "PostFX.Custom":
		appendScene3DSceneRecord(sceneMap, "postEffects", withDefaultKind(attrs, "customPost"))
	case "PostFX.Vignette":
		appendScene3DSceneRecord(sceneMap, "postEffects", withDefaultKind(attrs, "vignette"))
	case "PostFX.ColorGrading":
		appendScene3DSceneRecord(sceneMap, "postEffects", withDefaultKind(attrs, "color-grade"))
	case "PostFX.Tonemap":
		appendScene3DSceneRecord(sceneMap, "postEffects", withDefaultKind(attrs, "tonemap"))
	}
}

func isScene3DComposableTag(tag string) bool {
	switch tag {
	case "Mesh", "Decal", "Model", "Points", "InstancedMesh", "ComputeParticles", "WaterSystem",
		"Html", "HTML",
		"DirectionalLight", "PointLight", "AmbientLight", "SpotLight", "HemisphereLight", "RectAreaLight", "LightProbe",
		"Environment", "Camera", "Material", "LineBasicMaterial", "LineDashedMaterial", "CustomMaterial",
		"AxesHelper", "GridHelper", "BoxHelper", "BoundingBoxHelper", "SkeletonHelper", "TransformControls",
		"PostFX.SSAO", "PostFX.DOF", "PostFX.Bloom", "PostFX.Custom", "PostFX.Vignette", "PostFX.ColorGrading", "PostFX.Tonemap":
		return true
	default:
		return false
	}
}

func scene3DDecalAttrs(attrs map[string]any) map[string]any {
	out := cloneStringAnyMap(attrs)
	out["kind"] = "plane"
	if _, ok := out["texture"]; !ok {
		if src, ok := out["src"]; ok {
			out["texture"] = src
		}
	}
	if _, ok := out["materialKind"]; !ok {
		out["materialKind"] = "flat"
	}
	if _, ok := out["color"]; !ok {
		out["color"] = "#ffffff"
	}
	if _, ok := out["opacity"]; !ok {
		out["opacity"] = 1
	}
	if _, ok := out["blendMode"]; !ok {
		out["blendMode"] = "alpha"
	}
	if _, ok := out["renderPass"]; !ok {
		out["renderPass"] = "alpha"
	}
	if _, ok := out["depthWrite"]; !ok {
		out["depthWrite"] = false
	}
	return out
}

func scene3DMaterialAttrs(attrs map[string]any, kind string) map[string]any {
	out := withDefaultKind(attrs, kind)
	if kind == "line-basic" || kind == "line-dashed" {
		if _, ok := out["lineWidth"]; !ok {
			if width, ok := out["width"]; ok {
				out["lineWidth"] = width
			}
		}
	}
	if kind == "line-dashed" {
		if _, ok := out["lineDash"]; !ok {
			out["lineDash"] = true
		}
	}
	if kind == "custom" {
		if _, ok := out["customVertex"]; !ok {
			if value, ok := out["vertexGLSL"]; ok {
				out["customVertex"] = value
			} else if value, ok := out["vertex"]; ok {
				out["customVertex"] = value
			}
		}
		if _, ok := out["customFragment"]; !ok {
			if value, ok := out["fragmentGLSL"]; ok {
				out["customFragment"] = value
			} else if value, ok := out["fragment"]; ok {
				out["customFragment"] = value
			}
		}
		if value, ok := out["vertexWGSL"]; ok {
			if _, exists := out["customVertexWGSL"]; !exists {
				out["customVertexWGSL"] = value
			}
		}
		if value, ok := out["fragmentWGSL"]; ok {
			if _, exists := out["customFragmentWGSL"]; !exists {
				out["customFragmentWGSL"] = value
			}
		}
		if _, ok := out["customUniforms"]; !ok {
			if value, ok := out["uniforms"]; ok {
				out["customUniforms"] = value
			}
		}
	}
	return out
}

func lowerScene3DAxesHelper(sceneMap map[string]any, attrs map[string]any, base string) {
	size := scene3DNumber(attrs, 1, "size")
	width := scene3DNumber(attrs, 1.5, "lineWidth", "widthPx", "width")
	appendScene3DSceneRecord(sceneMap, "objects", scene3DLineObject(attrs, base+"-x", "#ef4444", width,
		[]map[string]any{scene3DPoint(0, 0, 0), scene3DPoint(size, 0, 0)}, [][2]int{{0, 1}}))
	appendScene3DSceneRecord(sceneMap, "objects", scene3DLineObject(attrs, base+"-y", "#22c55e", width,
		[]map[string]any{scene3DPoint(0, 0, 0), scene3DPoint(0, size, 0)}, [][2]int{{0, 1}}))
	appendScene3DSceneRecord(sceneMap, "objects", scene3DLineObject(attrs, base+"-z", "#3b82f6", width,
		[]map[string]any{scene3DPoint(0, 0, 0), scene3DPoint(0, 0, size)}, [][2]int{{0, 1}}))
}

func (dst *scene3DChildren) lowerScene3DGridHelper(attrs map[string]any) {
	size := scene3DNumber(attrs, 10, "size")
	divisions := int(scene3DNumber(attrs, 10, "divisions"))
	if divisions <= 0 {
		divisions = 10
	}
	half := size / 2
	step := size / float64(divisions)
	points := make([]map[string]any, 0, (divisions+1)*4)
	segments := make([][2]int, 0, (divisions+1)*2)
	for i := 0; i <= divisions; i++ {
		offset := -half + float64(i)*step
		base := len(points)
		points = append(points,
			scene3DPoint(-half, 0, offset),
			scene3DPoint(half, 0, offset),
			scene3DPoint(offset, 0, -half),
			scene3DPoint(offset, 0, half),
		)
		segments = append(segments, [2]int{base, base + 1}, [2]int{base + 2, base + 3})
	}
	width := scene3DNumber(attrs, 1, "lineWidth", "widthPx", "width")
	color := scene3DString(attrs, "#9ca3af", "color")
	record := scene3DLineObject(attrs, dst.helperID(attrs, "scene-grid-helper"), color, width, points, segments)
	if _, ok := record["opacity"]; !ok {
		record["opacity"] = 0.72
	}
	if _, ok := record["blendMode"]; !ok {
		record["blendMode"] = "alpha"
	}
	appendScene3DSceneRecord(dst.records, "objects", record)
}

func (dst *scene3DChildren) lowerScene3DBoxHelper(attrs map[string]any) {
	width := scene3DNumber(attrs, 1, "width")
	height := scene3DNumber(attrs, width, "height")
	depth := scene3DNumber(attrs, width, "depth")
	lineWidth := scene3DNumber(attrs, 0, "lineWidth", "widthPx")
	points, segments := scene3DBoxLineGeometry(width, height, depth)
	appendScene3DSceneRecord(dst.records, "objects", scene3DLineObject(attrs, dst.helperID(attrs, "scene-box-helper"),
		scene3DString(attrs, "#f59e0b", "color"), lineWidth, points, segments))
}

func (dst *scene3DChildren) lowerScene3DBoundingBoxHelper(attrs map[string]any) {
	min := scene3DVectorFromAttrs(attrs, "min", scene3DPointValue(attrs["min"]))
	max := scene3DVectorFromAttrs(attrs, "max", scene3DPointValue(attrs["max"]))
	width := math.Abs(max[0] - min[0])
	height := math.Abs(max[1] - min[1])
	depth := math.Abs(max[2] - min[2])
	points, segments := scene3DBoxLineGeometry(width, height, depth)
	record := scene3DLineObject(attrs, dst.helperID(attrs, "scene-bounds-helper"),
		scene3DString(attrs, "#f59e0b", "color"), scene3DNumber(attrs, 0, "lineWidth", "widthPx"), points, segments)
	record["x"] = (min[0] + max[0]) / 2
	record["y"] = (min[1] + max[1]) / 2
	record["z"] = (min[2] + max[2]) / 2
	appendScene3DSceneRecord(dst.records, "objects", record)
}

func (dst *scene3DChildren) lowerScene3DSkeletonHelper(attrs map[string]any) {
	points := scene3DPointListValue(firstNonEmptyValue(attrs["joints"], attrs["points"]))
	segments := scene3DSegmentListValue(firstNonEmptyValue(attrs["bones"], attrs["segments"]))
	if len(points) == 0 || len(segments) == 0 {
		return
	}
	appendScene3DSceneRecord(dst.records, "objects", scene3DLineObject(attrs, dst.helperID(attrs, "scene-skeleton-helper"),
		scene3DString(attrs, "#e879f9", "color"), scene3DNumber(attrs, 1.25, "lineWidth", "widthPx", "width"), points, segments))
}

func (dst *scene3DChildren) lowerTransformControls(attrs map[string]any) error {
	sceneMap := dst.records
	positioned := cloneStringAnyMap(attrs)
	if target := strings.TrimSpace(stringValue(attrs["target"])); target != "" {
		position, parent, ok := dst.anchorFrame(target)
		if !ok {
			return fmt.Errorf("scene3d: unresolved reference %q in TransformControls: target must name an anchored node that appears before the controls", target)
		}
		for axis, value := range map[string]float64{"x": position.X, "y": position.Y, "z": position.Z} {
			if _, authored := positioned[axis]; !authored {
				positioned[axis] = value
			}
		}
		if parent != "" {
			positioned["parentNode"] = parent
		}
	}
	base := dst.helperID(attrs, "scene-transform-controls")
	lowerScene3DAxesHelper(sceneMap, positioned, base)
	if strings.EqualFold(strings.TrimSpace(stringValue(attrs["mode"])), "rotate") {
		size := scene3DNumber(attrs, 1.25, "size")
		lineWidth := scene3DNumber(attrs, 2, "lineWidth", "widthPx", "width")
		points, segments := scene3DRingLineGeometry(size, 48)
		appendScene3DSceneRecord(sceneMap, "objects", scene3DLineObject(positioned, base+"-ring",
			"#facc15", lineWidth, points, segments))
	}
	return nil
}

func scene3DLineObject(attrs map[string]any, id, color string, width float64, points []map[string]any, segments [][2]int) map[string]any {
	record := scene3DTransformAttrs(attrs)
	record["id"] = id
	record["kind"] = "lines"
	record["materialKind"] = "line-basic"
	record["color"] = color
	record["points"] = points
	record["segments"] = segments
	if width > 0 {
		record["lineWidth"] = width
	}
	return record
}

func scene3DTransformAttrs(attrs map[string]any) map[string]any {
	out := map[string]any{}
	for _, key := range []string{
		"parentNode", "x", "y", "z",
		"rotationX", "rotationY", "rotationZ",
		"scaleX", "scaleY", "scaleZ",
		"spinX", "spinY", "spinZ",
		"pickable", "selected", "outlineColor", "outlineWidth",
	} {
		if value, ok := attrs[key]; ok {
			out[key] = value
		}
	}
	return out
}

func (dst *scene3DChildren) helperID(attrs map[string]any, fallback string) string {
	if id := strings.TrimSpace(stringValue(attrs["id"])); id != "" {
		return id
	}
	// Keep the original first ID. Use a separate namespace from the typed
	// lowerer's numeric suffixes for repeated composable helpers.
	if dst.helperCounts == nil {
		dst.helperCounts = make(map[string]int)
	}
	dst.helperCounts[fallback]++
	if n := dst.helperCounts[fallback]; n > 1 {
		return fallback + "-child-" + strconv.Itoa(n)
	}
	return fallback
}

func scene3DNumber(attrs map[string]any, fallback float64, names ...string) float64 {
	for _, name := range names {
		if value, ok := attrs[name]; ok {
			return numericValue(value)
		}
	}
	return fallback
}

func scene3DString(attrs map[string]any, fallback string, names ...string) string {
	for _, name := range names {
		if value, ok := attrs[name]; ok {
			if text := strings.TrimSpace(stringValue(value)); text != "" {
				return text
			}
		}
	}
	return fallback
}

func scene3DPoint(x, y, z float64) map[string]any {
	return map[string]any{"x": x, "y": y, "z": z}
}

func scene3DBoxLineGeometry(width, height, depth float64) ([]map[string]any, [][2]int) {
	if width <= 0 {
		width = 1
	}
	if height <= 0 {
		height = 1
	}
	if depth <= 0 {
		depth = 1
	}
	x := width / 2
	y := height / 2
	z := depth / 2
	return []map[string]any{
			scene3DPoint(-x, -y, -z), scene3DPoint(x, -y, -z), scene3DPoint(x, y, -z), scene3DPoint(-x, y, -z),
			scene3DPoint(-x, -y, z), scene3DPoint(x, -y, z), scene3DPoint(x, y, z), scene3DPoint(-x, y, z),
		}, [][2]int{
			{0, 1}, {1, 2}, {2, 3}, {3, 0},
			{4, 5}, {5, 6}, {6, 7}, {7, 4},
			{0, 4}, {1, 5}, {2, 6}, {3, 7},
		}
}

func scene3DRingLineGeometry(radius float64, count int) ([]map[string]any, [][2]int) {
	if radius <= 0 {
		radius = 1
	}
	if count < 8 {
		count = 32
	}
	points := make([]map[string]any, 0, count)
	segments := make([][2]int, 0, count)
	for i := 0; i < count; i++ {
		angle := (float64(i) / float64(count)) * math.Pi * 2
		points = append(points, scene3DPoint(math.Cos(angle)*radius, math.Sin(angle)*radius, 0))
		segments = append(segments, [2]int{i, (i + 1) % count})
	}
	return points, segments
}

func scene3DPointValue(value any) [3]float64 {
	switch current := value.(type) {
	case gosxscene.Vector3:
		return [3]float64{current.X, current.Y, current.Z}
	case map[string]any:
		return [3]float64{numericValue(firstNonEmptyValue(current["x"], current["X"])), numericValue(firstNonEmptyValue(current["y"], current["Y"])), numericValue(firstNonEmptyValue(current["z"], current["Z"]))}
	}
	mapped := mapStringAnyValue(value)
	if mapped != nil {
		return [3]float64{numericValue(firstNonEmptyValue(mapped["x"], mapped["X"])), numericValue(firstNonEmptyValue(mapped["y"], mapped["Y"])), numericValue(firstNonEmptyValue(mapped["z"], mapped["Z"]))}
	}
	rv := reflect.ValueOf(value)
	for rv.IsValid() && rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return [3]float64{}
		}
		rv = rv.Elem()
	}
	if rv.IsValid() && rv.Kind() == reflect.Struct {
		return [3]float64{
			numericValue(fieldValueByName(rv, "X")),
			numericValue(fieldValueByName(rv, "Y")),
			numericValue(fieldValueByName(rv, "Z")),
		}
	}
	return [3]float64{}
}

func scene3DVectorFromAttrs(attrs map[string]any, prefix string, fallback [3]float64) [3]float64 {
	out := fallback
	for index, key := range []string{"X", "Y", "Z"} {
		if value, ok := attrs[prefix+key]; ok {
			out[index] = numericValue(value)
		}
		if value, ok := attrs[prefix+strings.ToLower(key)]; ok {
			out[index] = numericValue(value)
		}
	}
	return out
}

func scene3DPointListValue(value any) []map[string]any {
	rv := reflect.ValueOf(value)
	for rv.IsValid() && rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return nil
		}
		rv = rv.Elem()
	}
	if !rv.IsValid() || (rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array) {
		return nil
	}
	if rv.Len() > 0 {
		first := scene3DIndirectReflectValue(rv.Index(0))
		if first.IsValid() && isNumericKind(first.Kind()) && rv.Len()%3 == 0 {
			out := make([]map[string]any, 0, rv.Len()/3)
			for i := 0; i+2 < rv.Len(); i += 3 {
				out = append(out, scene3DPoint(numericValue(rv.Index(i).Interface()), numericValue(rv.Index(i+1).Interface()), numericValue(rv.Index(i+2).Interface())))
			}
			return out
		}
	}
	out := make([]map[string]any, 0, rv.Len())
	for i := 0; i < rv.Len(); i++ {
		point := scene3DPointValue(rv.Index(i).Interface())
		out = append(out, scene3DPoint(point[0], point[1], point[2]))
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func scene3DSegmentListValue(value any) [][2]int {
	rv := reflect.ValueOf(value)
	for rv.IsValid() && rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return nil
		}
		rv = rv.Elem()
	}
	if !rv.IsValid() || (rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array) {
		return nil
	}
	out := make([][2]int, 0, rv.Len())
	for i := 0; i < rv.Len(); i++ {
		item := scene3DIndirectReflectValue(rv.Index(i))
		if !item.IsValid() || (item.Kind() != reflect.Slice && item.Kind() != reflect.Array) || item.Len() < 2 {
			continue
		}
		out = append(out, [2]int{int(numericValue(item.Index(0).Interface())), int(numericValue(item.Index(1).Interface()))})
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func isNumericKind(kind reflect.Kind) bool {
	switch kind {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64,
		reflect.Float32, reflect.Float64:
		return true
	default:
		return false
	}
}

func scene3DIndirectReflectValue(value reflect.Value) reflect.Value {
	for value.IsValid() && (value.Kind() == reflect.Pointer || value.Kind() == reflect.Interface) {
		if value.IsNil() {
			return reflect.Value{}
		}
		value = value.Elem()
	}
	return value
}

func fieldValueByName(value reflect.Value, name string) any {
	if !value.IsValid() || value.Kind() != reflect.Struct {
		return nil
	}
	field := value.FieldByName(name)
	if !field.IsValid() || !field.CanInterface() {
		return nil
	}
	return field.Interface()
}

func (dst *scene3DChildren) anchorFrame(id string) (gosxscene.Vector3, string, bool) {
	if dst.typed != nil {
		if pos, parent, ok := dst.typed.AnchorFrame(id); ok {
			return pos, parent, true
		}
	}
	for _, records := range []map[string]any{dst.base, dst.records} {
		for _, kind := range []string{"objects", "models", "groups"} {
			for _, record := range scene3DRecordList(records[kind]) {
				if strings.TrimSpace(stringValue(record["id"])) != id {
					continue
				}
				if kind == "models" && scene3DString(record, "", "src", "fullSrc", "previewSrc") == "" {
					continue
				}
				if kind == "groups" {
					return gosxscene.Vector3{}, id, true
				}
				pos := gosxscene.Vec3(numericValue(record["x"]), numericValue(record["y"]), numericValue(record["z"]))
				return pos, strings.TrimSpace(stringValue(record["parentNode"])), true
			}
		}
	}
	return gosxscene.Vector3{}, "", false
}

func scene3DLightKind(tag string) string {
	switch tag {
	case "DirectionalLight":
		return "directional"
	case "PointLight":
		return "point"
	case "AmbientLight":
		return "ambient"
	case "SpotLight":
		return "spot"
	case "HemisphereLight":
		return "hemisphere"
	case "RectAreaLight":
		return "rect-area"
	case "LightProbe":
		return "light-probe"
	default:
		return ""
	}
}

func appendScene3DSceneRecord(sceneMap map[string]any, key string, record map[string]any) {
	if sceneMap == nil || record == nil {
		return
	}
	current := scene3DRecordList(sceneMap[key])
	sceneMap[key] = append(current, cloneStringAnyMap(record))
}

// Only materialize collections involved in a merge. In particular, a raw
// record can contribute its ID without decoding its vertex buffers.
func scene3DMergeScene(value any) (map[string]any, error) {
	raw, ok := value.(json.RawMessage)
	if !ok {
		return scene3DMergeMapValue(value)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	if fields == nil {
		return nil, fmt.Errorf("expected a scene object")
	}
	out := make(map[string]any, len(fields))
	for key, field := range fields {
		out[canonicalEnginePropKey(key)] = field
	}
	// ApplyShaderLib merges new entries with the existing dictionary.
	if lib, ok := out["shaderLib"]; ok {
		dictionary, err := scene3DMergeMapValue(lib)
		if err != nil {
			return nil, fmt.Errorf("shaderLib: %w", err)
		}
		out["shaderLib"] = dictionary
	}
	return out, nil
}

// These collections share the scene node namespace. Other arrays (for
// example, animation channels) do not introduce addressable scene nodes.
var scene3DRecordKeys = []string{
	"groups", "objects", "models", "points", "instancedMeshes", "instancedGLBMeshes",
	"computeParticles", "waterSystems", "lights", "labels", "sprites", "ribbons", "html",
	"materials", "postEffects", "nodes",
}

func mergeScene3DSceneMap(dst map[string]any, additions *scene3DChildren) error {
	src, typed := additions.records, additions.typed
	seen := additions.helperIDs
	if seen == nil {
		seen = make(map[string]string)
	}
	for _, key := range scene3DRecordKeys {
		if typed != nil && src[key] == nil {
			continue // already validated, no new records to append
		}
		existing, err := scene3DMergeRecords(dst[key])
		if err != nil {
			return fmt.Errorf("%s: %w", key, err)
		}
		children, err := scene3DMergeRecords(src[key])
		if err != nil {
			return fmt.Errorf("%s: %w", key, err)
		}
		for index, list := range [][]any{existing, children} {
			// The compiler already checked the typed records. Its namespace
			// also covers names absent from the serialized collections.
			if index == 0 && typed != nil {
				continue
			}
			for i, record := range list {
				id, err := scene3DRecordID(record)
				if err != nil {
					return fmt.Errorf("%s[%d]: %w", key, i, err)
				}
				if id == "" {
					continue
				}
				if typed != nil && typed.Reserved(id) {
					return fmt.Errorf("duplicate node id %q in typed scene and %s[%d]", id, key, i)
				}
				if first, dup := seen[id]; dup {
					return fmt.Errorf("duplicate node id %q in merged scene records (%s and %s)", id, first, key)
				}
				seen[id] = key
			}
		}
		if len(children) > 0 {
			dst[key] = append(existing, children...)
		}
	}
	if env, ok := src["environment"].(map[string]any); ok {
		return mergeStringAnyMapValue(dst, "environment", env)
	}
	return nil
}

func scene3DMergeRecords(value any) ([]any, error) {
	switch records := value.(type) {
	case nil:
		return nil, nil
	case []any:
		return records, nil
	case []map[string]any:
		out := make([]any, len(records))
		for i, item := range records {
			out[i] = item
		}
		return out, nil
	case json.RawMessage:
		var raw []json.RawMessage
		if err := json.Unmarshal(records, &raw); err != nil {
			return nil, err
		}
		if raw == nil {
			return nil, fmt.Errorf("expected a record array")
		}
		out := make([]any, len(raw))
		for i, item := range raw {
			out[i] = item
		}
		return out, nil
	default:
		raw, err := json.Marshal(value)
		if err != nil {
			return nil, err
		}
		return scene3DMergeRecords(json.RawMessage(raw))
	}
}

func scene3DRecordID(record any) (string, error) {
	switch item := record.(type) {
	case json.RawMessage:
		var header *struct{ ID any }
		if err := json.Unmarshal(item, &header); err != nil {
			return "", err
		}
		if header == nil {
			return "", fmt.Errorf("expected a record object")
		}
		return strings.TrimSpace(stringValue(header.ID)), nil
	case map[string]any:
		if item == nil {
			return "", fmt.Errorf("expected a record object")
		}
		return strings.TrimSpace(stringValue(item["id"])), nil
	default:
		raw, err := json.Marshal(item)
		if err != nil {
			return "", err
		}
		return scene3DRecordID(json.RawMessage(raw))
	}
}

func scene3DRecordList(value any) []map[string]any {
	if value == nil {
		return nil
	}
	switch items := value.(type) {
	case json.RawMessage:
		var out []map[string]any
		if err := json.Unmarshal(items, &out); err != nil {
			return nil
		}
		return out
	case []map[string]any:
		return items
	case []any:
		out := make([]map[string]any, 0, len(items))
		for _, item := range items {
			if mapped, err := scene3DMergeMapValue(item); err == nil && item != nil {
				out = append(out, mapped)
			}
		}
		return out
	default:
		rv := reflect.ValueOf(value)
		for rv.Kind() == reflect.Pointer {
			if rv.IsNil() {
				return nil
			}
			rv = rv.Elem()
		}
		if rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array {
			return nil
		}
		raw, err := json.Marshal(value)
		if err != nil {
			return nil
		}
		var out []map[string]any
		if err := json.Unmarshal(raw, &out); err != nil {
			return nil
		}
		for i, record := range out {
			item, err := canonicalizeEnginePropsMap(record)
			if err != nil {
				return nil
			}
			out[i] = item
		}
		return out
	}
}

// Materialize typed JSON objects only when a child must merge into them.
// This preserves their JSON field names and custom marshalers without putting
// the full props tree back through JSON on every request.
func scene3DMergeMapValue(value any) (map[string]any, error) {
	if value == nil {
		return map[string]any{}, nil
	}
	if mapped := mapStringAnyValue(value); mapped != nil {
		return mapped, nil
	}
	raw, ok := value.(json.RawMessage)
	if !ok {
		var err error
		raw, err = json.Marshal(value)
		if err != nil {
			return nil, err
		}
	}
	var mapped map[string]any
	if err := json.Unmarshal(raw, &mapped); err != nil {
		return nil, err
	}
	if mapped == nil {
		return nil, fmt.Errorf("expected an object")
	}
	if len(mapped) == 0 {
		return mapped, nil
	}
	return canonicalizeEnginePropsMap(mapped)
}

func mergeStringAnyMapValue(target map[string]any, key string, values map[string]any) error {
	current, err := scene3DMergeMapValue(target[key])
	if err != nil {
		return fmt.Errorf("%s: %w", key, err)
	}
	for itemKey, itemValue := range values {
		current[itemKey] = itemValue
	}
	target[key] = current
	return nil
}

func cloneStringAnyMap(values map[string]any) map[string]any {
	out := make(map[string]any, len(values))
	for key, value := range values {
		out[key] = value
	}
	return out
}

func withDefaultKind(values map[string]any, kind string) map[string]any {
	out := cloneStringAnyMap(values)
	if _, ok := out["kind"]; !ok {
		out["kind"] = kind
	}
	return out
}

func spreadValue(value any, name string) (any, bool) {
	if props := spreadProps(value); len(props) > 0 {
		if item, ok := lookupTemplatePropValue(props, name); ok {
			return item, true
		}
	}
	return spreadValueFallback(value, name)
}

// spreadValueFallback is spreadValue's struct/map field lookup, without
// re-reading the spread props: the cached checked-spread path calls it
// on the already-evaluated source value so a cache hit never re-runs
// CheckedSpreadProps.
func spreadValueFallback(value any, name string) (any, bool) {
	for _, candidate := range []string{name, exportedPropAlias(name), unexportedPropAlias(name)} {
		if candidate == "" {
			continue
		}
		if item, ok := mapLookup(value, candidate); ok {
			return item, true
		}
		if item := selectValue(value, candidate); item != nil {
			return item, true
		}
	}
	return nil, false
}

// checkedSpreadPropsProvider is the checked counterpart of the
// GoSXSpreadProps hook in spreadPropsUnchecked below: it returns an
// error instead of a partial prop bag when the value does not validate
// or serialize.
type checkedSpreadPropsProvider interface {
	CheckedSpreadProps() (map[string]any, error)
}

var checkedSpreadPropsProviderType = reflect.TypeOf((*checkedSpreadPropsProvider)(nil)).Elem()

// spreadAttrCache memoizes one engine component render's checked spread
// evaluations, keyed by the spread attribute's identity in the node's
// attribute slice. See fileRenderEnv.spreadCache.
type spreadAttrCache struct {
	byAttr map[*ir.Attr]spreadCacheEntry
}

type spreadCacheEntry struct {
	value any
	props map[string]any
	err   error
}

// checkedSpreadForAttr evaluates one spread attribute through the
// checked path, once per cache (one engine component render). Without a
// cache it evaluates directly.
func (env fileRenderEnv) checkedSpreadForAttr(attr *ir.Attr) spreadCacheEntry {
	if env.spreadCache != nil {
		if entry, ok := env.spreadCache.byAttr[attr]; ok {
			return entry
		}
	}
	value := evalFileExpr(attr.Expr, env)
	props, err := env.checkedProps(value)
	entry := spreadCacheEntry{value: value, props: props, err: err}
	if env.spreadCache != nil {
		env.spreadCache.byAttr[attr] = entry
	}
	return entry
}

// checkedProviderOf resolves the checked provider a spread value offers,
// dereferencing pointers. A typed nil pointer that implements the
// checked interface is reported before any method dispatch: calling a
// value-receiver CheckedSpreadProps through it would panic. Other typed
// nil pointers keep the historical empty-spread behavior.
func checkedProviderOf(value any) (checkedSpreadPropsProvider, bool, error) {
	if value == nil {
		return nil, false, nil
	}
	rv := reflect.ValueOf(value)
	for rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			if rv.Type().Implements(checkedSpreadPropsProviderType) {
				return nil, true, fmt.Errorf("typed nil checked spread provider %T: cannot read props from a nil pointer", value)
			}
			return nil, false, nil
		}
		if provider, ok := rv.Interface().(checkedSpreadPropsProvider); ok {
			return provider, true, nil
		}
		rv = rv.Elem()
	}
	if provider, ok := value.(checkedSpreadPropsProvider); ok {
		return provider, true, nil
	}
	return nil, false, nil
}

// Embedding scene.Props promotes CheckedSpreadProps even when a wrapper
// overrides GoSXSpreadProps. Dual providers opt in explicitly so the
// promoted method cannot silently replace their existing spread.
func useCheckedSpread(provider checkedSpreadPropsProvider) bool {
	switch provider.(type) {
	case gosxscene.Props, *gosxscene.Props, interface{ GoSXUseCheckedSpread() }:
		return true
	}
	_, legacy := provider.(interface{ GoSXSpreadProps() map[string]any })
	return !legacy
}

// spreadPropsChecked evaluates the selected hook once.
func spreadPropsChecked(value any) (map[string]any, error) {
	provider, found, err := checkedProviderOf(value)
	if err != nil {
		return nil, err
	}
	if found && useCheckedSpread(provider) {
		props, err := provider.CheckedSpreadProps()
		if err != nil {
			return nil, err
		}
		return cloneSpreadProps(props), nil
	}
	if isNilSpreadValue(value) {
		return map[string]any{}, nil
	}
	return spreadPropsUnchecked(value), nil
}

func isNilSpreadValue(value any) bool {
	if value == nil {
		return true
	}
	rv := reflect.ValueOf(value)
	return rv.Kind() == reflect.Pointer && rv.IsNil()
}

func spreadProps(value any) map[string]any {
	props, err := spreadPropsChecked(value)
	if err != nil {
		return map[string]any{}
	}
	return props
}

// spreadPropsUnchecked is the historical spread reading: the
// GoSXSpreadProps hook, maps, and exported struct fields. Callers must
// route checked providers through spreadPropsChecked first (as
// spreadPropsChecked itself does); reading one here could lose content
// or fail to terminate on a cyclic scene graph.
func spreadPropsUnchecked(value any) map[string]any {
	out := map[string]any{}
	if value == nil {
		return out
	}
	if provider, ok := value.(interface{ GoSXSpreadProps() map[string]any }); ok {
		return cloneSpreadProps(provider.GoSXSpreadProps())
	}

	rv := reflect.ValueOf(value)
	for rv.IsValid() && rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return out
		}
		if provider, ok := rv.Interface().(interface{ GoSXSpreadProps() map[string]any }); ok {
			return cloneSpreadProps(provider.GoSXSpreadProps())
		}
		rv = rv.Elem()
	}
	if !rv.IsValid() {
		return out
	}

	switch rv.Kind() {
	case reflect.Map:
		if rv.Type().Key().Kind() != reflect.String {
			return out
		}
		iter := rv.MapRange()
		for iter.Next() {
			key := iter.Key()
			val := iter.Value()
			if key.IsValid() && key.CanInterface() && val.IsValid() && val.CanInterface() {
				out[fmt.Sprint(key.Interface())] = val.Interface()
			}
		}
	case reflect.Struct:
		for i := 0; i < rv.NumField(); i++ {
			field := rv.Type().Field(i)
			if field.PkgPath != "" {
				continue
			}
			valueField := rv.Field(i)
			if !valueField.IsValid() || !valueField.CanInterface() {
				continue
			}
			out[field.Name] = valueField.Interface()
		}
	}
	return out
}

func cloneSpreadProps(values map[string]any) map[string]any {
	if len(values) == 0 {
		return map[string]any{}
	}
	out := make(map[string]any, len(values))
	for key, value := range values {
		out[key] = value
	}
	return out
}

func validateScene3DProbeCapabilities(probe *sceneprobe.Probe, capabilities []engine.Capability) error {
	var nodes []gosxscene.IRNode
	add := func(p *sceneprobe.Probe) {
		if p == nil {
			return
		}
		appendNode := func(record sceneprobe.Record, kind, capability string) {
			nodes = append(nodes, gosxscene.IRNode{Kind: kind, ID: strings.TrimSpace(fmt.Sprint(record.ID)), Capabilities: []string{capability}, Compute: &gosxscene.IRComputeNode{}})
		}
		for _, record := range p.ComputeParticles {
			appendNode(record, "compute-particles", "compute")
		}
		for _, record := range p.WaterSystems {
			appendNode(record, "water-system", "webgpu")
		}
		for _, record := range p.Nodes {
			kind := strings.TrimSpace(record.Kind)
			if kind == "compute-particles" {
				appendNode(record, kind, "compute")
			}
		}
	}
	add(probe)
	add(probe.Scene)
	if len(nodes) == 0 {
		return nil
	}
	caps := make([]string, len(capabilities))
	for i, cap := range capabilities {
		caps[i] = string(cap)
	}
	if err := gosxscene.ValidateCapabilities(gosxscene.IR{Version: gosxscene.IRVersion, Nodes: nodes}, caps); err != nil {
		return fmt.Errorf("Scene3D capability validation failed: %w", err)
	}
	return nil
}
