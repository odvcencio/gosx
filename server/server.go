// Package server provides the GoSX HTTP server runtime.
//
// The server renders GoSX components to HTML on each request.
// Every component renders on the server by default; no client runtime
// is required unless interactivity is explicitly requested.
package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/basepath"
	"m31labs.dev/gosx/internal/bundlepolicy"
	"m31labs.dev/gosx/internal/httpcache"
	"m31labs.dev/gosx/internal/mediatype"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/scheduled"
)

type Middleware func(http.Handler) http.Handler

type contextKey string

const requestIDHeader = "X-Request-ID"

const requestIDContextKey contextKey = "gosx.request_id"

var requestSeq uint64

type registeredPageRoute struct {
	pattern    string
	handler    PageHandler
	middleware []Middleware
}

type registeredAPIRoute struct {
	pattern    string
	handler    APIHandler
	middleware []Middleware
}

type registeredRedirectRoute struct {
	pattern     string
	destination string
	status      int
}

type registeredRewriteRoute struct {
	pattern     string
	destination string
}

type registeredMountedRoute struct {
	pattern string
	handler http.Handler
}

type statusCoder interface {
	StatusCode() int
}

// App is the GoSX server application.
type App struct {
	basePath            string
	basePathOptions     BasePathOptions
	pageRoutes          map[string]registeredPageRoute
	apiRoutes           map[string]registeredAPIRoute
	layout              func(title string, body gosx.Node) gosx.Node
	document            DocumentFunc
	mux                 *http.ServeMux
	middleware          []Middleware
	edgeMiddleware      []EdgeMiddleware
	notFound            PageHandler
	errorPage           ErrorHandler
	publicDir           string
	publicPolicy        bundlepolicy.PolicyFile
	imageDir            string
	runtimeRoot         string
	runtimeMeta         *runtimeManifestCache
	isr                 *isrConfig
	isrStore            ISRStore
	navigation          bool
	observers           []RequestObserver
	readyChecks         []*namedReadyCheck
	readiness           readinessState
	trustedProxies      *compiledProxyPolicy
	redirects           map[string]registeredRedirectRoute
	rewrites            map[string]registeredRewriteRoute
	mounts              map[string]registeredMountedRoute
	revalidator         *Revalidator
	operations          []OperationObserver
	clientEventsLogger  *slog.Logger
	headDecorators      []HeadDecorator
	catalogObservers    []ObservationCatalogObserver
	catalogOnce         sync.Once
	securityPolicy      SecurityPolicy
	compressionOff      bool
	legacyGzip          bool
	configurationClosed atomic.Bool
	draining            atomic.Bool
	shutdown            appShutdown

	schedulerOnce sync.Once
	scheduler     *scheduled.Scheduler
	srv           *http.Server

	// staleIslandsOnce guards warnStaleIslands, so hashing every island's
	// source runs at most once per App even if Build() runs more than once
	// (a test harness may call it directly, more than once, without ever
	// calling ListenAndServe).
	staleIslandsOnce   sync.Once
	noRuntimeBuildOnce sync.Once
}

// New creates a new GoSX server app.
func New() *App {
	app := &App{
		pageRoutes:  make(map[string]registeredPageRoute),
		apiRoutes:   make(map[string]registeredAPIRoute),
		redirects:   make(map[string]registeredRedirectRoute),
		rewrites:    make(map[string]registeredRewriteRoute),
		mounts:      make(map[string]registeredMountedRoute),
		mux:         http.NewServeMux(),
		publicDir:   "public",
		revalidator: NewRevalidator(),
	}
	app.middleware = []Middleware{
		app.requestIDMiddleware(),
		app.securityHeaders(),
		recoveryMiddleware(),
	}
	return app
}

// SetLayout sets a legacy layout wrapper that receives the page title and body.
// If SetDocument is also configured, the document renderer takes precedence.
func (a *App) SetLayout(layout func(title string, body gosx.Node) gosx.Node) {
	a.layout = layout
}

// SetDocument sets a full-document renderer for page responses.
func (a *App) SetDocument(document DocumentFunc) {
	a.document = document
}

// SetNotFound sets the 404 page handler.
func (a *App) SetNotFound(handler PageHandler) {
	a.notFound = handler
}

// SetErrorPage sets the 500 page handler.
func (a *App) SetErrorPage(handler ErrorHandler) {
	a.errorPage = handler
}

// SetPublicDir sets the public asset directory served at the site root.
// An empty directory disables automatic public asset serving.
func (a *App) SetPublicDir(dir string) {
	a.publicDir = ""
	a.publicPolicy = bundlepolicy.PolicyFile{}
	if strings.TrimSpace(dir) == "" {
		return
	}
	sidecar := filepath.Join(filepath.Dir(dir), "bundle-policy.json")
	if info, statErr := os.Lstat(sidecar); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return
		}
		data, readErr := os.ReadFile(sidecar)
		if readErr != nil {
			return
		}
		policy, decodeErr := bundlepolicy.DecodePolicyFile(data)
		if decodeErr != nil {
			return
		}
		a.publicPolicy = policy
		a.publicDir = dir
		return
	} else if !os.IsNotExist(statErr) {
		return
	}
	policy, policyErr := bundlepolicy.LoadProjectPolicy(filepath.Dir(dir))
	if policyErr != nil {
		return
	}
	a.publicPolicy = policy
	a.publicDir = dir
}

// SetRevalidator replaces the app-wide revalidator used for
// automatic ETags and explicit path/tag invalidation.
func (a *App) SetRevalidator(revalidator *Revalidator) {
	if revalidator == nil {
		revalidator = NewRevalidator()
	}
	a.revalidator = revalidator
}

// SetRevalidationStore replaces the app-wide revalidation/version store used
// for automatic ETags and explicit path/tag invalidation.
func (a *App) SetRevalidationStore(store RevalidationStore) {
	if a == nil {
		return
	}
	if a.revalidator == nil {
		a.revalidator = NewRevalidatorWithStore(store)
		return
	}
	a.revalidator.SetStore(store)
}

// SetISRStore replaces the ISR artifact/state store used by incremental static
// regeneration. A nil store restores the default local filesystem + in-memory
// implementation.
func (a *App) SetISRStore(store ISRStore) {
	if a == nil {
		return
	}
	if store == nil {
		store = NewInMemoryISRStore()
	}
	a.isrStore = store
	if a.isr != nil {
		a.isr.store = store
	}
}

// Revalidator returns the app-wide revalidator.
func (a *App) Revalidator() *Revalidator {
	if a.revalidator == nil {
		a.revalidator = NewRevalidator()
	}
	return a.revalidator
}

// RevalidatePath invalidates cache validators for the provided path prefix.
func (a *App) RevalidatePath(target string) uint64 {
	return a.Revalidator().RevalidatePath(target)
}

// RevalidateTag invalidates cache validators for the provided tag.
func (a *App) RevalidateTag(tag string) uint64 {
	return a.Revalidator().RevalidateTag(tag)
}

// RevalidationStore returns the app-wide store backing the revalidator.
func (a *App) RevalidationStore() RevalidationStore {
	if a == nil {
		return nil
	}
	return a.Revalidator().Store()
}

// ISRStore returns the store backing ISR state and artifacts.
func (a *App) ISRStore() ISRStore {
	if a == nil {
		return nil
	}
	if a.isrStore == nil {
		a.isrStore = NewInMemoryISRStore()
	}
	return a.isrStore
}

