// Package route provides declarative server routing with layouts for GoSX apps.
//
// Routes map URL patterns to component handlers. Layouts wrap pages with
// shared UI. Nested layouts compose from outermost to innermost.
package route

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"path"
	"runtime"
	"strings"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/action"
	"m31labs.dev/gosx/internal/basepath"
	"m31labs.dev/gosx/server"
)

// Route defines a URL pattern → component mapping.
type Route struct {
	// Pattern is the URL path pattern (e.g., "/", "/dashboard", "/users/{id}").
	Pattern string

	// Handler renders the page component.
	Handler PageHandler

	// Layout wraps the page output (optional, overrides app-level layout).
	Layout LayoutFunc

	// Middleware runs before the handler.
	Middleware []Middleware

	// Children are nested routes under this pattern.
	Children []Route

	// DataLoader fetches data before rendering (optional).
	DataLoader DataLoader

	// ErrorHandler renders a route-scoped 500 page when the handler panics or the
	// data loader returns an error.
	ErrorHandler ErrorHandler
}

// PageHandler renders a page, receiving route context.
type PageHandler func(ctx *RouteContext) gosx.Node

// LayoutFunc wraps page content with shared layout.
type LayoutFunc func(ctx *RouteContext, content gosx.Node) gosx.Node

// Middleware runs before page handling.
type Middleware func(next http.Handler) http.Handler

// DataLoader fetches data for a route before rendering.
type DataLoader func(ctx *RouteContext) (any, error)

// ErrorHandler renders a route error page.
type ErrorHandler func(ctx *RouteContext, err error) gosx.Node

// ErrNotFound marks a loader failure that should render the router's 404 flow
// instead of the route error handler.
var ErrNotFound = errors.New("route not found")

type notFoundError struct {
	message string
}

func (err notFoundError) Error() string {
	if strings.TrimSpace(err.message) == "" {
		return ErrNotFound.Error()
	}
	return err.message
}

func (err notFoundError) Unwrap() error {
	return ErrNotFound
}

// NotFound returns an error that instructs the router to render the not-found
// page for the current request path.
func NotFound(message string) error {
	return notFoundError{message: message}
}

// IsNotFound reports whether err should be treated as a route-level 404.
func IsNotFound(err error) bool {
	return errors.Is(err, ErrNotFound)
}

// RouteContext provides request context to handlers.
type RouteContext struct {
	Request           *http.Request
	Params            map[string]string
	Data              any
	parentData        map[string]any
	layoutData        map[string]any
	layoutParentProps map[string]any
	entryProps        any
	handlerErr        error
	pattern           string
	// Where an error answer goes back to. See failed_part.go.
	lastMark    loadMark
	layoutMarks []loadMark
	styled      styledFiles
	decoratedBy *Router
	server.PageState
}

// SetHandlerError records an error to be dispatched through the error handler
// after the handler returns. This replaces panic-based error propagation.
func (ctx *RouteContext) SetHandlerError(err error) {
	ctx.handlerErr = err
}

// Param returns a URL path parameter.
func (ctx *RouteContext) Param(name string) string {
	return ctx.Params[name]
}

// Query returns a URL query parameter.
func (ctx *RouteContext) Query(name string) string {
	return ctx.Request.URL.Query().Get(name)
}

// ActionPath returns the internal page-relative action endpoint for the given
// action name. GoSX prefixes it when rendering URL attributes.
func (ctx *RouteContext) ActionPath(name string) string {
	if ctx == nil || strings.TrimSpace(name) == "" {
		return ""
	}
	base := "/"
	if ctx.Request != nil && ctx.Request.URL != nil && ctx.Request.URL.Path != "" {
		base = ctx.Request.URL.Path
	}
	if base == "/" {
		return "/__actions/" + name
	}
	return strings.TrimSuffix(base, "/") + "/__actions/" + name
}

// ActionState returns the flashed state for a named browser action.
func (ctx *RouteContext) ActionState(name string) (action.View, bool) {
	if ctx == nil {
		return action.View{}, false
	}
	return action.State(ctx.Request, name)
}

