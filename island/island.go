// Package island provides the island rendering and manifest generation system.
//
// Islands are component subtrees that are server-rendered and then hydrated
// on the client. This package handles:
// - Marking components as islands
// - Generating hydration manifests
// - Rendering island wrapper HTML with anchor IDs
// - Serializing props for client delivery
package island

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html"
	"maps"
	neturl "net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"m31labs.dev/gosx/internal/filepolicy"
	"m31labs.dev/gosx/internal/htmlattr"
	"m31labs.dev/gosx/internal/scenechunks"
	"m31labs.dev/gosx/internal/sceneprobe"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
	runtimewasm "m31labs.dev/gosx/client/runtime/wasm"
	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/command"
	"m31labs.dev/gosx/controller"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/island/program"
)

// Renderer handles island-aware rendering of GoSX component trees.
type Renderer struct {
	fixturePreview                        bool
	basePath                              string
	manifest                              *hydrate.Manifest
	counter                               int
	engineIDs                             map[string]int // engines with an element, by ID
	bundleID                              string
	releaseManifestText                   bool
	programDir                            string // directory where island programs are stored
	programFormat                         string // "json" or "bin"
	preloadIslandPrograms                 bool
	programAssets                         map[string]programAsset
	appProgramRefs                        []string
	wasmExecPath                          string
	standardGoWASMExecPath                string
	patchPath                             string
	bootstrapPath                         string
	bootstrapLitePath                     string
	bootstrapRuntimePath                  string
	bootstrapRuntimeConfigured            bool
	bootstrapFeatureIslandsPath           string
	bootstrapFeatureEnginesPath           string
	bootstrapFeatureHubsPath              string
	bootstrapFeatureControllersPath       string
	bootstrapControllerInputPath          string
	bootstrapFeatureScene3dPath           string
	bootstrapFeatureScene3dCommandPath    string
	bootstrapFeatureScene3dExperiencePath string
	// bootstrapFeatureScene3dInstanceStreamPath serves the opt-in binary
	// instance-transform fast path. Advertised unconditionally, exactly like
	// bootstrapFeatureScene3dCommandPath above: instance-stream-bridge.ts
	// (in the always-loaded base scene3d bundle) lazy-loads the chunk on a
	// caller's first handle.applyInstanceStream(bytes) call, so the URL
	// must be on the page before any scene-content heuristic could ever
	// decide the page "needs" it — there is no such heuristic.
	bootstrapFeatureScene3dInstanceStreamPath string
	bootstrapFeatureScene3dHydratePath        string
	bootstrapFeatureScene3dWebGPUPath         string
	// bootstrapFeatureScene3dWebGLPath serves the WebGL2 renderer, which now
	// loads on demand. A WebGPU-capable browser never fetches it. The mount
	// code also fetches it when a WebGPU device is lost, so the fallback
	// ladder still reaches WebGL2 and then canvas.
	bootstrapFeatureScene3dWebGLPath     string
	bootstrapFeatureScene3dGLTFPath      string
	bootstrapFeatureScene3dAnimationPath string
	// bootstrapFeatureScene3dComputePath serves the GPU particle simulation,
	// the CPU particle fallback and the GPU instanced cull. The URL is
	// advertised only when a scene on the page declares a compute particle
	// system or an instanced mesh. A scene with one cube and one directional
	// light gets no URL, so its runtime cannot fetch the chunk at all.
	bootstrapFeatureScene3dComputePath string
	// bootstrapFeatureScene3dDecompressPath serves the quantized-array decoder
	// and the procedural point generators. Advertised only when a scene
	// carries a compressed array, a generator descriptor or a compression
	// policy.
	bootstrapFeatureScene3dDecompressPath string
	// Walk is advertised only when a Scene3D engine carries walk props.
	bootstrapFeatureScene3dWalkPath             string
	bootstrapFeatureScene3dModelPreparationPath string
	bootstrapFeatureScene3dTimelinePath         string
	bootstrapFeatureScene3dZoomPath             string
	bootstrapFeatureScene3dVesselPath           string
	bootstrapFeatureScene3dOceanQueryPath       string
	bootstrapFeatureScene3dHierarchyPath        string
	bootstrapFeatureScene3dSelenaLightingPath   string
	bootstrapFeatureScene3dDataTexturePath      string
	bootstrapFeatureScene3dWarmupPath           string
	bootstrapFeatureScene3dTextAtlasPath        string
	bootstrapFeatureScene3dOceanFFTPath         string
	bootstrapFeatureScene3dParticleBurstPath    string
	bootstrapFeatureScene3dDepthFXPath          string
	bootstrapFeatureScene3dPostFXWebGPUPath     string
	bootstrapFeatureScene3dPostFXWebGLPath      string
	bootstrapFeatureScene3dHTMLSurfacePath      string
	bootstrapFeatureScene3dDOMRegionsPath       string
	// bootstrapFeatureTextlayoutPath serves the demand-loaded text-layout
	// engine. The client decides when to fetch it, so the server never
	// emits a script tag or a preload hint for it. A preload would download
	// the chunk on every page and cancel the saving the split exists for.
	bootstrapFeatureTextlayoutPath string
	videoHLSPath                   string
	relayPath                      string
	islandRuntime                  hydrate.RuntimeRef
	runtimeVariants                map[string]hydrate.RuntimeRef
	runtimeAssets                  buildmanifest.RuntimeAssets
	perfAssets                     *buildmanifest.PerfAssetUses
	perfAssetBaseURL               string
	// featureChunkPaths maps an opt-in feature name (hydrate.Manifest.Features)
	// to its hashed public chunk URL, filled by ApplyBuildManifest.
	featureChunkPaths map[string]string
	bootstrapOnly     bool
	// lateSections is set when a streamed section can bring entries of its own.
	lateSections bool
	// pagePlan is, on a Fork, what the page of the section loads itself.
	pagePlan *clientRuntimePlan
}

type programAsset struct {
	path     string
	format   string
	hash     string
	appOwned bool
}

// Summary describes the client bootstrap/runtime surface required by a page.
type Summary struct {
	Bootstrap                       bool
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
	// BootstrapFeatureTextLayoutPath is the content-hashed text-layout chunk
	// URL, set on Scene3D pages. The client fetches that chunk on demand for
	// a scene label; without this URL the loader falls back to an unhashed
	// /gosx/ URL.
	BootstrapFeatureTextLayoutPath string
	BootstrapFeatureVideoIntegrity string
	HLSPath                        string
	Islands                        int
	ComputeIslands                 int
	Engines                        int
	Hubs                           int
	Controllers                    int
}

type clientRuntimePlan struct {
	Bootstrap          bool
	Mode               string
	Manifest           bool
	Selective          bool
	SharedRuntime      bool
	WASMExec           bool
	StandardGoWASMExec bool
	Patch              bool
	// PreviewRelay is true when the page should emit the cross-frame relay
	// script (gosx/relay.js) alongside the standard bootstrap. Driven by
	// the process-level previewBootstrapEnabled flag — see
	// island/preview_bootstrap.go. Independent of Mode: a
	// page may emit relay.js with mode="preview" (no islands, no engines)
	// or with mode="full" (islands present AND preview enabled).
	PreviewRelay bool
}

// ComputeIslandConfig describes a headless shared-runtime island. It uses the
// island VM and shared signal bridge, but does not render or patch a DOM root.
type ComputeIslandConfig struct {
	Name                 string
	BundleID             string
	Props                any
	Capabilities         []engine.Capability
	RequiredCapabilities []engine.Capability
	ProgramRef           string
	ProgramFormat        string
	ProgramHash          string
}

func enhancementKindForEngine(cfg engine.Config) string {
	if cfg.Kind == engine.KindVideo {
		return "video"
	}
	if strings.EqualFold(strings.TrimSpace(cfg.Name), "GoSXScene3D") {
		return "scene3d"
	}
	return "engine"
}

func enhancementFallbackForNode(node gosx.Node, fallback string) string {
	if node.IsZero() {
		return fallback
	}
	return "server"
}

// NewRenderer creates an island renderer.
type rendererTemplateEntry struct {
	manifest *buildmanifest.Manifest
	renderer *Renderer
}

var rendererTemplateCache atomic.Pointer[rendererTemplateEntry]
var rendererTemplateMu sync.Mutex

// NewRenderer copies immutable runtime configuration, with fresh request state.
func NewRenderer(bundleID string) *Renderer {
	manifest := loadDefaultBuildManifest()
	entry := rendererTemplateCache.Load()
	if entry == nil || entry.manifest != manifest {
		rendererTemplateMu.Lock()
		entry = rendererTemplateCache.Load()
		if entry == nil || entry.manifest != manifest {
			entry = &rendererTemplateEntry{manifest: manifest, renderer: newRendererTemplate(manifest)}
			rendererTemplateCache.Store(entry)
		}
		rendererTemplateMu.Unlock()
	}
	template := entry.renderer
	r := *template
	r.bundleID = bundleID
	r.manifest = hydrate.NewManifest()
	r.manifest.Runtime = template.manifest.Runtime
	r.manifest.Bundles = maps.Clone(template.manifest.Bundles)
	if bundle, ok := r.manifest.Bundles[""]; ok {
		delete(r.manifest.Bundles, "")
		r.manifest.Bundles[bundleID] = bundle
	}
	r.programAssets = maps.Clone(template.programAssets)
	r.runtimeVariants = maps.Clone(template.runtimeVariants)
	r.featureChunkPaths = maps.Clone(template.featureChunkPaths)
	return &r
}

// Fork returns a renderer with this renderer's runtime configuration and an
// empty manifest whose entry IDs carry scope. The fork shares no mutable state
// with the receiver, so another goroutine can register islands, engines, hubs
// and controllers on it while the receiver keeps serving its own page. Marshal
// the fork's manifest with ManifestJSON to get a delta the browser merges into
// the page it already booted.
func (r *Renderer) Fork(scope string) *Renderer {
	f := *r
	plan := r.clientRuntimePlan()
	f.pagePlan, f.lateSections = &plan, false
	f.manifest = hydrate.NewManifest()
	f.manifest.SetIDScope(scope)
	f.manifest.Runtime = r.manifest.Runtime
	f.manifest.Bundles = maps.Clone(r.manifest.Bundles)
	f.counter = 0
	f.engineIDs = nil
	f.appProgramRefs = slices.Clone(r.appProgramRefs)
	f.programAssets = maps.Clone(r.programAssets)
	f.runtimeVariants = maps.Clone(r.runtimeVariants)
	f.featureChunkPaths = maps.Clone(r.featureChunkPaths)
	return &f
}

// ForkScriptsWithNonce returns the script tags that the entries of a Fork need
// and its page does not load. Write them before the manifest of the fork. They
// have no defer attribute, so they have run when the browser reads that manifest.
func (r *Renderer) ForkScriptsWithNonce(nonce string) string {
	if r == nil || r.pagePlan == nil {
		return ""
	}
	var b strings.Builder
	write := func(needed, loaded bool, name, path string) {
		if needed && !loaded && path != "" {
			fmt.Fprintf(&b, `<script data-gosx-script="%s" src="%s"%s></script>`, name, html.EscapeString(path), r.runtimeScriptAttrs(path, nonce))
		}
	}
	plan := r.clientRuntimePlan()
	write(plan.StandardGoWASMExec, r.pagePlan.StandardGoWASMExec, "standard-go-wasm-exec", r.standardGoWASMExecPath)
	write(plan.WASMExec, r.pagePlan.WASMExec, "wasm-exec", r.wasmExecPath)
	return b.String()
}

// HasManifestEntries reports whether anything was registered on the manifest.
func (r *Renderer) HasManifestEntries() bool {
	return r != nil && r.manifest.HasEntries()
}

func newRendererTemplate(manifest *buildmanifest.Manifest) *Renderer {
	bundleID := ""
	runtimeAssets := buildmanifest.RuntimeAssets{}
	if manifest != nil {
		runtimeAssets = manifest.Runtime
	}
	renderer := &Renderer{
		manifest:        hydrate.NewManifest(),
		bundleID:        bundleID,
		programFormat:   "json", // default to dev mode
		programAssets:   make(map[string]programAsset),
		runtimeVariants: make(map[string]hydrate.RuntimeRef),
		runtimeAssets:   runtimeAssets,
	}
	renderer.wasmExecPath = renderer.versionCompatRuntimePath("/gosx/wasm_exec.js", strings.TrimSpace(runtimeAssets.WASMExec.Hash))
	renderer.standardGoWASMExecPath = renderer.versionCompatRuntimePath("/gosx/standard-go-wasm_exec.js", strings.TrimSpace(runtimeAssets.StandardGoWASMExec.Hash))
	renderer.patchPath = runtimehost.ManagedPatchAsset.Path
	renderer.bootstrapPath = renderer.versionCompatRuntimePath("/gosx/bootstrap.js", strings.TrimSpace(runtimeAssets.Bootstrap.Hash))
	renderer.bootstrapLitePath = renderer.versionCompatRuntimePath("/gosx/bootstrap-lite.js", strings.TrimSpace(runtimeAssets.BootstrapLite.Hash))
	renderer.bootstrapRuntimeConfigured = true
	renderer.bootstrapRuntimePath = renderer.versionCompatRuntimePath("/gosx/bootstrap-runtime.js", strings.TrimSpace(runtimeAssets.BootstrapRuntime.Hash))
	renderer.bootstrapFeatureIslandsPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-islands.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureIslands.Hash))
	renderer.bootstrapFeatureEnginesPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-engines.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureEngines.Hash))
	renderer.bootstrapFeatureHubsPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-hubs.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureHubs.Hash))
	renderer.bootstrapFeatureControllersPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-controllers.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureControllers.Hash))
	renderer.bootstrapControllerInputPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-controller-input.js", strings.TrimSpace(runtimeAssets.BootstrapControllerInput.Hash))
	renderer.bootstrapFeatureScene3dPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3D.Hash))
	renderer.bootstrapFeatureScene3dCommandPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-command.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DCommand.Hash))
	renderer.bootstrapFeatureScene3dExperiencePath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-experience.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DExperience.Hash))
	renderer.bootstrapFeatureScene3dInstanceStreamPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-instance-stream.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DInstanceStream.Hash))
	renderer.bootstrapFeatureScene3dHydratePath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-hydrate.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DHydrate.Hash))
	renderer.bootstrapFeatureScene3dWebGPUPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-webgpu.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DWebGPU.Hash))
	renderer.bootstrapFeatureScene3dWebGLPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-webgl.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DWebGL.Hash))
	renderer.bootstrapFeatureScene3dGLTFPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-gltf.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DGLTF.Hash))
	renderer.bootstrapFeatureScene3dAnimationPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-animation.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DAnimation.Hash))
	renderer.bootstrapFeatureScene3dComputePath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-compute.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DCompute.Hash))
	renderer.bootstrapFeatureScene3dDecompressPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-decompress.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DDecompress.Hash))
	renderer.bootstrapFeatureScene3dWalkPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-walk.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DWalk.Hash))
	renderer.bootstrapFeatureScene3dModelPreparationPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-model-preparation.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DModelPreparation.Hash))
	renderer.bootstrapFeatureScene3dZoomPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-zoom.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DZoom.Hash))
	renderer.bootstrapFeatureScene3dHierarchyPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-hierarchy.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DHierarchy.Hash))
	renderer.bootstrapFeatureScene3dSelenaLightingPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-selena-lighting.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DSelenaLighting.Hash))
	renderer.bootstrapFeatureScene3dDataTexturePath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-data-texture.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DDataTexture.Hash))
	renderer.bootstrapFeatureScene3dWarmupPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-warmup.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DWarmup.Hash))
	renderer.bootstrapFeatureScene3dTextAtlasPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-text-atlas.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DTextAtlas.Hash))
	renderer.bootstrapFeatureScene3dParticleBurstPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-particle-burst.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DParticleBurst.Hash))
	renderer.bootstrapFeatureScene3dDepthFXPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-depthfx.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DDepthFX.Hash))
	renderer.bootstrapFeatureScene3dPostFXWebGPUPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-postfx-webgpu.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DPostFXWebGPU.Hash))
	renderer.bootstrapFeatureScene3dPostFXWebGLPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-postfx-webgl.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DPostFXWebGL.Hash))
	renderer.bootstrapFeatureScene3dTimelinePath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-timeline.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DTimeline.Hash))
	renderer.bootstrapFeatureScene3dVesselPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-vessel.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DVessel.Hash))
	renderer.bootstrapFeatureScene3dOceanQueryPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-ocean-query.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DOceanQuery.Hash))
	renderer.bootstrapFeatureScene3dOceanFFTPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-scene3d-ocean-fft.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureScene3DOceanFFT.Hash))
	renderer.bootstrapFeatureTextlayoutPath = renderer.versionCompatRuntimePath("/gosx/bootstrap-feature-textlayout.js", strings.TrimSpace(runtimeAssets.BootstrapFeatureTextlayout.Hash))
	renderer.videoHLSPath = renderer.versionCompatRuntimePath("/gosx/hls.min.js", strings.TrimSpace(runtimeAssets.VideoHLS.Hash))
	renderer.relayPath = runtimehost.ManagedRelayAsset.Path
	if manifest != nil {
		// Development metadata describes stable /gosx/* URLs, with full digests
		// instead of content-addressed deployment filenames.
		if runtimeAssets.WASM.File == "" && runtimeAssets.WASM.Hash != "" {
			renderer.SetRuntime("/gosx/runtime.wasm", runtimeAssets.WASM.Hash, runtimeAssets.WASM.Size)
			return renderer
		}
		// ApplyBuildManifest only reads the manifest, so renderers may share
		// one cached pointer. Do not mutate a manifest returned by
		// loadDefaultBuildManifest.
		_ = renderer.ApplyBuildManifest(manifest, "/gosx/assets")
	}
	return renderer
}

var (
	manifestRootMu  sync.RWMutex
	manifestRoot    string
	manifestRootSet bool
)

// SetManifestRoot configures the directory where loadDefaultBuildManifest
// searches for build.json. When set (by the server package's SetRuntimeRoot),
// this overrides the default app-CWD search — the renderer's manifest lookup
// stays aligned with the file-serving root. Passing an empty string still
// counts as "explicitly set" and disables manifest loading, causing the
// renderer to emit plain /gosx/* URLs that route through the source fallback.
func SetManifestRoot(root string) {
	manifestRootMu.Lock()
	defer manifestRootMu.Unlock()
	manifestRoot = strings.TrimSpace(root)
	manifestRootSet = true
}

// ResetManifestRoot clears the override and restores legacy app-CWD lookup.
// Intended for test teardown.
func ResetManifestRoot() {
	manifestRootMu.Lock()
	defer manifestRootMu.Unlock()
	manifestRoot = ""
	manifestRootSet = false
}

