package server

import (
	"fmt"
	"log"
	"strings"
	"sync"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/assetpipe"
	"m31labs.dev/gosx/command"
	"m31labs.dev/gosx/controller"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/island"
	islandprogram "m31labs.dev/gosx/island/program"
)

// PageRuntime tracks page-scoped islands, engines, and hubs plus the bootstrap
// assets needed to mount them on the client. Its methods can run at once: a
// deferred section registers what it shows while the page body still does.
type PageRuntime struct {
	// mu guards every field below, and the renderer's manifest with them.
	mu sync.Mutex
	// sealed is set once the page manifest is written, warned after the first
	// warning about that.
	sealed   bool
	warned   bool
	renderer *island.Renderer
	active   bool
	head     []pageRuntimeHeadEntry
	scripts  map[string]struct{}
}

type pageRuntimeHeadEntry struct {
	node   gosx.Node
	script *pageRuntimeManagedScript
}

type pageRuntimeManagedScript struct {
	src  string
	opts ManagedScriptOptions
	args []any
}

// PageRuntimeSummary describes the bootstrap/runtime surface declared by a page.
type PageRuntimeSummary struct {
	Bootstrap                       bool
	Runtime                         bool
	BootstrapMode                   string
	Manifest                        bool
	RuntimePath                     string
	WASMExecPath                    string
	StandardGoWASMExecPath          string
	PatchPath                       string
	BootstrapPath                   string
	BootstrapFeatureIslandsPath     string
	BootstrapFeatureEnginesPath     string
	BootstrapFeatureHubsPath        string
	BootstrapFeatureControllersPath string
	BootstrapControllerInputPath    string
	BootstrapFeatureScene3DPath     string
	BootstrapFeatureTextLayoutPath  string
	BootstrapFeatureVideoIntegrity  string
	HLSPath                         string
	Islands                         int
	ComputeIslands                  int
	Engines                         int
	Hubs                            int
	Controllers                     int
}

// NewPageRuntime creates an empty runtime registry for a page response.
func NewPageRuntime() *PageRuntime {
	renderer := island.NewRenderer("gosx-page")
	renderer.SetRuntime("/gosx/runtime.wasm", "", 0)
	return &PageRuntime{
		renderer: renderer,
	}
}

// EnableBootstrap opts the current page into the shared bootstrap runtime even
// when it does not need the WASM bridge.
func (r *PageRuntime) EnableBootstrap() {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.active = true
	if r.renderer != nil {
		r.renderer.EnableBootstrap()
	}
}

// enableLateSections opts the page into the runtime that starts what a streamed
// section registers on its own state.
func (r *PageRuntime) enableLateSections() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.active = true
	if r.renderer != nil {
		r.renderer.EnableLateSections()
	}
}

// EnableIslandProgramPreload opts this page into fetching island programs
// during HTML parsing. Pages without this opt-in keep prefetch hints.
func (r *PageRuntime) EnableIslandProgramPreload() {
	if r != nil && r.renderer != nil {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.renderer.EnableIslandProgramPreload()
	}
}

// EnableScene3DBackendPreload opts eager dual-backend scenes on this page
// into an early renderer chunk hint.
func (r *PageRuntime) EnableScene3DBackendPreload() {
	if r != nil && r.renderer != nil {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.renderer.EnableScene3DBackendPreload()
	}
}