// ActionStates returns all flashed action states for the current request.
func (ctx *RouteContext) ActionStates() map[string]action.View {
	if ctx == nil {
		return map[string]action.View{}
	}
	return action.States(ctx.Request)
}

// ParentData returns data loaded by a parent route's DataLoader.
func (ctx *RouteContext) ParentData(key string) any {
	if ctx.parentData == nil {
		return nil
	}
	return ctx.parentData[key]
}

// Form renders a form tag opted into the GoSX navigation/runtime submission
// layer while preserving native HTML fallback behavior.
func (ctx *RouteContext) Form(args ...any) gosx.Node {
	return server.Form(args...)
}

// ActionForm renders a POST form targeting the current route's named action.
func (ctx *RouteContext) ActionForm(name string, args ...any) gosx.Node {
	prefixed := append([]any{
		gosx.Attrs(
			gosx.Attr("method", strings.ToLower(http.MethodPost)),
			gosx.Attr("action", ctx.ActionPath(name)),
			gosx.Attr(server.NavigationFormModeAttr, "post"),
		),
	}, args...)
	return server.Form(prefixed...)
}

// Document composes the complete native document context for this route.
// It preserves request, route pattern, response status, title, language,
// page identity/path, request ID, metadata, runtime, navigation, head,
// body attributes, nonce, and the framework document contract. Pass the
// returned context to server.HTMLDocument from a document-owning layout.
func (ctx *RouteContext) Document(defaultTitle string, body gosx.Node) *server.DocumentContext {
	if ctx == nil {
		var state *server.PageState
		return state.DocumentContext(nil, "", defaultTitle, body, false)
	}
	return ctx.PageState.DocumentContext(
		ctx.Request,
		ctx.pattern,
		defaultTitle,
		body,
		ctx.NavigationEnabled(),
	)
}

// Router builds an http.Handler from a route tree.
type Router struct {
	basePath        string
	basePathOptions server.BasePathOptions
	routes          []Route
	handlers        []handlerRoute
	defaultLayout   LayoutFunc
	notFound        PageHandler
	notFoundLayout  LayoutFunc
	notFoundScopes  []scopedNotFound
	errorHandler    ErrorHandler
	errorLayout     LayoutFunc
	revalidator     *server.Revalidator
	observers       []server.RequestObserver
	filePageAliases map[string]string
	fileRouteDirs   []fileRouteDirSource
	navigationHead  func(nonce string) gosx.Node
	headDecorators  []server.HeadDecorator
}

type handlerRoute struct {
	kind       string
	pattern    string
	handler    http.Handler
	middleware []Middleware
}

type scopedNotFound struct {
	pattern string
	layout  LayoutFunc
	handler PageHandler
}

// NewRouter creates a new router.
func NewRouter() *Router {
	return &Router{revalidator: server.NewRevalidator()}
}

// SetRevalidator replaces the router-wide in-memory revalidator used for
// automatic ETags and explicit path/tag invalidation.
func (r *Router) SetRevalidator(revalidator *server.Revalidator) {
	if revalidator == nil {
		revalidator = server.NewRevalidator()
	}
	r.revalidator = revalidator
}

// Revalidator returns the router-wide in-memory revalidator.
func (r *Router) Revalidator() *server.Revalidator {
	if r.revalidator == nil {
		r.revalidator = server.NewRevalidator()
	}
	return r.revalidator
}

// RevalidatePath invalidates cache validators for the provided path prefix.
func (r *Router) RevalidatePath(target string) uint64 {
	return r.Revalidator().RevalidatePath(target)
}

// RevalidateTag invalidates cache validators for the provided tag.
func (r *Router) RevalidateTag(tag string) uint64 {
	return r.Revalidator().RevalidateTag(tag)
}

// UseObserver appends a request observer to the supported router extension surface.
func (r *Router) UseObserver(observer server.RequestObserver) {
	if observer == nil {
		return
	}
	r.observers = append(r.observers, observer)
}

// SetLayout sets the default layout for all routes.
func (r *Router) SetLayout(layout LayoutFunc) {
	r.defaultLayout = layout
}