// SetImageDir sets the source directory used by the built-in image optimizer.
// If unset, the optimizer reads from the configured public directory.
func (a *App) SetImageDir(dir string) {
	a.imageDir = dir
}

// Route registers a page route using the legacy request-only handler signature.
func (a *App) Route(pattern string, handler func(r *http.Request) gosx.Node) {
	a.Page(pattern, func(ctx *Context) gosx.Node {
		return handler(ctx.Request)
	})
}

// Page registers an HTML page route.
func (a *App) Page(pattern string, handler PageHandler) {
	a.HandlePage(PageRoute{
		Pattern: pattern,
		Handler: handler,
	})
}

// HandlePage registers an HTML page route with optional route middleware.
func (a *App) HandlePage(route PageRoute) {
	if route.Handler == nil {
		return
	}
	matchPattern := normalizePattern(route.Pattern)
	a.pageRoutes[matchPattern] = registeredPageRoute{
		pattern:    route.Pattern,
		handler:    route.Handler,
		middleware: append([]Middleware(nil), route.Middleware...),
	}
}

// API registers a JSON API route.
func (a *App) API(pattern string, handler APIHandler) {
	a.HandleAPI(APIRoute{
		Pattern: pattern,
		Handler: handler,
	})
}

// HandleAPI registers a JSON API route with optional route middleware.
func (a *App) HandleAPI(route APIRoute) {
	if route.Handler == nil {
		return
	}
	matchPattern := normalizePattern(route.Pattern)
	a.apiRoutes[matchPattern] = registeredAPIRoute{
		pattern:    route.Pattern,
		handler:    route.Handler,
		middleware: append([]Middleware(nil), route.Middleware...),
	}
}

// EnableNavigation injects the built-in client-side page navigation runtime
// into document/head-aware responses. Its external script is deferred and runs
// before the framework bootstrap. Inline scripts that call the navigation API
// should wait for DOMContentLoaded.
//
// Call it any time before Build(): Build() is what wires the navigation-runtime
// head builder into every mounted NavigationConfigurable handler (see Mount and
// registerMountRoutes), so EnableNavigation, Mount, and MountApp may run in any
// order relative to each other as long as all of them run before Build().
func (a *App) EnableNavigation() {
	a.navigation = true
}

// Redirect registers a redirect rule. The pattern uses the same syntax as page
// routes, and path values such as `{slug}` may be referenced in the destination.
func (a *App) Redirect(pattern, destination string, status int) {
	a.HandleRedirect(RedirectRoute{
		Pattern:     pattern,
		Destination: destination,
		Status:      status,
	})
}

// HandleRedirect registers a redirect rule.
func (a *App) HandleRedirect(route RedirectRoute) {
	if strings.TrimSpace(route.Pattern) == "" || strings.TrimSpace(route.Destination) == "" {
		return
	}
	if route.Status == 0 {
		route.Status = http.StatusTemporaryRedirect
	}
	matchPattern := normalizeRedirectPattern(route.Pattern)
	a.redirects[matchPattern] = registeredRedirectRoute{
		pattern:     route.Pattern,
		destination: route.Destination,
		status:      route.Status,
	}
}

// Rewrite registers an internal rewrite rule. The destination may reference
// path values such as `{slug}` captured from the pattern.
func (a *App) Rewrite(pattern, destination string) {
	a.HandleRewrite(RewriteRoute{
		Pattern:     pattern,
		Destination: destination,
	})
}

// HandleRewrite registers an internal rewrite rule.
func (a *App) HandleRewrite(route RewriteRoute) {
	if strings.TrimSpace(route.Pattern) == "" || strings.TrimSpace(route.Destination) == "" {
		return
	}
	matchPattern := normalizePattern(route.Pattern)
	a.rewrites[matchPattern] = registeredRewriteRoute{
		pattern:     route.Pattern,
		destination: route.Destination,
	}
}

// NavigationConfigurable is implemented by mountable handlers — such as the
// value route.Router.Build/BuildChecked returns — that keep a live reference
// to their own document assembly and can accept the navigation-runtime head
// builder. Mount uses this to carry EnableNavigation through to a file-routed
// app: server cannot import route (route already imports server), so the seam
// is a structural interface rather than a route.Router type check.
type NavigationConfigurable interface {
	SetNavigationHead(fn func(nonce string) gosx.Node)
}

// Mount registers an arbitrary HTTP handler under the given pattern. A matching
// mount whose pattern starts with /gosx/ takes precedence over the built-in
// runtime handler, even when the mount returns 404. A broad /gosx/ mount also
// owns runtime assets; use exact paths or a narrower prefix such as /gosx/islands/.
// POST /gosx/action/ retains its existing routing.
// When EnableNavigation is set and handler implements NavigationConfigurable, Build
// wires the navigation-runtime head builder into it (see registerMountRoutes),
// so a file-routed app built with route.NewRouter and mounted here needs only
// app.EnableNavigation() in the composition root. EnableNavigation and Mount may run in either order; only
// Build reads a.navigation, so both must run before Build.
func (a *App) Mount(pattern string, handler http.Handler) {
	pattern = strings.TrimSpace(pattern)
	if pattern == "" || handler == nil {
		return
	}
	a.mounts[pattern] = registeredMountedRoute{
		pattern: pattern,
		handler: handler,
	}
}

// MountApp mounts a child GoSX App at a path prefix. For non-root prefixes,
// the child app's handler is wrapped with http.StripPrefix so routes
// registered on the child (which are rooted at "/") receive requests with the
// prefix removed. Requests to the bare prefix without a trailing slash are
// redirected to prefix+"/" by the underlying http.ServeMux.
//
// Example:
//
//	parent := server.New()
//	child := server.New()
//	// ... configure child routes ...
//	parent.MountApp("/cobalt/example", child)
//
// With the mount above, a request to /cobalt/example/programs reaches the
// child's handler as /programs.
func (a *App) MountApp(prefix string, child *App) {
	prefix = strings.TrimSpace(prefix)
	if prefix == "" || child == nil {
		return
	}
	prefix = "/" + strings.Trim(prefix, "/")

	var (
		cached  atomic.Value
		buildMu sync.Mutex
	)
	loadChild := func() http.Handler {
		handler, ok := cached.Load().(http.Handler)
		if ok {
			return handler
		}
		buildMu.Lock()
		defer buildMu.Unlock()
		handler, ok = cached.Load().(http.Handler)
		if !ok {
			handler = child.Build()
			if prefix != "/" {
				handler = http.StripPrefix(prefix, handler)
			}
			cached.Store(handler)
		}
		return handler
	}
	lazy := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		loadChild().ServeHTTP(w, r)
	})

	pattern := prefix
	if pattern != "/" {
		pattern += "/"
	}
	a.Mount(pattern, lazy)
}

// DisableCompression opts out of the default negotiated text compression.
// Call it before Build or ListenAndServe.
func (a *App) DisableCompression() {
	a.compressionOff = true
	a.legacyGzip = false
}

// EnableGzip retains the legacy gzip-only opt-in when default compression is
// disabled. With default compression enabled it is a no-op. Call before Build.
func (a *App) EnableGzip() {
	if !a.compressionOff {
		return
	}
	a.legacyGzip = true
}

