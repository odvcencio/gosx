package server

import (
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/internal/basepath"
)

// PageHandler renders an HTML page for a given request context.
type PageHandler func(ctx *Context) gosx.Node

// APIHandler renders a JSON API response for a given request context.
type APIHandler func(ctx *Context) (any, error)

// ErrorHandler renders an HTML error page for a given request context.
type ErrorHandler func(ctx *Context, err error) gosx.Node

// PageRoute registers an HTML page route with optional route middleware.
type PageRoute struct {
	Pattern    string
	Handler    PageHandler
	Middleware []Middleware
}

// APIRoute registers a JSON API route with optional route middleware.
type APIRoute struct {
	Pattern    string
	Handler    APIHandler
	Middleware []Middleware
}

// RedirectRoute redirects matching requests to a new destination.
type RedirectRoute struct {
	Pattern     string
	Destination string
	Status      int
}

// RewriteRoute rewrites matching requests to a different internal path.
type RewriteRoute struct {
	Pattern     string
	Destination string
}

// DocumentFunc renders a full HTML document from a page body and head metadata.
type DocumentFunc func(doc *DocumentContext) gosx.Node

// DocumentContext captures the fully prepared page state used to render a
// document shell.
type DocumentContext struct {
	Request *http.Request
	Pattern string
	Status  int
	Title   string
	// Language is the BCP 47 language tag written to the document's html
	// element. Empty falls back to defaultDocumentLanguage ("en") so the
	// rendered document always carries a lang attribute; set it explicitly
	// to serve a different locale.
	Language      string
	PageID        string
	Path          string
	RequestID     string
	Metadata      Metadata
	Bootstrap     bool
	RuntimeActive bool
	Runtime       PageRuntimeSummary
	// FeaturePaths maps opt-in runtime chunk names to public URLs. The document
	// contract writes one bootstrapFeature<Name>Path key per non-legacy entry.
	FeaturePaths map[string]string
	Navigation   bool
	Head         gosx.Node
	Body         gosx.Node
	// BodyAttrs carries attributes contributed through Context.BodyAttrs /
	// PageState.BodyAttrs onto the rendered <body> element, in addition to
	// the framework's own body attributes (see document_attrs.go). See
	// gosx#236.
	BodyAttrs gosx.AttrList
	// Nonce is the per-request Content-Security-Policy script nonce, if any.
	// GoSX's document shell attaches it to script elements it emits directly.
	Nonce string

	// documentContractPrepared is set only by the framework's request pipeline
	// after it has appended the document contract to Head.  HTMLDocument uses
	// this capability marker instead of trying to inspect arbitrary RawHTML in
	// Head: a prepared/custom-delegated context owns its head exactly as given,
	// while a direct context receives one framework-owned contract on a private
	// copy of the context.
	documentContractPrepared bool
}

// DeferredResolver resolves a streamed page fragment after the initial HTML
// shell has been written. It runs in a goroutine of its own, beside the page
// body and the other sections. It may register islands, engines and the other
// things of a PageRuntime. Set the status, metadata, headers and head nodes of
// the page before; they are not guarded.
type DeferredResolver func() (gosx.Node, error)

// DeferredStateResolver resolves a streamed page fragment with a PageState of
// its own. What it registers on that state (islands, engines, hubs, controllers
// and commands) follows the fragment to the browser, which then starts it.
//
// Use it when the fragment registers any of these. A DeferredResolver that
// registers them on the page's own runtime usually comes too late: the page
// manifest left with the shell. Status, metadata, headers and head nodes that
// are set on the state are not sent.
type DeferredStateResolver func(state *PageState) (gosx.Node, error)

// DeferredOptions configures a streamed placeholder region.
type DeferredOptions struct {
	ID       string
	Tag      string
	Class    string
	Boundary string
}

type deferredBlock struct {
	id string
	// copies counts the earlier sections with the same ID.
	copies  int
	index   int
	resolve DeferredResolver
	// resolveState is set instead of resolve for a DeferredStateResolver, and
	// registry then leads to the page state that the section copies.
	resolveState DeferredStateResolver
	registry     *DeferredRegistry
}