func loadDefaultBuildManifest() *buildmanifest.Manifest {
	manifestRootMu.RLock()
	root := manifestRoot
	explicit := manifestRootSet
	manifestRootMu.RUnlock()

	if !explicit {
		// Legacy fallback: search the app CWD. Preserved for backward
		// compatibility with tests and callers that haven't adopted
		// SetManifestRoot.
		root = strings.TrimSpace(os.Getenv("GOSX_APP_ROOT"))
		if root == "" {
			wd, err := os.Getwd()
			if err != nil {
				return nil
			}
			root = wd
		}
	}

	if root == "" {
		return nil
	}
	if os.Getenv("GOSX_DEV") == "1" {
		candidate := filepath.Join(root, "build", buildmanifest.DevRuntimeManifestFile)
		if manifest := loadCachedBuildManifest(candidate); manifest != nil {
			return manifest
		}
		// Malformed or inaccessible development metadata must not silently
		// select a stale production build. A missing file retains legacy lookup.
		if _, err := os.Stat(candidate); !os.IsNotExist(err) {
			return nil
		}
	}

	for _, candidate := range []string{
		filepath.Join(root, "build.json"),
		filepath.Join(root, "dist", "build.json"),
	} {
		manifest := loadCachedBuildManifest(candidate)
		if manifest != nil {
			return manifest
		}
	}
	return nil
}

// buildManifestCacheEntry records one parsed build manifest plus the file
// identity it came from. A nil manifest caches the "not present" answer.
type buildManifestCacheEntry struct {
	modTimeNano int64
	size        int64
	manifest    *buildmanifest.Manifest
}

var (
	buildManifestCacheMu sync.Mutex
	buildManifestCache   = make(map[string]buildManifestCacheEntry, 4)
)

// loadCachedBuildManifest parses build.json at most once per file version.
//
// WHY: NewRenderer runs per request through route/fileeval.go, and every call
// re-read and re-decoded build.json. Key on path plus modification time plus
// size so a rebuild still picks up the new manifest.
//
// Hold one mutex for the whole lookup-and-fill. That keeps the cached pointer
// and the recorded file identity consistent under concurrent requests. Do not
// copy the read-then-write-without-lock pattern in
// server/runtime_assets.go:395-425 — it races.
func loadCachedBuildManifest(path string) *buildmanifest.Manifest {
	immutable := filepolicy.Immutable()
	if immutable {
		buildManifestCacheMu.Lock()
		entry, ok := buildManifestCache[path]
		buildManifestCacheMu.Unlock()
		if ok {
			return entry.manifest
		}
	}
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		if immutable {
			buildManifestCacheMu.Lock()
			buildManifestCache[path] = buildManifestCacheEntry{}
			buildManifestCacheMu.Unlock()
		}
		return nil
	}
	modTimeNano := info.ModTime().UnixNano()
	size := info.Size()

	buildManifestCacheMu.Lock()
	defer buildManifestCacheMu.Unlock()

	if entry, ok := buildManifestCache[path]; ok && entry.modTimeNano == modTimeNano && entry.size == size {
		return entry.manifest
	}

	manifest, loadErr := buildmanifest.Load(path)
	if loadErr != nil {
		manifest = nil
	}
	buildManifestCache[path] = buildManifestCacheEntry{
		modTimeNano: modTimeNano,
		size:        size,
		manifest:    manifest,
	}
	return manifest
}

// ResetBuildManifestCache drops every cached build manifest. Tests that write a
// build.json into a fresh directory use it to avoid a stale answer.
func ResetBuildManifestCache() {
	buildManifestCacheMu.Lock()
	buildManifestCache = make(map[string]buildManifestCacheEntry, 4)
	buildManifestCacheMu.Unlock()
}

// SetProgramDir sets the directory where island programs are stored.
func (r *Renderer) SetProgramDir(dir string) {
	r.programDir = dir
}

// SetProgramFormat sets the program format ("json" or "bin").
func (r *Renderer) SetProgramFormat(format string) {
	r.programFormat = format
}

// EnableIslandProgramPreload starts fetching island programs during HTML
// parsing. Call before rendering head hints on pages that budget for these
// eager requests. Other pages keep their default, lower-priority prefetches.
func (r *Renderer) EnableIslandProgramPreload() {
	r.preloadIslandPrograms = true
}

// SetProgramAsset registers an exact program asset for a component.
// Use this when build output is content-hashed and can't be inferred from name.
func (r *Renderer) SetProgramAsset(componentName, path, format, hash string) {
	r.setProgramAsset(componentName, path, format, hash, true)
}

func (r *Renderer) setProgramAsset(componentName, path, format, hash string, appOwned bool) {
	if format == "" {
		format = r.programFormat
	}
	r.programAssets[componentName] = programAsset{
		path:     path,
		format:   format,
		hash:     hash,
		appOwned: appOwned,
	}
}

// SetRuntime registers the shared WASM runtime in the manifest.
func (r *Renderer) SetRuntime(path string, hash string, size int64) {
	if hash == "" {
		hash = r.compatRuntimeHash(path)
	}
	path = r.versionCompatRuntimePath(path, hash)
	r.manifest.Runtime = hydrate.RuntimeRef{
		Path:         path,
		Hash:         hash,
		ManifestHash: runtimewasm.ManifestIdentity(),
		Size:         size,
		Variant:      string(runtimewasm.VariantFull),
		FeatureMask:  uint32(runtimewasm.FeatureMaskForVariant(runtimewasm.VariantFull)),
	}
	r.setRuntimeVariant(r.manifest.Runtime)
}

// SetIslandRuntime registers the smaller shared WASM runtime used by pages
// that hydrate islands but do not need the shared engine bridge.
func (r *Renderer) SetIslandRuntime(path string, hash string, size int64) {
	if strings.TrimSpace(path) == "" {
		return
	}
	if hash == "" {
		hash = r.compatRuntimeHash(path)
	}
	path = r.versionCompatRuntimePath(path, hash)
	r.islandRuntime = hydrate.RuntimeRef{
		Path:         path,
		Hash:         hash,
		ManifestHash: runtimewasm.ManifestIdentity(),
		Size:         size,
		Variant:      string(runtimewasm.VariantIslands),
		FeatureMask:  uint32(runtimewasm.FeatureMaskForVariant(runtimewasm.VariantIslands)),
	}
	r.setRuntimeVariant(r.islandRuntime)
}

func (r *Renderer) setRuntimeVariant(ref hydrate.RuntimeRef) {
	if r == nil || strings.TrimSpace(ref.Path) == "" {
		return
	}
	if r.runtimeVariants == nil {
		r.runtimeVariants = make(map[string]hydrate.RuntimeRef)
	}
	variant := strings.TrimSpace(ref.Variant)
	if variant == "" {
		variant = string(runtimewasm.VariantFull)
	}
	r.runtimeVariants[variant] = ref
}

// SetBundle registers a WASM bundle in the manifest.
func (r *Renderer) SetBundle(id string, path string) {
	r.manifest.Bundles[id] = hydrate.BundleRef{Path: path}
}

// SetClientAssetPaths overrides the default runtime script URLs used in PageHead.
func (r *Renderer) SetClientAssetPaths(wasmExecPath, patchPath, bootstrapPath string) {
	if wasmExecPath != "" {
		r.wasmExecPath = r.versionCompatRuntimePath(wasmExecPath, r.compatRuntimeHash(wasmExecPath))
	}
	if patchPath != "" {
		r.patchPath = r.versionCompatRuntimePath(patchPath, r.compatRuntimeHash(patchPath))
	}
	if bootstrapPath != "" {
		r.bootstrapPath = r.versionCompatRuntimePath(bootstrapPath, r.compatRuntimeHash(bootstrapPath))
	}
}

// SetStandardGoWASMExecPath overrides the standard-Go wasm_exec loader used
// only by RuntimeGoWASM engines. It is kept separate from the TinyGo/shared
// runtime shim so mixed pages cannot replace one runtime's Go constructor with
// the other.
func (r *Renderer) SetStandardGoWASMExecPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.standardGoWASMExecPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapLitePath overrides the bootstrap-only runtime script URL used on
// pages that only need document/presentation/text-layout enhancement.
func (r *Renderer) SetBootstrapLitePath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapLitePath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapRuntimePath overrides the selective runtime bootstrap script URL
// used on pages that need runtime features but not the Scene3D engine bundle.
func (r *Renderer) SetBootstrapRuntimePath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapRuntimePath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
	r.bootstrapRuntimeConfigured = true
}

// SetBootstrapFeaturePaths overrides the selective runtime feature chunk URLs.
func (r *Renderer) SetBootstrapFeaturePaths(islandsPath, enginesPath, hubsPath string) {
	if strings.TrimSpace(islandsPath) != "" {
		r.bootstrapFeatureIslandsPath = r.versionCompatRuntimePath(islandsPath, r.compatRuntimeHash(islandsPath))
	}
	if strings.TrimSpace(enginesPath) != "" {
		r.bootstrapFeatureEnginesPath = r.versionCompatRuntimePath(enginesPath, r.compatRuntimeHash(enginesPath))
	}
	if strings.TrimSpace(hubsPath) != "" {
		r.bootstrapFeatureHubsPath = r.versionCompatRuntimePath(hubsPath, r.compatRuntimeHash(hubsPath))
	}
}

// SetBootstrapFeatureControllersPath overrides the selective controller feature
// chunk URL.
func (r *Renderer) SetBootstrapFeatureControllersPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureControllersPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapControllerInputPath overrides the demand-loaded input chunk URL.
func (r *Renderer) SetBootstrapControllerInputPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapControllerInputPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureTextlayoutPath overrides the demand-loaded text-layout
// engine chunk URL.
func (r *Renderer) SetBootstrapFeatureTextlayoutPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureTextlayoutPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// BootstrapFeatureTextlayoutPath reports the resolved text-layout chunk URL.
// The client fetches this chunk itself once a page needs text layout, so the
// server exposes the content-hashed URL rather than emitting a script tag.
func (r *Renderer) BootstrapFeatureTextlayoutPath() string {
	return r.bootstrapFeatureTextlayoutPath
}

// SetBootstrapFeatureScene3DPath overrides the async Scene3D feature chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DCommandPath overrides the lazy Scene3D command
// bridge sub-feature chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DCommandPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dCommandPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DExperiencePath overrides the optional experience chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DExperiencePath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dExperiencePath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DInstanceStreamPath overrides the lazy Scene3D
// instance-stream sub-feature chunk URL. Emitted unconditionally as a
// data-* attribute, the same as SetBootstrapFeatureScene3DCommandPath: there
// is no scene-content signal that predicts whether a page will ever call
// handle.applyInstanceStream, so (unlike Compute/Decompress below) this
// cannot be gated on one.
func (r *Renderer) SetBootstrapFeatureScene3DInstanceStreamPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dInstanceStreamPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DHydratePath overrides the strict initial-hydrate
// chunk URL. The renderer emits it only for a shared Scene3D program.
func (r *Renderer) SetBootstrapFeatureScene3DHydratePath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dHydratePath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DWebGLPath overrides the demand-loaded Scene3D
// WebGL2 renderer chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DWebGLPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dWebGLPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DWebGPUPath overrides the async Scene3D WebGPU
// sub-feature chunk URL. Emitted inline after the main scene3d script tag,
// loaded on demand after Scene3D selects a usable WebGPU backend.
func (r *Renderer) SetBootstrapFeatureScene3DWebGPUPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dWebGPUPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DGLTFPath overrides the lazy Scene3D GLTF
// sub-feature chunk URL. NOT emitted as a static <script> tag — the
// main scene3d bundle's loadSceneModelAsset() helper dynamically
// inserts a <script> with this URL the first time a .glb/.gltf model
// is requested. Pages that never load models never fetch the chunk.
func (r *Renderer) SetBootstrapFeatureScene3DGLTFPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dGLTFPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DAnimationPath overrides the lazy Scene3D
// animation mixer sub-feature chunk URL. Consumers that want to drive
// keyframe animations or skeletal clips can fetch this chunk via
// window.__gosx_scene3d_animation_api.createMixer(). Pages without
// animations never fetch the chunk.
func (r *Renderer) SetBootstrapFeatureScene3DAnimationPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dAnimationPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DComputePath overrides the lazy Scene3D compute
// sub-feature chunk URL. NOT emitted as a static <script> tag: the base
// scene3d bundle inserts a script with this URL when the scene declares a
// compute particle system or an instanced mesh. A scene with neither gets no
// URL at all, so it cannot fetch the chunk.
func (r *Renderer) SetBootstrapFeatureScene3DComputePath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dComputePath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DWalkPath overrides the optional walking chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DWalkPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dWalkPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DModelPreparationPath overrides the opt-in preparation chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DModelPreparationPath(path string) {
	if r != nil {
		r.bootstrapFeatureScene3dModelPreparationPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
	}
}

