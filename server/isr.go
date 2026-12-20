package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/andybalholm/brotli"
	"m31labs.dev/gosx/action"
	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/internal/basepath"
	"m31labs.dev/gosx/internal/httpcompress"
	"m31labs.dev/gosx/session"
)

type isrBypassContextKey struct{}

// WithISRBypass marks ctx so ISR skips cached static artifacts for trusted
// internal middleware routes. External HTTP headers cannot set this marker.
func WithISRBypass(ctx context.Context) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, isrBypassContextKey{}, true)
}

// HasISRBypass reports whether r carries a trusted WithISRBypass context marker.
func HasISRBypass(r *http.Request) bool {
	if r == nil {
		return false
	}
	v, _ := r.Context().Value(isrBypassContextKey{}).(bool)
	return v
}

func withISRBypass(ctx context.Context) context.Context {
	return WithISRBypass(ctx)
}

func hasISRBypass(r *http.Request) bool {
	return HasISRBypass(r)
}

type isrConfig struct {
	root      string
	staticDir string
	pages     map[string]isrRoute

	mu                        sync.Mutex
	store                     ISRStore
	actionMiddlewareInstalled bool
	waitersMu                 sync.Mutex
	waiters                   map[string]chan struct{}
	variantsMu                sync.RWMutex
	variants                  map[isrVariantKey]isrVariants
}

type isrVariantKey struct{ staticDir, path, file string }

type isrVariants struct {
	modTime        time.Time
	body, br, gzip []byte
}

func (a isrArtifact) variantKey() isrVariantKey {
	return isrVariantKey{a.staticDir, a.page.Path, a.page.File}
}

func precompressISR(body []byte, headers http.Header) isrVariants {
	contentType := headers.Get("Content-Type")
	if contentType == "" {
		contentType = http.DetectContentType(body)
	}
	if len(body) < httpcompress.MinimumSize || !httpcompress.Compressible(contentType) ||
		headers.Get("Content-Encoding") != "" || len(headers.Values("Set-Cookie")) != 0 ||
		headers.Get("Content-Range") != "" || hasNonceAttribute(body) || isrNoncePolicy(headers) {
		return isrVariants{}
	}
	var br, gz bytes.Buffer
	bw := brotli.NewWriterLevel(&br, 9)
	if _, err := bw.Write(body); err != nil {
		return isrVariants{}
	}
	if err := bw.Close(); err != nil {
		return isrVariants{}
	}
	gw := gzip.NewWriter(&gz)
	if _, err := gw.Write(body); err != nil {
		return isrVariants{}
	}
	if err := gw.Close(); err != nil {
		return isrVariants{}
	}
	return isrVariants{body: bytes.Clone(body), br: br.Bytes(), gzip: gz.Bytes()}
}

func isrNoncePolicy(h http.Header) bool {
	for _, name := range []string{"Content-Security-Policy", "Content-Security-Policy-Report-Only"} {
		for _, value := range h.Values(name) {
			if strings.Contains(strings.ToLower(value), "nonce-") {
				return true
			}
		}
	}
	return false
}

type isrManifest struct {
	BasePath string     `json:"basePath,omitempty"`
	Pages    []string   `json:"pages"`
	Routes   []isrRoute `json:"routes,omitempty"`
}

type isrRoute struct {
	Path              string   `json:"path"`
	File              string   `json:"file"`
	RevalidateSeconds int64    `json:"revalidateSeconds,omitempty"`
	Tags              []string `json:"tags,omitempty"`
}

type isrArtifact struct {
	page       isrRoute
	bundleRoot string
	staticDir  string
	store      ISRStore
	modTime    time.Time
	body       []byte
}

// EnableISR serves prerendered HTML from static export output and refreshes it
// in the background when a revalidation window or explicit invalidation marks a
// page stale. It also installs automatic action-commit tag invalidation so any
// committed action emitting X-GoSX-Invalidate-Tags invalidates matching ISR
// route tags.
func (a *App) EnableISR() {
	if a == nil {
		return
	}
	if a.isr == nil {
		a.isr = &isrConfig{store: a.ISRStore()}
	} else if a.isr.store == nil {
		a.isr.store = a.ISRStore()
	}
	a.isr.mu.Lock()
	installMW := !a.isr.actionMiddlewareInstalled
	if installMW {
		a.isr.actionMiddlewareInstalled = true
	}
	a.isr.mu.Unlock()
	if installMW {
		a.Use(a.isrActionTagMiddleware())
	}
}

