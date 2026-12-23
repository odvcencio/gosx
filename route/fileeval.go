package route

import (
	"fmt"
	"go/ast"
	"go/token"
	"math/big"
	"net/http"
	"net/url"
	"reflect"
	"strconv"
	"strings"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/action"
	"m31labs.dev/gosx/auth"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/exprsem"
	"m31labs.dev/gosx/internal/exprvalue"
	"m31labs.dev/gosx/internal/pageexpr"
	"m31labs.dev/gosx/ir"
	islandprogram "m31labs.dev/gosx/island/program"
	"m31labs.dev/gosx/server"
	"m31labs.dev/gosx/session"
)

type fileRenderEnv struct {
	values map[string]any
	funcs  map[string]any
	// goNames names what the current program declares or imports in Go. Reading
	// one that the page does not provide is reported.
	goNames *fileGoNames
	// bindings is what the page's module added to values and funcs.
	bindings *FileTemplateBindings
	// fromRequest is set when values and funcs also hold what the framework puts
	// into every page. That does not provide a Go name of the file.
	fromRequest bool
	// shown is set while the current value is only displayed. An expression that
	// cannot run may leave such a value blank in production. Anywhere else nil
	// decides something, such as !nil in a condition, so the render fails.
	shown bool
	// body is the component being rendered, and depth counts the components
	// around it.
	body  *ir.Component
	depth int
	// fileExprs is the immutable, pre-bound evaluator table for the current
	// program. The root renderer installs it once, and scope copies retain it so
	// loop iterations never consult the process-wide expression cache.
	fileExprs *fileProgramExprTable
	// scope holds the copy-on-write chain of loop and component bindings that
	// shadow values. See fileRenderScope.
	scope *fileRenderScope
	// frame is where the current component's own bindings end and those of its
	// caller begin.
	frame           *fileRenderScope
	components      map[string]any
	renderEngine    func(engine.Config, gosx.Node) gosx.Node
	renderIsland    func(*islandprogram.Program, any) gosx.Node
	enableBootstrap func()
	// islandPreloadHints and islandPageHead compute the two framework-filled
	// named slots a strict component may declare — {slotPreloadHints} and
	// {slotPageHead} (gosx#249) — from the same page runtime renderIsland
	// already mutates as island children render. Nil unless the caller
	// wired an island-capable env (see newFileRenderEnv), in which case
	// writeLocalComponentWithChildren calls them only after the call
	// site's own children have fully rendered, so the values they return
	// reflect every island those children registered.
	//
	// Neither is a caller-suppliable named slot the way Slots (gosx.Slots
	// map[string]gosx.Node on ProgramRenderEnv) is: no author writes a
	// value for these anywhere, at any call site, in any .gsx expression.
	// The renderer computes them itself and binds them the same way it
	// binds children — the "framework-filled slot" that lets a pure
	// .gsx-to-.gsx layout composition place an end-of-body island manifest
	// without a strict expression ever computing a value that depends on a
	// sibling's render order (strict expressions still admit no function
	// calls; this is the renderer filling a reserved hole, not the .gsx
	// author computing one).
	islandPreloadHints func() gosx.Node
	islandPageHead     func() gosx.Node
	// strictSpreadSource is the raw, already-boundary-proved value that
	// localComponentProps used to build the CURRENT strict component
	// render frame's own "props" binding — set only when that frame came
	// from the single-spread call shape (nil for an explicit-attrs call).
	// writeLocalComponent resets it on every strict-component call, so it
	// is never stale across an unrelated nested component, and it survives
	// unchanged through any HTML/If/Each nodes in between, the same way
	// the "props" scope binding itself does.
	//
	// It exists only to make a BARE {...props} spread forward, from
	// inside a strict body, work at the map-backed file renderer boundary
	// (gosx#182/#184 M-1): "props" in scope is always the reduced
	// map[string]any localComponentProps builds for the current frame
	// (never a real Go struct, even when every field it needs was proved
	// from one), so re-spreading it verbatim into strictSpreadProps always
	// fails the struct-kind check there — the same struct-kind check that
	// correctly rejects an arbitrary map. Re-running that same proof
	// against strictSpreadSource instead is sound unconditionally, not
	// just for a statically-proven tier-1 chain: strictSpreadProps always
	// re-proves every field the callee needs against the concrete runtime
	// value, so a mismatched shape still fails closed, just against the
	// right value instead of an artificially reduced map. See
	// localComponentProps' single-spread branch.
	strictSpreadSource any

	// Validation belongs to this component's props, never a sibling.
	spreadFrame *componentSpreadFrame
	// spreadCache, when set, memoizes checked spread evaluation per
	// spread attribute for ONE engine component render (S3D-01 R8):
	// identity, config and capability lookups all read spreads through
	// attrValue, and each read used to re-run the provider's
	// CheckedSpreadProps (compile + marshal). engineComponentConfig
	// installs a fresh cache on its env copy, so loop iterations that
	// re-render the same node with different bindings never see a stale
	// entry.
	spreadCache *spreadAttrCache

	// propsFrame records which component category owns the "props" binding
	// currently in scope (gosx#240). strictSpreadSource alone no longer
	// answers that: a typed legacy frame now carries a raw source too, and
	// a nil source means "this frame came from named attributes" for both
	// categories. writeLocalComponent overwrites it on every local
	// component call, exactly as it overwrites strictSpreadSource, so it is
	// never stale.
	propsFrame propsFrameKind

	// renderer receives method diagnostics with the current source position.
	// Nil outside a render.
	renderer *fileProgramRenderer
}

