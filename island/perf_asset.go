package island

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/internal/urlpath"
)

// PerfRuntimeFetch records a runtime request observed during a page visit.
// Phase is startup or after-ready; URL must be public and in the verified graph.
type PerfRuntimeFetch struct {
	URL   string
	Phase string
}

// PerfHeadRef is one script or link start tag in the rendered page head. URL is
// src for script tags and href for link tags.
type PerfHeadRef struct {
	Tag string
	URL string
	Rel string
	As  string
}

// DefaultPerfHeadScanner is used when PerfAssetOptions.HeadScanner is nil.
// Package island cannot parse HTML itself: that needs golang.org/x/net, which
// would become a required module of every app that imports island. Tooling
// supplies a scanner (see island/perfscan).
var DefaultPerfHeadScanner func(head string) ([]PerfHeadRef, error)

// PerfAssetOptions declares resolved browser/document gates and observed calls.
// Nil NavigatorGPU/WebGPUAttempted gates conservatively include a possible
// WebGPU renderer download. WebGPUAttempted records whether startup requested
// that renderer; the eventual backend may differ after renderer creation fails.
// Model contents and video source/browser state require a non-nil
// RuntimeFetches trace, including an empty trace proving no additional loads.
type PerfAssetOptions struct {
	Backend    string
	Navigation bool
	// NavigationOnDemand says the finished document serves the loader in place
	// of the navigation runtime (ShapeDocumentScripts), which then loads only
	// when the visitor acts. The renderer never sees the body, so the caller says.
	NavigationOnDemand bool
	NavigatorGPU       *bool
	WebGPUAttempted    *bool
	TextLayout         bool
	RuntimeFetches     []PerfRuntimeFetch
	// HeadScanner lists the script and link tags in the rendered head. It
	// defaults to DefaultPerfHeadScanner.
	HeadScanner func(head string) ([]PerfHeadRef, error)
}

// scene3DBackendOf names the renderer that alone loads a chunk.
var scene3DBackendOf = map[string]string{"webgpu-post": "webgpu", "gpu-driven-host": "webgpu", "webgpu-ocean": "webgpu", "webgl-ocean": "webgl2", "screen-fx": "webgl2"}