// SetNavigationHead registers the framework-owned navigation-runtime head
// builder RouteContext carries into PageState.Head. server.App.Mount calls
// this automatically (via server.NavigationConfigurable) when the owning App
// has EnableNavigation set, so a file-routed app needs only
// app.EnableNavigation() in its composition root.
func (r *Router) SetNavigationHead(fn func(nonce string) gosx.Node) {
	r.navigationHead = fn
}

// SetNotFound sets the 404 handler.
func (r *Router) SetNotFound(handler PageHandler) {
	r.notFound = handler
}

// SetError sets the default 500 handler.
func (r *Router) SetError(handler ErrorHandler) {
	r.errorHandler = handler
}

// Add registers routes.
func (r *Router) Add(routes ...Route) {
	r.routes = append(r.routes, routes...)
}

// Handle registers a raw HTTP handler alongside page routes.
func (r *Router) Handle(pattern string, handler http.Handler, middleware ...Middleware) {
	r.handleKind("mount", pattern, handler, middleware...)
}

func (r *Router) handleKind(kind, pattern string, handler http.Handler, middleware ...Middleware) {
	if strings.TrimSpace(pattern) == "" || handler == nil {
		return
	}
	r.handlers = append(r.handlers, handlerRoute{
		kind:       kind,
		pattern:    pattern,
		handler:    handler,
		middleware: append([]Middleware(nil), middleware...),
	})
}

// Build compiles the router into an http.Handler. If route registration fails,
// the returned handler reports the build error as HTTP 500 instead of crashing
// the process.
func (r *Router) Build() http.Handler {
	handler, err := r.BuildChecked()
	if err != nil {
		return buildErrorHandler(err)
	}
	return handler
}

// BuildChecked compiles the router into an http.Handler and returns route
// registration errors such as invalid or conflicting patterns.
func (r *Router) BuildChecked() (http.Handler, error) {
	if r == nil {
		return nil, fmt.Errorf("route router is nil")
	}
	r.logUnregisteredFileModuleWarnings()
	mux := http.NewServeMux()
	aliasMux := http.NewServeMux()
	for _, extra := range r.handlers {
		var h http.Handler = extra.handler
		for i := len(extra.middleware) - 1; i >= 0; i-- {
			if extra.middleware[i] == nil {
				continue
			}
			h = extra.middleware[i](h)
		}
		pattern := extra.pattern
		handler := h
		if err := safeHandle(mux, normalizePattern(extra.pattern), http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			server.MarkObservedRequest(req, "mount", pattern)
			handler.ServeHTTP(w, req)
		})); err != nil {
			return nil, err
		}
	}
	for _, route := range r.routes {
		if err := r.registerRoute(mux, aliasMux, "", route, nil, nil, r.errorHandler, r.errorLayout); err != nil {
			return nil, err
		}
	}

	// Keep aliases in a fallback mux so canonical catch-all routes retain
	// precedence and their patterns cannot conflict with the aliases.
	muxes := []*http.ServeMux{mux}
	if len(r.filePageAliases) > 0 {
		muxes = append(muxes, aliasMux)
	}
	root := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		for _, candidate := range muxes {
			handler, pattern := candidate.Handler(req)
			if pattern != "" {
				setMuxRequestPattern(req, pattern)
				handler.ServeHTTP(w, req)
				return
			}

			rec := newInterceptResponseWriter(w)
			candidate.ServeHTTP(rec, req)
			if rec.escaped() {
				return
			}
			if rec.statusCode != 0 && rec.statusCode != http.StatusNotFound {
				rec.commit()
				return
			}
		}

		r.renderNotFound(w, req)
	})
	var handler http.Handler = root
	if len(r.observers) > 0 {
		handler = server.ObserveHandler(root, append([]server.RequestObserver(nil), r.observers...))
	}
	return &builtRouter{router: r, handler: basepath.Handler(r.basePath, r.basePathOptions.ProxyStripsPrefix, handler)}, nil
}

// builtRouter is what Build/BuildChecked return. It serves exactly like the
// compiled mux handler, but keeps a live pointer back to the Router so
// server.App.Mount can still reach Router.SetNavigationHead after Build has
// erased the concrete *Router type into an http.Handler.
type builtRouter struct {
	router  *Router
	handler http.Handler
}