// propsFrameKind names the component category that built the "props"
// binding in scope. It exists so the strict spread boundary can tell a
// typed legacy frame's flattened map (which its own declared schema makes
// provable) from an untyped one (which nothing makes provable), and from a
// strict frame's reduced map.
type propsFrameKind uint8

const (
	// propsFrameNone is a page or layout entry, an untyped legacy frame, or
	// any scope outside a local component call. Its props binding carries
	// no declared schema.
	propsFrameNone propsFrameKind = iota
	// propsFrameStrict is a strict component's own render frame.
	propsFrameStrict
	// propsFrameTypedLegacy is a typed legacy component's render frame:
	// a flattened map like every legacy frame, but backed by a props
	// struct declared in the same .gsx file.
	propsFrameTypedLegacy
)

// fileRenderScope is one copy-on-write binding in the render environment.
//
// WHY: fileRenderEnv.clone copied three maps on every call, and renderEach
// calls withValue up to three times per loop item. A profile attributed 25.7%
// of all allocated objects to clone alone — nine map allocations and about 51
// map inserts per list item. A parent-pointer chain costs one allocation per
// binding and copies nothing.
//
// Lookup walks the chain newest-first, so a later binding shadows an earlier
// one exactly as a map overwrite did. The chain depth tracks template nesting,
// not item count, because renderEach derives each item scope from the same
// parent env.
type fileRenderScope struct {
	parent *fileRenderScope
	name   string
	value  any
}

// fileScopeArena hands out fileRenderScope nodes from one backing slice.
//
// WHY: a loop binds up to three names per item, so a 100-item list cost up to
// 300 allocations. One arena sized for the whole loop costs one. A node stays
// valid after append grows the slice: the older backing array is still reachable
// through the parent chain, and a node never changes after it is pushed.
type fileScopeArena []fileRenderScope

func (a *fileScopeArena) push(parent *fileRenderScope, name string, value any) *fileRenderScope {
	*a = append(*a, fileRenderScope{parent: parent, name: name, value: value})
	return &(*a)[len(*a)-1]
}

// withProgramExprs returns an env bound to one program's immutable expression
// table. Call once at render setup; all derived loop/component scopes retain the
// same table without further global cache access.
func (env fileRenderEnv) withProgramExprs(prog *ir.Program) fileRenderEnv {
	env.fileExprs = fileProgramExprTableFor(prog)
	return env
}

// withScope returns an env whose shadowing chain ends at scope.
func (env fileRenderEnv) withScope(scope *fileRenderScope) fileRenderEnv {
	env.scope = scope
	return env
}

// lookupScope returns a shadowing binding from the copy-on-write chain.
func (env fileRenderEnv) lookupScope(name string) (any, bool) {
	return env.scope.lookup(name, nil)
}

// lookup searches the chain from s up to end, which it leaves out.
func (s *fileRenderScope) lookup(name string, end *fileRenderScope) (any, bool) {
	for ; s != nil && s != end; s = s.parent {
		if s.name == name {
			return s.value, true
		}
	}
	return nil, false
}

// lookupValue resolves a value binding: shadowing scope first, base map second.
func (env fileRenderEnv) lookupValue(name string) (any, bool) {
	if value, ok := env.lookupScope(name); ok {
		return value, true
	}
	if env.values != nil {
		value, ok := env.values[name]
		return value, ok
	}
	return nil, false
}

// flattenedValues materializes the base map plus the whole scope chain. Only
// callers that must own a real map use it — it costs one map copy.
func (env fileRenderEnv) flattenedValues() map[string]any {
	out := make(map[string]any, len(env.values)+4)
	for key, value := range env.values {
		out[key] = value
	}
	// Walk oldest-first so newer bindings overwrite older ones.
	var chain []*fileRenderScope
	for s := env.scope; s != nil; s = s.parent {
		chain = append(chain, s)
	}
	for i := len(chain) - 1; i >= 0; i-- {
		out[chain[i].name] = chain[i].value
	}
	return out
}

type fileRequestBindings struct {
	requestPath   string
	requestTarget string
	method        string
	requestID     string
	query         map[string]string
	sessionValues map[string]any
	flashes       map[string][]any
	flash         map[string]any
	actions       map[string]any
	currentAction map[string]any
	user          any
	csrf          any
}

// csrfBinding reads the current session token only when a template needs it.
// Anonymous csrf.token reads return empty and never create a cookie, including
// during static export. Existing sessions keep their per-session form token.
type csrfBinding struct {
	request *http.Request
}

// selectField answers the two names a `.gsx` template reads off csrf:
// csrf.token (empty for anonymous requests) and csrf.field (the form field name it
// posts under). Any other name misses, matching the old map's behavior.
func (c csrfBinding) selectField(name string) (any, bool) {
	switch name {
	case "token":
		return session.Token(c.request), true
	case "field":
		return defaultCSRFFieldName(), true
	default:
		return nil, false
	}
}

// withValue returns an env that binds name to value.
//
// Cost: one fileRenderScope allocation. It replaces three map copies plus the
// map inserts that fileRenderEnv.clone used to pay per call.
func (env fileRenderEnv) withValue(name string, value any) fileRenderEnv {
	env.scope = &fileRenderScope{parent: env.scope, name: name, value: value}
	return env
}