// InvalidateISRTags invalidates every ISR tag in tags on the app's Revalidator
// and returns the sorted list of loaded ISR route paths whose isrRoute.Tags
// reference any invalidated tag.
func (a *App) InvalidateISRTags(tags ...string) []string {
	if a == nil {
		return nil
	}
	cleaned := compactStrings(tags)
	if len(cleaned) == 0 {
		return nil
	}
	tagSet := make(map[string]struct{}, len(cleaned))
	for _, tag := range cleaned {
		tagSet[tag] = struct{}{}
		a.RevalidateTag(tag)
	}
	if a.isr == nil {
		return nil
	}
	_ = a.isr.load(a.effectiveRuntimeRoot())
	a.isr.mu.Lock()
	var matched []string
	for _, route := range a.isr.pages {
		for _, rTag := range route.Tags {
			if _, ok := tagSet[rTag]; ok {
				matched = append(matched, route.Path)
				break
			}
		}
	}
	a.isr.mu.Unlock()
	sort.Strings(matched)
	for _, routePath := range matched {
		a.observeOperation(OperationEvent{
			Component: "isr",
			Operation: "invalidate-tag",
			Target:    routePath,
			Status:    "ok",
		})
	}
	return matched
}

// MountActionRegistry wires reg's TagInvalidator to a and mounts it at pattern
// (defaulting to "/gosx/action/").
func (a *App) MountActionRegistry(pattern string, reg *action.Registry) {
	if a == nil || reg == nil {
		return
	}
	reg.SetInvalidator(a)
	mountActionHTTPHandler(a, pattern, "/gosx/action/", reg)
}

// MountTypedAction wires a typed action's TagInvalidator to a and mounts it at
// pattern (defaulting to "/gosx/action/<name>").
func MountTypedAction[In, Out any](a *App, pattern string, act *action.Typed[In, Out]) {
	if a == nil || act == nil {
		return
	}
	act.SetInvalidator(a)
	mountActionHTTPHandler(a, pattern, "/gosx/action/"+act.Name(), act)
}

func mountActionHTTPHandler(a *App, pattern, fallback string, handler http.Handler) {
	pattern = strings.TrimSpace(pattern)
	if pattern == "" {
		pattern = fallback
	}
	cleanPath := strings.TrimPrefix(pattern, "POST ")
	cleanPath = strings.TrimSpace(cleanPath)
	// App.buildDispatcher sends POST /gosx/action/* to mux first where GET /gosx/
	// returns 405; intercept exact/prefix /gosx/action/ routes via App middleware
	// while using a.Mount for all other paths.
	if strings.HasPrefix(cleanPath, "/gosx/action/") {
		isPrefix := strings.HasSuffix(cleanPath, "/")
		a.Use(func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r != nil && r.Method == http.MethodPost {
					if (isPrefix && strings.HasPrefix(r.URL.Path, cleanPath)) || (!isPrefix && r.URL.Path == cleanPath) {
						MarkObservedRequest(r, "action", cleanPath)
						handler.ServeHTTP(w, r)
						return
					}
				}
				if next != nil {
					next.ServeHTTP(w, r)
				}
			})
		})
		return
	}
	a.Mount(pattern, handler)
}

func (a *App) isrActionTagMiddleware() Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if next == nil {
				return
			}
			if r == nil || (r.Method != http.MethodPost && r.Method != http.MethodPut && r.Method != http.MethodPatch && r.Method != http.MethodDelete) {
				next.ServeHTTP(w, r)
				return
			}
			iw := &isrTagInterceptWriter{ResponseWriter: w}
			next.ServeHTTP(iw, r)
			status := iw.status
			if status == 0 {
				status = http.StatusOK
			}
			if status >= 200 && status < 400 {
				if raw := w.Header().Get(action.InvalidateTagsHeader); raw != "" {
					a.InvalidateISRTags(strings.Split(raw, ",")...)
				}
			}
		})
	}
}

type isrTagInterceptWriter struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (w *isrTagInterceptWriter) WriteHeader(statusCode int) {
	if !w.wroteHeader {
		w.status = statusCode
		w.wroteHeader = true
	}
	w.ResponseWriter.WriteHeader(statusCode)
}

func (w *isrTagInterceptWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.status = http.StatusOK
		w.wroteHeader = true
	}
	return w.ResponseWriter.Write(p)
}