func (b *builtRouter) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	b.handler.ServeHTTP(w, req)
}

// SetNavigationHead implements server.NavigationConfigurable by forwarding to
// the wrapped Router.
func (b *builtRouter) SetNavigationHead(fn func(nonce string) gosx.Node) {
	b.router.SetNavigationHead(fn)
}

func buildErrorHandler(err error) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		http.Error(w, err.Error(), http.StatusInternalServerError)
	})
}

func (r *Router) registerRoute(mux, aliasMux *http.ServeMux, prefix string, route Route, parentLayouts []LayoutFunc, parentMiddleware []Middleware, parentError ErrorHandler, parentErrorLayout LayoutFunc) error {
	pattern := joinPattern(prefix, route.Pattern)
	matchPattern := normalizePattern(pattern)

	layouts := make([]LayoutFunc, len(parentLayouts))
	copy(layouts, parentLayouts)
	if route.Layout != nil {
		layouts = append(layouts, route.Layout)
	} else if len(parentLayouts) == 0 && r.defaultLayout != nil {
		layouts = append(layouts, r.defaultLayout)
	}

	middleware := make([]Middleware, len(parentMiddleware))
	copy(middleware, parentMiddleware)
	middleware = append(middleware, route.Middleware...)

	errorHandler := parentError
	errorLayout := parentErrorLayout
	if route.ErrorHandler != nil {
		errorHandler = route.ErrorHandler
		errorLayout = nil
	}

	if route.Handler != nil {
		handler := r.buildHandler(pattern, route, layouts, errorHandler, errorLayout)

		var h http.Handler = handler
		for i := len(middleware) - 1; i >= 0; i-- {
			h = middleware[i](h)
		}

		if err := safeHandle(mux, matchPattern, h); err != nil {
			return err
		}
		if alias := r.filePageAliases[pattern]; alias != "" {
			// Reuse the canonical handler so route identity, layouts and params
			// stay the same. The end marker prevents matching extra subpaths.
			if err := safeHandle(aliasMux, alias, h); err != nil {
				return err
			}
		}
	}

	for _, child := range route.Children {
		if err := r.registerRoute(mux, aliasMux, pattern, child, layouts, middleware, errorHandler, errorLayout); err != nil {
			return err
		}
	}
	return nil
}

func (r *Router) buildHandler(pattern string, route Route, layouts []LayoutFunc, errorHandler ErrorHandler, errorLayout LayoutFunc) http.HandlerFunc {
	// Param names depend only on the pattern; resolve them once at build
	// time so we don't re-parse the pattern string on every request.
	paramNames := patternParamNames(pattern)

	return func(w http.ResponseWriter, req *http.Request) {
		server.MarkObservedRequest(req, "page", pattern)
		ctx := r.newRouteContext(req)
		ctx.pattern = pattern
		ctx.Params = extractParamsByNames(req, paramNames)

		defer func() {
			if recovered := recover(); recovered != nil {
				err := panicError(recovered)
				buf := make([]byte, 4096)
				n := runtime.Stack(buf, false)
				log.Printf("[gosx] route render panic on %s: %v\n%s", pattern, err, buf[:n])
				r.renderError(w, ctx, layouts, errorHandler, errorLayout, err, pattern)
			}
		}()

		if route.DataLoader != nil {
			data, err := route.DataLoader(ctx)
			if err != nil {
				if IsNotFound(err) {
					r.renderNotFound(w, req)
					return
				}
				r.renderError(w, ctx, layouts, errorHandler, errorLayout, err, pattern)
				return
			}
			ctx.Data = data
		}

		node := route.Handler(ctx)
		if ctx.handlerErr != nil {
			r.renderError(w, ctx, layouts, errorHandler, errorLayout, ctx.handlerErr, pattern)
			return
		}
		r.renderPage(w, ctx, layouts, node, http.StatusOK)
	}
}