// PerfAssetUses produces private page-use evidence without adding HTML bytes.
// It preserves dormant artifacts and fails when an actual runtime/program URL
// lacks a verified body. CSS, document ownership and model graphs are measured
// separately; this runtime graph alone never certifies whole-page coverage.
func (r *Renderer) PerfAssetUses(opts PerfAssetOptions) (*buildmanifest.PerfAssetUses, error) {
	fail := func(code, pointer string) (*buildmanifest.PerfAssetUses, error) {
		return nil, &buildmanifest.PerfAssetError{Code: code, Pointer: pointer}
	}
	backend := opts.Backend
	if backend == "" {
		backend = "none"
	}
	if backend != "none" && backend != "webgpu" && backend != "webgl2" {
		return fail("invalid-input", "/backend")
	}
	if r == nil || r.perfAssets == nil || r.manifest == nil {
		return fail("unknown-reachability", "/perfAssetUses")
	}
	// The current evidence schema cannot say whether a disclosure was opened
	// before readiness. Do not certify an invented phase for its downloads.
	if r.usesSelectiveRuntimeBootstrap() {
		for _, entry := range r.manifest.Engines {
			if entry.DeferUntilOpen && strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
				return fail("unknown-reachability", "/deferredScene3D")
			}
		}
	}
	if r.hasSceneEngines() != (backend != "none") {
		return fail("invalid-input", "/backend")
	}
	if backend == "webgpu" && opts.NavigatorGPU != nil && !*opts.NavigatorGPU {
		return fail("invalid-input", "/navigatorGPU")
	}
	if opts.WebGPUAttempted != nil && ((backend == "webgpu" && !*opts.WebGPUAttempted) || (*opts.WebGPUAttempted && opts.NavigatorGPU != nil && !*opts.NavigatorGPU)) {
		return fail("invalid-input", "/webgpuAttempted")
	}
	uses := clonePerfAssetUses(r.perfAssets)
	// The app binary owns these exact bytes, independently of the staged
	// build manifest. Older manifests can still provide the rest of the graph.
	embeddedIDs := make(map[string]int, len(uses.Assets))
	for i, asset := range uses.Assets {
		embeddedIDs[asset.ID] = i
	}
	embeddedAssets := runtimehost.ManagedRuntimeAssets()
	if _, ok := embeddedIDs["framework/runtime/navigation.js"]; ok {
		legacy, _ := runtimehost.LookupRuntimeAsset(runtimehost.NavigationRuntimePath)
		embeddedAssets = append(embeddedAssets, legacy)
	}
	for _, asset := range embeddedAssets {
		id := "framework/runtime/" + asset.Name + ".js"
		deps := []string{}
		for _, name := range asset.DependencyNames() {
			deps = append(deps, "framework/runtime/"+name+".js")
		}
		row := buildmanifest.PerfAssetUse{
			ID: id, URL: asset.Path, SHA256: fmt.Sprintf("%x", sha256.Sum256(asset.Source)),
			Owner: "framework", Kind: "js", Phase: "dormant", Condition: "always", Dependencies: deps,
		}
		if i, ok := embeddedIDs[id]; ok {
			uses.Assets[i] = row
		} else {
			uses.Assets = append(uses.Assets, row)
		}
	}
	byURL, byID := map[string]int{}, map[string]int{}
	for i := range uses.Assets {
		a := &uses.Assets[i]
		_, embedded := runtimehost.LookupRuntimeAsset(a.URL)
		if suffix, ok := strings.CutPrefix(a.URL, "/gosx/assets/"); ok && !embedded {
			a.URL = strings.TrimRight(r.perfAssetBaseURL, "/") + "/" + suffix
		}
		// Preview currently emits the relay compatibility URL. Bind that
		// actual URL to the staged relay identity; HTTP measurement still
		// verifies the served body's full SHA before certifying it.
		if a.ID == "framework/runtime/relay.js" && r.clientRuntimePlan().PreviewRelay && r.relayPath == "/gosx/relay.js" {
			if !strings.HasPrefix(a.SHA256, r.runtimeAssets.Relay.Hash) || r.runtimeAssets.Relay.Hash == "" {
				return fail("unknown-reachability", "/runtime/relay")
			}
			a.URL = r.relayPath
		}
		a.URL = urlpath.URL(r.basePath, a.URL)
		if previous, ok := byURL[a.URL]; ok && uses.Assets[previous].ID != a.ID {
			return fail("invalid-input", "/perfAssetUses/assets/"+strconv.Itoa(i)+"/url")
		}
		byURL[a.URL], byID[a.ID] = i, i
	}
	index := func(url string) (int, error) {
		i, ok := byURL[url]
		if !ok || url == "" {
			return 0, &buildmanifest.PerfAssetError{Code: "unknown-reachability", Pointer: "/perfAssetUses"}
		}
		return i, nil
	}
	var activate func(int, string) error
	active := map[string]bool{}
	activate = func(i int, phase string) error {
		a := &uses.Assets[i]
		key := a.ID + ":" + phase
		if active[key] {
			return nil
		}
		active[key] = true
		if a.Phase == "dormant" || phase == "startup" {
			a.Phase = phase
		}
		for _, dependency := range a.Dependencies {
			j, ok := byID[dependency]
			if !ok {
				return &buildmanifest.PerfAssetError{Code: "unknown-reachability", Pointer: "/perfAssetUses"}
			}
			if err := activate(j, phase); err != nil {
				return err
			}
		}
		return nil
	}
	mark := func(url, phase, condition string, prerequisites ...string) error {
		i, err := index(url)
		if err != nil {
			return err
		}
		uses.Assets[i].Condition = condition
		for _, path := range prerequisites {
			if path == "" {
				continue
			}
			j, err := index(path)
			if err != nil {
				return err
			}
			id := uses.Assets[j].ID
			if id == uses.Assets[i].ID {
				continue
			}
			found := false
			for _, previous := range uses.Assets[i].Dependencies {
				found = found || id == previous
			}
			if !found {
				uses.Assets[i].Dependencies = append(uses.Assets[i].Dependencies, id)
			}
		}
		return activate(i, phase)
	}
	public := func(path string) string { return urlpath.URL(r.basePath, path) }
	plan, summary := r.clientRuntimePlan(), r.Summary()
	if plan.StandardGoWASMExec && summary.StandardGoWASMExecPath == "" {
		return fail("unknown-reachability", "/runtime/standardGoWasmExec")
	}
	if plan.Bootstrap {
		if err := mark(public(summary.BootstrapPath), "startup", "always", public(runtimehost.HostCompatibilityAsset.Path)); err != nil {
			return nil, err
		}
	}
	// Read actual emitted script sources instead of a second script-selection
	// table. Inline framework bodies belong to the document marginal, not to
	// another external asset fetch.
	head := gosx.RenderHTML(gosx.Fragment(r.PreloadHints(), r.PageHead()))
	if len(head) > 16<<20 {
		return fail("invalid-input", "/pageHead")
	}
	scan := opts.HeadScanner
	if scan == nil {
		scan = DefaultPerfHeadScanner
	}
	if scan == nil {
		return fail("unknown-reachability", "/pageHead")
	}
	refs, err := scan(head)
	if err != nil {
		return fail("invalid-input", "/pageHead")
	}
	for _, ref := range refs {
		tag, url, rel, as := ref.Tag, ref.URL, ref.Rel, ref.As
		if tag == "script" && url != "" || tag == "link" && (rel == "preload" || rel == "prefetch") && (as == "script" || as == "" || as == "fetch") {
			// Model/texture preloads are app resources measured by the page
			// resource graph. Runtime and program fetches must have bodies here.
			if tag == "link" && as == "fetch" {
				if i, ok := byURL[url]; !ok || uses.Assets[i].Kind == "model" || uses.Assets[i].Kind == "image" {
					continue
				}
			}
			if err := mark(public(url), "startup", "always"); err != nil {
				return nil, err
			}
		}
	}
	if plan.SharedRuntime {
		if summary.WASMExecPath == "" {
			return fail("unknown-reachability", "/runtime/wasmExec")
		}
		if err := mark(public(summary.RuntimePath), "startup", "always", public(summary.WASMExecPath)); err != nil {
			return nil, err
		}
	}
	// The monolith contains these feature implementations; selective runtime
	// actually fetches them. A missing selective URL still charges the
	// selected monolith, including in preview and lite fallback modes.
	if plan.Selective && r.bootstrapRuntimePath != "" && summary.BootstrapPath == r.bootstrapRuntimePath {
		for _, path := range []string{summary.BootstrapFeatureIslandsPath, summary.BootstrapFeatureEnginesPath,
			summary.BootstrapFeatureHubsPath, summary.BootstrapFeatureControllersPath} {
			if path == "" {
				continue
			}
			if err := mark(public(path), "startup", "always", public(summary.BootstrapPath)); err != nil {
				return nil, err
			}
		}
	}
	// Controller input is demand-loaded in both selective and monolithic hosts.
	if summary.BootstrapControllerInputPath != "" {
		if err := mark(public(summary.BootstrapControllerInputPath), "startup", "always", public(summary.BootstrapPath)); err != nil {
			return nil, err
		}
	}
	for _, entry := range r.manifest.Islands {
		if entry.Static {
			continue
		}
		if err := mark(public(entry.ProgramRef), "startup", "always", public(summary.RuntimePath)); err != nil {
			return nil, err
		}
	}
	for _, entry := range r.manifest.ComputeIslands {
		if err := mark(public(entry.ProgramRef), "startup", "always", public(summary.RuntimePath)); err != nil {
			return nil, err
		}
	}
	for _, entry := range r.manifest.Engines {
		if entry.ProgramRef == "" {
			continue
		}
		loader := summary.RuntimePath
		if entry.Runtime == "go-wasm" {
			loader = summary.StandardGoWASMExecPath
		}
		if err := mark(public(entry.ProgramRef), "startup", "always", public(loader)); err != nil {
			return nil, err
		}
	}
	if r.hasVideoEngines() && opts.RuntimeFetches == nil {
		return fail("unknown-reachability", "/runtimeFetches")
	}
	if r.hasSceneEngines() {
		base := public(summary.BootstrapFeatureScene3DPath)
		if base == "" {
			base = public(summary.BootstrapPath)
		}
		if !r.perfSceneBackendAllowed(backend) {
			return fail("backend-unavailable", "/backend")
		}
		// Backend selection owns the renderer download. A failed probe or a
		// WebGL policy skips WebGPU; a later renderer failure can fetch both.
		if path := r.bootstrapFeatureScene3dWebGPUPath; r.scene3DCanUseWebGPU() && path != "" && (opts.NavigatorGPU == nil || *opts.NavigatorGPU) && (opts.WebGPUAttempted == nil || *opts.WebGPUAttempted) {
			if err := mark(public(path), "startup", "always", base); err != nil {
				return nil, err
			}
		}
		if summary.BootstrapFeatureScene3DPath != "" {
			primary, condition := r.bootstrapFeatureScene3dWebGPUPath, "webgpu"
			if backend == "webgl2" {
				primary, condition = r.bootstrapFeatureScene3dWebGLPath, "webgl"
			}
			if err := mark(public(primary), "startup", condition, base); err != nil {
				return nil, err
			}
			if backend == "webgpu" && r.perfSceneAllowsWebGLFallback() {
				// Recovery is inside the WebGPU body. Only the WebGL fallback is an
				// additional device-loss fetch.
				if err := mark(public(r.bootstrapFeatureScene3dWebGLPath), "after-ready", "device-loss", base); err != nil {
					return nil, err
				}
			}
			gates, models, err := r.perfSceneStartupGates()
			if err != nil {
				return nil, err
			}
			gates["model-hydration"] = models && summary.BootstrapPath != r.bootstrapPath
			if models && opts.RuntimeFetches == nil {
				return fail("unknown-reachability", "/runtimeFetches")
			}
			for _, entry := range []struct{ name, path string }{
				{"hierarchy", r.bootstrapFeatureScene3dHierarchyPath},
				{"zoom", r.bootstrapFeatureScene3dZoomPath}, {"walk", r.bootstrapFeatureScene3dWalkPath},
				{"model-preparation", r.bootstrapFeatureScene3dModelPreparationPath},
				{"vessel", r.bootstrapFeatureScene3dVesselPath}, {"ocean-query", r.bootstrapFeatureScene3dOceanQueryPath}, {"ocean-fft", r.bootstrapFeatureScene3dOceanFFTPath},
				{"compute", r.bootstrapFeatureScene3dComputePath}, {"decompress", r.bootstrapFeatureScene3dDecompressPath},
				{"selena-lighting", r.bootstrapFeatureScene3dSelenaLightingPath},
				{"data-texture", r.bootstrapFeatureScene3dDataTexturePath},
				{"warmup", r.bootstrapFeatureScene3dWarmupPath}, {"text-atlas", r.bootstrapFeatureScene3dTextAtlasPath},
				{"terrain", r.requiredFeaturePath("scene3d-terrain")}, {"terrain-tiles", r.requiredFeaturePath("scene3d-terrain-tiles")}, {"shadows", r.requiredFeaturePath("scene3d-shadows")}, {"crowd", r.requiredFeaturePath("scene3d-crowd")}, {"webgl-ocean", r.requiredFeaturePath("scene3d-webgl-ocean")}, {"webgpu-ocean", r.requiredFeaturePath("scene3d-webgpu-ocean")}, {"screen-fx", r.requiredFeaturePath("scene3d-screen-fx")}, {"ribbon", r.requiredFeaturePath("scene3d-ribbon")}, {"deformable", r.requiredFeaturePath("scene3d-deformable")},
				{"environment-probes", r.requiredFeaturePath("scene3d-environment-probes")},
				{"clustered-lights", r.requiredFeaturePath("scene3d-clustered-lights")},
				{"gltf", r.bootstrapFeatureScene3dGLTFPath},
				{"model-hydration", r.requiredFeaturePath("scene3d-model-hydration")},
				{"offscreen-host", r.requiredFeaturePath("scene3d-offscreen-host")}, {"overlays", r.requiredFeaturePath("scene3d-overlays")}, {"controls", r.requiredFeaturePath("scene3d-controls")}, {"input", r.requiredFeaturePath("scene3d-input")}, {"webgpu-post", r.requiredFeaturePath("scene3d-webgpu-post")},
				{"gpu-driven-host", r.requiredFeaturePath("scene3d-gpu-driven-host")},
				{"instanced-shaders", r.requiredFeaturePath("scene3d-instanced-shaders")},
			} {
				if gates[entry.name] && (scene3DBackendOf[entry.name] == "" || scene3DBackendOf[entry.name] == backend) {
					if err := mark(public(entry.path), "startup", "always", base); err != nil {
						return nil, err
					}
				}
			}
			// Preloads start downloads even when the mount's content gate is
			// false. Preserve those transfers and attach their Scene3D loader.
			for i := range uses.Assets {
				asset := uses.Assets[i]
				if strings.HasPrefix(asset.ID, "framework/runtime/bootstrap-feature-scene3d-") && asset.ID != "framework/runtime/bootstrap-feature-scene3d-hydrate.js" && asset.Phase == "startup" {
					if err := mark(asset.URL, "startup", asset.Condition, base); err != nil {
						return nil, err
					}
				}
			}
		}
		if summary.BootstrapFeatureScene3DPath == "" {
			// Embedded scenes still demand-load camera and locomotion chunks.
			// Backend WebGL, compute, decompression and GLTF are inline.
			gates, _, err := r.perfSceneStartupGates()
			if err != nil {
				return nil, err
			}
			for _, entry := range []struct{ name, path string }{
				{"hierarchy", r.bootstrapFeatureScene3dHierarchyPath},
				{"zoom", r.bootstrapFeatureScene3dZoomPath}, {"walk", r.bootstrapFeatureScene3dWalkPath},
				{"model-preparation", r.bootstrapFeatureScene3dModelPreparationPath},
				{"vessel", r.bootstrapFeatureScene3dVesselPath}, {"ocean-query", r.bootstrapFeatureScene3dOceanQueryPath}, {"ocean-fft", r.bootstrapFeatureScene3dOceanFFTPath},
			} {
				if gates[entry.name] {
					if err := mark(public(entry.path), "startup", "always", base); err != nil {
						return nil, err
					}
				}
			}
		}
		text, err := json.Marshal(r.manifest)
		if err != nil {
			return fail("unknown-reachability", "/manifest")
		}
		if summary.BootstrapPath != r.bootstrapPath && summary.BootstrapFeatureScene3DPath != "" && (strings.Contains(string(text), `"labels":[{`) || strings.Contains(string(text), `"label":{`) || strings.Contains(string(text), `"kind":"label"`)) {
			// Label layout is needed at startup. The DOM renderer is requested
			// on the first animation frame that presents the labels.
			if err := mark(public(r.requiredFeaturePath("scene3d-overlay-dom")), "after-ready", "always", base); err != nil {
				return nil, err
			}
			if err := mark(public(summary.BootstrapFeatureTextLayoutPath), "startup", "always", public(summary.BootstrapPath)); err != nil {
				return nil, err
			}
		}
	}
	// bootstrap.js embeds the text-layout engine; the production forwarder
	// returns its inline implementation without requesting another script.
	if opts.TextLayout && plan.Bootstrap && summary.BootstrapPath != r.bootstrapPath {
		path := summary.BootstrapFeatureTextLayoutPath
		if path == "" {
			// Without a manifest URL the production forwarder uses this
			// compatibility URL; it still needs a body verified at that URL.
			path = "/gosx/bootstrap-feature-textlayout.js"
		}
		if err := mark(public(path), "startup", "always", public(summary.BootstrapPath)); err != nil {
			return nil, err
		}
	}
	for i, fetch := range opts.RuntimeFetches {
		pointer := "/runtimeFetches/" + strconv.Itoa(i)
		if fetch.Phase != "startup" && fetch.Phase != "after-ready" {
			return fail("invalid-input", pointer+"/phase")
		}
		j, err := index(fetch.URL)
		if err != nil {
			return nil, err
		}
		asset := uses.Assets[j]
		// Verified app programs and other bodies keep their declared identity
		// and prerequisites. Only framework runtime loads imply bootstrap.
		prerequisites, condition := []string{}, asset.Condition
		if _, embedded := runtimehost.LookupRuntimeAsset(strings.TrimPrefix(asset.URL, r.basePath)); !embedded && strings.HasPrefix(asset.ID, "framework/runtime/") {
			prerequisites, condition = []string{public(summary.BootstrapPath)}, "always"
		}
		if strings.HasPrefix(asset.ID, "framework/runtime/bootstrap-feature-scene3d-") {
			base := public(summary.BootstrapFeatureScene3DPath)
			if base == "" {
				base = public(summary.BootstrapPath)
			}
			prerequisites = []string{base}
			if asset.ID == "framework/runtime/bootstrap-feature-scene3d-timeline.js" || asset.ID == "framework/runtime/bootstrap-feature-scene3d-particle-burst.js" {
				prerequisites = append(prerequisites, public(r.bootstrapFeatureScene3dCommandPath))
			}
			if asset.ID == "framework/runtime/bootstrap-feature-scene3d-particle-burst.js" && summary.BootstrapPath != r.bootstrapPath {
				prerequisites = append(prerequisites, public(r.bootstrapFeatureScene3dComputePath))
			}
		}
		if asset.ID == "framework/runtime/hls.min.js" {
			condition = "hls-required"
			if path := r.FeaturePaths()["video"]; path != "" {
				if _, ok := byURL[public(path)]; ok {
					prerequisites = append(prerequisites, public(path))
				}
			}
		}
		if err := mark(fetch.URL, fetch.Phase, condition, prerequisites...); err != nil {
			return nil, err
		}
	}
	if opts.Navigation {
		asset := runtimehost.ManagedNavigationAsset
		if opts.NavigationOnDemand {
			asset = runtimehost.NavigationLoaderAsset
		}
		if err := mark(public(asset.Path), "startup", "always", public(runtimehost.HostCompatibilityAsset.Path)); err != nil {
			return nil, err
		}
	}
	for i := range uses.Assets {
		sort.Strings(uses.Assets[i].Dependencies)
	}
	if err := (&buildmanifest.Manifest{PerfAssetUses: uses}).ValidatePerfAssetUses(); err != nil {
		return nil, err
	}
	return uses, nil
}