func (w *isrTagInterceptWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *isrTagInterceptWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (a *App) maybeServeISR(w http.ResponseWriter, r *http.Request, dispatch func(http.ResponseWriter, *http.Request, bool)) bool {
	if !a.shouldAttemptISR(r, dispatch) {
		return false
	}
	if !a.isr.load(a.effectiveRuntimeRoot()) {
		return false
	}

	artifact, ok := a.isr.artifact(r.URL.Path)
	if !ok {
		return false
	}
	// Prerendered export HTML carries links relative to the page's directory,
	// which only resolve correctly when the served URL ends in a trailing
	// slash. Canonicalize ISR pages to their trailing-slash URL so relative
	// links work the same on the origin as they do on static hosts.
	if artifact.page.Path != "/" && !strings.HasSuffix(r.URL.Path, "/") {
		target := r.URL.Path + "/"
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		http.Redirect(w, r, target, http.StatusMovedPermanently)
		return true
	}
	artifact, mode, ok := a.prepareISRArtifact(r.Context(), artifact, dispatch)
	if !ok {
		return false
	}
	a.isr.serve(w, r, artifact, mode, !a.compressionOff)
	return true
}

// isrOriginRequest maps an exported trailing-slash URL back to its origin
// route when the request bypasses static HTML or an artifact cannot be served.
func (a *App) isrOriginRequest(r *http.Request) *http.Request {
	if a == nil || a.isr == nil || r == nil || r.URL == nil ||
		(r.Method != http.MethodGet && r.Method != http.MethodHead) ||
		r.URL.Path == "/" || !strings.HasSuffix(r.URL.Path, "/") {
		return r
	}
	if !a.isr.load(a.effectiveRuntimeRoot()) {
		return r
	}
	artifact, ok := a.isr.artifact(r.URL.Path)
	if !ok || artifact.page.Path == r.URL.Path {
		return r
	}
	destination := artifact.page.Path
	if r.URL.RawQuery != "" {
		destination += "?" + r.URL.RawQuery
	}
	return rewriteRequest(r, destination)
}

func (a *App) shouldAttemptISR(r *http.Request, dispatch func(http.ResponseWriter, *http.Request, bool)) bool {
	if a == nil || a.isr == nil || r == nil || dispatch == nil {
		return false
	}
	// A previous export must not hide current source or its freshly staged
	// runtime metadata while the development server is running.
	if os.Getenv("GOSX_DEV") == "1" {
		return false
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	if hasISRBypass(r) {
		return false
	}
	// ISR artifacts are keyed by path only, with no locale dimension. When
	// locale middleware has selected a locale (including via a stripped
	// prefix), serving the path-only artifact could return another
	// language's page, so let the origin render this request.
	if RequestLocale(r) != "" {
		return false
	}
	// Static HTML is the anonymous representation. Session visitors must
	// render their own token, flash state and identity through the origin.
	if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" || session.HasState(r) {
		return false
	}
	return acceptsHTML(r)
}

func (a *App) prepareISRArtifact(ctx context.Context, artifact isrArtifact, dispatch func(http.ResponseWriter, *http.Request, bool)) (isrArtifact, string, bool) {
	info, err := artifact.store.StatArtifact(artifact.staticDir, artifact.page.Path, artifact.page.File)
	switch {
	case err == nil:
		artifact.modTime = info.ModTime
		return a.isrServeArtifact(artifact, dispatch)
	case !errors.Is(err, ErrISRArtifactNotFound):
		return isrArtifact{}, "", false
	}
	return a.regenerateISRArtifact(ctx, artifact, dispatch)
}

func (a *App) isrServeArtifact(artifact isrArtifact, dispatch func(http.ResponseWriter, *http.Request, bool)) (isrArtifact, string, bool) {
	mode := "HIT"
	if a.isr.stale(artifact, a.Revalidator()) {
		stored, err := artifact.store.ReadArtifact(artifact.staticDir, artifact.page.Path, artifact.page.File)
		if err != nil {
			return isrArtifact{}, "", false
		}
		artifact.body = stored.Body
		artifact.modTime = stored.ModTime
		mode = "STALE"
		a.isr.refresh(artifact, a.Revalidator(), dispatch, a.observeOperation)
	}
	return artifact, mode, true
}

// isrColdStartWait bounds how long a request waits for another request to
// generate the first artifact. A page render that runs longer than this makes
// the waiter render the page itself, which costs work but always answers.
const isrColdStartWait = 5 * time.Second

// isrColdStartPoll is the fallback interval between artifact checks while
// waiting on a cross-process lease; in-process concurrent misses wake via channel.
const isrColdStartPoll = 25 * time.Millisecond

func (c *isrConfig) waiterKey(artifact isrArtifact) string {
	return artifact.bundleRoot + "\x00" + artifact.page.Path
}

func (c *isrConfig) beginWaiter(artifact isrArtifact) chan struct{} {
	if c == nil {
		return nil
	}
	ch := make(chan struct{})
	c.waitersMu.Lock()
	if c.waiters == nil {
		c.waiters = make(map[string]chan struct{})
	}
	c.waiters[c.waiterKey(artifact)] = ch
	c.waitersMu.Unlock()
	return ch
}

func (c *isrConfig) endWaiter(artifact isrArtifact, ch chan struct{}) {
	if c == nil || ch == nil {
		return
	}
	key := c.waiterKey(artifact)
	c.waitersMu.Lock()
	if c.waiters[key] == ch {
		delete(c.waiters, key)
	}
	c.waitersMu.Unlock()
	close(ch)
}

func (c *isrConfig) currentWaiter(artifact isrArtifact) chan struct{} {
	if c == nil {
		return nil
	}
	c.waitersMu.Lock()
	ch := c.waiters[c.waiterKey(artifact)]
	c.waitersMu.Unlock()
	return ch
}

// regenerateISRArtifact produces the first artifact for a page.
//
// It takes the same refresh lease that the stale-while-revalidate path takes.
// Without the lease every concurrent cold request rendered the page: 40
// concurrent requests produced 11 full renders in a measurement. A request that
// does not win the lease waits for the winner and then serves the shared
// artifact.
func (a *App) regenerateISRArtifact(ctx context.Context, artifact isrArtifact, dispatch func(http.ResponseWriter, *http.Request, bool)) (isrArtifact, string, bool) {
	if artifact.store == nil {
		return isrArtifact{}, "", false
	}
	lease, acquired, err := artifact.store.AcquireRefresh(artifact.bundleRoot, artifact.page.Path)
	if err != nil {
		return isrArtifact{}, "", false
	}
	if !acquired {
		return a.awaitISRArtifact(ctx, artifact)
	}
	waiter := a.isr.beginWaiter(artifact)
	defer func() {
		a.isr.endWaiter(artifact, waiter)
		if lease != nil {
			_ = lease.Release()
		}
	}()

	// Another request may have finished between the initial cache lookup and
	// this lease acquisition. Reuse its artifact instead of rendering twice.
	if info, err := artifact.store.StatArtifact(artifact.staticDir, artifact.page.Path, artifact.page.File); err == nil {
		artifact.modTime = info.ModTime
		return a.isrServeArtifact(artifact, dispatch)
	} else if !errors.Is(err, ErrISRArtifactNotFound) {
		return isrArtifact{}, "", false
	}

	started := time.Now()
	info, err := a.isr.regenerateCtx(ctx, artifact, lease, a.Revalidator(), dispatch)
	if err != nil {
		a.observeOperation(OperationEvent{
			Component: "isr",
			Operation: "regenerate",
			Target:    artifact.page.Path,
			Status:    "error",
			Duration:  time.Since(started),
			Error:     err.Error(),
		})
		return isrArtifact{}, "", false
	}
	a.observeOperation(OperationEvent{
		Component: "isr",
		Operation: "regenerate",
		Target:    artifact.page.Path,
		Status:    "ok",
		Duration:  time.Since(started),
	})
	artifact.modTime = info.ModTime
	return artifact, "MISS", true
}

// awaitISRArtifact waits for another request to write the first artifact.
//
// It reports false on timeout or cancellation. The caller then falls through to
// a dynamic render, which answers the request without the cached artifact.
func (a *App) awaitISRArtifact(ctx context.Context, artifact isrArtifact) (isrArtifact, string, bool) {
	timer := time.NewTimer(isrColdStartWait)
	defer timer.Stop()
	ticker := time.NewTicker(isrColdStartPoll)
	defer ticker.Stop()
	for {
		info, err := artifact.store.StatArtifact(artifact.staticDir, artifact.page.Path, artifact.page.File)
		if err == nil {
			artifact.modTime = info.ModTime
			return artifact, "MISS", true
		}
		if !errors.Is(err, ErrISRArtifactNotFound) {
			return isrArtifact{}, "", false
		}
		waiter := a.isr.currentWaiter(artifact)
		var ctxDone <-chan struct{}
		if ctx != nil {
			ctxDone = ctx.Done()
		}
		select {
		case <-ctxDone:
			return isrArtifact{}, "", false
		case <-timer.C:
			return isrArtifact{}, "", false
		case <-waiter:
		case <-ticker.C:
		}
	}
}

func acceptsHTML(r *http.Request) bool {
	if r == nil {
		return false
	}
	accept := strings.TrimSpace(r.Header.Get("Accept"))
	if accept == "" {
		return true
	}
	return strings.Contains(accept, "text/html") || strings.Contains(accept, "*/*")
}

func (c *isrConfig) load(root string) bool {
	bundleRoot, manifestPath, staticDir, ok := c.resolvedBundle(root)
	if !ok {
		return false
	}
	if c.reuseLoadedBundle(bundleRoot) {
		return true
	}
	pages, ok := loadISRPages(manifestPath)
	if !ok {
		return false
	}
	c.storeBundle(bundleRoot, staticDir, pages)
	return true
}

func (c *isrConfig) resolvedBundle(root string) (bundleRoot string, manifestPath string, staticDir string, ok bool) {
	if c == nil {
		return "", "", "", false
	}
	root = strings.TrimSpace(root)
	if root == "" {
		return "", "", "", false
	}
	bundleRoot, manifestPath, staticDir = resolveISRBundleRoot(root)
	if bundleRoot == "" || manifestPath == "" || staticDir == "" {
		return "", "", "", false
	}
	return bundleRoot, manifestPath, staticDir, true
}

func (c *isrConfig) reuseLoadedBundle(bundleRoot string) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.root == bundleRoot && len(c.pages) > 0
}