// DeferredRegistry tracks deferred page fragments for streaming responses.
type DeferredRegistry struct {
	// mu guards every field below, and the creation of the page's runtime: a
	// running section can be the first to ask for it.
	mu     sync.Mutex
	blocks []deferredBlock
	nextID int
	// sealed is set once the page manifest is written. The runtime then warns
	// about what a section still registers on it.
	sealed bool
	// custom is set once an app chose an ID, so two sections can share one.
	custom bool
	// page holds the islands and engines that go out with these sections.
	page *PageState
}

// Context carries request-scoped page metadata, headers, and status.
type Context struct {
	Request *http.Request
	// Pattern is the registered page/error pattern, never a client path.
	Pattern string
	PageState
}

func newContext(r *http.Request) *Context {
	ctx := &Context{
		Request:   r,
		PageState: *NewPageStateForRequest(r),
	}
	// Carry the generated Content-Security-Policy nonce, so the document shell
	// and the streamed chunks attach the same value the header names.
	ctx.SetNonce(RequestNonce(r))
	return ctx
}

// DocumentContext composes the complete native document state for a page.
// The returned context carries every request and page field consumed by
// HTMLDocument, including the framework-owned document contract in Head.
// PageState has no implicit language default; callers choose one with
// SetLanguage when their application serves a known locale.
func (s *PageState) DocumentContext(request *http.Request, pattern, defaultTitle string, body gosx.Node, navigation bool) *DocumentContext {
	if s == nil {
		s = NewPageStateForRequest(request)
	}
	s.PrepareCache(request)
	path := documentContextPath(request)
	// A shared cache stores one body and replays it to every client, so the
	// document must not name this request. Omit the request ID there.
	requestID := ""
	sharedCacheable := s.cache != nil && s.cache.SharedCacheable()
	if !sharedCacheable {
		requestID = RequestID(request)
	}
	doc := &DocumentContext{
		Request:    request,
		Pattern:    pattern,
		Status:     s.StatusCode(),
		Title:      s.Title(defaultTitle),
		Language:   s.Language(),
		PageID:     documentPageID(pattern, path),
		Path:       path,
		RequestID:  requestID,
		Metadata:   s.MetadataValue(),
		Navigation: navigation && !s.runtimeDisabled,
		Body:       body,
		BodyAttrs:  s.BodyAttrsValue(),
		Nonce:      s.Nonce(),
	}
	if runtime := s.RuntimeState(); runtime != nil {
		doc.Runtime = runtime.Summary()
		doc.FeaturePaths = runtime.FeaturePaths()
		if s.runtimeDisabled {
			// Without a runtime build the contract still names what the page
			// declares, but nothing loads: no bootstrap, runtime or navigation.
			doc.Runtime.BootstrapMode = "none"
			doc.Runtime.Bootstrap = false
			doc.Runtime.Runtime = false
		}
		doc.Bootstrap = doc.Runtime.Bootstrap
		doc.RuntimeActive = doc.Runtime.Runtime
	}
	doc.Head = gosx.Fragment(s.Head(), documentContractNode(doc))
	doc.documentContractPrepared = true
	return doc
}

func (c *Context) documentContext(pattern, defaultTitle string, body gosx.Node, navigation bool) *DocumentContext {
	c = ensureContext(c)
	return c.PageState.DocumentContext(c.Request, pattern, defaultTitle, body, navigation)
}

func ensureContext(c *Context) *Context {
	if c != nil {
		return c
	}
	return newContext(nil)
}

func documentContextPath(r *http.Request) string {
	if r == nil || r.URL == nil {
		return "/"
	}
	if requestURI := strings.TrimSpace(r.URL.RequestURI()); requestURI != "" {
		return basepath.URL(basepath.FromRequest(r), requestURI)
	}
	return "/"
}

type documentContract struct {
	Version     int                         `json:"version"`
	BasePath    string                      `json:"basePath,omitempty"`
	Page        documentContractPage        `json:"page"`
	Enhancement documentContractEnhancement `json:"enhancement"`
	Assets      documentContractAssets      `json:"assets"`
}