// RequireFeature asks the browser loader to fetch the opt-in runtime chunk
// bootstrap-feature-<name>.js (for example "engine-bridge") on this page. It
// marks the page runtime active. See island.Renderer.RequireFeature.
func (r *PageRuntime) RequireFeature(name string) error {
	if r == nil || r.renderer == nil {
		return fmt.Errorf("page runtime is nil")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.renderer.RequireFeature(name); err != nil {
		return err
	}
	r.active = true
	return nil
}

// FeaturePaths maps the runtime feature chunks the page loads to their public
// URLs; see island.Renderer.FeaturePaths. It returns nil for an inactive page.
func (r *PageRuntime) FeaturePaths() map[string]string {
	if r == nil || r.renderer == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.active {
		return nil
	}
	return r.renderer.FeaturePaths()
}

// Engine registers a client engine and returns its server-rendered mount shell.
func (r *PageRuntime) Engine(cfg engine.Config, fallback gosx.Node) gosx.Node {
	if r == nil {
		return fallback
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.noteLate()
	r.active = true
	return r.renderer.RenderEngine(cfg, fallback)
}

// Island registers a compiled island program and returns its server-rendered shell.
func (r *PageRuntime) Island(prog *islandprogram.Program, props any) gosx.Node {
	if r == nil || prog == nil {
		return gosx.Text("")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.island(prog, props)
}

// noteLate logs, once for a page, that something was registered after the page
// manifest was written. The caller holds r.mu.
func (r *PageRuntime) noteLate() {
	if !r.sealed || r.warned {
		return
	}
	r.warned = true
	log.Print("gosx: a streamed section registered an island, engine, hub, controller or command on the runtime of the page after the page manifest was sent, so the browser does not start it. Use ctx.DeferState or ctx.SuspenseState for this section.")
}

func (r *PageRuntime) island(prog *islandprogram.Program, props any) gosx.Node {
	r.noteLate()
	r.active = true
	return r.renderer.RenderIslandFromProgram(prog, props)
}

// IslandWithProgramAsset registers an exact browser-loadable program asset
// before rendering an island. It is useful for request-time compiled programs
// that are not present in the production build manifest.
func (r *PageRuntime) IslandWithProgramAsset(prog *islandprogram.Program, props any, ref, format, hash string) gosx.Node {
	if r == nil || prog == nil || strings.TrimSpace(ref) == "" {
		return gosx.Text("")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.renderer.SetProgramAsset(prog.Name, ref, format, hash)
	return r.island(prog, props)
}

// ComputeIsland registers a headless island program for page-scoped client
// compute. It shares the island VM and signal bridge without owning a DOM root.
//
// It returns the registered identifier, or "" on failure. The empty string
// covers three different outcomes and tells them apart from none of the others:
// a nil receiver, a registration error from the renderer, and — in principle —
// a successful registration that produced an empty identifier. A caller that
// stores the result and finds it empty knows only that no compute island is
// running.
//
// Errors are dropped deliberately, so that a page renders rather than failing
// on a compute island that is usually optional. The cost is that a
// misconfigured program is silent: the page serves, the compute never runs, and
// nothing in the response says why. When the compute island is load-bearing,
// check the result against "" at the call site.
func (r *PageRuntime) ComputeIsland(cfg island.ComputeIslandConfig) string {
	if r == nil {
		return ""
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.noteLate()
	id, err := r.renderer.RegisterComputeIsland(cfg)
	if err != nil {
		return ""
	}
	r.active = true
	return id
}

// BindHub registers a realtime hub connection for the current page.
func (r *PageRuntime) BindHub(name, path string, bindings []hydrate.HubBinding) string {
	if r == nil || strings.TrimSpace(name) == "" || strings.TrimSpace(path) == "" {
		return ""
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.noteLate()
	r.active = true
	return r.renderer.BindHub(name, path, bindings)
}

// BindHubDocument declares a framework-owned document view over an ordinary
// Hub. The page supplies Go-rendered markup and server document handlers.
func (r *PageRuntime) BindHubDocument(name, path string, config hydrate.HubDocumentConfig) (string, error) {
	if r == nil || r.renderer == nil {
		return "", fmt.Errorf("page runtime is nil")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.noteLate()
	id, err := r.renderer.BindHubDocument(name, path, config)
	if err == nil {
		r.active = true
	}
	return id, err
}

// BindHubInput registers a realtime hub and asks the GoSX bootstrap to forward
// browser input snapshots to it.
func (r *PageRuntime) BindHubInput(name, path string, bindings []hydrate.HubBinding, input hydrate.HubInputConfig) string {
	if r == nil || strings.TrimSpace(name) == "" || strings.TrimSpace(path) == "" {
		return ""
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.noteLate()
	r.active = true
	return r.renderer.BindHubInput(name, path, bindings, input)
}

// BindHubWithRoundTrip registers a hub and measures ping/pong time in the
// browser into a shared island signal.
func (r *PageRuntime) BindHubWithRoundTrip(name, path string, bindings []hydrate.HubBinding, roundTrip hydrate.HubRoundTripConfig) string {
	if r == nil || strings.TrimSpace(name) == "" || strings.TrimSpace(path) == "" {
		return ""
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.noteLate()
	r.active = true
	return r.renderer.BindHubWithRoundTrip(name, path, bindings, roundTrip)
}

// SetTextureVariants publishes built assetpipe texture variants to the current
// page manifest. Scene3D checks the selected renderer's actual upload
// capabilities. A scene with an explicit low or standard delivery profile may
// also choose a compatible uncompressed KTX2 tier on devices without BC.
func (r *PageRuntime) SetTextureVariants(manifest assetpipe.VariantManifest) {
	if r == nil || r.renderer == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.renderer.Manifest().SetTextureVariants(manifest)
	r.active = true
}

// Controller registers a declarative headless browser controller for the
// current page.
func (r *PageRuntime) Controller(config controller.Config) string {
	if r == nil {
		return ""
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.noteLate()
	id := r.renderer.RegisterController(config)
	if id != "" {
		r.active = true
	}
	return id
}

// Commands registers page commands and requires the workbench runtime chunk.
// The browser dispatches keystrokes; desktop menu accelerators are labels only.
func (r *PageRuntime) Commands(cmds ...command.Command) error {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.noteLate()
	if err := r.renderer.AddCommands(cmds...); err != nil {
		return err
	}
	r.active = true
	return r.renderer.RequireFeature("workbench")
}

// ClientIdentity asks the GoSX bootstrap to maintain a stable anonymous client
// identity for this page.
func (r *PageRuntime) ClientIdentity(config hydrate.ClientIdentityConfig) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.active = true
	r.renderer.SetClientIdentity(config)
}

// TextBlock renders a text-layout node and enables the shared bootstrap
// runtime only when client-side refinement is requested.
func (r *PageRuntime) TextBlock(props TextBlockProps, args ...any) gosx.Node {
	if r != nil && TextBlockRequiresBootstrap(props) {
		r.EnableBootstrap()
	}
	return TextBlock(props, args...)
}

// SetProgramDir tells the page runtime where island programs are served from,
// so each registered island's manifest entry carries a fetchable programRef
// (e.g. "/gosx/islands" -> "/gosx/islands/<Name>.json"). Without this (or
// SetProgramAsset), Island()-registered programs have an empty programRef and the
// client bootstrap has no program to fetch, so they never hydrate. It mirrors
// island.Renderer.SetProgramDir and must be called before Island().
func (r *PageRuntime) SetProgramDir(dir string) {
	if r == nil || r.renderer == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.renderer.SetProgramDir(dir)
}

// SetProgramFormat sets the program asset format ("json" or "bin") used when a
// programRef is inferred from SetProgramDir. It mirrors
// island.Renderer.SetProgramFormat.
func (r *PageRuntime) SetProgramFormat(format string) {
	if r == nil || r.renderer == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.renderer.SetProgramFormat(format)
}

// SetProgramAsset registers an exact program asset path for a component, used
// when the build output is content-hashed and cannot be inferred from the name.
// It mirrors island.Renderer.SetProgramAsset and overrides any SetProgramDir
// inference for that component. Call before Island().
func (r *PageRuntime) SetProgramAsset(componentName, path, format, hash string) {
	if r == nil || r.renderer == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.renderer.SetProgramAsset(componentName, path, format, hash)
}

// AddHead appends managed head nodes that should render after the shared
// runtime bootstrap assets.
func (r *PageRuntime) AddHead(nodes ...gosx.Node) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, node := range nodes {
		if node.IsZero() {
			continue
		}
		r.head = append(r.head, pageRuntimeHeadEntry{node: node})
	}
}

// ManagedScript appends a GoSX-managed external script to the page runtime.
// Rendering is deferred until HeadWithNonce so the request nonce reaches the
// executable tag. Repeated registration of the same normalized role and URL
// is idempotent; the first registration owns its attributes.
func (r *PageRuntime) ManagedScript(src string, opts ManagedScriptOptions, args ...any) {
	if r == nil {
		return
	}
	src = strings.TrimSpace(src)
	if src == "" {
		return
	}
	key := managedScriptKey(src, opts)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.scripts == nil {
		r.scripts = make(map[string]struct{})
	}
	if _, exists := r.scripts[key]; exists {
		return
	}
	r.scripts[key] = struct{}{}
	r.head = append(r.head, pageRuntimeHeadEntry{script: &pageRuntimeManagedScript{
		src: src, opts: opts, args: append([]any(nil), args...),
	}})
}

func managedScriptKey(src string, opts ManagedScriptOptions) string {
	return normalizeManagedScriptRole(opts.Role) + "\x00" + AssetURL(src)
}

// LifecycleScript appends a page lifecycle helper script after the shared
// runtime assets so it can register with the framework-owned lifecycle facade.
func (r *PageRuntime) LifecycleScript(src string, args ...any) {
	if r == nil {
		return
	}
	r.ManagedScript(src, ManagedScriptOptions{Role: ManagedScriptRoleLifecycle}, args...)
}

// Head renders the preload, manifest, and bootstrap tags required by the page runtime.
func (r *PageRuntime) Head() gosx.Node {
	return r.HeadWithNonce("")
}

// HeadWithNonce renders the preload, manifest, and bootstrap tags required by
// the page runtime, attaching nonce to GoSX-owned script elements when set.
func (r *PageRuntime) HeadWithNonce(nonce string) gosx.Node {
	return r.headWithNonce(nonce, false)
}

func (r *PageRuntime) headWithNonce(nonce string, hostProvided bool) gosx.Node {
	if r == nil {
		return gosx.Text("")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	nodes := []gosx.Node{r.preloadHints(nonce)}
	if r.active {
		nodes = append(nodes, r.renderer.PageHeadWithHost(nonce, hostProvided))
	}
	for _, entry := range r.head {
		if entry.script != nil {
			nodes = append(nodes, managedScriptWithNonce(
				entry.script.src,
				entry.script.opts,
				nonce,
				entry.script.args...,
			))
			continue
		}
		nodes = append(nodes, entry.node)
	}
	if len(nodes) == 0 {
		return gosx.Text("")
	}
	return gosx.Fragment(nodes...)
}

// managedScriptPreloadHint emits the matching early resource hint for a
// managed executable. Module scripts use modulepreload; classic scripts use a
// script preload so the browser can reuse the response for the later script tag.
func managedScriptPreloadHint(src string, opts ManagedScriptOptions) gosx.Node {
	src = AssetURL(strings.TrimSpace(src))
	if src == "" {
		return gosx.Text("")
	}
	rel := "preload"
	attrs := []any{
		gosx.Attr("rel", rel),
		gosx.Attr("href", src),
	}
	if strings.EqualFold(strings.TrimSpace(opts.Type), "module") {
		attrs[0] = gosx.Attr("rel", "modulepreload")
	} else {
		attrs = append(attrs, gosx.Attr("as", "script"))
	}
	attrs = append(attrs, gosx.Attr("crossorigin", normalizeManagedScriptCrossOrigin(opts.CrossOrigin)))
	if integrity := strings.TrimSpace(opts.Integrity); integrity != "" {
		attrs = append(attrs, gosx.Attr("integrity", integrity))
	}
	if policy := normalizeManagedScriptReferrerPolicy(opts.ReferrerPolicy); policy != "" {
		attrs = append(attrs, gosx.Attr("referrerpolicy", policy))
	}
	return gosx.El("link", gosx.Attrs(attrs...))
}

// unbuiltHeadWithNonce keeps the inert manifest and any prefetches for programs
// served directly by the app when the framework runtime build is missing.
func (r *PageRuntime) unbuiltHeadWithNonce(nonce string) gosx.Node {
	if r == nil {
		return gosx.Text("")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.active {
		return gosx.Text("")
	}
	return gosx.Fragment(r.renderer.AppProgramPrefetchHints(), r.renderer.DataHeadWithNonce(nonce))
}

// PreloadHints renders link preload/prefetch hints for every
// island, engine, and hub this page runtime has registered, plus early hints
// for managed scripts. The half of Head/HeadWithNonce that belongs in the head is
// split out on its own (gosx#249) so a caller that needs to place it separately
// from the manifest/bootstrap script — a strict .gsx layout's {slotPreloadHints}
// versus its {slotPageHead}, most often — can bind each to its own named slot
// without also getting the other's markup bundled in.
func (r *PageRuntime) PreloadHints() gosx.Node {
	return r.PreloadHintsWithNonce("")
}

// PreloadHintsWithNonce attaches the request nonce to script preload hints.
func (r *PageRuntime) PreloadHintsWithNonce(nonce string) gosx.Node {
	if r == nil {
		return gosx.Text("")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.preloadHints(nonce)
}

func (r *PageRuntime) preloadHints(nonce string) gosx.Node {
	nodes := make([]gosx.Node, 0, len(r.head)+1)
	if r.active && r.renderer != nil {
		nodes = append(nodes, r.renderer.PreloadHintsWithNonce(nonce))
	}
	seen := make(map[string]struct{}, len(r.head))
	for _, entry := range r.head {
		if entry.script == nil {
			continue
		}
		hint := managedScriptPreloadHint(entry.script.src, entry.script.opts)
		if hint.IsZero() {
			continue
		}
		key := AssetURL(entry.script.src)
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		nodes = append(nodes, hint)
	}
	if len(nodes) == 0 {
		return gosx.Text("")
	}
	return gosx.Fragment(nodes...)
}

// PageHead renders the hydration manifest and bootstrap script for every
// island, engine, and hub this page runtime has registered so far, with no
// CSP nonce attached. See PageHeadWithNonce and PreloadHints' doc comment
// for why this is split out from the combined Head/HeadWithNonce.
func (r *PageRuntime) PageHead() gosx.Node {
	return r.PageHeadWithNonce("")
}

// PageHeadWithNonce is PageHead, attaching nonce to GoSX-owned script
// elements when nonce is non-empty.
func (r *PageRuntime) PageHeadWithNonce(nonce string) gosx.Node {
	if r == nil {
		return gosx.Text("")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.active {
		return gosx.Text("")
	}
	return r.renderer.PageHeadWithNonce(nonce)
}

// Active reports whether the page registered any runtime engines.
func (r *PageRuntime) Active() bool {
	if r == nil {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.active
}

// Summary reports the bootstrap/runtime surface declared by the page runtime.
func (r *PageRuntime) Summary() PageRuntimeSummary {
	if r == nil || r.renderer == nil {
		return PageRuntimeSummary{BootstrapMode: "none"}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.active {
		return PageRuntimeSummary{BootstrapMode: "none"}
	}
	summary := r.renderer.Summary()
	return PageRuntimeSummary{
		Bootstrap:                       summary.Bootstrap,
		Runtime:                         strings.TrimSpace(summary.RuntimePath) != "",
		BootstrapMode:                   summary.BootstrapMode,
		Manifest:                        summary.Manifest,
		RuntimePath:                     summary.RuntimePath,
		WASMExecPath:                    summary.WASMExecPath,
		StandardGoWASMExecPath:          summary.StandardGoWASMExecPath,
		PatchPath:                       summary.PatchPath,
		BootstrapPath:                   summary.BootstrapPath,
		BootstrapFeatureIslandsPath:     summary.BootstrapFeatureIslandsPath,
		BootstrapFeatureEnginesPath:     summary.BootstrapFeatureEnginesPath,
		BootstrapFeatureHubsPath:        summary.BootstrapFeatureHubsPath,
		BootstrapFeatureControllersPath: summary.BootstrapFeatureControllersPath,
		BootstrapControllerInputPath:    summary.BootstrapControllerInputPath,
		BootstrapFeatureScene3DPath:     summary.BootstrapFeatureScene3DPath,
		BootstrapFeatureTextLayoutPath:  summary.BootstrapFeatureTextLayoutPath,
		BootstrapFeatureVideoIntegrity:  summary.BootstrapFeatureVideoIntegrity,
		HLSPath:                         summary.HLSPath,
		Islands:                         summary.Islands,
		ComputeIslands:                  summary.ComputeIslands,
		Engines:                         summary.Engines,
		Hubs:                            summary.Hubs,
		Controllers:                     summary.Controllers,
	}
}