func loadISRPages(manifestPath string) (map[string]isrRoute, bool) {
	manifest, err := readISRManifest(manifestPath)
	if err != nil {
		return nil, false
	}
	pages := normalizeISRRoutes(routesForISRManifest(manifest))
	return pages, len(pages) > 0
}

func readISRManifest(manifestPath string) (isrManifest, error) {
	manifestData, err := os.ReadFile(manifestPath)
	if err != nil {
		return isrManifest{}, err
	}
	var manifest isrManifest
	if err := json.Unmarshal(manifestData, &manifest); err != nil {
		return isrManifest{}, err
	}
	return manifest, nil
}

func routesForISRManifest(manifest isrManifest) []isrRoute {
	prefix, _ := basepath.Normalize(manifest.BasePath)
	internalPath := func(public string) string {
		if prefix != "" && (public == prefix || strings.HasPrefix(public, prefix+"/")) {
			public = strings.TrimPrefix(public, prefix)
			if public == "" {
				return "/"
			}
		}
		return public
	}
	if len(manifest.Routes) > 0 {
		routes := append([]isrRoute(nil), manifest.Routes...)
		for i := range routes {
			routes[i].Path = internalPath(routes[i].Path)
		}
		return routes
	}
	routes := make([]isrRoute, 0, len(manifest.Pages))
	for _, pagePath := range manifest.Pages {
		routes = append(routes, isrRoute{
			Path: internalPath(pagePath),
			File: buildmanifest.ExportFilePath(pagePath),
		})
	}
	return routes
}