// Use appends middleware to the handler chain.
func (a *App) Use(mw Middleware) {
	if mw == nil {
		return
	}
	a.middleware = append(a.middleware, mw)
}

// UseObserver appends a request observer to the supported app extension surface.
func (a *App) UseObserver(observer RequestObserver) {
	if observer == nil {
		return
	}
	a.observers = append(a.observers, observer)
}

// UseOperationObserver appends a non-request operational observer to the app.
func (a *App) UseOperationObserver(observer OperationObserver) {
	if observer == nil {
		return
	}
	a.operations = append(a.operations, observer)
}

// UseReadyCheck appends a named readiness check evaluated by `/readyz`.
func (a *App) UseReadyCheck(name string, check ReadyCheck) {
	if check == nil {
		return
	}
	name = normalizeReadyCheckName(name)
	a.readyChecks = append(a.readyChecks, &namedReadyCheck{
		name: name, snapshotName: readinessSnapshotName(name), check: check,
	})
}

// Build finalizes routes and returns an http.Handler.
// preloadGrammarBlob loads an app-staged GoSX grammar blob when present.
// The gosx library also embeds a default blob, so dist/ is now just an override
// and deployment convenience.
func (a *App) preloadGrammarBlob() {
	root := a.effectiveRuntimeRoot()
	if root == "" {
		return
	}
	blobPath := filepath.Join(root, "gosx-grammar.blob")
	data, err := os.ReadFile(blobPath)
	if err != nil {
		return // no blob — will generate at runtime (slow but works)
	}
	if err := gosx.SetGrammarBlob(data); err != nil {
		log.Printf("[gosx] failed to load grammar blob: %v", err)
		return
	}
	log.Printf("[gosx] grammar blob loaded (%d bytes) — fast .gsx compilation enabled", len(data))
}

func (a *App) Build() http.Handler {
	a.shutdown.mu.Lock()
	a.configurationClosed.Store(true)
	a.shutdown.mu.Unlock()
	a.preloadGrammarBlob()
	a.warnStaleIslands()
	a.warnNoRuntimeBuild()
	mux := http.NewServeMux()
	redirectMux := http.NewServeMux()
	rewriteMux := http.NewServeMux()
	mountMux := http.NewServeMux()
	a.registerBuiltinRoutes(mux)
	a.registerPageRoutes(mux)
	a.registerAPIRoutes(mux)
	a.registerRedirectRoutes(redirectMux)
	a.registerMountRoutes(mountMux)

	var dispatch func(w http.ResponseWriter, r *http.Request, allowRewrite bool)

	a.mux = mux
	dispatch = a.buildDispatcher(mux, redirectMux, rewriteMux, mountMux)
	a.registerRewriteRoutes(rewriteMux, dispatch)
	a.notifyObservationCatalog()
	// Regeneration must observe the same auth/session and cache boundaries as
	// a normal request. It never calls the ISR lookup recursively.
	regeneration := basepath.Handler(a.basePath, true, a.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dispatch(w, r, true)
	})))
	regenerate := func(w http.ResponseWriter, r *http.Request, _ bool) {
		regeneration.ServeHTTP(w, r)
	}

	return basepath.Handler(a.basePath, a.basePathOptions.ProxyStripsPrefix, a.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a.maybeServeISR(w, r, regenerate) {
			return
		}
		dispatch(w, a.isrOriginRequest(r), true)
	})))
}

func (a *App) registerBuiltinRoutes(mux *http.ServeMux) {
	if !a.hasRoute("/healthz") {
		mux.HandleFunc("/healthz", healthHandler)
	}
	if !a.hasRoute("/readyz") {
		mux.HandleFunc("/readyz", a.readyHandler)
	}
	if !a.hasRoute("GET /gosx/") {
		mux.Handle("GET /gosx/", http.HandlerFunc(a.serveRuntimeAsset))
	}
	registerStaticExportImageResolver(a)
	registerImageManifestLookup(a)
	if imageDir := a.effectiveImageDir(); imageDir != "" && !a.hasRoute(defaultImageEndpoint) {
		mux.Handle("GET "+defaultImageEndpoint, ImageHandler(imageDir))
	}
	if !a.hasRoute("GET /_gosx/emoji-codes.json") {
		mux.Handle("GET /_gosx/emoji-codes.json", EmojiCodesHandler())
	}
	if !a.hasRoute(ClientEventsRoute) {
		mux.Handle(ClientEventsRoute, ClientEventsHandler(ClientEventsOptions{
			Logger: a.clientEventsLogger,
		}))
	}
}

// SetClientEventsLogger overrides the slog.Logger used by the
// /_gosx/client-events endpoint. A nil value falls back to Logger().
func (a *App) SetClientEventsLogger(logger *slog.Logger) {
	if a == nil {
		return
	}
	a.clientEventsLogger = logger
}

// Scheduler returns the app's Scheduler, creating it on first access with
// default options. Callers that never invoke Scheduler pay no overhead.
func (a *App) Scheduler() *scheduled.Scheduler {
	a.schedulerOnce.Do(func() {
		a.shutdown.mu.Lock()
		defer a.shutdown.mu.Unlock()
		a.scheduler = scheduled.New(scheduled.Options{})
		if a.draining.Load() {
			_ = a.scheduler.StopContext(context.Background())
		}
	})
	return a.scheduler
}

func (a *App) registerPageRoutes(mux *http.ServeMux) {
	for matchPattern, route := range a.pageRoutes {
		mux.Handle(matchPattern, chainMiddleware(a.pageRouteHandler(route), route.middleware))
	}
}

func (a *App) pageRouteHandler(route registeredPageRoute) http.Handler {
	pattern := route.pattern
	handler := route.handler
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		MarkObservedRequest(r, "page", pattern)
		defer func() {
			if recovered := recover(); recovered != nil {
				err := panicError(recovered)
				log.Printf("[gosx] page render panic on %s: %v", r.URL.Path, err)
				a.renderErrorPattern(w, r, err, pattern)
			}
		}()
		ctx := newContext(r)
		ctx.Pattern = pattern
		node := handler(ctx)
		a.renderPage(w, ctx, pattern, node, "GoSX")
	})
}

func (a *App) registerAPIRoutes(mux *http.ServeMux) {
	for matchPattern, route := range a.apiRoutes {
		mux.Handle(matchPattern, chainMiddleware(a.apiRouteHandler(route), route.middleware))
	}
}

func (a *App) apiRouteHandler(route registeredAPIRoute) http.Handler {
	pattern := route.pattern
	handler := route.handler
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		MarkObservedRequest(r, "api", pattern)
		defer func() {
			if recovered := recover(); recovered != nil {
				writeJSONError(w, r, http.StatusInternalServerError, panicError(recovered), nil)
			}
		}()
		ctx := newContext(r)
		ctx.Pattern = pattern
		payload, err := handler(ctx)
		if err != nil {
			writeJSONError(w, r, errorStatus(err, ctx.status, http.StatusInternalServerError), err, ctx.Header())
			return
		}
		status := statusWithDefault(ctx.status, payload)
		// Marshal first so the ETag describes the JSON bytes the client
		// receives. A request-derived tag gave two different payloads one
		// validator, and a stale conditional request won a 304.
		body, marshalErr := marshalJSONBody(payload)
		if marshalErr != nil {
			// Keep the old behavior for an unmarshalable payload: fall back to
			// the request-derived validator and let writeJSON report the fault.
			if ApplyCacheHeaders(r, ctx.Header(), status, ctx.cache, a.Revalidator()) {
				WriteNotModified(w, ctx.Header())
				return
			}
			writeJSON(w, status, payload, ctx.Header())
			return
		}
		if ApplyCacheHeadersForBody(r, ctx.Header(), status, ctx.cache, a.Revalidator(), body) {
			WriteNotModified(w, ctx.Header())
			return
		}
		writeJSONBody(w, status, payload, body, ctx.Header())
	})
}