// withBindings merges module bindings into a fresh env. It runs once per
// request, not per node, so it may pay the full map copy.
func (env fileRenderEnv) withBindings(bindings FileTemplateBindings) fileRenderEnv {
	next := fileRenderEnv{
		values:             env.flattenedValues(),
		funcs:              make(map[string]any, len(env.funcs)+len(bindings.Funcs)),
		components:         make(map[string]any, len(env.components)+len(bindings.Components)),
		renderEngine:       env.renderEngine,
		renderIsland:       env.renderIsland,
		enableBootstrap:    env.enableBootstrap,
		islandPreloadHints: env.islandPreloadHints,
		islandPageHead:     env.islandPageHead,
		fromRequest:        env.fromRequest,
		bindings:           &bindings,
	}
	for key, value := range env.funcs {
		next.funcs[key] = value
	}
	for key, value := range env.components {
		next.components[key] = value
	}
	for key, value := range bindings.Values {
		next.values[key] = value
	}
	for key, value := range bindings.Funcs {
		next.funcs[key] = value
	}
	for key, value := range bindings.Components {
		next.components[key] = value
	}
	return next
}

func (env fileRenderEnv) component(name string) (any, bool) {
	if name = strings.TrimSpace(name); name == "" {
		return nil, false
	}
	if env.components != nil {
		if value, ok := env.components[name]; ok {
			return value, true
		}
	}
	if env.funcs != nil {
		if value, ok := env.funcs[name]; ok {
			return value, true
		}
	}
	// Scope and values together hold what the old single values map held, so
	// keep the same precedence: components, then funcs, then value bindings.
	if value, ok := env.lookupValue(name); ok {
		return value, true
	}
	if strings.Contains(name, ".") {
		// Looking a tag up is not reading it: an import alias is no error here.
		env.goNames, env.shown = nil, true
		if value := evalFileExpr(name, env); value != nil {
			return value, true
		}
	}
	return nil, false
}

func (env fileRenderEnv) engine(cfg engine.Config, fallback gosx.Node) gosx.Node {
	if env.renderEngine == nil {
		return fallback
	}
	return env.renderEngine(cfg, fallback)
}

func (env fileRenderEnv) island(prog *islandprogram.Program, props any) gosx.Node {
	if env.renderIsland == nil || prog == nil {
		return gosx.Text("")
	}
	return env.renderIsland(prog, props)
}

func newFileRenderEnv(ctx *RouteContext, page FilePage) fileRenderEnv {
	bindings := buildFileRequestBindings(ctx)

	env := fileRenderEnv{
		values: baseFileRenderValues(page, bindings),
		// Size funcs for the base set plus actionPath. components stays nil:
		// a nil map reads like an empty one, and only withBindings adds to it.
		funcs:       make(map[string]any, 5),
		fromRequest: true,
	}

	if ctx != nil {
		env.values["data"] = ctx.Data
		env.values["params"] = cloneStringMap(ctx.Params)
		env.renderEngine = ctx.Engine
		env.renderIsland = ctx.Runtime().Island
		env.enableBootstrap = ctx.Runtime().EnableBootstrap
		env.islandPreloadHints = func() gosx.Node { return ctx.Runtime().PreloadHintsWithNonce(ctx.Nonce()) }
		env.islandPageHead = func() gosx.Node { return ctx.Runtime().PageHeadWithNonce(ctx.Nonce()) }
		env.funcs["actionPath"] = func(name string) string {
			return ctx.ActionPath(name)
		}
	}
	registerBaseFileFuncs(&env, bindings)
	return env
}

// buildFileRequestBindings collects the request-derived template values.
//
// It allocates a map only when it has something to put in it. The old body
// created seven empty maps up front and then threw six of them away on the
// request path, which cost seven allocations on every render. A nil map reads
// like an empty one, so a template that looks up a missing key still sees the
// zero value.
func buildFileRequestBindings(ctx *RouteContext) fileRequestBindings {
	var bindings fileRequestBindings
	if ctx == nil || ctx.Request == nil {
		return bindings
	}

	bindings.requestPath = ctx.Request.URL.Path
	bindings.requestTarget = bindings.requestPath
	if ctx.Request.URL.RawQuery != "" {
		bindings.requestTarget += "?" + ctx.Request.URL.RawQuery
	}
	bindings.method = ctx.Request.Method
	bindings.requestID = serverRequestID(ctx.Request)
	bindings.query = flattenQueryValues(ctx.Request.URL.Query())
	bindings.sessionValues = session.Values(ctx.Request)
	bindings.flashes = session.FlashValues(ctx.Request)
	bindings.flash = firstFlashValues(bindings.flashes)
	bindings.actions = templateActionStates(action.States(ctx.Request))
	bindings.currentAction = preferredActionState(bindings.actions)
	if resolvedUser, ok := auth.Current(ctx.Request); ok {
		bindings.user = templateUser(resolvedUser)
	}
	// Bind csrf whenever Middleware ran. Anonymous reads stay empty; existing
	// sessions expose their token and are kept out of shared caches.
	if session.Current(ctx.Request) != nil {
		bindings.csrf = csrfBinding{request: ctx.Request}
	}
	return bindings
}

func baseFileRenderValues(page FilePage, bindings fileRequestBindings) map[string]any {
	return map[string]any{
		"data":    nil,
		"params":  map[string]string{},
		"query":   bindings.query,
		"session": bindings.sessionValues,
		"flash":   bindings.flash,
		"flashes": bindings.flashes,
		"actions": bindings.actions,
		"action":  bindings.currentAction,
		"csrf":    bindings.csrf,
		"user":    bindings.user,
		"page": map[string]any{
			"pattern": page.Pattern,
			"route":   page.RoutePath,
			"source":  page.Source,
			"path":    bindings.requestPath,
			"target":  bindings.requestTarget,
		},
		"request": map[string]any{
			"id":     bindings.requestID,
			"method": bindings.method,
			"path":   bindings.requestPath,
			"target": bindings.requestTarget,
		},
	}
}