// SetBootstrapFeatureScene3DZoomPath overrides the optional zoom chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DZoomPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dZoomPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DHierarchyPath overrides the demand-loaded hierarchy URL.
func (r *Renderer) SetBootstrapFeatureScene3DHierarchyPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dHierarchyPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DSelenaLightingPath overrides the content-gated
// Selena scene lighting URL.
func (r *Renderer) SetBootstrapFeatureScene3DSelenaLightingPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dSelenaLightingPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DDataTexturePath overrides the content-gated
// Selena data-texture upload URL.
func (r *Renderer) SetBootstrapFeatureScene3DDataTexturePath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dDataTexturePath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DWarmupPath overrides the content-gated shader
// warm-up URL.
func (r *Renderer) SetBootstrapFeatureScene3DWarmupPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dWarmupPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DTextAtlasPath overrides the content-gated text
// atlas URL.
func (r *Renderer) SetBootstrapFeatureScene3DTextAtlasPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dTextAtlasPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DParticleBurstPath overrides the demand-loaded burst URL.
func (r *Renderer) SetBootstrapFeatureScene3DParticleBurstPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dParticleBurstPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DDepthFXPath overrides the demand-loaded depth-effects URL (decals, motion blur).
func (r *Renderer) SetBootstrapFeatureScene3DDepthFXPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dDepthFXPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DPostFXWebGPUPath overrides the demand-loaded WebGPU
// post-effects URL (temporal anti-aliasing, depth of field, auto exposure).
func (r *Renderer) SetBootstrapFeatureScene3DPostFXWebGPUPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dPostFXWebGPUPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DPostFXWebGLPath overrides the demand-loaded WebGL
// post-effects URL (temporal anti-aliasing, depth of field, auto exposure).
func (r *Renderer) SetBootstrapFeatureScene3DPostFXWebGLPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dPostFXWebGLPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DTimelinePath overrides the demand-loaded timeline chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DTimelinePath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dTimelinePath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DVesselPath overrides the optional sailing chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DVesselPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dVesselPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DOceanQueryPath overrides the optional ocean query chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DOceanQueryPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dOceanQueryPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DOceanFFTPath overrides the optional spectral ocean chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DOceanFFTPath(path string) {
	if r == nil {
		return
	}
	r.bootstrapFeatureScene3dOceanFFTPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DHTMLSurfacePath overrides the content-gated
// HTMLSurface v2 chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DHTMLSurfacePath(path string) {
	if r == nil || strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dHTMLSurfacePath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DDOMRegionsPath overrides the content-gated
// Scene3D DOM-regions / @scene3d v2 uniform-sync chunk URL.
func (r *Renderer) SetBootstrapFeatureScene3DDOMRegionsPath(path string) {
	if r == nil || strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dDOMRegionsPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetBootstrapFeatureScene3DDecompressPath overrides the lazy Scene3D
// decompress sub-feature chunk URL. NOT emitted as a static <script> tag: the
// base scene3d bundle inserts a script with this URL before it builds the
// scene state, and only when the scene carries a compressed array, a generator
// descriptor or a compression policy.
func (r *Renderer) SetBootstrapFeatureScene3DDecompressPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.bootstrapFeatureScene3dDecompressPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

// SetVideoHLSPath overrides the runtime HLS library URL used by the built-in
// video engine when native HLS playback is unavailable.
func (r *Renderer) SetVideoHLSPath(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	r.videoHLSPath = r.versionCompatRuntimePath(path, r.compatRuntimeHash(path))
}

func (r *Renderer) compatRuntimeHash(path string) string {
	if asset, ok := r.runtimeScriptAsset(path); ok {
		return strings.TrimSpace(asset.Hash)
	}
	switch compatRuntimePath(path) {
	case "/gosx/runtime.wasm":
		return strings.TrimSpace(r.runtimeAssets.WASM.Hash)
	case "/gosx/runtime-islands.wasm":
		return strings.TrimSpace(r.runtimeAssets.WASMIslands.Hash)
	default:
		return ""
	}
}

func (r *Renderer) compatRuntimeIntegrity(path string) string {
	asset, ok := r.runtimeScriptAsset(path)
	if !ok {
		return ""
	}
	return strings.TrimSpace(asset.Integrity)
}

// runtimeScriptAsset resolves both stable compatibility URLs and the hashed
// production URLs installed by ApplyBuildManifest. A resolved path is trusted
// to carry an asset's digest only when it still ends in that manifest file;
// a later caller that points a setter at unrelated bytes must not inherit stale
// SRI metadata merely because it occupies the same renderer field.
func (r *Renderer) runtimeScriptAsset(path string) (buildmanifest.HashedAsset, bool) {
	target := compatRuntimePath(path)
	if _, ok := runtimehost.LookupRuntimeAsset(target); ok {
		return buildmanifest.HashedAsset{}, false
	}
	switch {
	case runtimeScriptAssetPathMatches(target, "/gosx/wasm_exec.js", r.wasmExecPath, r.runtimeAssets.WASMExec):
		return r.runtimeAssets.WASMExec, true
	case runtimeScriptAssetPathMatches(target, "/gosx/standard-go-wasm_exec.js", r.standardGoWASMExecPath, r.runtimeAssets.StandardGoWASMExec):
		return r.runtimeAssets.StandardGoWASMExec, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap.js", r.bootstrapPath, r.runtimeAssets.Bootstrap):
		return r.runtimeAssets.Bootstrap, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-lite.js", r.bootstrapLitePath, r.runtimeAssets.BootstrapLite):
		return r.runtimeAssets.BootstrapLite, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-runtime.js", r.bootstrapRuntimePath, r.runtimeAssets.BootstrapRuntime):
		return r.runtimeAssets.BootstrapRuntime, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-islands.js", r.bootstrapFeatureIslandsPath, r.runtimeAssets.BootstrapFeatureIslands):
		return r.runtimeAssets.BootstrapFeatureIslands, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-engines.js", r.bootstrapFeatureEnginesPath, r.runtimeAssets.BootstrapFeatureEngines):
		return r.runtimeAssets.BootstrapFeatureEngines, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-hubs.js", r.bootstrapFeatureHubsPath, r.runtimeAssets.BootstrapFeatureHubs):
		return r.runtimeAssets.BootstrapFeatureHubs, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-controllers.js", r.bootstrapFeatureControllersPath, r.runtimeAssets.BootstrapFeatureControllers):
		return r.runtimeAssets.BootstrapFeatureControllers, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-controller-input.js", r.bootstrapControllerInputPath, r.runtimeAssets.BootstrapControllerInput):
		return r.runtimeAssets.BootstrapControllerInput, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d.js", r.bootstrapFeatureScene3dPath, r.runtimeAssets.BootstrapFeatureScene3D):
		return r.runtimeAssets.BootstrapFeatureScene3D, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-command.js", r.bootstrapFeatureScene3dCommandPath, r.runtimeAssets.BootstrapFeatureScene3DCommand):
		return r.runtimeAssets.BootstrapFeatureScene3DCommand, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-experience.js", r.bootstrapFeatureScene3dExperiencePath, r.runtimeAssets.BootstrapFeatureScene3DExperience):
		return r.runtimeAssets.BootstrapFeatureScene3DExperience, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-instance-stream.js", r.bootstrapFeatureScene3dInstanceStreamPath, r.runtimeAssets.BootstrapFeatureScene3DInstanceStream):
		return r.runtimeAssets.BootstrapFeatureScene3DInstanceStream, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-hydrate.js", r.bootstrapFeatureScene3dHydratePath, r.runtimeAssets.BootstrapFeatureScene3DHydrate):
		return r.runtimeAssets.BootstrapFeatureScene3DHydrate, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-webgpu.js", r.bootstrapFeatureScene3dWebGPUPath, r.runtimeAssets.BootstrapFeatureScene3DWebGPU):
		return r.runtimeAssets.BootstrapFeatureScene3DWebGPU, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-webgl.js", r.bootstrapFeatureScene3dWebGLPath, r.runtimeAssets.BootstrapFeatureScene3DWebGL):
		return r.runtimeAssets.BootstrapFeatureScene3DWebGL, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-gltf.js", r.bootstrapFeatureScene3dGLTFPath, r.runtimeAssets.BootstrapFeatureScene3DGLTF):
		return r.runtimeAssets.BootstrapFeatureScene3DGLTF, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-animation.js", r.bootstrapFeatureScene3dAnimationPath, r.runtimeAssets.BootstrapFeatureScene3DAnimation):
		return r.runtimeAssets.BootstrapFeatureScene3DAnimation, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-compute.js", r.bootstrapFeatureScene3dComputePath, r.runtimeAssets.BootstrapFeatureScene3DCompute):
		return r.runtimeAssets.BootstrapFeatureScene3DCompute, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-decompress.js", r.bootstrapFeatureScene3dDecompressPath, r.runtimeAssets.BootstrapFeatureScene3DDecompress):
		return r.runtimeAssets.BootstrapFeatureScene3DDecompress, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-walk.js", r.bootstrapFeatureScene3dWalkPath, r.runtimeAssets.BootstrapFeatureScene3DWalk):
		return r.runtimeAssets.BootstrapFeatureScene3DWalk, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-model-preparation.js", r.bootstrapFeatureScene3dModelPreparationPath, r.runtimeAssets.BootstrapFeatureScene3DModelPreparation):
		return r.runtimeAssets.BootstrapFeatureScene3DModelPreparation, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-zoom.js", r.bootstrapFeatureScene3dZoomPath, r.runtimeAssets.BootstrapFeatureScene3DZoom):
		return r.runtimeAssets.BootstrapFeatureScene3DZoom, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-hierarchy.js", r.bootstrapFeatureScene3dHierarchyPath, r.runtimeAssets.BootstrapFeatureScene3DHierarchy):
		return r.runtimeAssets.BootstrapFeatureScene3DHierarchy, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-selena-lighting.js", r.bootstrapFeatureScene3dSelenaLightingPath, r.runtimeAssets.BootstrapFeatureScene3DSelenaLighting):
		return r.runtimeAssets.BootstrapFeatureScene3DSelenaLighting, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-data-texture.js", r.bootstrapFeatureScene3dDataTexturePath, r.runtimeAssets.BootstrapFeatureScene3DDataTexture):
		return r.runtimeAssets.BootstrapFeatureScene3DDataTexture, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-warmup.js", r.bootstrapFeatureScene3dWarmupPath, r.runtimeAssets.BootstrapFeatureScene3DWarmup):
		return r.runtimeAssets.BootstrapFeatureScene3DWarmup, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-text-atlas.js", r.bootstrapFeatureScene3dTextAtlasPath, r.runtimeAssets.BootstrapFeatureScene3DTextAtlas):
		return r.runtimeAssets.BootstrapFeatureScene3DTextAtlas, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-particle-burst.js", r.bootstrapFeatureScene3dParticleBurstPath, r.runtimeAssets.BootstrapFeatureScene3DParticleBurst):
		return r.runtimeAssets.BootstrapFeatureScene3DParticleBurst, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-depthfx.js", r.bootstrapFeatureScene3dDepthFXPath, r.runtimeAssets.BootstrapFeatureScene3DDepthFX):
		return r.runtimeAssets.BootstrapFeatureScene3DDepthFX, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-postfx-webgpu.js", r.bootstrapFeatureScene3dPostFXWebGPUPath, r.runtimeAssets.BootstrapFeatureScene3DPostFXWebGPU):
		return r.runtimeAssets.BootstrapFeatureScene3DPostFXWebGPU, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-postfx-webgl.js", r.bootstrapFeatureScene3dPostFXWebGLPath, r.runtimeAssets.BootstrapFeatureScene3DPostFXWebGL):
		return r.runtimeAssets.BootstrapFeatureScene3DPostFXWebGL, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-timeline.js", r.bootstrapFeatureScene3dTimelinePath, r.runtimeAssets.BootstrapFeatureScene3DTimeline):
		return r.runtimeAssets.BootstrapFeatureScene3DTimeline, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-vessel.js", r.bootstrapFeatureScene3dVesselPath, r.runtimeAssets.BootstrapFeatureScene3DVessel):
		return r.runtimeAssets.BootstrapFeatureScene3DVessel, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-ocean-query.js", r.bootstrapFeatureScene3dOceanQueryPath, r.runtimeAssets.BootstrapFeatureScene3DOceanQuery):
		return r.runtimeAssets.BootstrapFeatureScene3DOceanQuery, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-scene3d-ocean-fft.js", r.bootstrapFeatureScene3dOceanFFTPath, r.runtimeAssets.BootstrapFeatureScene3DOceanFFT):
		return r.runtimeAssets.BootstrapFeatureScene3DOceanFFT, true
	case runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-textlayout.js", r.bootstrapFeatureTextlayoutPath, r.runtimeAssets.BootstrapFeatureTextlayout):
		return r.runtimeAssets.BootstrapFeatureTextlayout, true
	case runtimeScriptAssetPathMatches(target, "/gosx/patch.js", r.patchPath, r.runtimeAssets.Patch):
		return r.runtimeAssets.Patch, true
	case runtimeScriptAssetPathMatches(target, "/gosx/hls.min.js", r.videoHLSPath, r.runtimeAssets.VideoHLS):
		return r.runtimeAssets.VideoHLS, true
	case runtimeScriptAssetPathMatches(target, "/gosx/relay.js", r.relayPath, r.runtimeAssets.Relay):
		return r.runtimeAssets.Relay, true
	default:
		for name, asset := range r.runtimeAssets.Features {
			if runtimeScriptAssetPathMatches(target, "/gosx/bootstrap-feature-"+name+".js", r.featureChunkPaths[name], asset) {
				return asset, true
			}
		}
		return buildmanifest.HashedAsset{}, false
	}
}

func runtimeScriptAssetPathMatches(target, canonical, resolved string, asset buildmanifest.HashedAsset) bool {
	if target == canonical {
		return true
	}
	file := strings.TrimLeft(strings.TrimSpace(asset.File), "/")
	if target == "" || file == "" || (target != "/"+file && !strings.HasSuffix(target, "/"+file)) {
		return false
	}
	return target == compatRuntimePath(resolved)
}

func (r *Renderer) versionCompatRuntimePath(path, hash string) string {
	hash = strings.TrimSpace(hash)
	if hash == "" {
		return path
	}
	target := compatRuntimePath(path)
	switch target {
	case "/gosx/runtime.wasm", "/gosx/runtime-islands.wasm", "/gosx/wasm_exec.js", "/gosx/standard-go-wasm_exec.js", "/gosx/bootstrap.js", "/gosx/bootstrap-lite.js", "/gosx/bootstrap-runtime.js", "/gosx/bootstrap-feature-islands.js", "/gosx/bootstrap-feature-engines.js", "/gosx/bootstrap-feature-hubs.js", "/gosx/bootstrap-feature-controllers.js", "/gosx/bootstrap-feature-scene3d.js", "/gosx/bootstrap-feature-scene3d-command.js", "/gosx/bootstrap-feature-scene3d-experience.js", "/gosx/bootstrap-feature-scene3d-instance-stream.js", "/gosx/bootstrap-feature-scene3d-hydrate.js", "/gosx/bootstrap-feature-scene3d-webgpu.js", "/gosx/bootstrap-feature-scene3d-webgl.js", "/gosx/bootstrap-feature-scene3d-gltf.js", "/gosx/bootstrap-feature-scene3d-animation.js", "/gosx/bootstrap-feature-scene3d-compute.js", "/gosx/bootstrap-feature-scene3d-decompress.js", "/gosx/bootstrap-feature-textlayout.js", "/gosx/patch.js", "/gosx/hls.min.js", "/gosx/relay.js":
		if path == target {
			return path + "?v=" + neturl.QueryEscape(hash)
		}
		parsed, err := neturl.Parse(path)
		if err != nil || parsed == nil || parsed.Scheme != "" || parsed.Host != "" {
			return path
		}
		query := parsed.Query()
		if query.Get("v") == "" {
			query.Set("v", hash)
			parsed.RawQuery = query.Encode()
		}
		return parsed.String()
	default:
		return path
	}
}

func compatRuntimePath(path string) string {
	// Manifest asset URLs are normally plain absolute paths. Their URL path
	// is already available, so avoid allocating a URL for every candidate in
	// runtimeScriptAsset. Keep parsing authority, escaped path, query, and
	// fragment forms so their matching semantics stay the same.
	if path == "" || (strings.HasPrefix(path, "/") && !strings.HasPrefix(path, "//") && !strings.ContainsAny(path, "%?#")) {
		return strings.TrimSpace(path)
	}
	parsed, err := neturl.Parse(path)
	if err != nil || parsed == nil {
		return strings.TrimSpace(path)
	}
	return strings.TrimSpace(parsed.Path)
}

// runtimeScriptAttrs returns the browser policy attributes shared by every
// GoSX-owned external script. Runtime scripts are always DOM scripts during a
// soft navigation; explicit type/cross-origin/referrer policy values keep the
// browser's behavior deterministic instead of inheriting page defaults.
//
// Build manifests store content hashes as hex. Convert a complete SHA-256 hash
// to the SRI form when one is available; compatibility/test hashes that are not
// complete digests deliberately omit integrity rather than emitting a value the
// browser would reject.
func (r *Renderer) runtimeScriptAttrs(path string, nonce string) string {
	attrs := ` type="text/javascript" crossorigin="anonymous" referrerpolicy="no-referrer"`
	integrity := r.compatRuntimeIntegrity(path)
	if integrity == "" {
		integrity = sriIntegrity(r.compatRuntimeHash(path))
	}
	if integrity != "" {
		attrs += ` integrity="` + html.EscapeString(integrity) + `"`
	}
	return attrs + cspNonceAttr(nonce)
}

// scriptPreloadAttrs returns the attributes for a script preload link. It
// mirrors runtimeScriptAttrs without the script type: a preload link still
// needs the same cross-origin and referrer policy, and the same SRI
// integrity when the manifest carries a complete digest. Compatibility or
// test hashes that are not complete digests omit integrity rather than
// emitting a value the browser would reject.
func (r *Renderer) scriptPreloadAttrs(path string, nonce string) string {
	attrs := ` crossorigin="anonymous" referrerpolicy="no-referrer"`
	integrity := r.compatRuntimeIntegrity(path)
	if integrity == "" {
		integrity = sriIntegrity(r.compatRuntimeHash(path))
	}
	if integrity != "" {
		attrs += ` integrity="` + html.EscapeString(integrity) + `"`
	}
	return attrs + preloadNonceAttr(nonce)
}

func sriIntegrity(hash string) string {
	raw, err := hex.DecodeString(strings.TrimSpace(hash))
	if err != nil || len(raw) != sha256.Size {
		return ""
	}
	return "sha256-" + base64.StdEncoding.EncodeToString(raw)
}

// ApplyBuildManifest wires hashed runtime and island asset URLs into the renderer.
// assetBaseURL should be the public URL prefix that serves dist/assets.
func (r *Renderer) ApplyBuildManifest(manifest *buildmanifest.Manifest, assetBaseURL string) error {
	if manifest == nil {
		return fmt.Errorf("build manifest is nil")
	}
	if err := manifest.ValidateIslandAssets(); err != nil {
		return fmt.Errorf("apply build manifest: %w", err)
	}
	if err := manifest.ValidatePerfAssetUses(); err != nil {
		return err
	}
	r.perfAssets = clonePerfAssetUses(manifest.PerfAssetUses)
	r.perfAssetBaseURL = assetBaseURL

	runtime := manifest.RuntimeURLs(assetBaseURL)
	r.bootstrapRuntimeConfigured = runtime.BootstrapRuntime != ""
	r.runtimeAssets = manifest.Runtime
	if runtime.WASM != "" {
		r.SetRuntime(runtime.WASM, manifest.Runtime.WASM.Hash, manifest.Runtime.WASM.Size)
		r.manifest.Runtime.GzipSize = manifest.Runtime.WASM.GzipSize
		r.manifest.Runtime.BrotliSize = manifest.Runtime.WASM.BrotliSize
		r.setRuntimeVariant(r.manifest.Runtime)
		r.SetBundle(r.bundleID, runtime.WASM)
	}
	if runtime.WASMIslands != "" {
		r.SetIslandRuntime(runtime.WASMIslands, manifest.Runtime.WASMIslands.Hash, manifest.Runtime.WASMIslands.Size)
		r.islandRuntime.GzipSize = manifest.Runtime.WASMIslands.GzipSize
		r.islandRuntime.BrotliSize = manifest.Runtime.WASMIslands.BrotliSize
		r.setRuntimeVariant(r.islandRuntime)
	}
	for id, asset := range manifest.Runtime.WASMVariants {
		path := runtime.WASMVariants[id]
		if strings.TrimSpace(path) == "" {
			continue
		}
		variant := strings.TrimSpace(asset.Variant)
		if variant == "" {
			variant = strings.TrimSpace(id)
		}
		mask := asset.FeatureMask
		if mask == 0 {
			mask = uint32(runtimewasm.RequiredFeaturesForVariant(runtimewasm.Variant(variant)))
		}
		r.setRuntimeVariant(hydrate.RuntimeRef{
			Path:         path,
			Hash:         asset.Hash,
			ManifestHash: firstNonEmptyRuntimeManifestHash(asset.ManifestHash),
			Size:         asset.Size,
			GzipSize:     asset.GzipSize,
			BrotliSize:   asset.BrotliSize,
			Variant:      variant,
			FeatureMask:  mask,
		})
	}
	// WASMIslands remains a compatibility artifact for manifests that predate
	// capability-linked profiles. Once a manifest advertises variants, the
	// alias must not compete with core as an independent fifth profile.
	if len(manifest.Runtime.WASMVariants) > 0 {
		delete(r.runtimeVariants, string(runtimewasm.VariantIslands))
	}
	r.featureChunkPaths = nil
	if len(runtime.Features) > 0 {
		r.featureChunkPaths = make(map[string]string, len(runtime.Features))
		for name, url := range runtime.Features {
			r.featureChunkPaths[name] = url
		}
	}
	r.SetClientAssetPaths(runtime.WASMExec, "", runtime.Bootstrap)
	r.SetStandardGoWASMExecPath(runtime.StandardGoWASMExec)
	r.SetBootstrapLitePath(runtime.BootstrapLite)
	r.SetBootstrapRuntimePath(runtime.BootstrapRuntime)
	r.SetBootstrapFeaturePaths(runtime.BootstrapFeatureIslands, runtime.BootstrapFeatureEngines, runtime.BootstrapFeatureHubs)
	r.SetBootstrapFeatureControllersPath(runtime.BootstrapFeatureControllers)
	r.SetBootstrapControllerInputPath(runtime.BootstrapControllerInput)
	r.SetBootstrapFeatureTextlayoutPath(runtime.BootstrapFeatureTextlayout)
	r.SetBootstrapFeatureScene3DPath(runtime.BootstrapFeatureScene3D)
	r.SetBootstrapFeatureScene3DCommandPath(runtime.BootstrapFeatureScene3DCommand)
	r.SetBootstrapFeatureScene3DExperiencePath(runtime.BootstrapFeatureScene3DExperience)
	r.SetBootstrapFeatureScene3DInstanceStreamPath(runtime.BootstrapFeatureScene3DInstanceStream)
	r.SetBootstrapFeatureScene3DHydratePath(runtime.BootstrapFeatureScene3DHydrate)
	r.SetBootstrapFeatureScene3DWebGPUPath(runtime.BootstrapFeatureScene3DWebGPU)
	r.SetBootstrapFeatureScene3DWebGLPath(runtime.BootstrapFeatureScene3DWebGL)
	r.SetBootstrapFeatureScene3DGLTFPath(runtime.BootstrapFeatureScene3DGLTF)
	r.SetBootstrapFeatureScene3DAnimationPath(runtime.BootstrapFeatureScene3DAnimation)
	r.SetBootstrapFeatureScene3DComputePath(runtime.BootstrapFeatureScene3DCompute)
	r.SetBootstrapFeatureScene3DDecompressPath(runtime.BootstrapFeatureScene3DDecompress)
	r.SetBootstrapFeatureScene3DWalkPath(runtime.BootstrapFeatureScene3DWalk)
	r.SetBootstrapFeatureScene3DModelPreparationPath(runtime.BootstrapFeatureScene3DModelPreparation)
	r.SetBootstrapFeatureScene3DZoomPath(runtime.BootstrapFeatureScene3DZoom)
	r.SetBootstrapFeatureScene3DHierarchyPath(runtime.BootstrapFeatureScene3DHierarchy)
	r.SetBootstrapFeatureScene3DSelenaLightingPath(runtime.BootstrapFeatureScene3DSelenaLighting)
	r.SetBootstrapFeatureScene3DDataTexturePath(runtime.BootstrapFeatureScene3DDataTexture)
	r.SetBootstrapFeatureScene3DWarmupPath(runtime.BootstrapFeatureScene3DWarmup)
	r.SetBootstrapFeatureScene3DTextAtlasPath(runtime.BootstrapFeatureScene3DTextAtlas)
	r.SetBootstrapFeatureScene3DParticleBurstPath(runtime.BootstrapFeatureScene3DParticleBurst)
	r.SetBootstrapFeatureScene3DDepthFXPath(runtime.BootstrapFeatureScene3DDepthFX)
	r.SetBootstrapFeatureScene3DPostFXWebGPUPath(runtime.BootstrapFeatureScene3DPostFXWebGPU)
	r.SetBootstrapFeatureScene3DPostFXWebGLPath(runtime.BootstrapFeatureScene3DPostFXWebGL)
	r.SetBootstrapFeatureScene3DTimelinePath(runtime.BootstrapFeatureScene3DTimeline)
	r.SetBootstrapFeatureScene3DVesselPath(runtime.BootstrapFeatureScene3DVessel)
	r.SetBootstrapFeatureScene3DOceanQueryPath(runtime.BootstrapFeatureScene3DOceanQuery)
	r.SetBootstrapFeatureScene3DOceanFFTPath(runtime.BootstrapFeatureScene3DOceanFFT)
	r.SetVideoHLSPath(runtime.VideoHLS)

	for _, asset := range manifest.Islands {
		r.setProgramAsset(asset.Name, manifest.IslandURL(assetBaseURL, asset), asset.Format, asset.Hash, false)
	}

	return nil
}

func firstNonEmptyRuntimeManifestHash(value string) string {
	if value = strings.TrimSpace(value); value != "" {
		return value
	}
	return runtimewasm.ManifestIdentity()
}

// LoadBuildManifest reads a build manifest from disk and applies its asset URLs.
func (r *Renderer) LoadBuildManifest(path, assetBaseURL string) error {
	manifest, err := buildmanifest.Load(path)
	if err != nil {
		return err
	}
	return r.ApplyBuildManifest(manifest, assetBaseURL)
}

// RenderIsland wraps a component in an island container and registers it in the manifest.
func (r *Renderer) RenderIsland(componentName string, props any, content gosx.Node) gosx.Node {
	id, err := r.manifest.AddIsland(componentName, r.bundleID, props)
	if err != nil {
		return gosx.El("div",
			gosx.Attrs(gosx.Attr("class", "gosx-error")),
			gosx.Text(fmt.Sprintf("island error: %v", err)),
		)
	}

	// Set program ref fields on the new entry
	lastIdx := len(r.manifest.Islands) - 1
	r.applyProgramRef(&r.manifest.Islands[lastIdx], componentName)

	r.counter++

	// Wrap content in an island root div
	return gosx.El("div",
		gosx.Attrs(
			gosx.Attr("id", id),
			gosx.Attr("data-gosx-island", componentName),
			gosx.Attr("data-gosx-enhance", "island"),
			gosx.Attr("data-gosx-enhance-layer", "runtime"),
			gosx.Attr("data-gosx-fallback", enhancementFallbackForNode(content, "none")),
		),
		content,
	)
}

// RenderIslandWithEvents wraps a component with event bindings.
func (r *Renderer) RenderIslandWithEvents(componentName string, props any, events []hydrate.EventSlot, content gosx.Node) gosx.Node {
	id, err := r.manifest.AddIsland(componentName, r.bundleID, props)
	if err != nil {
		return gosx.El("div", gosx.Text(fmt.Sprintf("island error: %v", err)))
	}

	// Add events and program ref to the last island entry
	lastIdx := len(r.manifest.Islands) - 1
	r.manifest.Islands[lastIdx].Events = append([]hydrate.EventSlot{}, events...)
	r.applyProgramRef(&r.manifest.Islands[lastIdx], componentName)

	r.counter++

	return gosx.El("div",
		gosx.Attrs(
			gosx.Attr("id", id),
			gosx.Attr("data-gosx-island", componentName),
			gosx.Attr("data-gosx-enhance", "island"),
			gosx.Attr("data-gosx-enhance-layer", "runtime"),
			gosx.Attr("data-gosx-fallback", enhancementFallbackForNode(content, "none")),
		),
		content,
	)
}

// Manifest returns the generated hydration manifest.
func (r *Renderer) Manifest() *hydrate.Manifest {
	return r.manifest
}

// RegisterController adds a declarative headless controller to the manifest.
func (r *Renderer) RegisterController(config controller.Config) string {
	if r == nil || r.manifest == nil {
		return ""
	}
	return r.manifest.AddController(config)
}

// AddCommands registers named page actions in the hydration manifest.
func (r *Renderer) AddCommands(cmds ...command.Command) error {
	if r == nil || r.manifest == nil {
		return nil
	}
	return r.manifest.AddCommands(cmds...)
}

func (r *Renderer) clientManifest() *hydrate.Manifest {
	if r == nil || r.manifest == nil {
		return nil
	}
	manifest := *r.manifest
	manifest.Features = r.explicitFeatures()
	// The browser never reads lazyChunks. `gosx build` runs the app with
	// GOSX_STATIC_EXPORT=1, reads the field from each exported page into
	// build.json routeLazyChunks for the wire gate, and then removes it from the
	// page. Pages served at request time therefore do not carry it.
	if os.Getenv("GOSX_STATIC_EXPORT") == "1" {
		manifest.LazyChunks = r.scene3DLazyChunks()
	}
	manifest.Preview = r.clientRuntimePlan().Mode == "preview"
	if len(r.manifest.Bundles) > 0 {
		manifest.Bundles = make(map[string]hydrate.BundleRef, len(r.manifest.Bundles))
		for id, bundle := range r.manifest.Bundles {
			manifest.Bundles[id] = bundle
		}
	}
	if !r.needsSharedRuntime() {
		manifest.Runtime = hydrate.RuntimeRef{}
		delete(manifest.Bundles, r.bundleID)
	} else {
		manifest.Runtime = r.selectedRuntimeRef()
		if manifest.Bundles != nil && r.bundleID != "" && manifest.Runtime.Path != "" {
			manifest.Bundles[r.bundleID] = hydrate.BundleRef{
				Path: manifest.Runtime.Path,
				Hash: manifest.Runtime.Hash,
				Size: manifest.Runtime.Size,
			}
		}
	}
	return manifest.WithBasePath(r.basePath)
}

// RequireFeature asks the browser loader to fetch the opt-in runtime chunk
// bootstrap-feature-<name>.js for this page. The name must be lowercase words
// joined by dashes. Required features select the selective runtime even when
// the page has no engines, islands, hubs or controllers.
func (r *Renderer) RequireFeature(name string) error {
	if r == nil {
		return fmt.Errorf("island renderer is nil")
	}
	return r.manifest.RequireFeature(name)
}

// FeaturePaths maps each runtime feature chunk the page can load to its public
// URL: the six legacy chunks the page uses (islands, engines, hubs,
// controllers, scene3d, textlayout) plus every feature the page requires
// through RequireFeature. The document contract publishes a flat
// bootstrapFeature<Name>Path key for each non-legacy entry. It returns nil
// when the page loads no chunk. It lives beside Summary, not in it, so Summary
// stays comparable with ==.
func (r *Renderer) FeaturePaths() map[string]string {
	if r == nil {
		return nil
	}
	paths := map[string]string{}
	if r.hasVideoEngines() {
		paths["video"] = r.requiredFeaturePath("video")
	}
	if !r.clientRuntimePlan().Selective {
		if len(paths) == 0 {
			return nil
		}
		return paths
	}
	summary := r.Summary()
	for name, path := range map[string]string{
		"islands":     summary.BootstrapFeatureIslandsPath,
		"engines":     summary.BootstrapFeatureEnginesPath,
		"hubs":        summary.BootstrapFeatureHubsPath,
		"controllers": summary.BootstrapFeatureControllersPath,
		"scene3d":     summary.BootstrapFeatureScene3DPath,
		"textlayout":  summary.BootstrapFeatureTextLayoutPath,
	} {
		if strings.TrimSpace(path) != "" {
			paths[name] = path
		}
	}
	for _, name := range r.requiredFeatureNames() {
		paths[name] = r.requiredFeaturePath(name)
		for _, lazy := range lazyFeatureChunks[name] {
			paths[lazy] = r.requiredFeaturePath(lazy)
		}
	}
	// The engines feature fetches this one itself on a page that holds a canvas
	// board or an engine surface. The server doesn't know: neither is in the
	// manifest, and a deferred block can bring one later.
	if paths["engines"] != "" {
		paths["engine-surfaces"] = r.requiredFeaturePath("engine-surfaces")
	}
	if len(paths) == 0 {
		return nil
	}
	return paths
}

// lazyFeatureChunks names the chunks a required feature fetches itself, when
// it needs them: the opengame feature loads the vendored SDK only inside an
// OpenGame frame. The page publishes their URLs, so the loader finds them and
// a static export stages them, but never loads or preloads them.
var lazyFeatureChunks = map[string][]string{"opengame": {"opengame-sdk"}}

// legacyFeatureNames are the chunks that predate manifest.features. Their
// contract keys and Summary fields keep their original names.
var legacyFeatureNames = map[string]bool{
	"islands": true, "engines": true, "hubs": true,
	"controllers": true, "scene3d": true, "textlayout": true,
}

// requiredFeaturePath returns the public URL for a non-legacy required
// feature: the hashed manifest URL when the build recorded one, otherwise the
// unversioned /gosx/ compatibility URL the server resolves at request time.
func (r *Renderer) requiredFeaturePath(name string) string {
	if path := r.featureChunkPaths[name]; path != "" {
		return path
	}
	if spec, ok := scenechunks.Lookup(name); ok && spec.FeatureName == name {
		return spec.DefaultPath
	}
	return "/gosx/bootstrap-feature-" + name + ".js"
}

// explicitFeatures returns the features the page named with RequireFeature,
// without scene3d. scene3d is entry-driven: the loader waits on a signal from a
// script the renderer emits only for a GoSXScene3D engine, so an explicit
// requirement (a caller can assign the exported field) must never reach the
// page.
func (r *Renderer) explicitFeatures() []string {
	var names []string
	for _, name := range r.manifest.Features {
		if name != "scene3d" {
			names = append(names, name)
		}
	}
	return names
}

// pageFeatures is the one place that decides which runtime feature chunks a
// page loads: the chunks its manifest entries imply, plus the explicit
// requirements, minus the rejected scene3d. The client contract fields,
// preload links, summary and FeaturePaths all read it, and static export finds
// chunks through the URLs those publish.
func (r *Renderer) pageFeatures() map[string]bool {
	set := map[string]bool{}
	if len(r.manifest.Islands) > 0 || len(r.manifest.ComputeIslands) > 0 {
		set["islands"] = true
	}
	if len(r.manifest.Engines) > 0 {
		set["engines"] = true
	}
	if len(r.manifest.Hubs) > 0 {
		set["hubs"] = true
	}
	if len(r.manifest.Controllers) > 0 {
		set["controllers"] = true
	}
	if r.hasDeferredEngines() {
		set["deferred-engines"] = true
	}
	if r.hasSceneEngines() {
		set["scene3d"] = true
		set["textlayout"] = true
	}
	for _, name := range r.explicitFeatures() {
		set[name] = true
	}
	return set
}

// requiredFeatureNames returns the sorted non-legacy feature names the page
// loads.
func (r *Renderer) requiredFeatureNames() []string {
	var names []string
	for name := range r.pageFeatures() {
		if !legacyFeatureNames[name] {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	return names
}

// SetBasePath selects the public prefix for client manifest URLs.
func (r *Renderer) SetBasePath(prefix string) { r.basePath = prefix }

// ManifestJSON returns the manifest as a JSON string.
func (r *Renderer) ManifestJSON() (string, error) {
	manifest := r.clientManifest()
	if manifest == nil {
		return "", nil
	}
	data, err := manifest.Marshal()
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// ManifestScript returns an HTML script tag containing the manifest.
func (r *Renderer) ManifestScript() gosx.Node {
	return r.ManifestScriptWithNonce("")
}

// ManifestScriptWithNonce returns an HTML script tag containing the manifest
// with a CSP nonce attribute attached when nonce is non-empty.
func (r *Renderer) ManifestScriptWithNonce(nonce string) gosx.Node {
	manifest := r.clientManifest()
	if manifest == nil {
		return gosx.Text("")
	}
	data, err := manifest.Marshal()
	if err != nil {
		return gosx.Text("")
	}
	// data-gosx-release tells the bootstrap runtime it may drop the JSON text
	// from the DOM after its one memoized parse; without the attribute the text
	// is retained for the page's lifetime. The manifest can reach hundreds of
	// kilobytes, so the drop is a per-tab memory saving, but it is opt-in: an
	// app whose own inline scripts read the element's text later must not set
	// it until those readers consume window.__gosx_manifest instead.
	release := ""
	if r.releaseManifestText || os.Getenv("GOSX_RELEASE_MANIFEST_TEXT") == "1" {
		release = ` data-gosx-release`
	}
	return gosx.RawHTML(fmt.Sprintf(
		`<script id="gosx-manifest" type="application/json"%s%s>%s</script>`,
		cspNonceAttr(nonce),
		release,
		string(data),
	))
}

// ReleaseManifestText marks the emitted manifest script tag with
// data-gosx-release, allowing the browser runtime to drop the manifest JSON
// text from the DOM once it has been parsed. Opt in only when no script on the
// page reads the element's textContent after boot; late consumers must use the
// published window.__gosx_manifest parse instead.
func (r *Renderer) ReleaseManifestText() {
	r.releaseManifestText = true
}

// BootstrapScript returns the script tags needed for island hydration.
func (r *Renderer) BootstrapScript() gosx.Node {
	return r.BootstrapScriptWithNonce("")
}

// BootstrapScriptWithNonce returns the script tags needed for island hydration,
// attaching nonce to GoSX-owned script elements when nonce is non-empty.
func (r *Renderer) BootstrapScriptWithNonce(nonce string) gosx.Node {
	return r.bootstrapScriptWithHost(nonce, false)
}

func (r *Renderer) bootstrapScriptWithHost(nonce string, hostProvided bool) gosx.Node {
	if !r.needsClientBootstrap() {
		return gosx.Text("")
	}

	var b strings.Builder
	if !hostProvided {
		b.WriteString(runtimehost.HostCompatibilityScript(nonce))
		b.WriteByte('\n')
	}
	plan := r.clientRuntimePlan()
	// Preview-mode relay emits an additional script that wires
	// window.__gosx_relay_* before the bootstrap runs. Emitted FIRST so
	// the relay's message listener is installed before any cross-frame
	// signals arrive — see client/js/relay.js.
	if plan.PreviewRelay && r.relayPath != "" {
		b.WriteString(fmt.Sprintf(`<script defer data-gosx-script="relay" src="%s"%s></script>`, html.EscapeString(r.relayPath), r.runtimeScriptAttrs(r.relayPath, nonce)))
		b.WriteByte('\n')
	}
	if plan.StandardGoWASMExec && r.standardGoWASMExecPath != "" {
		// wasm_exec.js declares globals that must execute as a real script. Mark
		// the wrapped standard-Go shim for DOM loading during managed navigation
		// so strict-CSP pages never fall back to indirect eval.
		b.WriteString(fmt.Sprintf(`<script defer data-gosx-script="standard-go-wasm-exec" data-gosx-script-load="dom" src="%s"%s></script>`, html.EscapeString(r.standardGoWASMExecPath), r.runtimeScriptAttrs(r.standardGoWASMExecPath, nonce)))
		b.WriteByte('\n')
	}
	if plan.WASMExec && r.wasmExecPath != "" {
		b.WriteString(fmt.Sprintf(`<script defer data-gosx-script="wasm-exec" src="%s"%s></script>`, html.EscapeString(r.wasmExecPath), r.runtimeScriptAttrs(r.wasmExecPath, nonce)))
		b.WriteByte('\n')
	}
	if plan.Patch && r.patchPath != "" {
		b.WriteString(fmt.Sprintf(`<script defer data-gosx-script="patch" src="%s"%s></script>`, html.EscapeString(r.patchPath), r.runtimeScriptAttrs(r.patchPath, nonce)))
		b.WriteByte('\n')
	}
	if plan.Selective && r.hasDeferredEngines() {
		path := r.requiredFeaturePath("deferred-engines")
		b.WriteByte('\n')
		b.WriteString(fmt.Sprintf(`<script defer data-gosx-script="feature-deferred-engines" src="%s"%s></script>`, html.EscapeString(path), r.runtimeScriptAttrs(path, nonce)))
	}
	bootstrapPath := r.selectedBootstrapPath()
	b.WriteString(fmt.Sprintf(`<script defer data-gosx-script="bootstrap" data-gosx-bootstrap-mode="%s"`, plan.Mode))
	if r.bootstrapOnly && plan.Mode == "full" {
		// Asked for by name: ShapeDocumentScripts must not swap it out.
		b.WriteString(` data-gosx-full-runtime`)
	}
	if r.hasSceneEngines() && bootstrapPath == r.bootstrapPath {
		r.writeScene3DChunkURLs(&b)
	}
	b.WriteString(fmt.Sprintf(` src="%s"%s></script>`, html.EscapeString(bootstrapPath), r.runtimeScriptAttrs(bootstrapPath, nonce)))
	if scene3dPath := r.selectedBootstrapFeaturePath("scene3d"); scene3dPath != "" {
		deferred := r.allSceneEnginesDeferred()
		if deferred {
			b.WriteString(`<template id="gosx-deferred-scene3d">`)
		}
		// The strict hydrate decoder is not part of the initial Scene3D route.
		// Emit it only for a shared-runtime Scene3D program, ordered before the
		// main deferred scene bundle so the factory observes its published API.
		if hydratePath := r.bootstrapFeatureScene3dHydratePath; r.scene3DNeedsHydrateChunk() && hydratePath != "" {
			b.WriteByte('\n')
			b.WriteString(fmt.Sprintf(`<script defer data-gosx-script="feature-scene3d-hydrate" src="%s"%s></script>`, html.EscapeString(hydratePath), r.runtimeScriptAttrs(hydratePath, nonce)))
		}
		b.WriteByte('\n')
		b.WriteString(`<script defer data-gosx-script="feature-scene3d"`)
		r.writeScene3DChunkURLs(&b)
		b.WriteString(` src="`)
		b.WriteString(html.EscapeString(scene3dPath))
		b.WriteString(`"`)
		b.WriteString(r.runtimeScriptAttrs(scene3dPath, nonce))
		b.WriteString(">\x3c/script>")
		if deferred {
			b.WriteString(`</template>`)
		}

	}
	b.WriteString(r.scene3DBackendPreloadScript(nonce))
	return gosx.RawHTML(b.String())
}

func cspNonceAttr(nonce string) string {
	if nonce == "" {
		return ""
	}
	return ` nonce="` + html.EscapeString(nonce) + `"`
}

// RenderEngine registers an engine instance in the hydration manifest and,
// for surface engines, emits a mount element the client runtime can attach to.
// The optional JS runtime metadata is escape-hatch only; built-in engines can
// rely on factories registered directly on the shared bootstrap runtime.
func (r *Renderer) RenderEngine(cfg engine.Config, fallback gosx.Node) gosx.Node {
	if cfg.Name == "" {
		return renderEngineError(fmt.Errorf("name required"))
	}
	if cfg.Kind == "" {
		return renderEngineError(fmt.Errorf("kind required"))
	}
	if !engine.KindSupported(cfg.Kind) {
		return renderEngineError(fmt.Errorf("unsupported engine kind: %q", cfg.Kind))
	}
	if strings.EqualFold(strings.TrimSpace(cfg.Name), "GoSXScene3D") {
		if cfg.Scene3DProbe == nil {
			cfg.Scene3DProbe = sceneprobe.Decode(cfg.Props)
		}
		if cfg.Runtime == engine.RuntimeNone && strings.TrimSpace(cfg.WASMPath) == "" && cfg.Scene3DProbe.NeedsMaterialMotion() {
			cfg.Runtime = engine.RuntimeKernel
		}
	}
	if err := engine.ValidateRuntime(cfg.Runtime, cfg.WASMPath); err != nil {
		return renderEngineError(err)
	}
	if err := engine.ValidateThread(cfg.Thread, cfg.Runtime); err != nil {
		return renderEngineError(err)
	}
	if err := engine.ValidateWorkerMode(cfg.Worker, cfg.ForceWorkerFallback, cfg.Thread); err != nil {
		return renderEngineError(err)
	}
	if err := engine.ValidateCapabilities(cfg.Capabilities); err != nil {
		return renderEngineError(err)
	}
	requiredCapabilities := engineRequiredCapabilities(cfg)
	if err := engine.ValidateCapabilities(stringCapabilities(requiredCapabilities)); err != nil {
		return renderEngineError(err)
	}

	props, err := engineProps(cfg.Props)
	if err != nil {
		return renderEngineError(err)
	}

	// Preserve the existing sorted JSON wire form for engines outside Scene3D.
	if !strings.EqualFold(strings.TrimSpace(cfg.Name), "GoSXScene3D") && len(cfg.Props) > 0 {
		if err := json.Unmarshal(cfg.Props, &props); err != nil {
			return renderEngineError(err)
		}
	}

	mountID := cfg.MountID
	if engine.KindNeedsMount(cfg.Kind) && mountID == "" {
		mountID = r.manifest.AutoMountID()
	}

	id, err := r.manifest.AddEngineWithRuntimeRequirements(
		cfg.Name,
		string(cfg.Kind),
		cfg.WASMPath,
		mountID,
		string(cfg.Runtime),
		props,
		engineCapabilities(cfg.Capabilities),
		requiredCapabilities,
		cfg.PixelSurface,
	)
	if err != nil {
		return renderEngineError(err)
	}

	r.manifest.Engines[len(r.manifest.Engines)-1].DeferUntilOpen = cfg.DeferUntilOpen
	r.manifest.Engines[len(r.manifest.Engines)-1].DeferUntil = cfg.DeferUntil
	if cfg.LitSurface != nil {
		r.manifest.Engines[len(r.manifest.Engines)-1].LitSurface = cfg.LitSurface
		if err := r.manifest.RequireFeature("lit2d"); err != nil {
			return renderEngineError(err)
		}
	}

	if cfg.Thread == engine.ThreadWorker {
		last := &r.manifest.Engines[len(r.manifest.Engines)-1]
		last.Thread = string(cfg.Thread)
		last.WorkerMode = string(cfg.Worker)
		last.ForceWorkerFallback = cfg.ForceWorkerFallback
		// The worker host chunk loads only for pages with a worker-thread engine.
		if err := r.manifest.RequireFeature("engine-worker"); err != nil {
			return renderEngineError(err)
		}
	}

	if strings.EqualFold(strings.TrimSpace(cfg.Name), "GoSXScene3D") {
		entry := &r.manifest.Engines[len(r.manifest.Engines)-1]
		entry.Scene3DProbe = cfg.Scene3DProbe
		cfg.Scene3DProbe = sceneProbe(entry)
	}

	last := len(r.manifest.Engines) - 1
	entry := &r.manifest.Engines[last]
	_, entry.InMarkup = cfg.MountAttrs[htmlattr.EngineInMarkup]
	if !engine.KindNeedsMount(cfg.Kind) {
		if !entry.InMarkup {
			return gosx.Text("")
		}
		// Nothing to mount on, so a comment shows where the tag stood.
		return gosx.RawHTML(htmlattr.EngineMark + strconv.Itoa(last) + "-->")
	}
	if r.engineIDs == nil {
		r.engineIDs = make(map[string]int)
	}
	entry.Copies = r.engineIDs[id]
	r.engineIDs[id]++

	attrs := []any{
		gosx.Attr("id", mountID),
		gosx.Attr("data-gosx-engine", cfg.Name),
		gosx.Attr("data-gosx-engine-id", id),
		gosx.Attr("data-gosx-engine-kind", string(cfg.Kind)),
		gosx.Attr("data-gosx-enhance", enhancementKindForEngine(cfg)),
		gosx.Attr("data-gosx-enhance-layer", "runtime"),
		gosx.Attr("data-gosx-fallback", enhancementFallbackForNode(fallback, "none")),
	}
	if entry.Copies > 0 {
		attrs = slices.Insert(attrs, 3, any(gosx.Attr("data-gosx-engine-copy", entry.Copies)))
	}
	// A Scene3D poster paints while WebAssembly and the renderer boot. It has
	// to reach the mount element before any other style, and its own style must
	// lose to an author style, so collect it here and merge it below.
	poster, hasPoster := scenePosterFromEngine(cfg)
	if hasPoster {
		attrs = append(attrs, gosx.Attr("data-gosx-scene3d-poster", poster.Poster))
	}
	mountStyle := ""
	// mountNames iterates in sorted order (gosx#204, mirroring gosx#188): Go's
	// map iteration order is randomized per run, so two renders of the same
	// cfg.MountAttrs previously emitted the data-gosx-engine-* mount
	// attributes in a different order each time — byte-identity goldens and
	// exports (gosx export on examples/gosx-docs) churned on unchanged
	// content. Sorting names before emission makes the output deterministic
	// across runs and processes.
	mountNames := make([]string, 0, len(cfg.MountAttrs))
	for name := range cfg.MountAttrs {
		mountNames = append(mountNames, name)
	}
	sort.Strings(mountNames)
	for _, name := range mountNames {
		value := cfg.MountAttrs[name]
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		switch name {
		case "id", "data-gosx-engine", "data-gosx-engine-id", "data-gosx-engine-copy", "data-gosx-engine-kind", htmlattr.EngineInMarkup, "data-gosx-engine-capabilities", "data-gosx-engine-required-capabilities", "data-gosx-engine-capability-state", "data-gosx-engine-missing-capabilities":
			continue
		case "style":
			mountStyle = strings.TrimSpace(fmt.Sprint(value))
			continue
		}
		attrs = append(attrs, gosx.Attr(name, value))
	}
	if style := joinMountStyles(scenePosterMountStyle(poster, hasPoster), mountStyle); style != "" {
		attrs = append(attrs, gosx.Attr("style", style))
	}
	if len(cfg.Capabilities) > 0 {
		attrs = append(attrs, gosx.Attr("data-gosx-engine-capabilities", strings.Join(engineCapabilities(cfg.Capabilities), " ")))
	}
	if len(requiredCapabilities) > 0 {
		attrs = append(attrs, gosx.Attr("data-gosx-engine-required-capabilities", strings.Join(requiredCapabilities, " ")))
	}
	if ps := cfg.PixelSurface; ps != nil {
		attrs = append(attrs,
			gosx.Attr("data-gosx-pixel-width", fmt.Sprint(ps.Width)),
			gosx.Attr("data-gosx-pixel-height", fmt.Sprint(ps.Height)),
		)
		if ps.Scaling != "" {
			attrs = append(attrs, gosx.Attr("data-gosx-pixel-scaling", string(ps.Scaling)))
		}
	}

	args := []any{gosx.Attrs(attrs...)}
	// The poster image comes before the fallback, so a reader with no
	// JavaScript sees the picture first and the text fallback under it.
	if hasPoster {
		args = append(args, scenePosterImageNode(poster))
	}
	if !fallback.IsZero() {
		args = append(args, fallback)
	}

	return gosx.El("div", args...)
}

// BindHub registers a realtime hub connection that can update shared island
// signals on the client runtime.
func (r *Renderer) BindHub(name, path string, bindings []hydrate.HubBinding) string {
	return r.manifest.AddHub(name, path, bindings)
}

// BindHubDocument binds a server-rendered text view to a Hub document protocol.
// The opt-in browser host owns editing, presence, cursors and page disposal.
func (r *Renderer) BindHubDocument(name, path string, config hydrate.HubDocumentConfig) (string, error) {
	if r == nil || r.manifest == nil {
		return "", fmt.Errorf("island renderer is nil")
	}
	return r.manifest.AddHubDocument(name, path, config)
}

// BindHubInput registers a realtime hub connection with bootstrap-owned input
// forwarding.
func (r *Renderer) BindHubInput(name, path string, bindings []hydrate.HubBinding, input hydrate.HubInputConfig) string {
	return r.manifest.AddHubWithInput(name, path, bindings, &input)
}

// BindHubWithRoundTrip registers a hub connection with a bootstrap-owned RTT
// heartbeat. The server hub echoes ping data using the configured pong event.
func (r *Renderer) BindHubWithRoundTrip(name, path string, bindings []hydrate.HubBinding, roundTrip hydrate.HubRoundTripConfig) string {
	return r.manifest.AddHubWithRoundTrip(name, path, bindings, roundTrip)
}

// SetClientIdentity configures bootstrap-owned client identity state for the
// page manifest.
func (r *Renderer) SetClientIdentity(config hydrate.ClientIdentityConfig) {
	if r == nil || r.manifest == nil {
		return
	}
	r.manifest.SetClientIdentity(config)
}

// RegisterComputeIsland registers a headless island program in the hydration
// manifest. Compute islands share the island VM and signal bridge but do not
// render, own, or patch a DOM root.
func (r *Renderer) RegisterComputeIsland(cfg ComputeIslandConfig) (string, error) {
	if r == nil || r.manifest == nil {
		return "", fmt.Errorf("renderer required")
	}
	name := strings.TrimSpace(cfg.Name)
	if name == "" {
		return "", fmt.Errorf("compute island name required")
	}
	if err := engine.ValidateCapabilities(cfg.Capabilities); err != nil {
		return "", err
	}
	if err := engine.ValidateCapabilities(cfg.RequiredCapabilities); err != nil {
		return "", err
	}

	bundleID := strings.TrimSpace(cfg.BundleID)
	if bundleID == "" {
		bundleID = r.bundleID
	}
	id, err := r.manifest.AddComputeIsland(
		name,
		bundleID,
		cfg.Props,
		engineCapabilities(cfg.Capabilities),
		engineCapabilities(cfg.RequiredCapabilities),
	)
	if err != nil {
		return "", err
	}

	lastIdx := len(r.manifest.ComputeIslands) - 1
	r.applyComputeProgramRef(&r.manifest.ComputeIslands[lastIdx], cfg)
	r.counter++
	return id, nil
}

// RenderComputeIsland is a convenience wrapper for callers that mirror the
// visual island API and only need the assigned manifest ID.
//
// It returns "" when RegisterComputeIsland fails, which makes a failure
// indistinguishable from a registration that yielded an empty identifier. The
// error itself is discarded here and nowhere else records it, so a caller that
// needs to know why registration failed must call RegisterComputeIsland and
// read the error.
//
// Prefer RegisterComputeIsland when the compute island is load-bearing. This
// wrapper exists so a page that treats compute as optional reads like the
// visual island calls beside it.
func (r *Renderer) RenderComputeIsland(cfg ComputeIslandConfig) string {
	id, err := r.RegisterComputeIsland(cfg)
	if err != nil {
		return ""
	}
	return id
}

// RenderIslandFromProgram renders an island entirely from its compiled IslandProgram.
// No manual event wiring needed — events are extracted from the program's node tree.
// Server HTML is generated with data-gosx-on-* attributes plus the legacy
// click shorthand data-gosx-handler for compatibility.
//
// This is the fully automatic path: write .gsx → compile → call this → done.
func (r *Renderer) RenderIslandFromProgram(prog *program.Program, props any) gosx.Node {
	// Extract event slots from the program's node tree
	events := extractEventSlots(prog)

	// Generate server-rendered HTML from the program's evaluated initial tree.
	content := renderProgramHTML(prog, props)

	// Register in manifest
	id, err := r.manifest.AddIsland(prog.Name, r.bundleID, props)
	if err != nil {
		return gosx.El("div", gosx.Text(fmt.Sprintf("island error: %v", err)))
	}

	lastIdx := len(r.manifest.Islands) - 1
	r.manifest.Islands[lastIdx].Events = events
	r.applyProgramRef(&r.manifest.Islands[lastIdx], prog.Name)

	r.counter++

	return gosx.El("div",
		gosx.Attrs(
			gosx.Attr("id", id),
			gosx.Attr("data-gosx-island", prog.Name),
			gosx.Attr("data-gosx-enhance", "island"),
			gosx.Attr("data-gosx-enhance-layer", "runtime"),
			gosx.Attr("data-gosx-fallback", enhancementFallbackForNode(content, "none")),
		),
		content,
	)
}

// extractEventSlots walks the program's node tree and extracts event bindings.
// Each slot gets a stable path-derived ID and selector relative to the island root.
func extractEventSlots(prog *program.Program) []hydrate.EventSlot {
	if len(prog.Nodes) == 0 {
		return []hydrate.EventSlot{}
	}

	slots := make([]hydrate.EventSlot, 0)

	active := make(map[program.NodeID]struct{})
	var walk func(nodeID program.NodeID, path string)
	walk = func(nodeID program.NodeID, path string) {
		if int(nodeID) >= len(prog.Nodes) {
			return
		}
		if _, onChain := active[nodeID]; onChain {
			// Cyclic node graph: a child refers back to an ancestor.
			// Stop this branch instead of recursing without bound. The
			// same node under a sibling branch stays legal because the
			// chain entry is removed on return.
			return
		}
		active[nodeID] = struct{}{}
		defer delete(active, nodeID)

		node := prog.Nodes[nodeID]
		for _, attr := range node.Attrs {
			if attr.Kind == program.AttrEvent {
				eventType := eventNameToType(attr.Name)
				slots = append(slots, hydrate.EventSlot{
					SlotID:         path + ":" + eventType + ":" + attr.Event,
					EventType:      eventType,
					TargetSelector: `[data-gosx-path="` + path + `"]`,
					HandlerName:    attr.Event,
				})
			}
		}

		for idx, child := range node.Children {
			walk(child, childProgramPath(path, idx))
		}
	}

	walk(prog.Root, "0")
	return slots
}

// eventNameToType converts GSX event attributes to DOM event types.
func eventNameToType(name string) string {
	switch name {
	case "onClick":
		return "click"
	case "onInput":
		return "input"
	case "onChange":
		return "change"
	case "onSubmit":
		return "submit"
	case "onKeyDown":
		return "keydown"
	case "onKeyUp":
		return "keyup"
	case "onFocus":
		return "focus"
	case "onBlur":
		return "blur"
	case "onDragStart":
		return "dragstart"
	case "onDragEnd":
		return "dragend"
	case "onDragOver":
		return "dragover"
	case "onDragLeave":
		return "dragleave"
	case "onDrop":
		return "drop"
	case "onPointerDown":
		return "pointerdown"
	case "onPointerMove":
		return "pointermove"
	case "onPointerUp":
		return "pointerup"
	case "onPointerCancel":
		return "pointercancel"
	case "onDocumentKeyDown":
		return "document-keydown"
	case "onDocumentKeyUp":
		return "document-keyup"
	case "onWindowResize":
		return "window-resize"
	default:
		// DOM event names are case-insensitive but addEventListener strings are
		// conventionally lowercase. Lower the entire suffix so multiword event
		// names do not leak source spelling such as pointerDown into the manifest.
		if len(name) > 2 && name[:2] == "on" {
			return strings.ToLower(name[2:])
		}
		return name
	}
}

func renderProgramHTMLWithProps(prog *program.Program, propsJSON json.RawMessage) gosx.Node {
	resolved := vm.ResolveInitialTree(prog, string(propsJSON))
	html := RenderResolvedHTML(prog, resolved)
	return gosx.RawHTML(html)
}

// renderProgramHTML renders an IslandProgram's node tree to server HTML.
// Event attributes are rendered as data-gosx-on-* for delegated dispatch.
func renderProgramHTML(prog *program.Program, props any) gosx.Node {
	if len(prog.Nodes) == 0 {
		return gosx.Text("")
	}
	propsJSON, err := SerializeProps(props)
	if err != nil {
		return gosx.Text("")
	}
	return renderProgramHTMLWithProps(prog, propsJSON)
}

// RenderResolvedHTML renders a program tree from an already-resolved VM tree.
// This is used by the island test harness to assert post-dispatch DOM output.
func RenderResolvedHTML(prog *program.Program, resolved *vm.ResolvedTree) string {
	if resolved == nil || len(resolved.Nodes) == 0 {
		return ""
	}
	roots := resolved.Roots
	if len(roots) == 0 {
		roots = []int{0}
	}
	var b strings.Builder
	for i, idx := range roots {
		path := "0"
		if len(roots) > 1 {
			// Fragment-root siblings keep the program-path shape the event
			// slots use: the root program node is "0" and each resolved
			// root is its child position.
			path = childProgramPath("0", i)
		}
		renderResolvedNodeInto(&b, resolved, idx, path)
	}
	return b.String()
}

func isHTMLVoidElement(tag string) bool {
	switch strings.ToLower(tag) {
	case "area", "base", "br", "col", "embed", "hr", "img", "input",
		"link", "meta", "param", "source", "track", "wbr":
		return true
	}
	return false
}

// renderResolvedNodeInto writes the HTML of a resolved VM tree, from the node at
// nodeIdx down, into the caller's builder.
func renderResolvedNodeInto(b *strings.Builder, resolved *vm.ResolvedTree, nodeIdx int, path string) {
	if resolved == nil || nodeIdx < 0 || nodeIdx >= len(resolved.Nodes) {
		return
	}
	node := resolved.Nodes[nodeIdx]

	if node.Tag == "" {
		b.WriteString(html.EscapeString(node.Text))
		return
	}

	if !htmlattr.ValidTag(node.Tag) {
		return
	}
	safeTag := html.EscapeString(node.Tag)
	b.WriteByte('<')
	b.WriteString(safeTag)

	attrs := renderResolvedAttrs(&node, path)
	if strings.EqualFold(node.Tag, "form") {
		attrs = expandIslandManagedFormAttrs(attrs)
	}
	for _, attr := range attrs {
		if !htmlattr.ValidName(attr.Name) || strings.HasPrefix(strings.ToLower(attr.Name), "on") {
			continue
		}
		safeName := html.EscapeString(attr.Name)
		if attr.Bool {
			b.WriteByte(' ')
			b.WriteString(safeName)
			continue
		}
		b.WriteByte(' ')
		b.WriteString(safeName)
		b.WriteString(`="`)
		b.WriteString(html.EscapeString(htmlattr.FilterURL(attr.Name, attr.Value)))
		b.WriteByte('"')
	}

	b.WriteByte('>')
	if isHTMLVoidElement(node.Tag) {
		return
	}
	if node.Text != "" {
		b.WriteString(html.EscapeString(node.Text))
	}
	if strings.EqualFold(node.Tag, "table") {
		renderTableChildrenInto(b, resolved, node.Children, path)
	} else {
		for idx, childIdx := range node.Children {
			renderResolvedNodeInto(b, resolved, childIdx, childProgramPath(path, idx))
		}
	}
	b.WriteString("</")
	b.WriteString(safeTag)
	b.WriteByte('>')
}

// ImplicitTbodyAttr marks a <tbody> the renderer added around table rows. It
// has no node in the island's tree, so the browser runtime skips it when it
// resolves a patch path and when it inserts or removes rows.
const ImplicitTbodyAttr = "data-gosx-implicit"

// renderTableChildrenInto renders a table's children and wraps each run of
// <tr> rows that sit directly under the table in a marked <tbody>.
//
// The browser's HTML parser does this wrap on its own: it moves a <tr> that is
// a direct child of <table> into a <tbody> it creates. The island's tree has no
// such node, so without the wrap the live DOM is table > tbody > tr while patch
// paths assume table > tr, and a patch lands on the wrong node whenever the
// table also holds a <thead> or <tfoot>. Writing the <tbody> here makes the
// parser leave the rows alone and gives the runtime a marker to skip.
//
// A run starts at a row and ends at the last row before a different element,
// so text between two rows stays inside the run and trailing text does not.
// Child paths use the island tree's indices, so the wrapper takes no index.
func renderTableChildrenInto(b *strings.Builder, resolved *vm.ResolvedTree, children []int, path string) {
	isRow := func(i int) bool {
		idx := children[i]
		return idx >= 0 && idx < len(resolved.Nodes) && strings.EqualFold(resolved.Nodes[idx].Tag, "tr")
	}
	isText := func(i int) bool {
		idx := children[i]
		return idx >= 0 && idx < len(resolved.Nodes) && resolved.Nodes[idx].Tag == ""
	}
	for i := 0; i < len(children); i++ {
		if !isRow(i) {
			renderResolvedNodeInto(b, resolved, children[i], childProgramPath(path, i))
			continue
		}
		last := i
		for k := i + 1; k < len(children) && (isRow(k) || isText(k)); k++ {
			if isRow(k) {
				last = k
			}
		}
		b.WriteString("<tbody " + ImplicitTbodyAttr + `="">`)
		for k := i; k <= last; k++ {
			renderResolvedNodeInto(b, resolved, children[k], childProgramPath(path, k))
		}
		b.WriteString("</tbody>")
		i = last
	}
}

// expandIslandManagedFormAttrs applies the data-gosx-managed shorthand
// expansion to a resolved <form> element's attributes (gosx#179 F2). Before
// this, the island renderer was a third form-rendering surface that never
// expanded the shorthand: it copied a resolved node's attributes straight
// through, so a served island form kept the raw shorthand attribute
// instead of the managed-form contract. The browser navigation runtime
// still intercepted it — see managedFormShorthandTruthy in
// client/runtime/host/navigation.ts — so the form was never left both
// un-expanded and un-managed, but the server HTML did not match the other
// two render paths' output.
//
// This mirrors node.go's expandManagedFormAttrs: it calls the same shared
// truthy rule (gosx.ManagedFormShorthandTruthy) and inserts the same
// default contract attributes in place of the shorthand attribute, only
// filling in a contract attribute the author has not already written.
// Like the other two render paths, it does not add
// gosx.ManagedFormModeAttr — the HTML method attribute, if present, stays
// authoritative for the navigation runtime. If the shorthand attribute is
// absent, or present but not truthy, attrs is returned unchanged.
func expandIslandManagedFormAttrs(attrs []vm.ResolvedAttr) []vm.ResolvedAttr {
	idx := -1
	for i, attr := range attrs {
		if attr.Name == gosx.ManagedFormShorthandAttr {
			idx = i
			break
		}
	}
	if idx < 0 {
		return attrs
	}
	shorthand := attrs[idx]
	var value any
	if !shorthand.Bool {
		value = shorthand.Value
	}
	if !gosx.ManagedFormShorthandTruthy(shorthand.Bool, value) {
		return attrs
	}

	have := make(map[string]bool, len(attrs))
	for _, attr := range attrs {
		have[attr.Name] = true
	}

	defaults := []vm.ResolvedAttr{
		{Name: gosx.ManagedFormAttr, Bool: true},
		{Name: gosx.ManagedFormStateAttr, Value: "idle"},
		{Name: gosx.EnhancementAttr, Value: "form"},
		{Name: gosx.EnhancementLayerAttr, Value: "bootstrap"},
		{Name: gosx.RuntimeFallbackAttr, Value: "native-form"},
	}
	var fill []vm.ResolvedAttr
	for _, d := range defaults {
		if !have[d.Name] {
			fill = append(fill, d)
		}
	}

	out := make([]vm.ResolvedAttr, 0, len(attrs)-1+len(fill))
	out = append(out, attrs[:idx]...)
	out = append(out, fill...)
	out = append(out, attrs[idx+1:]...)
	return out
}

func renderResolvedAttrs(node *vm.ResolvedNode, path string) []vm.ResolvedAttr {
	if node == nil {
		return nil
	}
	// Fast path: no events → return the static attrs directly (no alloc).
	// Only elements with event handlers need the synthesized data-gosx-on-*
	// markers and the data-gosx-path attribute appended.
	//
	// An authored attribute named like a synthesized marker is dropped on
	// both paths: HTML keeps the first of two duplicate attributes, so an
	// authored data-gosx-on-click would otherwise beat the real marker. The
	// scan allocates nothing; the copy happens only when something must go.
	reserved := 0
	for i := range node.Attrs {
		if htmlattr.ReservedDispatchName(node.Attrs[i].Name) {
			reserved++
		}
	}
	if len(node.Events) == 0 {
		if reserved == 0 {
			return node.Attrs
		}
		kept := make([]vm.ResolvedAttr, 0, len(node.Attrs)-reserved)
		for _, attr := range node.Attrs {
			if !htmlattr.ReservedDispatchName(attr.Name) {
				kept = append(kept, attr)
			}
		}
		return kept
	}

	// Pre-size: static attrs + 1 marker per event + 1 extra for each click
	// + 1 for data-gosx-path.
	extra := 1 // data-gosx-path
	for _, event := range node.Events {
		extra++
		if eventNameToType(event.Name) == "click" {
			extra++
		}
	}
	attrs := make([]vm.ResolvedAttr, 0, len(node.Attrs)-reserved+extra)
	for _, attr := range node.Attrs {
		if !htmlattr.ReservedDispatchName(attr.Name) {
			attrs = append(attrs, attr)
		}
	}
	for _, event := range node.Events {
		eventType := eventNameToType(event.Name)
		attrs = append(attrs, vm.ResolvedAttr{
			Name:  "data-gosx-on-" + eventType,
			Value: event.Handler,
		})
		if eventType == "click" {
			attrs = append(attrs, vm.ResolvedAttr{
				Name:  "data-gosx-handler",
				Value: event.Handler,
			})
		}
	}
	attrs = append(attrs, vm.ResolvedAttr{
		Name:  "data-gosx-path",
		Value: path,
	})
	return attrs
}

func (r *Renderer) applyProgramRef(entry *hydrate.IslandEntry, componentName string) {
	if asset, ok := r.programAssets[componentName]; ok {
		entry.ProgramRef = asset.path
		entry.ProgramFormat = asset.format
		entry.ProgramHash = asset.hash
		if asset.appOwned && asset.format == "bin" {
			r.appProgramRefs = append(r.appProgramRefs, asset.path)
		}
		return
	}

	if r.programDir == "" {
		return
	}

	entry.ProgramFormat = r.programFormat
	entry.ProgramRef = r.programDir + "/" + componentName + programFileExt(r.programFormat)
}

func (r *Renderer) applyComputeProgramRef(entry *hydrate.ComputeIslandEntry, cfg ComputeIslandConfig) {
	if ref := strings.TrimSpace(cfg.ProgramRef); ref != "" {
		entry.ProgramRef = ref
		entry.ProgramFormat = strings.TrimSpace(cfg.ProgramFormat)
		if entry.ProgramFormat == "" {
			entry.ProgramFormat = r.programFormat
		}
		entry.ProgramHash = strings.TrimSpace(cfg.ProgramHash)
		return
	}

	componentName := strings.TrimSpace(entry.Component)
	if asset, ok := r.programAssets[componentName]; ok {
		entry.ProgramRef = asset.path
		entry.ProgramFormat = asset.format
		entry.ProgramHash = asset.hash
		return
	}

	if r.programDir == "" {
		return
	}

	entry.ProgramFormat = r.programFormat
	entry.ProgramRef = r.programDir + "/" + componentName + programFileExt(r.programFormat)
}

func programFileExt(format string) string {
	if format == "bin" {
		return ".gxi"
	}
	return ".json"
}

func childProgramPath(parent string, idx int) string {
	// Called per child per reconcile node — strconv + direct concat
	// avoids the fmt format-state scratch alloc on the hot path.
	idxStr := strconv.Itoa(idx)
	var b strings.Builder
	b.Grow(len(parent) + 1 + len(idxStr))
	b.WriteString(parent)
	b.WriteByte('/')
	b.WriteString(idxStr)
	return b.String()
}

// AppProgramPrefetchHints returns prefetches for explicitly registered binary
// island programs used by this page. Those files can be served by the app
// independently of a staged GoSX runtime build.
func (r *Renderer) AppProgramPrefetchHints() gosx.Node {
	if len(r.appProgramRefs) == 0 {
		return gosx.Text("")
	}
	var b strings.Builder
	seen := make(map[string]struct{}, len(r.appProgramRefs))
	for _, ref := range r.appProgramRefs {
		// Only hint same-origin paths to binary program assets. The app may
		// rewrite its public URLs after the document is rendered.
		parsed, err := neturl.Parse(ref)
		if err != nil || parsed.Host != "" || !strings.HasPrefix(ref, "/") || strings.HasPrefix(ref, "//") ||
			strings.Contains(parsed.Path, `\`) || !strings.EqualFold(filepath.Ext(parsed.Path), ".gxi") {
			continue
		}
		if claimProgramHint(seen, ref) {
			writeProgramPrefetch(&b, ref)
		}
	}
	return gosx.RawHTML(b.String())
}

func claimProgramHint(seen map[string]struct{}, ref string) bool {
	if ref == "" {
		return false
	}
	if _, ok := seen[ref]; ok {
		return false
	}
	seen[ref] = struct{}{}
	return true
}

func writeProgramPrefetch(b *strings.Builder, ref string) {
	fmt.Fprintf(b, "<link rel=\"prefetch\" href=\"%s\">\n", html.EscapeString(ref))
}

// PreloadHints returns resource hints for the HTML head. The browser can start
// loading the shared WASM runtime before the page scripts execute. Island
// programs are prefetched unless eager preloads are enabled on this renderer.
func (r *Renderer) PreloadHints() gosx.Node {
	return r.PreloadHintsWithNonce("")
}

// PreloadHintsWithNonce attaches the request nonce to script preload hints.
func (r *Renderer) PreloadHintsWithNonce(nonce string) gosx.Node {
	plan := r.clientRuntimePlan()
	if !plan.Bootstrap {
		return gosx.Text("")
	}

	var b strings.Builder

	// Preload the shared WASM runtime only when the page declares islands or a
	// shared-runtime engine bridge. Preview-only pages wait for the browser to
	// confirm preview context before downloading WASM.
	if r.needsSharedRuntime() && plan.Mode != "preview" {
		runtime := r.selectedRuntimeRef()
		if runtime.Path != "" {
			b.WriteString(fmt.Sprintf(`<link rel="preload" href="%s" as="fetch" type="application/wasm" crossorigin>`, runtime.Path))
			b.WriteByte('\n')
		}
	}

	eagerPrograms := r.preloadIslandPrograms && plan.Mode != "preview"
	seenProgramRefs := make(map[string]struct{}, len(r.manifest.Islands)+len(r.manifest.ComputeIslands))
	writeIslandProgramHint := func(ref, format string) {
		if !claimProgramHint(seenProgramRefs, ref) {
			return
		}
		if !eagerPrograms {
			writeProgramPrefetch(&b, ref)
			return
		}
		href := html.EscapeString(ref)
		parsed, err := neturl.Parse(ref)
		isWASM := format == "aot" || format == "wasm" || (err == nil && strings.EqualFold(filepath.Ext(parsed.Path), ".wasm"))
		if isWASM {
			fmt.Fprintf(&b, "<link rel=\"preload\" href=\"%s\" as=\"fetch\" type=\"application/wasm\" crossorigin>\n", href)
		} else {
			fmt.Fprintf(&b, "<link rel=\"preload\" href=\"%s\" as=\"fetch\" crossorigin>\n", href)
		}
	}
	for _, entry := range r.manifest.Islands {
		if !eagerPrograms || !entry.Static {
			writeIslandProgramHint(entry.ProgramRef, entry.ProgramFormat)
		}
	}
	for _, entry := range r.manifest.ComputeIslands {
		writeIslandProgramHint(entry.ProgramRef, entry.ProgramFormat)
	}

	for _, entry := range r.manifest.Engines {
		if r.usesSelectiveRuntimeBootstrap() && entry.DeferUntilOpen && strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		if entry.ProgramRef != "" {
			href := html.EscapeString(entry.ProgramRef)
			parsed, parseErr := neturl.Parse(entry.ProgramRef)
			isWASM := parseErr == nil && strings.EqualFold(filepath.Ext(parsed.Path), ".wasm")
			if isWASM {
				b.WriteString(fmt.Sprintf(`<link rel="preload" href="%s" as="fetch" type="application/wasm" crossorigin>`, href))
			} else {
				b.WriteString(fmt.Sprintf(`<link rel="prefetch" href="%s">`, href))
			}
			b.WriteByte('\n')
		}
	}

	if r.usesSelectiveRuntimeBootstrap() {
		// Skip preloading any feature bundle that BootstrapScript() ALSO
		// emits as a same-document <script defer src="..."> tag (currently
		// just scene3d, whenever the page has a Scene3D engine — see
		// bootstrapScriptSrcs). The browser's preload scanner already
		// discovers deferred scripts at full priority during HTML parsing,
		// so a redundant preload link adds nothing — and if a heavy page
		// delays script execution past a few seconds, it trips Firefox's
		// "preloaded but not used within a few seconds" console warning.
		// engines/hubs/islands are genuinely NOT duplicated: those bundles
		// are fetched by client-side JS after bootstrap.js runs, not
		// server-rendered as <script> tags, so preloading them still
		// starts the fetch earlier than the dynamic loader otherwise would.
		emittedScriptSrcs := r.bootstrapScriptSrcs()
		for _, path := range []string{
			r.selectedBootstrapFeaturePath("engines"),
			r.selectedBootstrapFeaturePath("hubs"),
			r.selectedBootstrapFeaturePath("controllers"),
			r.selectedBootstrapFeaturePath("islands"),
			r.selectedBootstrapFeaturePath("scene3d"),
		} {
			if strings.TrimSpace(path) == "" || emittedScriptSrcs[path] || (r.allSceneEnginesDeferred() && path == r.selectedBootstrapFeaturePath("scene3d")) {
				continue
			}
			b.WriteString(fmt.Sprintf(`<link rel="preload" href="%s" as="script"%s>`, path, r.scriptPreloadAttrs(path, nonce)))
			b.WriteByte('\n')
		}
		// Required opt-in chunks are fetched by the loader, never by a script
		// tag, so a preload hint is the only server-side signal they get.
		for _, name := range r.requiredFeatureNames() {
			path := r.requiredFeaturePath(name)
			if strings.TrimSpace(path) == "" || emittedScriptSrcs[path] {
				continue
			}
			b.WriteString(fmt.Sprintf(`<link rel="preload" href="%s" as="script"%s>`, path, r.scriptPreloadAttrs(path, nonce)))
			b.WriteByte('\n')
		}
	}

	r.writeScene3DPreloads(&b, nonce)
	return gosx.RawHTML(b.String())
}

// writeScene3DChunkURLs advertises the same lazy URLs for split and embedded scenes.
type scene3DChunkRef struct {
	spec            scenechunks.Spec
	path, integrity string
}

// scene3DChunkRefs shares the content gates between DOM advertisement and the
// per-page manifest. Names, attributes and fallback paths belong to scenechunks.
func (r *Renderer) scene3DChunkRefs() []scene3DChunkRef {
	var refs []scene3DChunkRef
	needsCompute, needsDecompress := r.scene3DChunkNeeds()
	// Command, streaming and animation are demand-loaded by public calls.
	// Content-gated chunks receive a URL only when a scene opts into them.
	for _, chunk := range []struct {
		name, path string
		enabled    bool
	}{
		{"gltf", r.bootstrapFeatureScene3dGLTFPath, true},
		{"command", r.bootstrapFeatureScene3dCommandPath, true},
		// Pose interpolation is demand-loaded from JS on the first timed pose
		// frame; that demand is unknowable from scene content, so advertise
		// its versioned URL/integrity unconditionally like command.
		{"pose-interp", r.requiredFeaturePath("scene3d-pose-interp"), false},
		{"experience", r.bootstrapFeatureScene3dExperiencePath, r.scene3DNeedsExperienceChunk()},
		{"instance-stream", r.bootstrapFeatureScene3dInstanceStreamPath, true},
		{"hierarchy", r.bootstrapFeatureScene3dHierarchyPath, r.scene3DMentions(func(p *sceneprobe.Probe) bool { return len(p.Groups) > 0 })},
		{"selena-lighting", r.bootstrapFeatureScene3dSelenaLightingPath, r.scene3DNeedsSelenaLightingChunk()},
		{"data-texture", r.bootstrapFeatureScene3dDataTexturePath, r.scene3DNeedsSelenaDataTextureChunk()},
		{"warmup", r.bootstrapFeatureScene3dWarmupPath, r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsShaderWarmup)},
		{"text-atlas", r.bootstrapFeatureScene3dTextAtlasPath, r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsTextAtlases)},
		{"xr", r.requiredFeaturePath("scene3d-xr"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsXR)},
		{"xr-session", r.requiredFeaturePath("scene3d-xr-session"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsXR)},
		{"particle-burst", r.bootstrapFeatureScene3dParticleBurstPath, r.scene3DNeedsParticleBurstChunk()},
		{"depthfx", r.bootstrapFeatureScene3dDepthFXPath, r.scene3DNeedsDepthFXChunk()},
		{"postfx-webgpu", r.bootstrapFeatureScene3dPostFXWebGPUPath, r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsWebGPUPostFX) || r.scene3DNeedsWBOITChunk()},
		{"postfx-webgl", r.bootstrapFeatureScene3dPostFXWebGLPath, r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsPostFX)},
		{"timeline", r.bootstrapFeatureScene3dTimelinePath, r.scene3DNeedsTimelineChunk()},
		{"animation", r.bootstrapFeatureScene3dAnimationPath, true},
		{"webgpu", r.bootstrapFeatureScene3dWebGPUPath, true},
		{"webgl", r.bootstrapFeatureScene3dWebGLPath, true},
		{"walk", r.bootstrapFeatureScene3dWalkPath, r.scene3DNeedsWalkChunk()},
		{"model-preparation", r.bootstrapFeatureScene3dModelPreparationPath, r.scene3DNeedsModelPreparationChunk()},
		{"zoom", r.bootstrapFeatureScene3dZoomPath, r.scene3DNeedsZoomChunk()},
		{"vessel", r.bootstrapFeatureScene3dVesselPath, r.scene3DNeedsVesselChunk()},
		{"ocean-query", r.bootstrapFeatureScene3dOceanQueryPath, r.scene3DNeedsVesselChunk()},
		{"ocean-fft", r.bootstrapFeatureScene3dOceanFFTPath, r.scene3DNeedsOceanFFTChunk()},
		// Terrain and crowds ship as runtime feature chunks (build.json runtime.features).
		{"terrain", r.requiredFeaturePath("scene3d-terrain"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsTerrain)},
		{"terrain-tiles", r.requiredFeaturePath("scene3d-terrain-tiles"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsTerrainTiles)},
		{"shadows", r.requiredFeaturePath("scene3d-shadows"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsShadowAtlas)},
		{"webgl-ocean", r.requiredFeaturePath("scene3d-webgl-ocean"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsOcean)},
		{"webgpu-ocean", r.requiredFeaturePath("scene3d-webgpu-ocean"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsOcean)},
		{"crowd", r.requiredFeaturePath("scene3d-crowd"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsCrowds)},
		{"splat", r.requiredFeaturePath("scene3d-splat"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsSplats)},
		{"ribbon", r.requiredFeaturePath("scene3d-ribbon"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsRibbons)},
		{"deformable", r.requiredFeaturePath("scene3d-deformable"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsDeformable)},
		{"environment-probes", r.requiredFeaturePath("scene3d-environment-probes"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsEnvironmentProbes)},
		// Advertise the lazy clustered-lights URL (with integrity) on every
		// Scene3D page without fetching it at startup so scenes that toggle
		// Environment.ClusteredLighting at runtime (e.g., Afternoon -> Night)
		// still pack the chunk during export and resolve the hashed asset.
		{"clustered-lights", r.requiredFeaturePath("scene3d-clustered-lights"), r.sceneMentions(`"clusteredLighting"`)},
		{"offscreen-worker", r.requiredFeaturePath("scene3d-offscreen-worker"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsOffscreenWorker)},
		{"offscreen-host", r.requiredFeaturePath("scene3d-offscreen-host"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsOffscreenWorker)},
		{"smaa", r.requiredFeaturePath("scene3d-smaa"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsSMAA)},
		{"screen-fx", r.requiredFeaturePath("scene3d-screen-fx"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsScreenFX)},
		{"html-surface", r.optionalScene3DFeaturePath(r.bootstrapFeatureScene3dHTMLSurfacePath, "scene3d-html-surface"), r.scene3DNeedsHTMLSurfaceChunk()},
		{"webgpu-post", r.requiredFeaturePath("scene3d-webgpu-post"), r.scene3DNeedsWebGPUPostChunk()},
		{"webgpu-water", r.requiredFeaturePath("scene3d-webgpu-water"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsWaterSystems)},
		{"webgpu-crowd", r.requiredFeaturePath("scene3d-webgpu-crowd"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsWebGPUCrowd)},
		// A command may turn GPU-driven drawing on, so every page lists the
		// host; only a scene that turns it on downloads it.
		{"gpu-driven-host", r.requiredFeaturePath("scene3d-gpu-driven-host"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsGPUDrivenHost)},
		{"instanced-shaders", r.requiredFeaturePath("scene3d-instanced-shaders"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsInstancedShaders)},
		{"model-hydration", r.requiredFeaturePath("scene3d-model-hydration"), r.scene3DMentions(func(p *sceneprobe.Probe) bool { return len(p.Models) > 0 || len(p.InstancedGLBMeshes) > 0 })},
		// A scene may get focusable nodes or controls from a command, so every
		// page lists these; only a scene that uses one downloads it.
		{"overlays", r.requiredFeaturePath("scene3d-overlays"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsSceneOverlays)},
		{"controls", r.requiredFeaturePath("scene3d-controls"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsSceneControls) || r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsSceneInput)},
		{"input", r.requiredFeaturePath("scene3d-input"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsSceneInput)},
		{"control-forms", r.requiredFeaturePath("scene3d-control-forms"), r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsWaterSystems)},
		{"overlay-dom", r.requiredFeaturePath("scene3d-overlay-dom"), r.scene3DMentions(func(p *sceneprobe.Probe) bool { return len(p.Labels) > 0 || len(p.Sprites) > 0 || len(p.HTML) > 0 })},
		{"dom-regions", r.optionalScene3DFeaturePath(r.bootstrapFeatureScene3dDOMRegionsPath, "scene3d-dom-regions"), r.scene3DNeedsDOMRegionsChunk()},
		{"compute", r.bootstrapFeatureScene3dComputePath, needsCompute},
		{"decompress", r.bootstrapFeatureScene3dDecompressPath, needsDecompress},
	} {
		if chunk.enabled && chunk.path != "" {
			spec, ok := scenechunks.Lookup(chunk.name)
			if !ok {
				continue
			}

			integrity := r.compatRuntimeIntegrity(chunk.path)
			if integrity == "" {
				integrity = sriIntegrity(r.compatRuntimeHash(chunk.path))
			}
			refs = append(refs, scene3DChunkRef{spec: spec, path: chunk.path, integrity: integrity})
		}
	}
	return refs
}

func (r *Renderer) writeScene3DChunkURLs(b *strings.Builder) {
	for _, ref := range r.scene3DChunkRefs() {
		b.WriteString(" " + ref.spec.DataAttr + `="` + html.EscapeString(ref.path) + `"`)
		if ref.integrity != "" {
			b.WriteString(" " + ref.spec.IntegrityAttr + `="` + html.EscapeString(ref.integrity) + `"`)
		}
	}
	r.writeLazyChunkURLs(b, r.Scene3DLazyChunkFlags())
	if r.hasSceneEngines() {
		url, integrity := r.sceneChunkIndex()
		b.WriteString(" " + sceneChunkIndexAttr + `="` + html.EscapeString(url) + `"`)
		// An index from this origin is as trustworthy as the page that names
		// it; one from another host is checked against its hash.
		if !strings.HasPrefix(url, "/") || strings.HasPrefix(url, "//") {
			b.WriteString(" " + sceneChunkIndexIntegrityAttr + `="` + integrity + `"`)
		}
	}
}

func (r *Renderer) scene3DLazyChunks() map[string]string {
	if !r.hasSceneEngines() {
		return nil
	}
	chunks := make(map[string]string)
	for _, ref := range r.scene3DChunkRefs() {
		chunks[ref.spec.FeatureName] = ref.path
	}
	for _, ref := range r.ResolveLazyChunks(r.Scene3DLazyChunkFlags()) {
		chunks[ref.Spec.FeatureName] = ref.URL
	}
	if r.allSceneEnginesDeferred() {
		chunks["scene3d"] = r.bootstrapFeatureScene3dPath
	}
	if r.scene3DNeedsHydrateChunk() {
		chunks["scene3d-hydrate"] = r.bootstrapFeatureScene3dHydratePath
	}
	return chunks
}

func (r *Renderer) scene3DNeedsWBOITChunk() bool {
	if r == nil || r.manifest == nil {
		return false
	}
	return r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsWBOIT)
}

// bootstrapScriptSrcs returns the set of URLs BootstrapScript() emits as
// same-document <script src="..."> tags. Used by PreloadHints() to avoid
// preloading a script the initial HTML already declares — see the comment
// at that call site.
func (r *Renderer) bootstrapScriptSrcs() map[string]bool {
	srcs := map[string]bool{}
	if !r.needsClientBootstrap() {
		return srcs
	}
	plan := r.clientRuntimePlan()
	if plan.PreviewRelay && r.relayPath != "" {
		srcs[r.relayPath] = true
	}
	if plan.StandardGoWASMExec && r.standardGoWASMExecPath != "" {
		srcs[r.standardGoWASMExecPath] = true
	}
	if plan.WASMExec && r.wasmExecPath != "" {
		srcs[r.wasmExecPath] = true
	}
	if plan.Patch && r.patchPath != "" {
		srcs[r.patchPath] = true
	}
	if bootstrapPath := r.selectedBootstrapPath(); bootstrapPath != "" {
		srcs[bootstrapPath] = true
	}
	if plan.Selective && r.hasDeferredEngines() {
		srcs[r.requiredFeaturePath("deferred-engines")] = true
	}
	if scene3dPath := r.selectedBootstrapFeaturePath("scene3d"); scene3dPath != "" {
		srcs[scene3dPath] = true
	}
	return srcs
}

// PageHead returns all head elements needed for islands on this page.
// Includes preload hints (for <head>) and scripts (for end of <body>).
func (r *Renderer) PageHead() gosx.Node {
	return r.PageHeadWithNonce("")
}

// PageHeadWithNonce returns all head elements needed for islands on this page,
// attaching nonce to GoSX-owned script elements when nonce is non-empty.
func (r *Renderer) PageHeadWithNonce(nonce string) gosx.Node {
	return r.PageHeadWithHost(nonce, false)
}

// PageHeadWithHost allows the document head to supply the shared host script
// when it already emits the navigation runtime.
func (r *Renderer) PageHeadWithHost(nonce string, hostProvided bool) gosx.Node {
	if !r.needsClientBootstrap() {
		return gosx.Text("")
	}
	if r.needsLiteBootstrap() {
		return r.bootstrapScriptWithHost(nonce, hostProvided)
	}
	return gosx.Fragment(
		r.ManifestScriptWithNonce(nonce),
		r.bootstrapScriptWithHost(nonce, hostProvided),
	)
}

// DataHeadWithNonce returns only the inert hydration manifest (a JSON
// script), without preload hints or any executable script. A page served
// without a runtime build uses it: scripts would 404, but the manifest stays
// readable by tests, tools and server-side inspection.
func (r *Renderer) DataHeadWithNonce(nonce string) gosx.Node {
	if !r.clientRuntimePlan().Manifest {
		return gosx.Text("")
	}
	return r.ManifestScriptWithNonce(nonce)
}

// EnableBootstrap marks the page as needing the shared bootstrap runtime even
// when it does not mount islands, engines, or hubs.
func (r *Renderer) EnableBootstrap() {
	if r == nil {
		return
	}
	r.bootstrapOnly = true
}

// EnableLateSections marks the page as one where a streamed section can bring
// islands, engines, hubs or controllers of its own (see Fork). The page then
// loads the runtime that can start them, also when it has none itself.
func (r *Renderer) EnableLateSections() {
	if r == nil {
		return
	}
	r.bootstrapOnly, r.lateSections = true, true
}

// Checksum computes a content hash for cache invalidation.
func Checksum(data []byte) string {
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:8])
}

// SerializeProps converts props to JSON, validating serializability.
func SerializeProps(props any) (json.RawMessage, error) {
	data, err := json.Marshal(props)
	if err != nil {
		return nil, fmt.Errorf("props not serializable: %w", err)
	}
	return data, nil
}

func (r *Renderer) needsClientBootstrap() bool {
	return r.clientRuntimePlan().Bootstrap
}

func (r *Renderer) needsLiteBootstrap() bool {
	return r.clientRuntimePlan().Mode == "lite"
}

func (r *Renderer) clientRuntimePlan() clientRuntimePlan {
	if r == nil {
		return clientRuntimePlan{Mode: "none"}
	}
	islands := len(r.manifest.Islands)
	vmIslands := slices.ContainsFunc(r.manifest.Islands, func(entry hydrate.IslandEntry) bool {
		format := strings.ToLower(entry.ProgramFormat)
		return !entry.Static && format != "aot" && format != "wasm" && !(format == "" && strings.HasSuffix(entry.ProgramRef, ".wasm"))
	})
	computeIslands := len(r.manifest.ComputeIslands)
	engines := len(r.manifest.Engines)
	hubs := len(r.manifest.Hubs)
	controllers := len(r.manifest.Controllers)
	// Required chunks need the core loader even on a page with no entries.
	// explicitFeatures excludes scene3d, which must remain engine-driven.
	features := len(r.explicitFeatures())
	previewRelay := PreviewBootstrapEnabled() || r.fixturePreview
	bootstrap := r.bootstrapOnly || previewRelay || islands > 0 || computeIslands > 0 || engines > 0 || hubs > 0 || controllers > 0 || features > 0
	mode := "none"
	if bootstrap {
		mode = "full"
	}
	if r.bootstrapOnly && !r.lateSections && !previewRelay && islands == 0 && computeIslands == 0 && engines == 0 && hubs == 0 && controllers == 0 && features == 0 {
		mode = "lite"
	}
	// Preview-only pages need the shared signal bridge without island programs.
	if previewRelay && islands == 0 && computeIslands == 0 && engines == 0 && hubs == 0 && controllers == 0 && features == 0 {
		mode = "preview"
	}
	sharedEngine := r.needsSharedRuntimeEngineBridge()
	kernelEngine := r.needsKernelRuntime()
	// In preview mode, the bridge is required even without islands —
	// otherwise the iframe has no Bridge.DispatchInboundSignal target.
	previewNeedsRuntime := previewRelay && mode == "preview"
	selective := bootstrap && mode != "lite"
	if previewNeedsRuntime {
		// Older asset configurations can keep using the compatibility bootstrap.
		selective = selective && r.bootstrapRuntimeConfigured && strings.TrimSpace(r.bootstrapRuntimePath) != ""
	}
	// The legacy monolith's hub and video factories require its WASM bridge.
	monolithBridge := r.bootstrapRuntimePath == "" && mode == "full" && (hubs > 0 || r.hasVideoEngines())

	return clientRuntimePlan{
		Bootstrap:          bootstrap,
		Mode:               mode,
		Manifest:           bootstrap && mode != "lite",
		Selective:          selective,
		SharedRuntime:      previewNeedsRuntime || vmIslands || computeIslands > 0 || sharedEngine || kernelEngine || monolithBridge,
		WASMExec:           previewNeedsRuntime || vmIslands || computeIslands > 0 || sharedEngine || kernelEngine || monolithBridge,
		StandardGoWASMExec: r.hasGoWASMEngines(),
		Patch:              islands > 0 || r.lateSections,
		PreviewRelay:       previewRelay,
	}
}

// Summary reports the client-facing bootstrap/runtime requirements for the renderer.
func (r *Renderer) Summary() Summary {
	if r == nil {
		return Summary{BootstrapMode: "none"}
	}
	plan := r.clientRuntimePlan()
	summary := Summary{
		Bootstrap:              plan.Bootstrap,
		BootstrapMode:          plan.Mode,
		Manifest:               plan.Manifest,
		RuntimePath:            r.selectedRuntimePath(),
		WASMExecPath:           r.selectedWASMExecPath(),
		StandardGoWASMExecPath: r.selectedStandardGoWASMExecPath(),
		BootstrapPath:          r.selectedBootstrapPath(),
		Islands:                len(r.manifest.Islands),
		ComputeIslands:         len(r.manifest.ComputeIslands),
		Engines:                len(r.manifest.Engines),
		Hubs:                   len(r.manifest.Hubs),
		Controllers:            len(r.manifest.Controllers),
	}
	if plan.Patch {
		summary.PatchPath = r.patchPath
	}
	if r.hasVideoEngines() {
		summary.HLSPath = r.videoHLSPath
	}
	if r.hasVideoEngines() || slices.Contains(r.manifest.Features, "video") {
		summary.BootstrapFeatureVideoIntegrity = r.runtimeAssets.Features["video"].Integrity
	}
	if plan.Bootstrap && r.pageFeatures()["textlayout"] {
		// A Scene3D label lays out through the text-layout chunk, and the
		// client decides whether a scene needs it, so a scene page names the
		// hashed URL. No preload: that would fetch the chunk on every page.
		summary.BootstrapFeatureTextLayoutPath = r.bootstrapFeatureTextlayoutPath
	}
	if plan.Selective {
		summary.BootstrapFeatureIslandsPath = r.selectedBootstrapFeaturePath("islands")
		summary.BootstrapFeatureEnginesPath = r.selectedBootstrapFeaturePath("engines")
		summary.BootstrapFeatureHubsPath = r.selectedBootstrapFeaturePath("hubs")
		summary.BootstrapFeatureControllersPath = r.selectedBootstrapFeaturePath("controllers")
		summary.BootstrapFeatureScene3DPath = r.selectedBootstrapFeaturePath("scene3d")
	}
	for _, entry := range r.manifest.Controllers {
		if entry.Config.NeedsInputRuntime() {
			summary.BootstrapControllerInputPath = r.bootstrapControllerInputPath
			break
		}
	}
	// Workbench handles need the hashed input URL even on pages without controllers.
	if summary.BootstrapControllerInputPath == "" && slices.Contains(r.manifest.Features, "workbench") {
		summary.BootstrapControllerInputPath = r.bootstrapControllerInputPath
	}
	if plan.Mode == "lite" {
		summary.PatchPath = ""
		summary.HLSPath = ""
	}
	return summary
}

func (r *Renderer) selectedBootstrapPath() string {
	plan := r.clientRuntimePlan()
	if plan.Mode == "lite" {
		if strings.TrimSpace(r.bootstrapLitePath) != "" {
			return r.bootstrapLitePath
		}
	}
	if plan.Selective {
		if strings.TrimSpace(r.bootstrapRuntimePath) != "" {
			return r.bootstrapRuntimePath
		}
	}
	return r.bootstrapPath
}

func (r *Renderer) selectedBootstrapFeaturePath(name string) string {
	if !r.usesSelectiveRuntimeBootstrap() {
		return ""
	}
	switch name {
	case "islands":
		if !r.pageFeatures()["islands"] {
			return ""
		}
		return r.bootstrapFeatureIslandsPath
	case "engines":
		if !r.pageFeatures()["engines"] {
			return ""
		}
		return r.bootstrapFeatureEnginesPath
	case "hubs":
		if !r.pageFeatures()["hubs"] {
			return ""
		}
		return r.bootstrapFeatureHubsPath
	case "controllers":
		if !r.pageFeatures()["controllers"] {
			return ""
		}
		return r.bootstrapFeatureControllersPath
	case "scene3d":
		if !r.pageFeatures()["scene3d"] {
			return ""
		}
		return r.bootstrapFeatureScene3dPath
	case "scene3d-webgpu":
		// Paired with "scene3d" — emitted only when the page has a
		// Scene3D engine AND the WebGPU sub-feature bundle exists.
		// The Scene3D mount selects and loads a usable backend on demand.
		if !r.scene3DCanUseWebGPU() {
			return ""
		}
		return r.bootstrapFeatureScene3dWebGPUPath
	default:
		return ""
	}
}

func (r *Renderer) selectedRuntimePath() string {
	if !r.clientRuntimePlan().SharedRuntime {
		return ""
	}
	return r.selectedRuntimeRef().Path
}

func (r *Renderer) selectedRuntimeRef() hydrate.RuntimeRef {
	if r == nil {
		return hydrate.RuntimeRef{}
	}
	if required := r.requiredRuntimeFeatures(); required != 0 {
		if ref, ok := r.smallestCompatibleRuntimeRef(required); ok {
			return ref
		}
	}
	if (len(r.manifest.Islands) > 0 || len(r.manifest.ComputeIslands) > 0) && !r.needsSharedRuntimeEngineBridge() && strings.TrimSpace(r.islandRuntime.Path) != "" {
		return r.islandRuntime
	}
	return r.manifest.Runtime
}

func (r *Renderer) smallestCompatibleRuntimeRef(required runtimewasm.FeatureMask) (hydrate.RuntimeRef, bool) {
	var best hydrate.RuntimeRef
	for _, ref := range r.runtimeVariants {
		if strings.TrimSpace(ref.Path) == "" {
			continue
		}
		features := runtimewasm.FeatureMask(ref.FeatureMask)
		if features == 0 {
			features = runtimewasm.FeatureMaskForVariant(runtimewasm.Variant(ref.Variant))
		}
		if features&required != required {
			continue
		}
		if strings.TrimSpace(best.Path) == "" || runtimeRefIsSmaller(ref, best) {
			best = ref
		}
	}
	return best, strings.TrimSpace(best.Path) != ""
}

func runtimeRefIsSmaller(candidate, current hydrate.RuntimeRef) bool {
	candidateCost, currentCost := runtimeRefTransferCost(candidate), runtimeRefTransferCost(current)
	if candidateCost > 0 && currentCost <= 0 {
		return true
	}
	if candidateCost <= 0 {
		return currentCost <= 0 && candidate.Path < current.Path
	}
	if candidateCost != currentCost {
		return candidateCost < currentCost
	}
	if candidate.Size > 0 && current.Size <= 0 {
		return true
	}
	if candidate.Size <= 0 {
		return current.Size <= 0 && candidate.Path < current.Path
	}
	if candidate.Size != current.Size {
		return candidate.Size < current.Size
	}
	return candidate.Path < current.Path
}

// runtimeRefTransferCost uses the best recorded representation for each asset.
// Mixed metadata can compare one ref's Brotli size with another's raw size,
// favoring refs with compressed sidecars rather than estimating missing sizes.
func runtimeRefTransferCost(ref hydrate.RuntimeRef) int64 {
	if ref.BrotliSize > 0 {
		return ref.BrotliSize
	}
	if ref.GzipSize > 0 {
		return ref.GzipSize
	}
	return ref.Size
}

func (r *Renderer) requiredRuntimeFeatures() runtimewasm.FeatureMask {
	if r == nil || r.manifest == nil || !r.clientRuntimePlan().SharedRuntime {
		return 0
	}
	var required runtimewasm.FeatureMask
	if len(r.manifest.Islands) > 0 || len(r.manifest.ComputeIslands) > 0 {
		required |= runtimewasm.FeatureIslands
	}
	if r.needsSharedRuntimeEngineBridge() {
		required |= runtimewasm.FeatureEngine
		if r.hasSceneEngines() {
			required |= runtimewasm.FeatureScene3D
		}
	}
	if r.needsKernelRuntime() {
		// A Scene3D material-motion kernel calls __gosx_motion_*, which only the
		// runtimes with the Scene3D feature export. The islands, core and collab
		// runtimes leave the motion runtime out.
		required |= runtimewasm.FeatureEngine | runtimewasm.FeatureScene3D
	}
	if r.bootstrapRuntimePath == "" && r.hasVideoEngines() {
		required |= runtimewasm.FeatureEngine
	}
	if len(r.manifest.Hubs) > 0 {
		required |= runtimewasm.FeatureCollab
	}
	if required == 0 {
		required = runtimewasm.FeatureCore
	}
	return runtimewasm.FeatureCore | required
}

func (r *Renderer) selectedWASMExecPath() string {
	if r.clientRuntimePlan().WASMExec {
		return r.wasmExecPath
	}
	return ""
}

func (r *Renderer) selectedStandardGoWASMExecPath() string {
	if r.clientRuntimePlan().StandardGoWASMExec {
		return r.standardGoWASMExecPath
	}
	return ""
}

func (r *Renderer) hasGoWASMEngines() bool {
	for _, entry := range r.manifest.Engines {
		if entry.Runtime == string(engine.RuntimeGoWASM) {
			return true
		}
	}
	return false
}

func (r *Renderer) usesSelectiveRuntimeBootstrap() bool {
	return r.clientRuntimePlan().Selective
}

func (r *Renderer) needsSharedRuntime() bool {
	return r.clientRuntimePlan().SharedRuntime
}

func (r *Renderer) hasVideoEngines() bool {
	for _, entry := range r.manifest.Engines {
		if strings.EqualFold(strings.TrimSpace(entry.Kind), string(engine.KindVideo)) {
			return true
		}
	}
	return false
}

// sceneProbe also supports entries registered directly through Manifest.
func sceneProbe(entry *hydrate.EngineEntry) *sceneprobe.Probe {
	if entry.Scene3DProbe == nil {
		entry.Scene3DProbe = sceneprobe.Decode(entry.Props)
	}
	return entry.Scene3DProbe
}

// scene3DChunkNeeds reuses the Scene3D snapshots and reports
// which gated sub-feature chunks the page must advertise. A page with several
// scenes advertises a chunk when any one scene needs it.
func (r *Renderer) scene3DChunkNeeds() (needsCompute bool, needsDecompress bool) {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		if len(entry.Props) == 0 {
			continue
		}
		probe := sceneProbe(entry)
		if probe.ChunkErr != nil {
			// A scene whose props do not decode is a scene this renderer cannot
			// reason about. Advertise both chunks rather than drop a feature the
			// author declared: a wrong URL costs bytes, a missing one costs the
			// feature.
			return true, true
		}
		if probe.ComputeChunk {
			needsCompute = true
		}
		if probe.DecompressChunk {
			needsDecompress = true
		}
		if needsCompute && needsDecompress {
			return true, true
		}
	}
	return needsCompute, needsDecompress
}

// Timelines are advertised only for scenes that opt into finite playback.
func (r *Renderer) scene3DNeedsTimelineChunk() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		props := sceneProbe(entry)
		if props.Timelines {
			return true
		}
	}
	return false
}

// Particle bursts are advertised only for scenes that opt into event effects.
func (r *Renderer) scene3DNeedsParticleBurstChunk() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		props := sceneProbe(entry)
		if props.ParticleBursts {
			return true
		}
	}
	return false
}

// Decals and motion blur load only for scenes that declare them.
func (r *Renderer) scene3DNeedsDepthFXChunk() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		props := sceneProbe(entry)
		if props.NeedsDepthFX() {
			return true
		}
	}
	return false
}

// Selena scene lighting is advertised only when a Selena material on the page
// reads the lighting block (lights, shadows, fog or the camera forward vector).
func (r *Renderer) scene3DNeedsSelenaLightingChunk() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") && sceneProbe(entry).NeedsSelenaLighting() {
			return true
		}
	}
	return false
}

// The Selena data-texture chunk is advertised only when a Selena material on
// the page reads a data texture (load or float format) or references a
// host-written one ("gosx:data:<key>").
func (r *Renderer) scene3DNeedsSelenaDataTextureChunk() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") && sceneProbe(entry).NeedsSelenaDataTexture() {
			return true
		}
	}
	return false
}

// scene3DNeedsChunk reports whether any Scene3D engine on the page needs the
// chunk the probe method gates: shader warm-up and text atlases are
// advertised only for scenes that declare them.
func (r *Renderer) scene3DNeedsChunk(needs func(*sceneprobe.Probe) bool) bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") && needs(sceneProbe(entry)) {
			return true
		}
	}
	return false
}

// Zoom is downloaded only for an explicit camera control opt-in.
func (r *Renderer) scene3DNeedsZoomChunk() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		props := sceneProbe(entry)
		if props.ControlZoom || props.HasOptics() || strings.TrimSpace(props.ExperienceRef) != "" {
			return true
		}
	}
	return false
}

// Preparation is advertised only for mounts that opt in through typed props.
func (r *Renderer) scene3DNeedsModelPreparationChunk() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		props := sceneProbe(entry)
		if props.ModelPreparation {
			return true
		}
	}
	return false
}

// Walking depends on an object-valued top-level prop, not on SceneIR contents.
func (r *Renderer) scene3DNeedsWalkChunk() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		props := sceneProbe(entry)
		if props.Walk != nil {
			return true
		}
	}
	return false
}

// allSceneEnginesDeferred preserves eager loading for mixed pages and explicit feature requests.
func (r *Renderer) allSceneEnginesDeferred() bool {
	if !r.usesSelectiveRuntimeBootstrap() {
		return false
	}
	for _, feature := range r.explicitFeatures() {
		if feature == "scene3d" {
			return false
		}
	}
	found := false
	for _, entry := range r.manifest.Engines {
		if strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			found = true
			if !entry.DeferUntilOpen {
				return false
			}
		}
	}
	return found
}

func (r *Renderer) hasDeferredEngines() bool {
	for _, entry := range r.manifest.Engines {
		if entry.DeferUntilOpen {
			return true
		}
	}
	return false
}

func (r *Renderer) hasSceneEngines() bool {
	for _, entry := range r.manifest.Engines {
		if strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			return true
		}
	}
	return false
}

// scene3DNeedsHydrateChunk reports whether this page can cross the strict
// initial-hydrate boundary. Static Scene3D props, non-shared runtimes, and
// shared entries without code never cause the browser to request the chunk.
func (r *Renderer) scene3DNeedsHydrateChunk() bool {
	for _, entry := range r.manifest.Engines {
		if strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") &&
			strings.EqualFold(strings.TrimSpace(entry.Runtime), string(engine.RuntimeShared)) &&
			strings.TrimSpace(entry.ProgramRef) != "" {
			return true
		}
	}
	return false
}

func (r *Renderer) needsSharedRuntimeEngineBridge() bool {
	for _, entry := range r.manifest.Engines {
		if strings.EqualFold(strings.TrimSpace(entry.Runtime), string(engine.RuntimeShared)) {
			return true
		}
	}
	return false
}

func (r *Renderer) needsKernelRuntime() bool {
	for _, entry := range r.manifest.Engines {
		if entry.Runtime == string(engine.RuntimeKernel) {
			return true
		}
	}
	return false
}

func engineProps(raw json.RawMessage) (any, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	if !json.Valid(raw) {
		var value any
		err := json.Unmarshal(raw, &value)
		return nil, fmt.Errorf("invalid engine props JSON: %w", err)
	}
	return raw, nil
}

func engineCapabilities(caps []engine.Capability) []string {
	if len(caps) == 0 {
		return nil
	}

	out := make([]string, len(caps))
	for i := range caps {
		out[i] = string(caps[i])
	}
	return out
}

func engineRequiredCapabilities(cfg engine.Config) []string {
	caps := append([]engine.Capability(nil), cfg.RequiredCapabilities...)
	if strings.TrimSpace(cfg.WASMPath) != "" || cfg.Runtime != engine.RuntimeNone {
		caps = append(caps, engine.CapWASM)
	}
	if len(caps) == 0 {
		return nil
	}

	seen := map[string]struct{}{}
	out := make([]string, 0, len(caps))
	for _, cap := range caps {
		name := strings.TrimSpace(string(cap))
		if name == "" {
			continue
		}
		if _, exists := seen[name]; exists {
			continue
		}
		seen[name] = struct{}{}
		out = append(out, name)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func stringCapabilities(caps []string) []engine.Capability {
	if len(caps) == 0 {
		return nil
	}
	out := make([]engine.Capability, 0, len(caps))
	for _, cap := range caps {
		cap = strings.TrimSpace(cap)
		if cap == "" {
			continue
		}
		out = append(out, engine.Capability(cap))
	}
	return out
}

func renderEngineError(err error) gosx.Node {
	return gosx.El("div",
		gosx.Attrs(gosx.Attr("class", "gosx-error")),
		gosx.Text(fmt.Sprintf("engine error: %v", err)),
	)
}

// --- Scene3D poster -------------------------------------------------------
//
// A GoSX 3D page paints nothing until WebAssembly and a renderer boot. A poster
// is a still image of the same scene, produced at build time by the GPU-free CPU
// rasterizer, that paints while the runtime loads. Three rules shape the markup.
//
//  1. The mount reserves its box with an aspect ratio before any image or canvas
//     arrives. A poster that pops into the flow moves the page and costs
//     Cumulative Layout Shift, which trades one Core Web Vital for another.
//  2. The same URL appears twice: as an <img> child and as the mount's
//     background image. The <img> gives a crawler real content, an alt string,
//     and an element Largest Contentful Paint can measure. The background keeps
//     the picture after the Scene3D runtime clears the mount's children, which
//     it does before it creates the canvas. Both draw the same decoded bytes, so
//     removing the child reveals an identical picture and nothing flashes.
//  3. The canvas needs no z-index. CSS paints a parent background before every
//     descendant, so the canvas covers the poster as soon as it draws.
//
// A page with no poster emits none of this. Markup that points at a missing
// image costs a request and paints a broken-image glyph.

// scenePosterProps is the contract an author writes on a Scene3D element:
//
//	<Scene3D poster="/posters/hero.9f3c.png" posterWidth={640} posterHeight={360}
//	         posterAlt="A lit sphere over a dark floor">
//
// Unknown Scene3D attributes lower into the engine props, so these four values
// need no compiler change to reach this renderer. Produce the image with
// `gosx scene poster`, which refuses to write a frame that misrepresents the
// scene.
type scenePosterProps struct {
	Poster       string  `json:"poster"`
	PosterWidth  float64 `json:"posterWidth"`
	PosterHeight float64 `json:"posterHeight"`
	PosterAlt    string  `json:"posterAlt"`
}

// scenePosterFromEngine reads the poster contract from a Scene3D engine. It
// reports false for every other engine and for a scene with no poster.
func scenePosterFromEngine(cfg engine.Config) (scenePosterProps, bool) {
	if !strings.EqualFold(strings.TrimSpace(cfg.Name), "GoSXScene3D") || len(cfg.Props) == 0 {
		return scenePosterProps{}, false
	}
	probe := cfg.Scene3DProbe
	if probe == nil {
		probe = sceneprobe.Decode(cfg.Props)
	}
	if probe.PosterErr != nil {
		return scenePosterProps{}, false
	}
	props := scenePosterProps{probe.Poster, probe.PosterWidth, probe.PosterHeight, probe.PosterAlt}
	props.Poster = strings.TrimSpace(props.Poster)
	if props.Poster == "" {
		return scenePosterProps{}, false
	}
	return props, true
}

// scenePosterMountStyle returns the inline style that reserves the mount box and
// repeats the poster behind the canvas. It returns an empty string when the page
// has no poster.
//
// A poster with no declared size gets no aspect ratio. A guessed ratio shifts
// layout exactly as much as no ratio, and it also hides the mistake.
func scenePosterMountStyle(poster scenePosterProps, ok bool) string {
	if !ok {
		return ""
	}
	declarations := []string{
		"position:relative",
		"background-image:url(" + scenePosterCSSURL(poster.Poster) + ")",
		"background-size:cover",
		"background-position:center",
		"background-repeat:no-repeat",
	}
	if poster.PosterWidth > 0 && poster.PosterHeight > 0 {
		declarations = append(declarations, fmt.Sprintf("aspect-ratio:%d / %d",
			int(poster.PosterWidth), int(poster.PosterHeight)))
	}
	return strings.Join(declarations, ";")
}

// scenePosterImageNode returns the <img> the mount carries before hydration.
// It is absolutely positioned so it adds no height of its own; the mount's
// aspect ratio is the only thing that reserves the box.
func scenePosterImageNode(poster scenePosterProps) gosx.Node {
	attrs := []any{
		gosx.Attr("src", poster.Poster),
		gosx.Attr("alt", poster.PosterAlt),
		gosx.Attr("data-gosx-scene3d-poster", "true"),
		gosx.Attr("decoding", "async"),
		gosx.Attr("loading", "eager"),
		gosx.Attr("fetchpriority", "high"),
		gosx.Attr("style", "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:inherit"),
	}
	if poster.PosterWidth > 0 {
		attrs = append(attrs, gosx.Attr("width", int(poster.PosterWidth)))
	}
	if poster.PosterHeight > 0 {
		attrs = append(attrs, gosx.Attr("height", int(poster.PosterHeight)))
	}
	return gosx.El("img", gosx.Attrs(attrs...))
}

// joinMountStyles puts the author style last, so an author declaration wins over
// the poster declaration it repeats.
func joinMountStyles(poster, author string) string {
	switch {
	case poster == "":
		return author
	case author == "":
		return poster
	default:
		return poster + ";" + author
	}
}

// scenePosterCSSURL wraps a poster URL in a CSS string and escapes only what a
// CSS string must escape: the backslash, the closing quote, and a line break.
//
// It does not use strconv.Quote. Go escapes a non-ASCII rune as \uXXXX, and CSS
// reads a backslash followed by a non-hexadecimal character as that literal
// character, so strconv.Quote turns "café.png" into "cafu00e9.png" and the
// browser requests a file that does not exist.
func scenePosterCSSURL(value string) string {
	replacer := strings.NewReplacer(
		`\`, `\\`,
		`"`, `\"`,
		"\n", `\A `,
		"\r", `\D `,
		"</", `<\/`,
	)
	return `"` + replacer.Replace(value) + `"`
}

// A named model is required before advertising either sailing authority.
func (r *Renderer) scene3DNeedsVesselChunk() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		props := sceneProbe(entry)
		if strings.TrimSpace(props.ExperienceRef) != "" || (props.Vessel != nil && props.Vessel.NodeID != "") {
			return true
		}
	}
	return false
}

// The spectral ocean ships only to scenes whose ocean carries a wave spectrum.
func (r *Renderer) scene3DNeedsOceanFFTChunk() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") && sceneProbe(entry).NeedsElioGraphs() {
			return true
		}
	}
	return false
}

// Descriptor-backed worlds resolve their controls before client mounting.
func (r *Renderer) scene3DNeedsExperienceChunk() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") && sceneProbe(entry).HasExperience() {
			return true
		}
	}
	return false
}