func (a *App) registerRedirectRoutes(mux *http.ServeMux) {
	for matchPattern, route := range a.redirects {
		pattern := route.pattern
		destination := route.destination
		status := route.status
		mux.HandleFunc(matchPattern, func(w http.ResponseWriter, r *http.Request) {
			MarkObservedRequest(r, "redirect", pattern)
			target := expandPatternValues(r, destination)
			if redirectLeavesSite(destination, target) {
				http.Error(w, "bad redirect target", http.StatusBadRequest)
				return
			}
			http.Redirect(w, r, target, status)
		})
	}
}

func (a *App) registerMountRoutes(mux *http.ServeMux) {
	for _, route := range a.mounts {
		pattern := route.pattern
		handler := route.handler
		if configurable, ok := handler.(HeadConfigurable); ok {
			decorators := append([]HeadDecorator{a.configurePageRuntime}, a.headDecorators...)
			configurable.SetHeadDecorators(decorators)
		}
		// Wired here, at Build time, rather than back in Mount — see the N3
		// ordering note on EnableNavigation and Mount. This makes
		// EnableNavigation order-independent relative to Mount: it only has
		// to run before Build.
		if a.navigation && a.hasRuntimeBuild() {
			if configurable, ok := handler.(NavigationConfigurable); ok {
				configurable.SetNavigationHead(navigationScriptWithNonce)
			}
		}
		mux.Handle(pattern, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			MarkObservedRequest(r, "mount", pattern)
			handler.ServeHTTP(w, r)
		}))
	}
}

func (a *App) buildDispatcher(mux, redirectMux, rewriteMux, mountMux *http.ServeMux) func(http.ResponseWriter, *http.Request, bool) {
	return func(w http.ResponseWriter, r *http.Request, allowRewrite bool) {
		if redirectHandled(redirectMux, w, r) {
			return
		}
		// Only inspect mounts for runtime paths; preserve explicit route precedence.
		if strings.HasPrefix(r.URL.Path, "/gosx/") && !(r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/gosx/action/")) {
			_, requestRoutePattern := mux.Handler(r)
			_, mountPattern := mountMux.Handler(r)
			mountPath := mountPattern
			if _, path, ok := strings.Cut(mountPath, " "); ok {
				mountPath = path
			}
			if (requestRoutePattern == "" || requestRoutePattern == "GET /gosx/") && strings.HasPrefix(mountPath, "/gosx/") && mountHandled(mountMux, w, r) {
				return
			}
		}
		if routeHandled(mux, w, r) {
			return
		}
		if allowRewrite && len(a.rewrites) > 0 && rewriteHandled(rewriteMux, w, r) {
			return
		}
		if a.servePublic(w, r) {
			return
		}
		if mountHandled(mountMux, w, r) {
			return
		}
		a.renderNotFound(w, r)
	}
}

func (a *App) registerRewriteRoutes(mux *http.ServeMux, dispatch func(http.ResponseWriter, *http.Request, bool)) {
	for matchPattern, route := range a.rewrites {
		pattern := route.pattern
		destination := route.destination
		mux.HandleFunc(matchPattern, func(w http.ResponseWriter, r *http.Request) {
			MarkObservedRequest(r, "rewrite", pattern)
			dispatch(w, rewriteRequest(r, expandPatternValues(r, destination)), false)
		})
	}
}

// ListenAndServe starts the HTTP server. GOSX_LISTEN_ADDR overrides the listen
// address separately from PORT and PUBLIC_URL, for example for local prerendering.
func (a *App) ListenAndServe(addr string) error {
	handler := a.Build()
	srv := &http.Server{
		Addr:              resolveListenAddr(addr),
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      45 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	a.shutdown.mu.Lock()
	if a.draining.Load() {
		a.shutdown.mu.Unlock()
		return http.ErrServerClosed
	}
	a.srv = srv
	a.shutdown.mu.Unlock()
	a.Scheduler().Start(context.Background())
	return srv.ListenAndServe()
}

func resolveListenAddr(addr string) string {
	if listenAddr := strings.TrimSpace(os.Getenv("GOSX_LISTEN_ADDR")); listenAddr != "" {
		return listenAddr
	}
	port := strings.TrimSpace(os.Getenv("PORT"))
	if port == "" {
		return addr
	}
	if host, parsedPort, ok := explicitListenHostPort(port); ok {
		return net.JoinHostPort(host, parsedPort)
	}
	return listenAddrWithPort(addr, port)
}

func explicitListenHostPort(value string) (string, string, bool) {
	host, port, err := net.SplitHostPort(strings.TrimSpace(value))
	if err != nil || strings.TrimSpace(host) == "" || strings.TrimSpace(port) == "" {
		return "", "", false
	}
	return host, port, true
}

func listenAddrWithPort(addr, port string) string {
	port = normalizedListenPort(port)
	if port == "" {
		return addr
	}
	if host, ok := listenAddrHost(addr); ok {
		return net.JoinHostPort(host, port)
	}
	return ":" + port
}

func normalizedListenPort(value string) string {
	return strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(value), ":"))
}

func listenAddrHost(addr string) (string, bool) {
	addr = strings.TrimSpace(addr)
	if addr == "" {
		return "", false
	}
	if host, _, err := net.SplitHostPort(addr); err == nil {
		return host, true
	}
	if strings.HasPrefix(addr, "[") && strings.HasSuffix(addr, "]") {
		host := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(addr, "["), "]"))
		return host, host != ""
	}
	if strings.Contains(addr, ":") {
		return "", false
	}
	return addr, true
}

// HTMLDocument renders one complete HTML5 document from a document context.
//
// The context is treated as immutable. A nonzero request-prepared Head carries
// the framework contract and remains authoritative; direct or structurally
// empty contexts receive exactly one framework-owned contract on a private
// copy. This keeps custom document wrappers composable without teaching the
// renderer to inspect or rewrite arbitrary RawHTML supplied by an application.
func HTMLDocument(doc *DocumentContext) gosx.Node {
	prepared := prepareDocumentContext(doc)
	return gosx.RawHTML(renderDocumentHTML(&prepared))
}

func prepareDocumentContext(doc *DocumentContext) DocumentContext {
	if doc == nil {
		doc = &DocumentContext{}
	}
	prepared := *doc
	headWasZero := prepared.Head.IsZero()
	prepared.Head = normalizedDocumentNode(prepared.Head)
	if !doc.documentContractPrepared || headWasZero {
		contract := documentContractNode(&prepared)
		if headWasZero {
			prepared.Head = contract
		} else {
			prepared.Head = gosx.Fragment(prepared.Head, contract)
		}
		prepared.documentContractPrepared = true
	}
	return prepared
}

func normalizedDocumentNode(node gosx.Node) gosx.Node {
	if node.IsZero() {
		return gosx.Text("")
	}
	return node
}