func normalizeISRRoutes(routes []isrRoute) map[string]isrRoute {
	pages := make(map[string]isrRoute, len(routes))
	for _, route := range routes {
		route, ok := normalizeISRRoute(route)
		if !ok {
			continue
		}
		pages[route.Path] = route
	}
	return pages
}

func normalizeISRRoute(route isrRoute) (isrRoute, bool) {
	normalized := normalizeISRPath(route.Path)
	if normalized == "" {
		return isrRoute{}, false
	}
	if strings.TrimSpace(route.File) == "" {
		route.File = buildmanifest.ExportFilePath(normalized)
	}
	route.Path = normalized
	route.Tags = compactStrings(route.Tags)
	return route, true
}

func (c *isrConfig) storeBundle(bundleRoot, staticDir string, pages map[string]isrRoute) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.root = bundleRoot
	c.staticDir = staticDir
	c.pages = pages
}

func resolveISRBundleRoot(root string) (bundleRoot string, manifestPath string, staticDir string) {
	candidates := []string{
		root,
		filepath.Join(root, "dist"),
	}
	for _, candidate := range candidates {
		manifest := filepath.Join(candidate, "export.json")
		static := filepath.Join(candidate, "static")
		if isFile(manifest) && isDir(static) {
			return candidate, manifest, static
		}
	}
	return "", "", ""
}