func (r *Router) renderPage(w http.ResponseWriter, ctx *RouteContext, layouts []LayoutFunc, node gosx.Node, defaultStatus int) {
	if ctx.StatusCode() == 0 {
		ctx.SetStatus(defaultStatus)
	}
	r.decoratePageContext(ctx)
	ctx.decoratedBy = r
	ctx.PrepareCache(ctx.Request)

	requestNonce := ctx.Nonce()
	// Drop the nonce before the layouts run when a shared cache may store the
	// body. One stored copy reaches many clients, so a per-request nonce in that
	// copy would name a value the next client never received. Keep requestNonce
	// separately so WriteHTML can remove attributes already baked into the route
	// handler's nodes before CachePublic was observed here.
	if ctx.CacheState().SharedCacheable() {
		ctx.SetNonce("")
	}

	// The runtime head (engine manifest + bootstrap) is NOT added here:
	// PageState.Head() resolves it lazily when the document shell renders,
	// after every layout has run — so engines registered by layouts (e.g. a
	// site-wide background Scene3D in layout.gsx) reach the manifest too.
	for i := len(layouts) - 1; i >= 0; i-- {
		node = layouts[i](ctx, node)
	}

	// Cache handling moved into WriteHTML. It used to run here, before the
	// render, so the automatic ETag could only hash the request: two different
	// bodies shared one validator and a stale conditional request won a 304
	// with an empty body. WriteHTML now renders first and hashes the body.
	// A server error must not inherit the page's cache policy: a shared cache
	// would keep serving it after the page is repaired.
	cache := ctx.CacheState()
	if ctx.StatusCode() >= http.StatusInternalServerError {
		cache = server.NewCacheState()
		cache.SetPolicy(server.NoStoreCache())
	}
	server.WriteHTML(w, server.HTMLResponse{
		Status:             ctx.StatusCode(),
		Headers:            ctx.Header(),
		Node:               node,
		Deferred:           ctx.DeferredRegistry(),
		Request:            ctx.Request,
		Cache:              cache,
		Revalidator:        r.Revalidator(),
		CacheDigestExclude: []string{requestNonce},
		Nonce:              requestNonce,
	})
}

func (r *Router) renderNotFound(w http.ResponseWriter, req *http.Request) {
	server.MarkObservedRequest(req, "not_found", "")
	ctx := r.newRouteContext(req)
	ctx.SetStatus(http.StatusNotFound)

	layouts := []LayoutFunc{}
	if r.defaultLayout != nil {
		layouts = append(layouts, r.defaultLayout)
	}

	var node gosx.Node
	rootNotFoundUsed := false
	if scope, ok := r.matchNotFoundScope(req); ok {
		ctx.pattern = scope.pattern
		ctx.Params = extractPatternParams(scope.pattern, req.URL.Path)
		if scope.handler != nil {
			node = scope.handler(ctx)
		}
		if scope.layout != nil {
			layouts = append(layouts, scope.layout)
		}
	}
	if r.notFound != nil {
		if node.IsZero() {
			node = r.notFound(ctx)
			rootNotFoundUsed = true
		}
		if rootNotFoundUsed && r.notFoundLayout != nil {
			layouts = append(layouts, r.notFoundLayout)
		}
	}
	if node.IsZero() {
		ctx.SetMetadata(server.Metadata{Title: server.Title{Absolute: "Not Found"}})
		node = defaultStatusBody("Page not found", "The requested page could not be found.")
	}

	r.renderPage(w, ctx, layouts, node, http.StatusNotFound)
}

func (r *Router) renderError(w http.ResponseWriter, ctx *RouteContext, layouts []LayoutFunc, errorHandler ErrorHandler, errorLayout LayoutFunc, err error, pattern string) {
	if ctx == nil {
		ctx = r.newRouteContext(nil)
	}
	ctx.pattern = pattern
	server.MarkObservedRequest(ctx.Request, "error", pattern)
	if ctx.Request != nil && server.WriteDevelopmentError(w, ctx.Request, err) {
		return
	}
	if ctx.StatusCode() == 0 {
		ctx.SetStatus(http.StatusInternalServerError)
	}
	ctx.decoratedBy = nil // renderPage decorates the error answer
	ctx.dropFailedPage()

	var node gosx.Node
	if errorHandler != nil {
		node = errorHandler(ctx, err)
	} else {
		title := http.StatusText(ctx.StatusCode())
		if title == "" {
			title = "Server Error"
		}
		ctx.SetMetadata(server.Metadata{Title: server.Title{Absolute: title}})
		node = defaultStatusBody(title, "The server encountered an unexpected error.")
	}

	if errorLayout != nil {
		layouts = append(append([]LayoutFunc(nil), layouts...), errorLayout)
	}
	r.renderPage(w, ctx, layouts, node, ctx.StatusCode())
}