// pageFuncs are the functions that every page has, as they work on a page at
// "/". They serve calls that RenderProgramComponent's caller does not bind.
var pageFuncs = map[string]any{
	"actionPath": new(RouteContext).ActionPath,
	"asset":      server.AssetURL,
	"flashValue": func(string) any { return nil },
	"len":        fileEvalLen,
	"stylesheet": func(href string) gosx.Node { return server.Stylesheet(href) },
}

func registerBaseFileFuncs(env *fileRenderEnv, bindings fileRequestBindings) {
	env.funcs["len"] = fileEvalLen
	env.funcs["asset"] = server.AssetURL
	env.funcs["stylesheet"] = func(href string) gosx.Node {
		return server.Stylesheet(href)
	}
	env.funcs["flashValue"] = func(name string) any {
		return bindings.flash[name]
	}
}

func evalFileExpr(expr string, env fileRenderEnv) any {
	// A program-bound environment is the hot path, especially for expressions
	// inside Each. Its exact-source table avoids both TrimSpace and the global
	// cache lock. Environments without a table retain the original fallback.
	if env.fileExprs != nil {
		if lowered, ok := env.fileExprs.bySource[expr]; ok {
			if lowered == nil {
				return nil
			}
			return lowered(env)
		}
	}
	lowered := compiledFileExpr(expr)
	if lowered == nil {
		return nil
	}
	return lowered(env)
}

func evalBasicLit(node *ast.BasicLit) any {
	switch node.Kind {
	case token.STRING, token.CHAR:
		value, err := strconvUnquote(node.Value)
		if err != nil {
			return nil
		}
		return value
	case token.INT:
		return parseInt(node.Value)
	case token.FLOAT:
		return parseFloat(node.Value)
	default:
		return nil
	}
}

func evalIdent(name string, env fileRenderEnv) any {
	switch name {
	case "true":
		return true
	case "false":
		return false
	case "nil":
		return nil
	}
	value, ok := env.scope.lookup(name, env.frame)
	if !ok {
		if env.goNames.declares(name) && !env.binds(name) {
			env.reportExpr(goNameMessage(name))
			return nil
		}
		if value, ok = env.frame.lookup(name, nil); !ok {
			value, ok = env.values[name]
		}
	}
	if ok {
		switch binding := value.(type) {
		case *componentSpreadError:
			binding.renderer.renderError(binding.cause)
			return nil
		case *scenePropsBinding:
			return binding.props
		case unboundParam:
			env.reportExpr(binding.message(name))
			return nil
		}
		return value
	}
	if fn, ok := env.funcs[name]; ok {
		return fn
	}
	if env.goNames.kind(name) == pageexpr.Import {
		env.reportExpr(goNameMessage(name))
	} else if name == "props" {
		env.reportExpr("nothing passes props to this component; a page reads what Load returned from data")
	}
	return nil
}

func goNameMessage(name string) string {
	return fmt.Sprintf("the page renderer cannot call or read %q, which this file declares or imports in Go; bind it through route.FileModuleOptions.Bindings, or compute the value in Load", name)
}

// fileGoNames holds the Go names of one program. See package pageexpr.
type fileGoNames struct {
	kinds map[string]pageexpr.NameKind
	dot   bool // the file has a dot import
}

func newFileGoNames(prog *ir.Program) *fileGoNames {
	kinds := pageexpr.GoNames(prog)
	if len(kinds) == 0 {
		return nil
	}
	return &fileGoNames{kinds: kinds, dot: kinds["."] != 0}
}

func (g *fileGoNames) kind(name string) pageexpr.NameKind {
	if g == nil {
		return 0
	}
	return g.kinds[name]
}

// declares reports whether name by itself means something of the file's Go code.
// The name of an imported package never does.
func (g *fileGoNames) declares(name string) bool {
	return g != nil && (g.kinds[name] == pageexpr.Declared || g.dot && token.IsExported(name))
}

// binds reports whether the page's module gives name a value.
func (env fileRenderEnv) binds(name string) bool {
	values, funcs := env.values, env.funcs
	if env.fromRequest {
		if env.bindings == nil {
			return false
		}
		values, funcs = env.bindings.Values, env.bindings.Funcs
	}
	if _, ok := values[name]; ok {
		return true
	}
	_, ok := funcs[name]
	return ok
}

// readsPackage reports whether root.member means a Go package that the file
// imports. The request's own values and a caller's loops may have the package's
// name, but they are not what the file means by it.
func (env fileRenderEnv) readsPackage(root, member string) bool {
	kind := env.goNames.kind(root)
	if kind == 0 || !token.IsExported(member) || env.binds(root) {
		return false
	}
	if _, known := env.values[root]; known && kind == pageexpr.GuessedImport {
		return false // import "x/site-data" does not hide the page's data
	}
	_, own := env.scope.lookup(root, env.frame)
	return !own
}

// unboundParam is the value of a Go parameter that nothing sets.
type unboundParam uint8

const (
	paramOfPage  unboundParam = iota
	paramOfCall               // a parameter that a call may set with an attribute
	paramAsProps              // the first parameter, when it may stand for props
)

func (p unboundParam) message(name string) string {
	switch p {
	case paramOfCall:
		return fmt.Sprintf("%s is a Go parameter that this call does not set; pass it as an attribute called %s", name, name)
	case paramAsProps:
		return fmt.Sprintf("%s is a Go parameter that this call does not set; read the attributes from props, as in props.Title for Title={...}", name)
	}
	return fmt.Sprintf("%s is a Go parameter, which nothing passes to a page; read what Load returned from data, or bind %s through route.FileModuleOptions.Bindings", name, name)
}