func (r *Renderer) optionalScene3DFeaturePath(override, featureName string) string {
	if strings.TrimSpace(override) != "" {
		return override
	}
	return r.requiredFeaturePath(featureName)
}

func (r *Renderer) scene3DNeedsHTMLSurfaceChunk() bool {
	return r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsHTMLSurface)
}

func (r *Renderer) scene3DNeedsDOMRegionsChunk() bool {
	return r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsDOMRegions)
}

// Scene3DChunkGates reports the content-gated optional Scene3D sub-chunk flags
// computed for the current renderer manifest without loading or importing scene/.
func (r *Renderer) Scene3DChunkGates() map[string]bool {
	if r == nil {
		return nil
	}
	needsCompute, needsDecompress := r.scene3DChunkNeeds()
	return map[string]bool{
		"experience":         r.scene3DNeedsExperienceChunk(),
		"selena-lighting":    r.scene3DNeedsSelenaLightingChunk(),
		"data-texture":       r.scene3DNeedsSelenaDataTextureChunk(),
		"warmup":             r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsShaderWarmup),
		"offscreen-host":     r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsOffscreenWorker),
		"overlays":           r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsSceneOverlays),
		"controls":           r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsSceneControls),
		"input":              r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsSceneInput),
		"text-atlas":         r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsTextAtlases),
		"xr":                 r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsXR),
		"xr-session":         r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsXR),
		"particle-burst":     r.scene3DNeedsParticleBurstChunk(),
		"depthfx":            r.scene3DNeedsDepthFXChunk(),
		"postfx-webgpu":      r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsWebGPUPostFX),
		"postfx-webgl":       r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsPostFX),
		"timeline":           r.scene3DNeedsTimelineChunk(),
		"walk":               r.scene3DNeedsWalkChunk(),
		"model-preparation":  r.scene3DNeedsModelPreparationChunk(),
		"zoom":               r.scene3DNeedsZoomChunk(),
		"vessel":             r.scene3DNeedsVesselChunk(),
		"ocean-query":        r.scene3DNeedsVesselChunk(),
		"ocean-fft":          r.scene3DNeedsOceanFFTChunk(),
		"terrain":            r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsTerrain),
		"shadows":            r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsShadowAtlas),
		"webgl-ocean":        r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsOcean),
		"webgpu-ocean":       r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsOcean),
		"crowd":              r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsCrowds),
		"webgpu-post":        r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsWebGPUPost),
		"webgpu-water":       r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsWaterSystems),
		"webgpu-crowd":       r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsWebGPUCrowd),
		"gpu-driven-host":    r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsGPUDrivenHost),
		"instanced-shaders":  r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsInstancedShaders),
		"control-forms":      r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsWaterSystems),
		"splat":              r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsSplats),
		"ribbon":             r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsRibbons),
		"deformable":         r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsDeformable),
		"environment-probes": r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsEnvironmentProbes),
		"clustered-lights":   r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsClusteredLighting),
		"smaa":               r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsSMAA),
		"screen-fx":          r.scene3DNeedsChunk((*sceneprobe.Probe).NeedsScreenFX),
		"html-surface":       r.scene3DNeedsHTMLSurfaceChunk(),
		"dom-regions":        r.scene3DNeedsDOMRegionsChunk(),
		"compute":            needsCompute,
		"decompress":         needsDecompress,
		"hydrate":            r.scene3DNeedsHydrateChunk(),
	}
}