// extractParamsByNames pulls path values for the given pre-computed param
// names. Returns nil when the route has no parameters at all — reads from
// a nil string map in Go return the zero value, so handlers calling
// ctx.Param("x") still work without a per-request map allocation.
func setMuxRequestPattern(req *http.Request, pattern string) {
	if req == nil {
		return
	}
	req.Pattern = pattern
	if req.URL == nil {
		return
	}
	path := req.URL.EscapedPath()
	var pathSegments []string
	if path != "" && path != "/" {
		pathSegments = strings.Split(strings.TrimPrefix(path, "/"), "/")
	}
	pathIndex := 0
	for _, segment := range patternSegments(matchedPatternPath(pattern)) {
		if isCatchAllPatternSegment(segment) {
			name, ok := patternSegmentName(segment)
			if ok && pathIndex <= len(pathSegments) {
				if value, err := url.PathUnescape(strings.Join(pathSegments[pathIndex:], "/")); err == nil {
					req.SetPathValue(name, value)
				}
			}
			return
		}
		if pathIndex >= len(pathSegments) {
			return
		}
		if name, ok := patternSegmentName(segment); ok {
			if value, err := url.PathUnescape(pathSegments[pathIndex]); err == nil {
				req.SetPathValue(name, value)
			}
		}
		pathIndex++
	}
}

func matchedPatternPath(pattern string) string {
	fields := strings.Fields(strings.TrimSpace(pattern))
	if len(fields) == 2 {
		pattern = fields[1]
	}
	if !strings.HasPrefix(pattern, "/") {
		if slash := strings.IndexByte(pattern, '/'); slash >= 0 {
			return pattern[slash:]
		}
		return "/"
	}
	return pattern
}

func extractParamsByNames(req *http.Request, names []string) map[string]string {
	if len(names) == 0 {
		return nil
	}
	params := make(map[string]string, len(names))
	for _, name := range names {
		if value := req.PathValue(name); value != "" {
			params[name] = value
		}
	}
	return params
}

func extractPatternParams(pattern string, requestPath string) map[string]string {
	patternSegs := patternSegments(pattern)
	pathSegs := cleanPathSegments(requestPath)
	params := make(map[string]string)
	pathIndex := 0

	for _, segment := range patternSegs {
		if isCatchAllPatternSegment(segment) {
			name := strings.TrimSuffix(strings.TrimPrefix(segment, "{"), "...}")
			params[name] = strings.Join(pathSegs[pathIndex:], "/")
			return params
		}
		if pathIndex >= len(pathSegs) {
			return params
		}
		if name, ok := patternSegmentName(segment); ok {
			params[name] = pathSegs[pathIndex]
		}
		pathIndex++
	}
	return params
}

func (r *Router) newRouteContext(req *http.Request) *RouteContext {
	// Params is left nil; reads from a nil map are valid and the build-time
	// closure assigns a sized map only when the route declares parameters.
	ctx := &RouteContext{
		Request:   req,
		PageState: *server.NewPageStateForRequest(req),
	}
	// Carry the generated Content-Security-Policy nonce, so the document shell
	// and the streamed chunks attach the same value the header names.
	ctx.SetNonce(server.RequestNonce(req))
	if r != nil && r.navigationHead != nil {
		ctx.SetNavigationHead(r.navigationHead)
	}
	return ctx
}

func joinPattern(prefix, pattern string) string {
	if prefix == "" {
		return pattern
	}
	return prefix + pattern
}

func normalizePattern(pattern string) string {
	fields := strings.Fields(pattern)
	if len(fields) == 1 && fields[0] == "/" {
		return "/{$}"
	}
	if len(fields) == 2 && fields[1] == "/" {
		return fields[0] + " /{$}"
	}
	return strings.TrimSpace(pattern)
}