func clonePerfAssetUses(uses *buildmanifest.PerfAssetUses) *buildmanifest.PerfAssetUses {
	if uses == nil {
		return nil
	}
	copy := &buildmanifest.PerfAssetUses{Version: uses.Version, Assets: make([]buildmanifest.PerfAssetUse, len(uses.Assets))}
	for i, asset := range uses.Assets {
		copy.Assets[i] = asset
		copy.Assets[i].Dependencies = append([]string{}, asset.Dependencies...)
	}
	return copy
}

func (r *Renderer) perfSceneBackendAllowed(backend string) bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(entry.Component, "GoSXScene3D") {
			continue
		}
		props := sceneProbe(entry)
		if props.PreloadErr != nil {
			return false
		}
		gpu, gl := props.WebGPU, props.WebGL
		if backend == "webgpu" && !gpu || backend == "webgl2" && !gl {
			return false
		}
	}
	return true
}

func (r *Renderer) perfSceneAllowsWebGLFallback() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		props := sceneProbe(entry)
		if props.PreloadErr != nil {
			return false
		}
		// Device-loss fallback follows sceneBackendCapsAllowsKind, regardless
		// of the preferences used to choose the initial rendering backend.
		caps := props.BackendCaps
		if props.Scene != nil && props.Scene.BackendCaps != nil {
			caps = props.Scene.BackendCaps
		}
		if caps == nil || caps.Capable == nil {
			return true
		}
		for _, backend := range caps.Capable {
			if strings.EqualFold(backend, "webgl") || strings.EqualFold(backend, "webgl2") {
				return true
			}
		}
	}
	return false
}