type documentContractPage struct {
	ID        string `json:"id"`
	Pattern   string `json:"pattern"`
	Path      string `json:"path"`
	Title     string `json:"title"`
	Status    int    `json:"status"`
	RequestID string `json:"requestID,omitempty"`
}

type documentContractEnhancement struct {
	Bootstrap  bool `json:"bootstrap"`
	Runtime    bool `json:"runtime"`
	Navigation bool `json:"navigation"`
}

type documentContractAssets struct {
	BootstrapMode                   string `json:"bootstrapMode"`
	Manifest                        bool   `json:"manifest"`
	RuntimePath                     string `json:"runtimePath,omitempty"`
	WASMExecPath                    string `json:"wasmExecPath,omitempty"`
	StandardGoWASMExecPath          string `json:"standardGoWasmExecPath,omitempty"`
	PatchPath                       string `json:"patchPath,omitempty"`
	BootstrapPath                   string `json:"bootstrapPath,omitempty"`
	BootstrapFeatureIslandsPath     string `json:"bootstrapFeatureIslandsPath,omitempty"`
	BootstrapFeatureEnginesPath     string `json:"bootstrapFeatureEnginesPath,omitempty"`
	BootstrapFeatureHubsPath        string `json:"bootstrapFeatureHubsPath,omitempty"`
	BootstrapFeatureControllersPath string `json:"bootstrapFeatureControllersPath,omitempty"`
	BootstrapControllerInputPath    string `json:"bootstrapControllerInputPath,omitempty"`
	BootstrapFeatureScene3DPath     string `json:"bootstrapFeatureScene3dPath,omitempty"`
	BootstrapFeatureTextLayoutPath  string `json:"bootstrapFeatureTextLayoutPath,omitempty"`
	BootstrapFeatureVideoIntegrity  string `json:"bootstrapFeatureVideoIntegrity,omitempty"`
	HLSPath                         string `json:"hlsPath,omitempty"`
	Islands                         int    `json:"islands,omitempty"`
	ComputeIslands                  int    `json:"computeIslands,omitempty"`
	Engines                         int    `json:"engines,omitempty"`
	Hubs                            int    `json:"hubs,omitempty"`
	Controllers                     int    `json:"controllers,omitempty"`

	// FeaturePaths carries the public URL of each opt-in runtime chunk. It is
	// flattened into one bootstrapFeature<Name>Path key per non-legacy chunk
	// (see MarshalJSON), because the browser loader reads flat keys only.
	FeaturePaths map[string]string `json:"-"`
}

// legacyContractFeatures are the chunks whose contract keys are declared as
// struct fields above and must not be written twice.
var legacyContractFeatures = map[string]bool{
	"islands": true, "engines": true, "hubs": true,
	"controllers": true, "scene3d": true, "textlayout": true,
}

// MarshalJSON writes the declared fields and adds a flat
// bootstrapFeature<Name>Path key for every non-legacy feature chunk, for
// example engine-bridge becomes bootstrapFeatureEngineBridgePath.
func (a documentContractAssets) MarshalJSON() ([]byte, error) {
	type plain documentContractAssets
	base, err := json.Marshal(plain(a))
	if err != nil {
		return nil, err
	}
	extra := map[string]string{}
	for name, path := range a.FeaturePaths {
		if !legacyContractFeatures[name] && strings.TrimSpace(path) != "" {
			extra[hydrate.FeatureContractKey(name)] = path
		}
	}
	if len(extra) == 0 {
		// Keep the struct field order for pages with no opt-in chunks.
		return base, nil
	}
	fields := map[string]any{}
	if err := json.Unmarshal(base, &fields); err != nil {
		return nil, err
	}
	for key, path := range extra {
		fields[key] = path
	}
	return json.Marshal(fields)
}