// enterPage begins the body of the page or layout comp, which r renders.
// Reading one of its Go parameters is reported unless the request or a binding
// has a value of that name.
func (env fileRenderEnv) enterPage(r *fileProgramRenderer, comp *ir.Component) fileRenderEnv {
	env.renderer, env.goNames, env.body, env.frame = r, r.goNames, comp, env.scope
	for _, name := range comp.UnboundParams {
		if !env.isBound(name) {
			env = env.withValue(name, paramOfPage)
		}
	}
	return env
}

// enter begins the body of comp, which r renders for one call. Binding holds
// the call's attributes, or the reason why they cannot be read.
//
// A Go parameter takes the attribute of its name. Without one it means what the
// name means to the caller, and without that either, reading it is reported.
func (env fileRenderEnv) enter(r *fileProgramRenderer, comp *ir.Component, props map[string]any, binding any) fileRenderEnv {
	env.goNames, env.body, env.frame = r.goNames, comp, env.scope
	env.depth++
	for _, name := range comp.UnboundParams {
		value, set := lookupTemplatePropValue(props, name)
		if !set {
			if _, set = binding.(*componentSpreadError); set {
				value = binding
			} else if _, inherited := env.lookupValue(name); inherited || env.binds(name) {
				continue
			} else if name == comp.PropsName && !plainParamType(comp.PropsType) {
				value = paramAsProps
			} else {
				value = paramOfCall
			}
		}
		env = env.withValue(name, value)
	}
	return env.withValue("props", binding)
}

// maxComponentDepth bounds how deep components nest. Without it a component that
// renders itself fills the stack, and that ends the server's process.
const maxComponentDepth = 1000

func (env fileRenderEnv) depthError(comp *ir.Component) error {
	if env.depth < maxComponentDepth {
		return nil
	}
	return fmt.Errorf("render component %s: components are nested %d deep; one of them renders itself without an end", comp.Name, env.depth)
}

// wrapsBuiltin reports whether comp's name means the built-in tag here. Inside
// func Link, <Link> is the built-in that the function wraps. A strict component
// of such a name calls itself.
func (env fileRenderEnv) wrapsBuiltin(comp *ir.Component) bool {
	return env.body == comp && comp.Syntax != ir.ComponentSyntaxStrict && pageexpr.Builtin(comp.Name)
}

// plainParamType reports whether typ cannot hold a component's attributes.
func plainParamType(typ string) bool {
	typ = strings.TrimLeft(strings.TrimSpace(typ), "*")
	_, scalar := strictScalarZeroValue(typ)
	return scalar || strings.HasPrefix(typ, "[") || strings.HasPrefix(typ, ".") || strings.HasPrefix(typ, "map[") ||
		strings.HasPrefix(typ, "func(") || typ == "Node" || strings.HasSuffix(typ, ".Node") || typ == "error"
}

func selectValue(target any, name string) any {
	value, _ := lookupMember(target, name)
	return value
}

// lookupMember returns the map entry, Go method or struct field that name
// selects on target.
func lookupMember(target any, name string) (any, bool) {
	if target == nil {
		return nil, false
	}
	if cb, ok := target.(csrfBinding); ok {
		return cb.selectField(name)
	}
	if value, ok := selectMappedValue(target, name); ok {
		return value, true
	}
	if value, ok := selectMethodValue(target, name); ok {
		return value, true
	}
	return selectStructValue(target, name)
}

func indexValue(target any, index any) any {
	if target == nil {
		return nil
	}

	rv, ok := indirectValueOf(target)
	if !ok {
		return nil
	}

	switch rv.Kind() {
	case reflect.Map:
		return indexMapValue(rv, index)
	case reflect.Array, reflect.Slice, reflect.String:
		if index == nil {
			return nil
		}
		return indexSequentialValue(rv, index)
	default:
		return nil
	}
}

func selectMappedValue(target any, name string) (any, bool) {
	return mapLookup(target, name)
}

func selectMethodValue(target any, name string) (any, bool) {
	method, ok := methodValue(target, name)
	if !ok {
		return nil, false
	}
	return method.Interface(), true
}

func selectStructValue(target any, name string) (any, bool) {
	rv, ok := indirectValueOf(target)
	if !ok || rv.Kind() != reflect.Struct {
		return nil, false
	}
	field := rv.FieldByName(name)
	if !field.IsValid() || !field.CanInterface() {
		return nil, false
	}
	return field.Interface(), true
}

func indexMapValue(rv reflect.Value, index any) any {
	key, ok := mapIndexKey(index, rv.Type().Key())
	if !ok {
		return nil
	}
	value := rv.MapIndex(key)
	if !value.IsValid() {
		return reflect.Zero(rv.Type().Elem()).Interface()
	}
	if !value.CanInterface() {
		return nil
	}
	return value.Interface()
}

func mapIndexKey(index any, target reflect.Type) (reflect.Value, bool) {
	if index == nil {
		switch target.Kind() {
		case reflect.Interface, reflect.Pointer, reflect.Chan, reflect.UnsafePointer:
			return reflect.Zero(target), true
		default:
			return reflect.Value{}, false
		}
	}
	// Try direct assignment/conversion before the general props coercion, which
	// allocates fresh pointers and would change the identity of pointer keys.
	raw := reflect.ValueOf(index)
	// Slice-to-array conversions also depend on the slice's runtime length.
	if raw.Type().ConvertibleTo(target) && !raw.CanConvert(target) {
		return reflect.Value{}, false
	}
	key, ok := reflectDirectValue(raw, target)
	if !ok {
		key, ok = reflectValue(index, target)
	}
	if !ok || !key.IsValid() || !key.Type().AssignableTo(target) || !key.Comparable() {
		return reflect.Value{}, false
	}
	return key, true
}