func renderDocumentHTML(doc *DocumentContext) string {
	if doc == nil {
		doc = &DocumentContext{}
	}
	title := doc.Title
	head := normalizedDocumentNode(doc.Head)
	body := normalizedDocumentNode(doc.Body)
	htmlAttrs := documentHTMLAttrs(doc)
	bodyAttrs := documentBodyAttrs(doc)
	// The viewport is owned and emitted by this document shell. Head remains an
	// authoritative application-owned node tree; RawHTML is an explicit
	// structure/trust escape hatch and is never parsed or rewritten here.
	headHTML := gosx.RenderHTML(HeadOutlet(head))
	bodyHTML := gosx.RenderHTML(body)
	if doc.Navigation && strings.Contains(headHTML, `data-gosx-navigation="true"`) {
		headHTML += documentCompanionScripts(bodyAttrs, body, bodyHTML, doc.Nonce)
	}

	headHTML = island.ShapeDocumentScripts(headHTML, "<html", htmlAttrs, "><body", bodyAttrs, ">", bodyHTML)

	// Pre-size the builder to roughly the static template size plus
	// the dynamic chunks. Avoids 2-3 grow doublings on a typical page.
	var b strings.Builder
	b.Grow(256 + len(title) + len(htmlAttrs) + len(bodyAttrs) +
		len(headHTML) + len(bodyHTML))

	b.WriteString("<!DOCTYPE html>\n<html")
	b.WriteString(htmlAttrs)
	b.WriteString(">\n<head>\n")
	b.WriteString("<meta charset=\"utf-8\">\n")
	b.WriteString("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n")
	b.WriteString("<title>")
	b.WriteString(html.EscapeString(title))
	b.WriteString("</title>\n")
	b.WriteString(headHTML)
	b.WriteString("\n</head>\n<body")
	b.WriteString(bodyAttrs)
	b.WriteString(">\n")
	b.WriteString(bodyHTML)
	b.WriteByte('\n')
	b.WriteString(streamTailMarker)
	b.WriteString("\n</body>\n</html>")
	return b.String()
}

// RequestID returns the per-request ID assigned by the default middleware.
func RequestID(r *http.Request) string {
	if r == nil {
		return ""
	}
	if metadata := cachedRequestMetadata(r); metadata != nil {
		return metadata.id
	}
	if id, ok := r.Context().Value(requestIDContextKey).(string); ok {
		return id
	}
	return r.Header.Get(requestIDHeader)
}

func (a *App) wrap(handler http.Handler) http.Handler {
	wrapped := handler
	for i := len(a.middleware) - 1; i >= 0; i-- {
		wrapped = a.middleware[i](wrapped)
	}
	if !a.compressionOff {
		wrapped = CompressionMiddleware()(wrapped)
	} else if a.legacyGzip {
		wrapped = GzipMiddleware()(wrapped)
	}
	if len(a.observers) > 0 {
		wrapped = ObserveHandler(wrapped, append([]RequestObserver(nil), a.observers...))
	}
	return wrapped
}

func (a *App) observeOperation(event OperationEvent) {
	if len(a.operations) == 0 {
		return
	}
	for _, observer := range a.operations {
		if observer != nil {
			observer.ObserveOperation(event)
		}
	}
}

func (a *App) renderPage(w http.ResponseWriter, ctx *Context, pattern string, body gosx.Node, defaultTitle string) {
	ctx = ensurePageContext(ctx)
	ctx.PrepareCache(ctx.Request)
	requestNonce := ctx.Nonce()
	// Drop the nonce before the render when a shared cache may store the body.
	// One stored copy reaches many clients, so a per-request nonce in that copy
	// would name a value the next client never received. documentContext drops
	// the request ID on the same rule. Keep requestNonce separately so WriteHTML
	// can also remove nonce attributes already baked into handler-created nodes.
	if ctx.cache.SharedCacheable() {
		ctx.SetNonce("")
	}
	renderedPage := a.renderPageNode(ctx, pattern, body, defaultTitle)

	// WriteHTML applies the cache headers after it renders the document, so the
	// ETag describes the body. The old pre-render check could only hash the
	// request, so two different bodies shared one validator and a stale
	// conditional request won a 304 with an empty body. A 304 now costs one
	// document render.
	WriteHTML(w, HTMLResponse{
		Status:             ctx.status,
		Headers:            ctx.Header(),
		Node:               renderedPage,
		Deferred:           ctx.deferred,
		Request:            ctx.Request,
		Cache:              ctx.cache,
		Revalidator:        a.Revalidator(),
		CacheDigestExclude: []string{requestNonce},
		Nonce:              requestNonce,
	})
}

func ensurePageContext(ctx *Context) *Context {
	if ctx == nil {
		ctx = newContext(nil)
	}
	if ctx.status == 0 {
		ctx.status = http.StatusOK
	}
	return ctx
}

// HeadDecorator returns additional content to render in the document <head>
// for a page request. The second return value reports whether there is
// anything to add — gosx.Node is a value type (no nil sentinel), so a plain
// zero-value Node can't be used to mean "nothing"; return false to contribute
// nothing for this request. Decorators run in registration order, after the
// runtime/navigation head assets (see decoratePageContext), for every page
// rendered through App.renderPage — islands, engines, hubs, and the
// framework-owned navigation runtime all reach <head> the same way
// (ctx.runtime.Head() / App.EnableNavigation()); AddHeadDecorator is the same mechanism for
// app-supplied content.
//
// This exists so an app-level concern that must appear on every page (e.g. a
// CSRF meta tag mirroring the session's token so client JS can echo it back
// on mutating requests — see m31labs.dev/gosx/session.Manager.Protect) can be
// wired ONCE at the composition root instead of edited into every page
// render function. Anonymous Token reads return empty, so this contributes no
// token to prerendered or shared HTML. Session-derived head content makes the
// response private; callers close over their own *session.Manager, as in:
//
//	app.AddHeadDecorator(func(ctx *server.Context) (gosx.Node, bool) {
//		token := sessions.Token(ctx.Request)
//		if token == "" {
//			return gosx.Node{}, false
//		}
//		return gosx.RawHTML(`<meta name="csrf-token" content="` + html.EscapeString(token) + `">`), true
//	})
type HeadDecorator func(ctx *Context) (gosx.Node, bool)

// AddHeadDecorator registers a HeadDecorator that contributes to every
// rendered page's <head>. See HeadDecorator. A nil fn is ignored.
func (a *App) AddHeadDecorator(fn HeadDecorator) {
	if fn == nil {
		return
	}
	a.headDecorators = append(a.headDecorators, fn)
}

func (a *App) decoratePageContext(ctx *Context) {
	// Runtime head emission moved into PageState.Head() (lazy, at document
	// render) so layout-registered engines reach the manifest.
	a.configurePageRuntime(ctx)
	if a.navigation && !ctx.runtimeDisabled {
		ctx.SetNavigationHead(navigationScriptWithNonce)
	}
	for _, decorate := range a.headDecorators {
		if decorate == nil {
			continue
		}
		if node, ok := decorate(ctx); ok {
			ctx.AddHead(node)
		}
	}
}

func (a *App) configurePageRuntime(ctx *Context) (gosx.Node, bool) {
	ctx.runtimeDisabled = !a.hasRuntimeBuild()
	if ctx.runtimeDisabled {
		ctx.runtimeRoot = a.effectiveRuntimeRoot()
	}
	return gosx.Node{}, false
}