func patternParamNames(pattern string) []string {
	pattern = patternPath(pattern)

	names := []string{}
	seen := make(map[string]struct{})
	for {
		start := strings.IndexByte(pattern, '{')
		if start < 0 {
			return names
		}
		pattern = pattern[start+1:]
		end := strings.IndexByte(pattern, '}')
		if end < 0 {
			return names
		}
		name := pattern[:end]
		pattern = pattern[end+1:]
		name = strings.TrimSuffix(name, "...")
		if name == "" {
			continue
		}
		if _, ok := seen[name]; ok {
			continue
		}
		seen[name] = struct{}{}
		names = append(names, name)
	}
}

func patternPath(pattern string) string {
	fields := strings.Fields(strings.TrimSpace(pattern))
	if len(fields) == 2 {
		return fields[1]
	}
	return strings.TrimSpace(pattern)
}

func patternSegments(pattern string) []string {
	pattern = strings.Trim(patternPath(pattern), "/")
	if pattern == "" {
		return nil
	}
	return strings.Split(pattern, "/")
}

func cleanPathSegments(requestPath string) []string {
	cleaned := cleanRequestPath(requestPath)
	if cleaned == "/" {
		return nil
	}
	return strings.Split(strings.Trim(cleaned, "/"), "/")
}

func cleanRequestPath(requestPath string) string {
	requestPath = strings.TrimSpace(requestPath)
	if requestPath == "" {
		return "/"
	}
	cleaned := path.Clean(requestPath)
	if !strings.HasPrefix(cleaned, "/") {
		cleaned = "/" + cleaned
	}
	return cleaned
}

func patternSegmentName(segment string) (string, bool) {
	if !strings.HasPrefix(segment, "{") || !strings.HasSuffix(segment, "}") {
		return "", false
	}
	name := strings.TrimSuffix(strings.TrimPrefix(segment, "{"), "}")
	name = strings.TrimSuffix(name, "...")
	if name == "" {
		return "", false
	}
	return name, true
}

func isCatchAllPatternSegment(segment string) bool {
	return strings.HasPrefix(segment, "{") && strings.HasSuffix(segment, "...}")
}

func matchPatternPrefix(pattern string, requestPath string) bool {
	patternSegs := patternSegments(pattern)
	pathSegs := cleanPathSegments(requestPath)
	if len(patternSegs) == 0 {
		return true
	}
	pathIndex := 0
	for _, segment := range patternSegs {
		if isCatchAllPatternSegment(segment) {
			return true
		}
		if pathIndex >= len(pathSegs) {
			return false
		}
		if name, ok := patternSegmentName(segment); ok && name != "" {
			pathIndex++
			continue
		}
		if segment != pathSegs[pathIndex] {
			return false
		}
		pathIndex++
	}
	return true
}

func (r *Router) matchNotFoundScope(req *http.Request) (scopedNotFound, bool) {
	if req == nil || req.URL == nil {
		return scopedNotFound{}, false
	}
	requestPath := req.URL.Path
	for _, scope := range r.notFoundScopes {
		if !matchPatternPrefix(scope.pattern, requestPath) {
			continue
		}
		return scope, true
	}
	return scopedNotFound{}, false
}

func panicError(recovered any) error {
	if err, ok := recovered.(error); ok {
		return err
	}
	return fmt.Errorf("%v", recovered)
}

func defaultStatusBody(title string, message string) gosx.Node {
	return gosx.El("main", gosx.Attrs(gosx.Attr("style", "font-family: sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1.5rem; line-height: 1.5")),
		gosx.El("h1", gosx.Text(title)),
		gosx.El("p", gosx.Text(message)),
	)
}

func copyHeaders(dst, src http.Header) {
	for key, values := range src {
		for _, value := range values {
			dst.Add(key, value)
		}
	}
}

// interceptResponseWriter buffers a response so the router can drop it and
// render its own not-found page instead.
//
// It forwards Flush, Hijack and Unwrap to the real writer. A handler that
// streams or upgrades the connection must reach the network, so the first such
// call commits the buffered bytes and switches to direct writes. escaped
// reports that switch, and the router then treats the request as handled.
type interceptResponseWriter struct {
	dst         http.ResponseWriter
	header      http.Header
	body        strings.Builder
	statusCode  int
	passthrough bool
}