func documentContractNode(doc *DocumentContext) gosx.Node {
	if doc == nil {
		return gosx.Text("")
	}
	payload, err := json.Marshal(documentContract{
		Version:  1,
		BasePath: basepath.FromRequest(doc.Request),
		Page: documentContractPage{
			ID:        doc.PageID,
			Pattern:   doc.Pattern,
			Path:      doc.Path,
			Title:     doc.Title,
			Status:    doc.Status,
			RequestID: doc.RequestID,
		},
		Enhancement: documentContractEnhancement{
			Bootstrap:  doc.Bootstrap || doc.Navigation,
			Runtime:    doc.RuntimeActive,
			Navigation: doc.Navigation,
		},
		Assets: documentContractAssets{
			BootstrapMode:                   documentBootstrapMode(doc.Runtime.BootstrapMode),
			Manifest:                        doc.Runtime.Manifest,
			RuntimePath:                     basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.RuntimePath),
			WASMExecPath:                    basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.WASMExecPath),
			StandardGoWASMExecPath:          basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.StandardGoWASMExecPath),
			PatchPath:                       basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.PatchPath),
			BootstrapPath:                   basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.BootstrapPath),
			BootstrapFeatureIslandsPath:     basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.BootstrapFeatureIslandsPath),
			BootstrapFeatureEnginesPath:     basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.BootstrapFeatureEnginesPath),
			BootstrapFeatureHubsPath:        basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.BootstrapFeatureHubsPath),
			BootstrapFeatureControllersPath: basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.BootstrapFeatureControllersPath),
			BootstrapControllerInputPath:    basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.BootstrapControllerInputPath),
			BootstrapFeatureScene3DPath:     basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.BootstrapFeatureScene3DPath),
			BootstrapFeatureTextLayoutPath:  basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.BootstrapFeatureTextLayoutPath),
			BootstrapFeatureVideoIntegrity:  doc.Runtime.BootstrapFeatureVideoIntegrity,
			HLSPath:                         basepath.URL(basepath.FromRequest(doc.Request), doc.Runtime.HLSPath),
			Islands:                         doc.Runtime.Islands,
			ComputeIslands:                  doc.Runtime.ComputeIslands,
			Engines:                         doc.Runtime.Engines,
			Hubs:                            doc.Runtime.Hubs,
			Controllers:                     doc.Runtime.Controllers,
			FeaturePaths:                    documentFeaturePaths(basepath.FromRequest(doc.Request), doc.FeaturePaths),
		},
	})
	if err != nil {
		return gosx.Text("")
	}
	safe := strings.NewReplacer(
		"<", "\\u003c",
		">", "\\u003e",
		"&", "\\u0026",
	).Replace(string(payload))
	return gosx.RawHTML(`<script id="gosx-document" type="application/json" data-gosx-document-contract` + nonceAttr(doc.Nonce) + `>` + safe + `</script>`)
}

func documentFeaturePaths(prefix string, in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for name, path := range in {
		out[name] = basepath.URL(prefix, path)
	}
	return out
}

func documentBootstrapMode(value string) string {
	switch strings.TrimSpace(strings.ToLower(value)) {
	case "lite", "full":
		return strings.TrimSpace(strings.ToLower(value))
	default:
		return "none"
	}
}

func documentPageID(pattern, path string) string {
	source := strings.TrimSpace(pattern)
	if source == "" {
		source = strings.TrimSpace(path)
	}
	if source == "" {
		source = "page"
	}
	var b strings.Builder
	lastDash := false
	for _, r := range strings.ToLower(source) {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			b.WriteRune(r)
			lastDash = false
		default:
			if !lastDash && b.Len() > 0 {
				b.WriteByte('-')
				lastDash = true
			}
		}
	}
	value := strings.Trim(b.String(), "-")
	if value == "" {
		value = "page"
	}
	return "gosx-doc-" + value
}

// NewDeferredRegistry creates an empty deferred fragment registry.
func NewDeferredRegistry() *DeferredRegistry {
	return &DeferredRegistry{}
}

// HasDeferred reports whether any deferred fragments have been registered.
func (r *DeferredRegistry) HasDeferred() bool {
	if r == nil {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.blocks) > 0
}