func (a *App) renderPageNode(ctx *Context, pattern string, body gosx.Node, defaultTitle string) gosx.Node {
	ctx.Pattern = pattern
	// Render the body once up front so islands/engines/hubs register with the
	// page runtime before we finalize managed head assets.
	bodyHTML := gosx.RenderHTML(body)
	renderedBody := gosx.RawHTML(bodyHTML)
	a.decoratePageContext(ctx)
	// Markers matter only when navigation is emitted, which needs a runtime.
	if a.navigation && !ctx.runtimeDisabled {
		renderedBody = recordedBody(body, bodyHTML)
	}
	doc := ctx.documentContext(pattern, defaultTitle, renderedBody, a.navigation)
	switch {
	case a.document != nil:
		return a.document(doc)
	case a.layout != nil:
		head := doc.Head
		if a.navigation && !ctx.runtimeDisabled {
			head = gosx.Fragment(head, gosx.RawHTML(documentCompanionScripts("", renderedBody, bodyHTML, ctx.Nonce())))
		}
		return renderLegacyLayout(a.layout(pageTitle(ctx, pattern, defaultTitle), renderedBody), head)
	default:
		return HTMLDocument(doc)
	}
}

func renderLegacyLayout(document, extraHead gosx.Node) gosx.Node {
	rendered := gosx.RenderHTML(document)
	head := island.ShapeDocumentScripts(gosx.RenderHTML(extraHead), rendered)
	if strings.TrimSpace(head) == "" {
		return gosx.RawHTML(rendered)
	}
	closingHead := strings.Index(strings.ToLower(rendered), "</head>")
	if closingHead < 0 {
		return gosx.RawHTML(rendered)
	}
	return gosx.RawHTML(rendered[:closingHead] + head + rendered[closingHead:])
}

func pageTitle(ctx *Context, pattern string, defaultTitle string) string {
	if ctx != nil {
		if title := resolveTitle(ctx.metadata.Title); title != "" {
			return title
		}
	}
	return fallbackTitle(pattern, defaultTitle)
}

func (a *App) renderNotFound(w http.ResponseWriter, r *http.Request) {
	MarkObservedRequest(r, "not_found", "")
	if wantsJSON(r) {
		writeJSONError(w, r, http.StatusNotFound, fmt.Errorf("not found"), nil)
		return
	}

	ctx := newContext(r)
	ctx.SetStatus(http.StatusNotFound)

	var node gosx.Node
	if a.notFound != nil {
		node = a.notFound(ctx)
	} else {
		ctx.SetMetadata(Metadata{Title: Title{Absolute: "Not Found"}})
		node = defaultStatusBody("Page not found", "The requested page could not be found.")
	}
	a.renderPage(w, ctx, "", node, "Not Found")
}

func (a *App) renderErrorPattern(w http.ResponseWriter, r *http.Request, err error, pattern string) {
	MarkObservedRequest(r, "error", pattern)
	if WriteDevelopmentError(w, r, err) {
		return
	}
	if wantsJSON(r) {
		writeJSONError(w, r, errorStatus(err, 0, http.StatusInternalServerError), err, nil)
		return
	}

	ctx := newContext(r)
	ctx.Pattern = pattern
	ctx.SetStatus(errorStatus(err, 0, http.StatusInternalServerError))

	var node gosx.Node
	if a.errorPage != nil {
		node = a.errorPage(ctx, err)
	} else {
		title := http.StatusText(ctx.status)
		if title == "" {
			title = "Server Error"
		}
		ctx.SetMetadata(Metadata{Title: Title{Absolute: title}})
		node = defaultStatusBody(title, defaultErrorMessage(err, r))
	}
	a.renderPage(w, ctx, pattern, node, http.StatusText(ctx.status))
}

func (a *App) servePublic(w http.ResponseWriter, r *http.Request) bool {
	if a.publicDir == "" {
		return false
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}

	if r.URL.Path == "" || r.URL.Path == "/" {
		return false
	}

	fsPath, ok := bundlepolicy.PublicPath(a.publicDir, r.URL.Path, a.publicPolicy.AllowPublic, a.publicPolicy.Exclude)
	if !ok {
		return false
	}
	cleanPath := path.Clean("/" + r.URL.Path)

	MarkObservedRequest(r, "public", cleanPath)
	// Build-manifest stylesheet copies have content-hashed filenames. Legacy
	// application-versioned URLs also opt into immutable caching. Plain public
	// URLs revalidate because their contents may change between deployments.
	if strings.EqualFold(filepath.Ext(fsPath), ".webmanifest") {
		w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
	} else if contentType := mediatype.ForServing(filepath.Ext(fsPath)); contentType != "" {
		w.Header().Set("Content-Type", contentType)
	}
	if r.URL.Query().Get("v") != "" || a.isHashedPublicAsset(cleanPath) {
		httpcache.MarkImmutableAsset(w, r)
	} else {
		w.Header().Set("Cache-Control", "public, max-age=0, must-revalidate")
	}
	if !a.compressionOff && serveCompressedFile(w, r, fsPath, func(ext string) (string, bool) {
		return bundlepolicy.PublicPath(a.publicDir, r.URL.Path+ext, a.publicPolicy.AllowPublic, a.publicPolicy.Exclude)
	}) {
		return true
	}
	http.ServeFile(w, r, fsPath)
	return true
}

func (a *App) hasRoute(pattern string) bool {
	matchPattern := normalizePattern(pattern)
	if _, ok := a.pageRoutes[matchPattern]; ok {
		return true
	}
	_, ok := a.apiRoutes[matchPattern]
	return ok
}

func (a *App) effectiveImageDir() string {
	if strings.TrimSpace(a.imageDir) != "" {
		return a.imageDir
	}
	return a.publicDir
}

func healthHandler(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
}

func (a *App) readyHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	report := ReadinessReport{OK: true}
	if a.draining.Load() {
		report.OK = false
		a.cacheReadiness(false, nil)
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(report)
		return
	}
	for _, entry := range a.readyChecks {
		if entry.check == nil {
			continue
		}
		result := ReadinessCheckResult{
			Name: normalizeReadyCheckName(entry.name),
			OK:   true,
		}
		if err := entry.evaluate(r.Context()); err != nil {
			report.OK = false
			result.OK = false
			result.Error = http.StatusText(http.StatusServiceUnavailable)
			report.RequestID = RequestID(r)
			if err != errReadyCheckPanicked {
				log.Printf("[gosx] readiness check %s failed (request %s): %v", result.Name, report.RequestID, err)
			}
		}
		report.Checks = append(report.Checks, result)
	}
	a.cacheReadiness(report.OK, report.Checks)
	if !report.OK {
		w.WriteHeader(http.StatusServiceUnavailable)
	}
	_ = json.NewEncoder(w).Encode(report)
}

func (a *App) requestIDMiddleware() Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			metadata := cachedRequestMetadata(r)
			if metadata == nil {
				id := r.Header.Get(requestIDHeader)
				if id == "" {
					id = nextRequestID()
				}
				peer := requestPeer(r.RemoteAddr)
				metadata = &requestMetadata{id: id, peer: peer, client: a.trustedProxies.resolve(peer, r.Header)}
				if state, ok := r.Context().Value(requestObservationContextKey).(*requestObservation); ok {
					state.metadata = metadata
				}
				ctx := context.WithValue(r.Context(), requestIDContextKey, metadata)
				r = r.WithContext(ctx)
			}
			w.Header().Set(requestIDHeader, metadata.id)
			next.ServeHTTP(w, r)
		})
	}
}