func indexSequentialValue(rv reflect.Value, index any) any {
	i, ok := exprsem.Index(exprvalue.Scalar(index), rv.Len())
	if !ok {
		if rv.Kind() == reflect.String {
			return uint8(0)
		}
		return reflect.Zero(rv.Type().Elem()).Interface()
	}
	value := rv.Index(i)
	if !value.IsValid() || !value.CanInterface() {
		return nil
	}
	return value.Interface()
}

func callValue(fn any, args []any) any {
	value, _ := tryCallValue(fn, args)
	return value
}

func tryCallValue(fn any, args []any) (any, bool) {
	rv, ok := callableValue(fn)
	if !ok {
		return nil, false
	}
	callArgs, ok := buildCallArgs(rv.Type(), args)
	if !ok {
		return nil, false
	}
	return callWithArgs(rv, callArgs)
}

func callableValue(fn any) (reflect.Value, bool) {
	if fn == nil {
		return reflect.Value{}, false
	}
	rv := reflect.ValueOf(fn)
	if !rv.IsValid() || rv.Kind() != reflect.Func {
		return reflect.Value{}, false
	}
	return rv, true
}

func callWithArgs(fn reflect.Value, callArgs []reflect.Value) (any, bool) {
	return unwrapCallResults(fn.Call(callArgs))
}

// callError is the error that a call returned beside its values.
func callError(results []reflect.Value) error {
	if len(results) < 2 {
		return nil
	}
	err, _ := results[len(results)-1].Interface().(error)
	return err
}

func buildCallArgs(typ reflect.Type, args []any) ([]reflect.Value, bool) {
	if typ.IsVariadic() {
		return buildVariadicCallArgs(typ, args)
	}
	return buildFixedCallArgs(typ, args)
}

func buildFixedCallArgs(typ reflect.Type, args []any) ([]reflect.Value, bool) {
	if len(args) != typ.NumIn() {
		return nil, false
	}
	callArgs := make([]reflect.Value, 0, len(args))
	for i, arg := range args {
		value, ok := reflectValue(arg, typ.In(i))
		if !ok {
			return nil, false
		}
		callArgs = append(callArgs, value)
	}
	return callArgs, true
}

func buildVariadicCallArgs(typ reflect.Type, args []any) ([]reflect.Value, bool) {
	requiredArgs := typ.NumIn() - 1
	if len(args) < requiredArgs {
		return nil, false
	}
	callArgs, ok := buildFixedCallArgsPrefix(typ, args[:requiredArgs], requiredArgs)
	if !ok {
		return nil, false
	}
	variadicType := typ.In(typ.NumIn() - 1).Elem()
	for _, arg := range args[requiredArgs:] {
		value, ok := reflectValue(arg, variadicType)
		if !ok {
			return nil, false
		}
		callArgs = append(callArgs, value)
	}
	return callArgs, true
}

func buildFixedCallArgsPrefix(typ reflect.Type, args []any, count int) ([]reflect.Value, bool) {
	callArgs := make([]reflect.Value, 0, len(args))
	for i := 0; i < count; i++ {
		value, ok := reflectValue(args[i], typ.In(i))
		if !ok {
			return nil, false
		}
		callArgs = append(callArgs, value)
	}
	return callArgs, true
}

func unwrapCallResults(results []reflect.Value) (any, bool) {
	switch len(results) {
	case 0:
		return nil, true
	case 1:
		if results[0].CanInterface() {
			return results[0].Interface(), true
		}
		return nil, true
	case 2:
		if err, ok := results[1].Interface().(error); ok && err != nil {
			return nil, false
		}
		// An empty struct with false is no value, as from a lookup that found
		// nothing. On its own it would count as true.
		if results[1].Kind() == reflect.Bool && !results[1].Bool() && results[0].Kind() == reflect.Struct && results[0].IsZero() {
			return nil, true
		}
		if results[0].CanInterface() {
			return results[0].Interface(), true
		}
		return nil, true
	default:
		values := make(fileCallResults, 0, len(results))
		for _, result := range results {
			if result.CanInterface() {
				values = append(values, result.Interface())
			}
		}
		return values, true
	}
}

func methodValue(target any, name string) (reflect.Value, bool) {
	rv := reflect.ValueOf(target)
	if !rv.IsValid() {
		return reflect.Value{}, false
	}
	method := rv.MethodByName(name)
	if method.IsValid() {
		return method, true
	}
	if rv.Kind() != reflect.Pointer && rv.CanAddr() {
		method = rv.Addr().MethodByName(name)
		if method.IsValid() {
			return method, true
		}
	}
	return reflect.Value{}, false
}

func mapLookup(target any, key string) (any, bool) {
	if value, ok := fastStringMapLookup(target, key); ok {
		return value, true
	}
	return reflectedStringMapLookup(target, key)
}

func fastStringMapLookup(target any, key string) (any, bool) {
	switch m := target.(type) {
	case map[string]any:
		value, ok := m[key]
		return value, ok
	case map[string]string:
		value, ok := m[key]
		return value, ok
	case map[string]int:
		value, ok := m[key]
		return value, ok
	case map[string]bool:
		value, ok := m[key]
		return value, ok
	default:
		return nil, false
	}
}