// Defer renders fallback content immediately, then streams the resolved node
// into place once the resolver finishes.
func (r *DeferredRegistry) Defer(fallback gosx.Node, resolve DeferredResolver) gosx.Node {
	return r.DeferWithOptions(DeferredOptions{}, fallback, resolve)
}

// Suspense renders a component-level streaming boundary. It is equivalent to
// Defer, but marks the boundary explicitly for tooling and client diagnostics.
func (r *DeferredRegistry) Suspense(fallback gosx.Node, resolve DeferredResolver) gosx.Node {
	return r.SuspenseWithOptions(DeferredOptions{}, fallback, resolve)
}

// SuspenseWithOptions renders a component-level streaming boundary with
// explicit placeholder options.
func (r *DeferredRegistry) SuspenseWithOptions(opts DeferredOptions, fallback gosx.Node, resolve DeferredResolver) gosx.Node {
	if opts.Boundary == "" {
		opts.Boundary = "component"
	}
	return r.DeferWithOptions(opts, fallback, resolve)
}

// DeferWithOptions renders fallback content immediately, then streams the
// resolved node into place once the resolver finishes.
func (r *DeferredRegistry) DeferWithOptions(opts DeferredOptions, fallback gosx.Node, resolve DeferredResolver) gosx.Node {
	if resolve == nil {
		return fallback
	}
	return r.section(opts, fallback, deferredBlock{resolve: resolve})
}

// section registers block and returns the placeholder that shows fallback until
// the block is streamed.
func (r *DeferredRegistry) section(opts DeferredOptions, fallback gosx.Node, block deferredBlock) gosx.Node {
	if r == nil {
		return fallback
	}

	tag := opts.Tag
	if tag == "" {
		tag = "div"
	}
	id, copies := r.add(opts.ID, block)

	placeholder := gosx.Attrs(gosx.Attr("id", id), gosx.BoolAttr("data-gosx-deferred"))
	if copies > 0 {
		placeholder = slices.Insert(placeholder, 1, gosx.Attr("data-gosx-copy", copies))
	}
	attrs := []any{placeholder}
	if boundary := strings.TrimSpace(opts.Boundary); boundary != "" {
		attrs = append(attrs, gosx.Attrs(gosx.Attr("data-gosx-stream-boundary", boundary)))
	}
	if opts.Class != "" {
		attrs = append(attrs, gosx.Attrs(gosx.Attr("class", opts.Class)))
	}
	attrs = append(attrs, fallback)
	return gosx.El(tag, attrs...)
}

// add notes a section and returns its ID, and how many earlier ones share it.
func (r *DeferredRegistry) add(id string, block deferredBlock) (string, int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if id == "" {
		r.nextID++
		id = "gosx-deferred-" + strconv.Itoa(r.nextID)
	} else {
		r.custom = true
	}
	copies := 0
	for i := 0; r.custom && i < len(r.blocks); i++ {
		if r.blocks[i].id == id {
			copies++
		}
	}

	block.id, block.copies = id, copies
	r.blocks = append(r.blocks, block)
	return id, copies
}

// seal notes that the page manifest is written, so that the runtime of the page
// warns about what comes too late for it.
func (r *DeferredRegistry) seal() {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.sealed = true
	page := r.page
	r.mu.Unlock()
	if runtime := page.RuntimeState(); runtime != nil {
		runtime.mu.Lock()
		runtime.sealed = true
		runtime.mu.Unlock()
	}
}

// fork returns the state for a section with a DeferredStateResolver. The
// goroutine that writes the page calls it before the section starts.
func (r *DeferredRegistry) fork(index int) *PageState {
	r.mu.Lock()
	page := r.page
	r.mu.Unlock()
	return page.fork("d" + strconv.Itoa(index+1))
}

func (r *DeferredRegistry) snapshot() []deferredBlock {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.blocks) == 0 {
		return nil
	}
	out := make([]deferredBlock, len(r.blocks))
	copy(out, r.blocks)
	return out
}