func (c *isrConfig) lookup(requestPath string) (isrRoute, bool) {
	if c == nil {
		return isrRoute{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	page, ok := c.pages[normalizeISRPath(requestPath)]
	return page, ok
}

func (c *isrConfig) artifact(requestPath string) (isrArtifact, bool) {
	if c == nil {
		return isrArtifact{}, false
	}
	normalized := normalizeISRPath(requestPath)
	c.mu.Lock()
	page, ok := c.pages[normalized]
	root := c.root
	staticDir := c.staticDir
	store := c.store
	c.mu.Unlock()
	if !ok {
		return isrArtifact{}, false
	}
	return isrArtifact{page: page, bundleRoot: root, staticDir: staticDir, store: store}, true
}

func (c *isrConfig) stale(artifact isrArtifact, revalidator *Revalidator) bool {
	state := c.pageState(artifact)
	if artifact.page.RevalidateSeconds > 0 && time.Since(state.GeneratedAt) >= time.Duration(artifact.page.RevalidateSeconds)*time.Second {
		return true
	}
	if revalidator != nil && revalidator.pathVersion(artifact.page.Path) > state.PathVersion {
		return true
	}
	for _, tag := range artifact.page.Tags {
		if revalidator != nil && revalidator.tagVersion(tag) > state.TagVersions[tag] {
			return true
		}
	}
	return false
}

func (c *isrConfig) pageState(artifact isrArtifact) ISRPageState {
	if artifact.store == nil {
		return ISRPageState{
			GeneratedAt: artifact.modTime.UTC(),
			TagVersions: map[string]uint64{},
		}
	}
	state, err := artifact.store.LoadState(artifact.bundleRoot, artifact.page.Path, artifact.modTime.UTC())
	if err != nil {
		return ISRPageState{
			GeneratedAt: artifact.modTime.UTC(),
			TagVersions: map[string]uint64{},
		}
	}
	if state.TagVersions == nil {
		state.TagVersions = make(map[string]uint64, len(artifact.page.Tags))
	}
	return state
}

func (c *isrConfig) refresh(artifact isrArtifact, revalidator *Revalidator, dispatch func(http.ResponseWriter, *http.Request, bool), report func(OperationEvent)) {
	if c == nil || dispatch == nil || artifact.store == nil {
		return
	}
	lease, acquired, err := artifact.store.AcquireRefresh(artifact.bundleRoot, artifact.page.Path)
	if err != nil || !acquired {
		return
	}

	go func() {
		started := time.Now()
		defer func() {
			if lease != nil {
				_ = lease.Release()
			}
		}()
		_, err := c.regenerateCtx(context.Background(), artifact, lease, revalidator, dispatch)
		event := OperationEvent{
			Component: "isr",
			Operation: "refresh",
			Target:    artifact.page.Path,
			Duration:  time.Since(started),
		}
		if err != nil {
			event.Status = "error"
			event.Error = err.Error()
			log.Printf("[gosx/isr] refresh %s failed: %v", artifact.page.Path, err)
		} else {
			event.Status = "ok"
		}
		if report != nil {
			report(event)
		}
	}()
}

type isrResponseRecorder struct {
	code   int
	header http.Header
	body   bytes.Buffer
}

func newISRResponseRecorder() *isrResponseRecorder {
	return &isrResponseRecorder{
		code:   http.StatusOK,
		header: make(http.Header),
	}
}

func (r *isrResponseRecorder) Header() http.Header { return r.header }

func (r *isrResponseRecorder) WriteHeader(statusCode int) {
	if statusCode > 0 {
		r.code = statusCode
	}
}

func (r *isrResponseRecorder) Write(p []byte) (int, error) {
	return r.body.Write(p)
}

const defaultISRRenderTimeout = 30 * time.Second

func (c *isrConfig) regenerate(artifact isrArtifact, lease ISRRefreshLease, revalidator *Revalidator, dispatch func(http.ResponseWriter, *http.Request, bool)) (ISRArtifactInfo, error) {
	return c.regenerateCtx(context.Background(), artifact, lease, revalidator, dispatch)
}

func (c *isrConfig) regenerateCtx(parent context.Context, artifact isrArtifact, lease ISRRefreshLease, revalidator *Revalidator, dispatch func(http.ResponseWriter, *http.Request, bool)) (ISRArtifactInfo, error) {
	if c == nil || dispatch == nil || artifact.store == nil {
		return ISRArtifactInfo{}, fmt.Errorf("isr regenerate: dispatch and store required")
	}
	if parent == nil {
		parent = context.Background()
	}
	renderCtx, cancel := context.WithTimeout(parent, defaultISRRenderTimeout)
	defer cancel()

	// Snapshot the versions the render will be based on before dispatching:
	// an invalidation that lands while the renderer runs must not be
	// recorded as already reflected in the artifact it produces.
	snapshotPathVersion, snapshotTagVersions := isrVersionSnapshot(artifact, revalidator)

	req, err := http.NewRequestWithContext(withISRBypass(renderCtx), http.MethodGet, "http://gosx.local"+artifact.page.Path, nil)
	if err != nil {
		return ISRArtifactInfo{}, err
	}
	req.Header.Set("Accept", "text/html")
	rec := newISRResponseRecorder()
	dispatch(rec, req, true)
	if err := renderCtx.Err(); err != nil {
		return ISRArtifactInfo{}, fmt.Errorf("isr regenerate %s: %w", artifact.page.Path, err)
	}
	if rec.code != http.StatusOK {
		return ISRArtifactInfo{}, fmt.Errorf("isr regenerate %s: unexpected status %d", artifact.page.Path, rec.code)
	}
	if len(rec.header.Values("Set-Cookie")) > 0 || responseDisallowsSharedCache(rec.header) {
		return ISRArtifactInfo{}, fmt.Errorf("isr regenerate %s: response is private", artifact.page.Path)
	}

	variants := precompressISR(rec.body.Bytes(), rec.header)
	info, err := c.publishRefresh(artifact, lease, rec.body.Bytes(), snapshotPathVersion, snapshotTagVersions)
	if err != nil {
		return ISRArtifactInfo{}, err
	}
	variants.modTime = info.ModTime
	c.variantsMu.Lock()
	if c.variants == nil {
		c.variants = make(map[isrVariantKey]isrVariants)
	}
	if variants.body == nil {
		delete(c.variants, artifact.variantKey())
	} else {
		c.variants[artifact.variantKey()] = variants
	}
	c.variantsMu.Unlock()
	return info, nil
}

// A distributed store can check the lease and replace the body and freshness
// state in one operation. A failed publication must never fall back to writes
// outside the lease or populate the local cache of compressed variants.
type isrRefreshPublisher interface {
	PublishISR(staticDir, file string, body []byte, state ISRPageState) (ISRArtifactInfo, error)
}

func (c *isrConfig) publishRefresh(artifact isrArtifact, lease ISRRefreshLease, body []byte, pathVersion uint64, tagVersions map[string]uint64) (ISRArtifactInfo, error) {
	if publisher, ok := lease.(isrRefreshPublisher); ok {
		return publisher.PublishISR(artifact.staticDir, artifact.page.File, body, ISRPageState{
			PathVersion: pathVersion,
			TagVersions: tagVersions,
		})
	}
	info, err := artifact.store.WriteArtifact(artifact.staticDir, artifact.page.Path, artifact.page.File, body)
	if err != nil {
		return ISRArtifactInfo{}, err
	}
	return info, c.updateStateSnapshot(artifact, info.ModTime, pathVersion, tagVersions)
}

func responseDisallowsSharedCache(headers http.Header) bool {
	for _, value := range headers.Values("Cache-Control") {
		for _, directive := range strings.Split(value, ",") {
			name, _, _ := strings.Cut(strings.TrimSpace(directive), "=")
			switch strings.ToLower(name) {
			case "private", "no-store", "no-cache":
				return true
			}
		}
	}
	return false
}

func isrVersionSnapshot(artifact isrArtifact, revalidator *Revalidator) (uint64, map[string]uint64) {
	tagVersions := make(map[string]uint64, len(artifact.page.Tags))
	if revalidator == nil {
		return 0, tagVersions
	}
	for _, tag := range artifact.page.Tags {
		tagVersions[tag] = revalidator.tagVersion(tag)
	}
	return revalidator.pathVersion(artifact.page.Path), tagVersions
}

func (c *isrConfig) updateState(artifact isrArtifact, generatedAt time.Time, revalidator *Revalidator) error {
	pathVersion, tagVersions := isrVersionSnapshot(artifact, revalidator)
	return c.updateStateSnapshot(artifact, generatedAt, pathVersion, tagVersions)
}

func (c *isrConfig) updateStateSnapshot(artifact isrArtifact, generatedAt time.Time, pathVersion uint64, tagVersions map[string]uint64) error {
	if c == nil || artifact.store == nil {
		return nil
	}
	state := ISRPageState{
		GeneratedAt: generatedAt.UTC(),
		PathVersion: pathVersion,
		TagVersions: tagVersions,
	}
	if state.TagVersions == nil {
		state.TagVersions = map[string]uint64{}
	}
	return artifact.store.SaveState(artifact.bundleRoot, artifact.page.Path, state)
}

func (c *isrConfig) serve(w http.ResponseWriter, r *http.Request, artifact isrArtifact, mode string, compression bool) {
	if w == nil || r == nil {
		return
	}
	data := artifact.body
	encoding := ""
	if compression && canServeCompressedFile(r) && w.Header().Get("Content-Encoding") == "" &&
		len(w.Header().Values("Set-Cookie")) == 0 && !isrNoncePolicy(w.Header()) {
		c.variantsMu.RLock()
		variants, ok := c.variants[artifact.variantKey()]
		c.variantsMu.RUnlock()
		if ok && variants.modTime.Equal(artifact.modTime) && (data == nil || bytes.Equal(data, variants.body)) {
			if requestAcceptsEncoding(r, "br") {
				data, encoding = variants.br, "br"
			} else if requestAcceptsEncoding(r, "gzip") {
				data, encoding = variants.gzip, "gzip"
			} else if data == nil {
				data = variants.body
			}
		}
	}
	// A stale body is already a snapshot. Compress that snapshot dynamically
	// rather than loading a variant that a background refresh could replace.
	if compression && data == nil && canServeCompressedFile(r) && w.Header().Get("Content-Encoding") == "" {
		if store, ok := artifact.store.(ISRCompressedStore); ok {
			for _, candidate := range []string{"br", "gzip"} {
				if !requestAcceptsEncoding(r, candidate) {
					continue
				}
				stored, err := store.ReadCompressedArtifact(artifact.staticDir, artifact.page.Path, artifact.page.File, candidate, artifact.modTime)
				if err == nil {
					data = stored.Body
					encoding = candidate
					break
				}
			}
		}
	}
	if data == nil {
		stored, err := artifact.store.ReadArtifact(artifact.staticDir, artifact.page.Path, artifact.page.File)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		data = stored.Body
		artifact.modTime = stored.ModTime
	}

	cacheControl := "public, max-age=0, must-revalidate"
	if artifact.page.RevalidateSeconds > 0 {
		cacheControl = fmt.Sprintf("public, max-age=0, stale-while-revalidate=%d", artifact.page.RevalidateSeconds)
	}
	w.Header().Set("Cache-Control", cacheControl)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if compression {
		addAcceptEncodingVary(w.Header())
	}
	if encoding != "" {
		weakenETag(w.Header())
		w = &encodedContentWriter{ResponseWriter: w, encoding: encoding}
	}
	if mode != "" {
		w.Header().Set("X-GoSX-ISR", mode)
	}
	MarkObservedRequest(r, "isr", artifact.page.Path)

	modTime := time.Now().UTC()
	if !artifact.modTime.IsZero() {
		modTime = artifact.modTime
	}
	http.ServeContent(w, r, filepath.Base(artifact.page.File), modTime, bytes.NewReader(data))
}

func normalizeISRPath(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return "/"
	}
	if !strings.HasPrefix(value, "/") {
		value = "/" + value
	}
	if len(value) > 1 && strings.HasSuffix(value, "/") {
		value = strings.TrimRight(value, "/")
	}
	return value
}

func compactStrings(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		out = append(out, value)
	}
	return out
}

func safeArtifactPath(root, rel string) (string, bool) {
	root = strings.TrimSpace(root)
	rel = filepath.Clean(filepath.FromSlash(strings.TrimSpace(rel)))
	if root == "" || rel == "" || rel == "." {
		return "", false
	}
	if filepath.IsAbs(rel) || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	target := filepath.Join(root, rel)
	cleanRoot := filepath.Clean(root)
	cleanTarget := filepath.Clean(target)
	if cleanTarget != cleanRoot && !strings.HasPrefix(cleanTarget, cleanRoot+string(filepath.Separator)) {
		return "", false
	}
	return cleanTarget, true
}