func reflectedStringMapLookup(target any, key string) (any, bool) {
	rv, ok := indirectValueOf(target)
	if !ok || rv.Kind() != reflect.Map || rv.Type().Key().Kind() != reflect.String {
		return nil, false
	}
	keyValue := reflect.ValueOf(key).Convert(rv.Type().Key())
	value := rv.MapIndex(keyValue)
	if !value.IsValid() || !value.CanInterface() {
		return nil, false
	}
	return value.Interface(), true
}

func reflectValue(value any, target reflect.Type) (reflect.Value, bool) {
	if out, ok := reflectNilValue(value, target); ok {
		return out, true
	}
	return reflectNonNilValue(value, target)
}

func reflectNilValue(value any, target reflect.Type) (reflect.Value, bool) {
	if target == nil {
		return reflect.Value{}, false
	}
	if value == nil {
		return reflect.Zero(target), true
	}
	return reflect.Value{}, false
}

func reflectNonNilValue(value any, target reflect.Type) (reflect.Value, bool) {
	rv := reflect.ValueOf(value)
	if rv.IsValid() && rv.Type().AssignableTo(target) {
		return rv, true
	}
	if out, ok := reflectPointerTargetValue(value, target); ok {
		return out, true
	}
	return reflectDynamicValue(value, rv, target)
}

func reflectDynamicValue(value any, rv reflect.Value, target reflect.Type) (reflect.Value, bool) {
	if out, ok := reflectDirectValue(rv, target); ok {
		return out, true
	}
	if out, ok := reflectPrimitiveValue(value, target); ok {
		return out, true
	}
	return reflectStructuredValue(value, target)
}

func reflectPointerTargetValue(value any, target reflect.Type) (reflect.Value, bool) {
	if target.Kind() != reflect.Pointer {
		return reflect.Value{}, false
	}
	inner, ok := reflectValue(value, target.Elem())
	if !ok {
		return reflect.Value{}, false
	}
	out := reflect.New(target.Elem())
	out.Elem().Set(inner)
	return out, true
}

func reflectDirectValue(rv reflect.Value, target reflect.Type) (reflect.Value, bool) {
	if !rv.IsValid() {
		return reflect.Value{}, false
	}
	if rv.Type().AssignableTo(target) {
		return rv, true
	}
	if rv.Type().ConvertibleTo(target) {
		return rv.Convert(target), true
	}
	return reflect.Value{}, false
}

func reflectStructuredValue(value any, target reflect.Type) (reflect.Value, bool) {
	if target.Kind() == reflect.Struct {
		return reflectStructValue(value, target)
	}
	return reflect.Value{}, false
}

func reflectPrimitiveValue(value any, target reflect.Type) (reflect.Value, bool) {
	if undecided(value, target) {
		return reflect.Value{}, false
	}
	switch target.Kind() {
	case reflect.String:
		return reflect.ValueOf(stringifyValue(value)).Convert(target), true
	case reflect.Bool:
		return reflect.ValueOf(truthy(value)).Convert(target), true
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return reflectSignedValue(value, target), true
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return reflectUnsignedValue(value, target), true
	case reflect.Float32, reflect.Float64:
		return reflectFloatValue(value, target), true
	}
	return reflect.Value{}, false
}

func reflectSignedValue(value any, target reflect.Type) reflect.Value {
	out := reflect.New(target).Elem()
	out.SetInt(int64(numericValue(value)))
	return out
}

func reflectUnsignedValue(value any, target reflect.Type) reflect.Value {
	out := reflect.New(target).Elem()
	out.SetUint(uint64(numericValue(value)))
	return out
}

func reflectFloatValue(value any, target reflect.Type) reflect.Value {
	out := reflect.New(target).Elem()
	out.SetFloat(numericValue(value))
	return out
}

func indirectValueOf(value any) (reflect.Value, bool) {
	return indirectReflectValue(reflect.ValueOf(value))
}

func indirectReflectValue(rv reflect.Value) (reflect.Value, bool) {
	for rv.IsValid() && rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return reflect.Value{}, false
		}
		rv = rv.Elem()
	}
	if !rv.IsValid() {
		return reflect.Value{}, false
	}
	return rv, true
}

func reflectStructValue(value any, target reflect.Type) (reflect.Value, bool) {
	props := spreadProps(value)
	if len(props) == 0 {
		return reflect.Value{}, false
	}

	out := reflect.New(target).Elem()
	assigned := false
	for i := 0; i < target.NumField(); i++ {
		field := target.Field(i)
		if !field.IsExported() {
			continue
		}
		fieldValue, ok := lookupTemplatePropValue(props, field.Name)
		if !ok {
			continue
		}
		converted, ok := reflectValue(fieldValue, field.Type)
		if !ok {
			if undecided(fieldValue, field.Type) {
				return reflect.Value{}, false
			}
			continue
		}
		out.Field(i).Set(converted)
		assigned = true
	}
	return out, assigned
}

func lookupTemplatePropValue(props map[string]any, name string) (any, bool) {
	if props == nil {
		return nil, false
	}
	for _, candidate := range []string{name, exportedPropAlias(name), unexportedPropAlias(name), strings.ToLower(name)} {
		if candidate == "" {
			continue
		}
		if value, ok := props[candidate]; ok {
			return value, true
		}
	}
	return nil, false
}