func newInterceptResponseWriter(dst http.ResponseWriter) *interceptResponseWriter {
	return &interceptResponseWriter{dst: dst, header: make(http.Header)}
}

func (w *interceptResponseWriter) Header() http.Header {
	if w.header == nil {
		w.header = make(http.Header)
	}
	return w.header
}

func (w *interceptResponseWriter) Write(data []byte) (int, error) {
	if w.statusCode == 0 {
		w.statusCode = http.StatusOK
	}
	if w.passthrough {
		return w.dst.Write(data)
	}
	return w.body.Write(data)
}

func (w *interceptResponseWriter) WriteHeader(status int) {
	if w.passthrough {
		return
	}
	w.statusCode = status
}

// Flush sends the buffered bytes and then flushes the real writer.
func (w *interceptResponseWriter) Flush() {
	if w.dst == nil {
		return
	}
	w.commit()
	if flusher, ok := w.dst.(http.Flusher); ok {
		flusher.Flush()
	}
}

// Hijack hands the raw connection to the caller. The buffer is dropped, because
// the connection leaves HTTP and the caller writes the bytes itself.
func (w *interceptResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hijacker, ok := w.dst.(http.Hijacker)
	if !ok {
		return nil, nil, http.ErrNotSupported
	}
	conn, buffered, err := hijacker.Hijack()
	if err != nil {
		return nil, nil, err
	}
	w.passthrough = true
	w.body.Reset()
	return conn, buffered, nil
}

// Unwrap returns the real writer so http.ResponseController reaches it.
func (w *interceptResponseWriter) Unwrap() http.ResponseWriter {
	return w.dst
}

// escaped reports that the handler took over the connection.
func (w *interceptResponseWriter) escaped() bool {
	return w.passthrough
}

func (w *interceptResponseWriter) commit() {
	if w.passthrough || w.dst == nil {
		return
	}
	w.passthrough = true
	copyHeaders(w.dst.Header(), w.header)
	// Point Header at the real map, so a later header change still lands
	// somewhere a caller can read.
	w.header = w.dst.Header()
	if w.statusCode == 0 {
		w.statusCode = http.StatusOK
	}
	w.dst.WriteHeader(w.statusCode)
	if w.body.Len() > 0 {
		_, _ = io.WriteString(w.dst, w.body.String())
	}
	w.body.Reset()
}

// safeHandle registers a handler on the mux, recovering mux failures as errors.
// Go 1.22+'s ServeMux panics when two patterns overlap without one being
// strictly more specific. This commonly happens when a page has actions
// (e.g. POST /blog/__actions/{action}) and a sibling [slug] directory
// creates a wildcard route (e.g. /blog/{slug}/...) that also matches
// the __actions segment.
func safeHandle(mux *http.ServeMux, pattern string, handler http.Handler) (err error) {
	if mux == nil {
		return fmt.Errorf("gosx: route registration failed for %q: mux is nil", pattern)
	}
	if handler == nil {
		return fmt.Errorf("gosx: route registration failed for %q: handler is nil", pattern)
	}
	defer func() {
		if recovered := recover(); recovered != nil {
			msg := fmt.Sprint(recovered)
			if strings.Contains(msg, "conflicts with") || strings.Contains(msg, "already registered") {
				err = fmt.Errorf(
					"gosx: route conflict registering %q: %s\n\n"+
						"This typically happens when a page with server actions sits next to a [param]\n"+
						"directory. The __actions sub-path collides with the wildcard segment.\n\n"+
						"To fix: move the page or its actions so that __actions doesn't share a path\n"+
						"level with a dynamic [param] segment. For example, nest the dynamic routes\n"+
						"under a sub-directory (e.g. /blog/posts/[slug] instead of /blog/[slug]).",
					pattern, msg,
				)
				return
			}
			err = fmt.Errorf("gosx: route registration failed for %q: %v", pattern, recovered)
		}
	}()
	mux.Handle(pattern, handler)
	return nil
}