func recoveryMiddleware() Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				if recovered := recover(); recovered != nil {
					log.Printf("[gosx] unhandled panic on %s: %v", r.URL.Path, recovered)
					writePanic(w, r, recovered)
				}
			}()
			next.ServeHTTP(w, r)
		})
	}
}

func nextRequestID() string {
	seq := atomic.AddUint64(&requestSeq, 1)
	// Direct string concatenation with strconv avoids the fmt.Sprintf
	// format-state scratch buffer that would otherwise allocate per call.
	// nextRequestID is on the hot path via requestIDMiddleware: every
	// wrapped request assigns one.
	var b strings.Builder
	b.Grow(32)
	b.WriteString("gosx-")
	b.WriteString(strconv.FormatInt(time.Now().UnixNano(), 10))
	b.WriteByte('-')
	b.WriteString(strconv.FormatUint(seq, 10))
	return b.String()
}

func statusWithDefault(status int, payload any) int {
	if status != 0 {
		return status
	}
	if payload == nil {
		return http.StatusNoContent
	}
	return http.StatusOK
}

func errorStatus(err error, fallback int, defaultStatus int) int {
	if status := statusFromError(err); status != 0 {
		return status
	}
	return firstNonZeroStatus(fallback, defaultStatus)
}

func statusFromError(err error) int {
	if err == nil {
		return 0
	}
	var sc statusCoder
	if errors.As(err, &sc) {
		return sc.StatusCode()
	}
	return 0
}

func firstNonZeroStatus(values ...int) int {
	for _, value := range values {
		if value != 0 {
			return value
		}
	}
	return 0
}