// answer returns value where it decides something. A function read without its
// call would always be true. So would an error that a call returned, although it
// says that a check failed, and a list of three results.
func (env fileRenderEnv) answer(value any, called bool) any {
	switch value.(type) {
	case nil, bool, string, int, float64, map[string]any, []any:
		return value
	case error:
		if called {
			env.reportExpr("a call that returns an error is neither true nor false; compare it with nil")
			return nil
		}
	case fileCallResults:
		env.reportExpr("a call with three or more results is neither true nor false; return one value, and an error if it can fail")
		return nil
	}
	if isFunc(value) {
		env.reportExpr("a function is neither true nor false; call it, as in x.Ready()")
		return nil
	}
	return value
}

// isFunc reports whether value is a function without a text of its own.
func isFunc(value any) bool {
	if value == nil || reflect.TypeOf(value).Kind() != reflect.Func {
		return false
	}
	_, text := value.(fmt.Stringer)
	return !text
}

// undecided reports whether value cannot fill target, although it would count as
// true there: a method read without its call, or several results for one bool.
func undecided(value any, target reflect.Type) bool {
	_, results := value.(fileCallResults)
	return isFunc(value) || results && target.Kind() == reflect.Bool
}

// fileCallResults holds the values of a call with three or more results.
type fileCallResults []any

func truthy(value any) bool {
	if node, ok := value.(gosx.Node); ok {
		return !node.IsZero()
	}
	return exprsem.Truth(exprvalue.Scalar(value))
}
func numericValue(value any) float64 { return exprsem.Number(exprvalue.Scalar(value)) }

func stringifyValue(value any) string {
	if isNilFileValue(value) {
		return ""
	}
	switch v := value.(type) {
	case string:
		return v
	case fmt.Stringer:
		return v.String()
	case gosx.Node:
		return gosx.RenderHTML(v)
	default:
		return exprvalue.Format(v)
	}
}

func isNilFileValue(value any) bool {
	if value == nil {
		return true
	}
	rv := reflect.ValueOf(value)
	switch rv.Kind() {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice, reflect.UnsafePointer:
		return rv.IsNil()
	default:
		return false
	}
}

func isStringLike(value any) bool {
	if value == nil {
		return false
	}
	switch value.(type) {
	case string, fmt.Stringer:
		return true
	}
	rv, ok := indirectValueOf(value)
	return ok && rv.Kind() == reflect.String
}

func equalValues(left, right any) bool          { return exprvalue.Equal(left, right) }
func equalityNumber(value any) (*big.Rat, bool) { return exprsem.ExactNumber(exprvalue.Scalar(value)) }
func compareValues(left, right any) int {
	return exprsem.Compare(exprvalue.Scalar(left), exprvalue.Scalar(right))
}

// flattenQueryValues returns nil for an empty query. A nil map reads like an
// empty one, and skipping the allocation saves one object per render.
func flattenQueryValues(values url.Values) map[string]string {
	if len(values) == 0 {
		return nil
	}
	flat := make(map[string]string, len(values))
	for key, entries := range values {
		if len(entries) > 0 {
			flat[key] = entries[0]
		}
	}
	return flat
}

func cloneStringMap(src map[string]string) map[string]string {
	if len(src) == 0 {
		return nil
	}
	dst := make(map[string]string, len(src))
	for key, value := range src {
		dst[key] = value
	}
	return dst
}

func fileEvalLen(value any) int {
	rv, ok := indirectValueOf(value)
	if !ok {
		return 0
	}
	switch rv.Kind() {
	case reflect.Array, reflect.Chan, reflect.Map, reflect.Slice, reflect.String:
		return rv.Len()
	default:
		return 0
	}
}

func serverRequestID(r *http.Request) string {
	if r == nil {
		return ""
	}
	return r.Header.Get("X-Request-ID")
}

func firstFlashValues(values map[string][]any) map[string]any {
	if len(values) == 0 {
		return nil
	}
	out := make(map[string]any, len(values))
	for key, entries := range values {
		if len(entries) > 0 {
			out[key] = entries[0]
		}
	}
	return out
}

func preferredActionState(states map[string]any) map[string]any {
	if len(states) == 1 {
		for _, state := range states {
			if value, ok := state.(map[string]any); ok {
				return value
			}
		}
	}
	return nil
}

func defaultCSRFFieldName() string {
	return "csrf_token"
}

func templateActionStates(states map[string]action.View) map[string]any {
	if len(states) == 0 {
		return nil
	}
	out := make(map[string]any, len(states))
	for name, view := range states {
		out[name] = templateActionState(view)
	}
	return out
}

func templateActionState(view action.View) map[string]any {
	return map[string]any{
		"name":        view.Name,
		"status":      view.Status,
		"ok":          view.Result.OK,
		"message":     view.Result.Message,
		"redirect":    view.Result.Redirect,
		"values":      cloneStringMap(view.Result.Values),
		"fieldErrors": cloneStringMap(view.Result.FieldErrors),
	}
}

func templateUser(user auth.User) map[string]any {
	return map[string]any{
		"id":    user.ID,
		"email": user.Email,
		"name":  user.Name,
		"roles": append([]string(nil), user.Roles...),
		"meta":  cloneAnyMap(user.Meta),
	}
}

func cloneAnyMap(src map[string]any) map[string]any {
	if len(src) == 0 {
		return map[string]any{}
	}
	dst := make(map[string]any, len(src))
	for key, value := range src {
		dst[key] = value
	}
	return dst
}

func strconvUnquote(value string) (string, error) {
	return strconv.Unquote(value)
}

func parseInt(value string) int64 {
	n, _ := strconv.ParseInt(value, 0, 64)
	return n
}

func parseFloat(value string) float64 {
	n, _ := strconv.ParseFloat(value, 64)
	return n
}

func parseFloatOK(value string) (float64, bool) {
	n, err := strconv.ParseFloat(value, 64)
	return n, err == nil
}