func writeJSON(w http.ResponseWriter, status int, payload any, headers http.Header) {
	copyHeaders(w.Header(), headers)
	if payload == nil {
		w.WriteHeader(status)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

// marshalJSONBody encodes a payload into the exact bytes writeJSONBody sends.
// It exists so a caller can hash the body before it writes the headers. An empty
// slice stands for the no-body response that a nil payload produces.
func marshalJSONBody(payload any) ([]byte, error) {
	if payload == nil {
		return []byte{}, nil
	}
	return json.Marshal(payload)
}

// writeJSONBody writes an already-marshaled payload. It appends the trailing
// newline that json.Encoder writes, so the wire bytes match writeJSON.
func writeJSONBody(w http.ResponseWriter, status int, payload any, body []byte, headers http.Header) {
	copyHeaders(w.Header(), headers)
	if payload == nil {
		w.WriteHeader(status)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(body)
	_, _ = w.Write([]byte{'\n'})
}

func writeJSONError(w http.ResponseWriter, r *http.Request, status int, err error, headers http.Header) {
	message := http.StatusText(status)
	payload := map[string]any{"error": message}
	if status >= 500 {
		log.Printf("[gosx] request %s failed (%d): %v", RequestID(r), status, err)
		if id := RequestID(r); id != "" {
			payload["requestID"] = id
		}
	} else if err != nil && err.Error() != "" {
		payload["error"] = err.Error()
	}
	writeJSON(w, status, payload, headers)
}

func writePanic(w http.ResponseWriter, r *http.Request, recovered any) {
	message := http.StatusText(http.StatusInternalServerError)
	if wantsJSON(r) {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": message}, nil)
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	http.Error(w, message, http.StatusInternalServerError)
}

func wantsJSON(r *http.Request) bool {
	if r == nil {
		return false
	}
	if strings.HasPrefix(r.URL.Path, "/api/") {
		return true
	}
	return jsonAcceptedMediaType(r.Header.Get("Accept")) && !htmlAcceptedMediaType(r.Header.Get("Accept"))
}

func jsonAcceptedMediaType(accept string) bool {
	for _, mediaType := range acceptMediaTypes(accept) {
		if mediaType == "application/json" || strings.HasSuffix(mediaType, "+json") {
			return true
		}
	}
	return false
}

func htmlAcceptedMediaType(accept string) bool {
	for _, mediaType := range acceptMediaTypes(accept) {
		if mediaType == "text/html" || mediaType == "application/xhtml+xml" {
			return true
		}
	}
	return false
}

func acceptMediaTypes(accept string) []string {
	parts := strings.Split(accept, ",")
	mediaTypes := make([]string, 0, len(parts))
	for _, part := range parts {
		mediaType, _, _ := strings.Cut(strings.ToLower(strings.TrimSpace(part)), ";")
		mediaType = strings.TrimSpace(mediaType)
		if mediaType == "" {
			continue
		}
		mediaTypes = append(mediaTypes, mediaType)
	}
	return mediaTypes
}

func defaultStatusBody(title string, message string) gosx.Node {
	return gosx.El("main", gosx.Attrs(gosx.Attr("style", "font-family: sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1.5rem; line-height: 1.5")),
		gosx.El("h1", gosx.Text(title)),
		gosx.El("p", gosx.Text(message)),
	)
}

func defaultErrorMessage(err error, r *http.Request) string {
	requestID := RequestID(r)
	if requestID == "" {
		return "The server encountered an unexpected error."
	}
	return fmt.Sprintf("The server encountered an unexpected error. Request ID: %s", requestID)
}

func panicError(recovered any) error {
	if err, ok := recovered.(error); ok {
		return err
	}
	return fmt.Errorf("%v", recovered)
}

func fallbackTitle(pattern, defaultTitle string) string {
	if title := displayPattern(pattern); title != "" {
		return title
	}
	return defaultTitle
}

func normalizePattern(pattern string) string {
	fields := strings.Fields(pattern)
	if normalized, ok := normalizedRootPattern(fields); ok {
		return normalized
	}
	return strings.TrimSpace(pattern)
}

func normalizeRedirectPattern(pattern string) string {
	normalized := normalizePattern(pattern)
	fields := strings.Fields(normalized)
	if len(fields) == 0 {
		return normalized
	}
	pathPattern := fields[len(fields)-1]
	if !strings.HasSuffix(pathPattern, "/") {
		return normalized
	}
	fields[len(fields)-1] = pathPattern + "{$}"
	return strings.Join(fields, " ")
}

func normalizedRootPattern(fields []string) (string, bool) {
	if len(fields) == 1 && fields[0] == "/" {
		return "/{$}", true
	}
	if len(fields) == 2 && fields[1] == "/" {
		return fields[0] + " /{$}", true
	}
	return "", false
}

// pathParamPattern matches {name} and the multi-segment wildcard {name...}.
var pathParamPattern = regexp.MustCompile(`\{([a-zA-Z0-9_]+)(\.\.\.)?\}`)

// expandPatternValues substitutes request path values into a redirect or
// rewrite destination. r.PathValue returns the unescaped segment, so every
// value is escaped for the part of the URL it lands in: the host, the path
// (each segment of a {name...} wildcard is escaped separately and the slashes
// between them are kept), or the query and fragment. An escaped value cannot
// add a path separator, query, or host to the destination.
func expandPatternValues(r *http.Request, target string) string {
	if r == nil || target == "" {
		return target
	}
	hostStart, hostEnd := destinationHostSpan(target)
	queryStart := strings.IndexAny(target, "?#")
	var out strings.Builder
	last := 0
	for _, loc := range pathParamPattern.FindAllStringSubmatchIndex(target, -1) {
		start, end := loc[0], loc[1]
		name := target[loc[2]:loc[3]]
		// A name is multi-segment when the matched route pattern declares it
		// as {name...}; the destination may write it as {name} or {name...}.
		wildcard := loc[4] >= 0 || strings.Contains(r.Pattern, "{"+name+"...}")
		value := r.PathValue(name)
		if value == "" {
			continue
		}
		out.WriteString(target[last:start])
		last = end
		switch {
		case start >= hostStart && start < hostEnd:
			out.WriteString(url.QueryEscape(value))
		case queryStart >= 0 && start > queryStart:
			out.WriteString(url.QueryEscape(value))
		case wildcard:
			parts := strings.Split(value, "/")
			for i, part := range parts {
				parts[i] = url.PathEscape(part)
			}
			out.WriteString(strings.Join(parts, "/"))
		default:
			out.WriteString(url.PathEscape(value))
		}
	}
	out.WriteString(target[last:])
	return out.String()
}

// destinationHostSpan returns the byte range of the authority in a
// destination such as "https://example.com/x", or an empty range.
func destinationHostSpan(target string) (int, int) {
	idx := strings.Index(target, "://")
	if idx <= 0 {
		return 0, 0
	}
	for _, c := range target[:idx] {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '+' || c == '-' || c == '.') {
			return 0, 0
		}
	}
	start := idx + 3
	end := len(target)
	if i := strings.IndexAny(target[start:], "/?#"); i >= 0 {
		end = start + i
	}
	return start, end
}

// redirectLeavesSite reports whether a destination the app wrote as a local
// path (one slash, not "//" or "/\") became a protocol-relative URL after
// substitution. Browsers read "//host" and "/\host" as another host.
func redirectLeavesSite(written, expanded string) bool {
	if !strings.HasPrefix(written, "/") || startsWithAuthorityMarker(written) {
		return false
	}
	return startsWithAuthorityMarker(expanded)
}

func startsWithAuthorityMarker(s string) bool {
	if len(s) < 2 || s[0] != '/' {
		return false
	}
	if s[1] == '/' || s[1] == '\\' {
		return true
	}
	if len(s) >= 4 && s[1] == '%' {
		switch strings.ToLower(s[2:4]) {
		case "2f", "5c":
			return true
		}
	}
	return false
}

func rewriteRequest(r *http.Request, destination string) *http.Request {
	if r == nil {
		return nil
	}
	clone := r.Clone(r.Context())
	if destination == "" {
		return clone
	}
	parsed, err := url.Parse(destination)
	if err != nil {
		clone.URL.Path = destination
		clone.URL.RawPath = destination
		clone.RequestURI = destination
		return clone
	}
	if parsed.Path != "" {
		clone.URL.Path = parsed.Path
		clone.URL.RawPath = parsed.EscapedPath()
	}
	clone.URL.RawQuery = parsed.RawQuery
	if parsed.Fragment != "" {
		clone.URL.Fragment = parsed.Fragment
	}
	requestURI := clone.URL.Path
	if clone.URL.RawQuery != "" {
		requestURI += "?" + clone.URL.RawQuery
	}
	clone.RequestURI = requestURI
	return clone
}

func displayPattern(pattern string) string {
	fields := strings.Fields(pattern)
	switch len(fields) {
	case 0:
		return ""
	case 1:
		return strings.ReplaceAll(fields[0], "{$}", "")
	default:
		return strings.ReplaceAll(fields[len(fields)-1], "{$}", "")
	}
}

func copyHeaders(dst, src http.Header) {
	for key, values := range src {
		for _, value := range values {
			dst.Add(key, value)
		}
	}
}

func chainMiddleware(handler http.Handler, middleware []Middleware) http.Handler {
	wrapped := handler
	for i := len(middleware) - 1; i >= 0; i-- {
		if middleware[i] == nil {
			continue
		}
		wrapped = middleware[i](wrapped)
	}
	return wrapped
}

// muxMatched reports whether mux holds a registered pattern for the request.
//
// WHY it exists: the dispatcher must know whether a route matched before the
// handler runs. Reading the recorded status instead made a handler-set 404 or
// 405 look like "no route matched", and it forced the response through a
// buffer, which stops streaming and hides http.Hijacker. http.ServeMux answers
// the same question directly and returns an empty pattern only for the handlers
// it synthesizes itself: not found, method not allowed, and path cleanup.
func muxMatched(mux *http.ServeMux, r *http.Request) bool {
	_, pattern := mux.Handler(r)
	return pattern != ""
}

func routeHandled(mux *http.ServeMux, w http.ResponseWriter, r *http.Request) bool {
	if muxMatched(mux, r) {
		// A registered route owns the response. Serve straight to the client so
		// the handler can flush a streamed shell and upgrade the connection.
		mux.ServeHTTP(w, r)
		return true
	}
	rec := newInterceptResponseWriter(w)
	mux.ServeHTTP(rec, r)
	if rec.escaped() {
		return true
	}
	switch rec.statusCode {
	case 0, http.StatusNotFound:
		return false
	default:
		rec.commit()
		return true
	}
}

func mountHandled(mux *http.ServeMux, w http.ResponseWriter, r *http.Request) bool {
	if !muxMatched(mux, r) {
		return false
	}
	// Dispatch through mux.ServeHTTP, not the handler pulled off mux.Handler:
	// Handler's own doc comment says it "does not populate named path
	// wildcards, so r.PathValue will always return the empty string." A
	// mount pattern with a wildcard segment, e.g. "GET /avatars/{teamID}.png",
	// needs ServeHTTP's internal findHandler call, which sets r.pat and
	// r.matches before invoking the handler. muxMatched still does the
	// match/no-match check via Handler(r), matching the no-match fall-through
	// contract used by routeHandled, redirectHandled and rewriteHandled.
	mux.ServeHTTP(w, r)
	return true
}

func redirectHandled(mux *http.ServeMux, w http.ResponseWriter, r *http.Request) bool {
	if muxMatched(mux, r) {
		mux.ServeHTTP(w, r)
		return true
	}
	rec := newInterceptResponseWriter(w)
	mux.ServeHTTP(rec, r)
	if rec.escaped() {
		return true
	}
	switch {
	case rec.statusCode >= 300 && rec.statusCode < 400:
		rec.commit()
		return true
	default:
		return false
	}
}

func rewriteHandled(mux *http.ServeMux, w http.ResponseWriter, r *http.Request) bool {
	if muxMatched(mux, r) {
		mux.ServeHTTP(w, r)
		return true
	}
	rec := newInterceptResponseWriter(w)
	mux.ServeHTTP(rec, r)
	if rec.escaped() {
		return true
	}
	switch rec.statusCode {
	case 0, http.StatusNotFound, http.StatusMethodNotAllowed:
		return false
	default:
		rec.commit()
		return true
	}
}

// interceptResponseWriter buffers a response so the dispatcher can drop it and
// try the next stage.
//
// It forwards Flush, Hijack and Unwrap to the real writer. A handler that
// streams or upgrades the connection must reach the network, so the first such
// call commits the buffered bytes and switches to direct writes. escaped
// reports that switch, and the dispatcher then treats the request as handled.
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
