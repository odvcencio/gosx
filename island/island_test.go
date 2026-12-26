package island

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/island/program"
)

func TestRendererBasic(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")

	if r.Manifest() == nil {
		t.Fatal("nil manifest")
	}
}

func TestRenderIsland(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")

	node := r.RenderIsland("Counter", map[string]int{"initial": 0}, gosx.Text("0"))
	html := gosx.RenderHTML(node)

	if !strings.Contains(html, "data-gosx-island") {
		t.Fatal("missing island attribute")
	}
	if !strings.Contains(html, `data-gosx-enhance="island"`) || !strings.Contains(html, `data-gosx-enhance-layer="runtime"`) {
		t.Fatalf("missing island enhancement contract in %q", html)
	}
	if !strings.Contains(html, "Counter") {
		t.Fatal("missing component name")
	}
}

func TestRenderIslandWithEvents(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")

	events := []hydrate.EventSlot{
		{SlotID: "s0", EventType: "click", HandlerName: "increment"},
	}

	node := r.RenderIslandWithEvents("Counter", map[string]int{"initial": 0}, events, gosx.Text("0"))
	html := gosx.RenderHTML(node)

	if !strings.Contains(html, "data-gosx-island") {
		t.Fatal("missing island attribute")
	}
	if !strings.Contains(html, `data-gosx-enhance="island"`) {
		t.Fatalf("missing island enhancement contract in %q", html)
	}
}

func TestManifestScript(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.RenderIsland("Counter", nil, gosx.Text("0"))

	script := r.ManifestScript()
	html := gosx.RenderHTML(script)

	if !strings.Contains(html, "gosx-manifest") {
		t.Fatal("missing manifest script tag")
	}
	if strings.Contains(html, "&#34;") {
		t.Fatalf("manifest script should contain raw JSON, got %q", html)
	}
	if !strings.Contains(html, `"component":"Counter"`) {
		t.Fatalf("expected raw manifest JSON in script tag, got %q", html)
	}
}

func TestPageHeadEmpty(t *testing.T) {
	r := NewRenderer("main")
	// No islands rendered — PageHead should return empty
	head := r.PageHead()
	html := gosx.RenderHTML(head)
	if html != "" {
		t.Fatalf("expected empty for no islands, got %q", html)
	}
}

func TestPageHeadWithBootstrapOnlyUsesLiteRuntime(t *testing.T) {
	r := NewRenderer("main")
	r.EnableBootstrap()

	head := gosx.RenderHTML(r.PageHead())
	if strings.Contains(head, "gosx-manifest") {
		t.Fatal("bootstrap-only page should not emit a manifest script")
	}
	if !strings.Contains(head, "bootstrap-lite.js") {
		t.Fatal("bootstrap-only page should load the lite bootstrap runtime")
	}
	if !strings.Contains(head, `data-gosx-bootstrap-mode="lite"`) {
		t.Fatal("bootstrap-only page should mark the lite bootstrap mode")
	}
	if !strings.Contains(head, `<script defer data-gosx-script="bootstrap"`) {
		t.Fatalf("bootstrap-only page should defer the bootstrap runtime, got %s", head)
	}
	if strings.Contains(head, "wasm_exec.js") || strings.Contains(head, "patch.js") {
		t.Fatal("bootstrap-only page should not load wasm_exec or patch runtime assets")
	}
}

func TestPageHeadCarriesManifestSRIForRuntimeScripts(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		BootstrapLite: buildmanifest.HashedAsset{
			File:      "bootstrap-lite.11111111.js",
			Hash:      "11111111",
			Integrity: "sha256-lite-integrity",
		},
		BootstrapRuntime: buildmanifest.HashedAsset{
			File:      "bootstrap-runtime.22222222.js",
			Hash:      "22222222",
			Integrity: "sha256-runtime-integrity",
		},
		BootstrapFeatureEngines: buildmanifest.HashedAsset{
			File:      "bootstrap-feature-engines.33333333.js",
			Hash:      "33333333",
			Integrity: "sha256-engines-integrity",
		},
		BootstrapFeatureScene3D: buildmanifest.HashedAsset{
			File:      "bootstrap-feature-scene3d.44444444.js",
			Hash:      "44444444",
			Integrity: "sha256-scene-integrity",
		},
		BootstrapFeatureScene3DWebGPU: buildmanifest.HashedAsset{
			File:      "bootstrap-feature-scene3d-webgpu.55555555.js",
			Hash:      "55555555",
			Integrity: "sha256-webgpu-integrity",
		},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	r.EnableBootstrap()

	liteHTML := gosx.RenderHTML(r.PageHead())
	for _, want := range []string{
		`src="/gosx/assets/runtime/bootstrap-lite.11111111.js"`,
		`integrity="sha256-lite-integrity"`,
	} {
		if !strings.Contains(liteHTML, want) {
			t.Fatalf("expected production lite runtime to include %q in %s", want, liteHTML)
		}
	}

	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface}, gosx.Text(""))
	runtimeHTML := gosx.RenderHTML(r.BootstrapScript())
	for _, want := range []string{
		`src="/gosx/assets/runtime/bootstrap-runtime.22222222.js"`,
		`integrity="sha256-runtime-integrity"`,
		`src="/gosx/assets/runtime/bootstrap-feature-scene3d.44444444.js"`,
		`integrity="sha256-scene-integrity"`,
		`data-gosx-scene3d-webgpu-integrity="sha256-webgpu-integrity"`,
	} {
		if !strings.Contains(runtimeHTML, want) {
			t.Fatalf("expected production runtime to include %q in %s", want, runtimeHTML)
		}
	}
}

func TestPageHeadWithIslands(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.RenderIsland("Counter", nil, gosx.Text("0"))

	head := r.PageHead()
	html := gosx.RenderHTML(head)

	if !strings.Contains(html, "gosx-manifest") {
		t.Fatal("missing manifest in PageHead")
	}
	if !strings.Contains(html, "bootstrap-runtime.js") {
		t.Fatal("missing selective bootstrap script in PageHead")
	}
	if !strings.Contains(html, `data-gosx-script="bootstrap"`) {
		t.Fatal("missing bootstrap script role marker")
	}
	for _, snippet := range []string{
		`<script defer data-gosx-script="wasm-exec"`,
		`<script defer data-gosx-script="patch"`,
		`<script defer data-gosx-script="bootstrap"`,
	} {
		if !strings.Contains(html, snippet) {
			t.Fatalf("expected deferred runtime script %q in PageHead %s", snippet, html)
		}
	}
}

func TestRegisterComputeIslandUsesSharedRuntimeWithoutDOMPatch(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.SetRuntime("/gosx/runtime.wasm", "", 0)
	r.SetProgramDir("/gosx/islands")

	id, err := r.RegisterComputeIsland(ComputeIslandConfig{
		Name:                 "FightController",
		Props:                map[string]string{"match": "abc"},
		Capabilities:         []engine.Capability{engine.CapKeyboard, engine.CapGamepad},
		RequiredCapabilities: []engine.Capability{engine.CapWASM},
	})
	if err != nil {
		t.Fatalf("register compute island: %v", err)
	}
	if id != "gosx-compute-0" {
		t.Fatalf("unexpected compute island id: %s", id)
	}
	if len(r.Manifest().ComputeIslands) != 1 {
		t.Fatalf("expected one compute island, got %d", len(r.Manifest().ComputeIslands))
	}
	entry := r.Manifest().ComputeIslands[0]
	if entry.ProgramRef != "/gosx/islands/FightController.json" {
		t.Fatalf("expected inferred program ref, got %s", entry.ProgramRef)
	}
	if entry.Capabilities[1] != "gamepad" {
		t.Fatalf("unexpected capabilities: %#v", entry.Capabilities)
	}

	head := gosx.RenderHTML(r.PageHead())
	if !strings.Contains(head, "gosx-manifest") {
		t.Fatalf("compute island page should emit manifest: %s", head)
	}
	if !strings.Contains(head, "wasm_exec.js") {
		t.Fatalf("compute island page should load wasm runtime: %s", head)
	}
	if strings.Contains(head, "patch.js") {
		t.Fatalf("compute-only page should not load DOM patch runtime: %s", head)
	}

	preloads := gosx.RenderHTML(r.PreloadHints())
	if !strings.Contains(preloads, "bootstrap-feature-islands.js") {
		t.Fatalf("compute island page should preload islands feature chunk: %s", preloads)
	}
	if !strings.Contains(preloads, "/gosx/islands/FightController.json") {
		t.Fatalf("compute island program should be prefetched: %s", preloads)
	}

	summary := r.Summary()
	if summary.ComputeIslands != 1 || summary.Islands != 0 {
		t.Fatalf("unexpected summary counts: %#v", summary)
	}
}

func TestPageHeadWithEnginesOnly(t *testing.T) {
	r := NewRenderer("main")
	r.SetClientAssetPaths("/gosx/wasm_exec.js", "/gosx/patch.js", "/gosx/bootstrap.js")

	node := r.RenderEngine(engine.Config{
		Name:     "Whiteboard",
		Kind:     engine.KindSurface,
		WASMPath: "/gosx/engines/Whiteboard.wasm",
	}, gosx.Text("loading"))
	html := gosx.RenderHTML(node)
	if !strings.Contains(html, `data-gosx-engine="Whiteboard"`) {
		t.Fatalf("expected engine mount shell, got %s", html)
	}
	if !strings.Contains(html, `data-gosx-enhance="engine"`) || !strings.Contains(html, `data-gosx-enhance-layer="runtime"`) {
		t.Fatalf("expected engine enhancement contract, got %s", html)
	}

	head := gosx.RenderHTML(r.PageHead())
	if !strings.Contains(head, "gosx-manifest") {
		t.Fatal("missing manifest for engine page")
	}
	if !strings.Contains(head, "bootstrap-runtime.js") {
		t.Fatal("missing selective bootstrap script for engine page")
	}
	if strings.Contains(head, "wasm_exec.js") {
		t.Fatalf("plain JavaScript engine factories must not load a Go runtime shim: %s", head)
	}
	if !strings.Contains(head, `<script defer data-gosx-script="bootstrap"`) {
		t.Fatalf("expected deferred bootstrap in engine PageHead %s", head)
	}
	if strings.Contains(head, "patch.js") {
		t.Fatal("engine-only page should not load patch.js")
	}
}

func TestGoWASMEngineSelectsDedicatedModuleAssets(t *testing.T) {
	r := NewRenderer("main")
	r.SetRuntime("/gosx/shared-runtime.wasm", "", 0)
	r.SetClientAssetPaths("/gosx/wasm_exec.js", "/gosx/patch.js", "/gosx/bootstrap.js")
	r.SetStandardGoWASMExecPath("/gosx/standard-go-wasm_exec.js")

	node := r.RenderEngine(engine.Config{
		Name:                 "GoWASMFixture",
		Kind:                 engine.KindSurface,
		Runtime:              engine.RuntimeGoWASM,
		WASMPath:             "/assets/engines/fixture.wasm",
		RequiredCapabilities: []engine.Capability{engine.CapClipboard},
	}, gosx.Text("server fallback"))
	html := gosx.RenderHTML(node)
	if !strings.Contains(html, "data-gosx-engine=\"GoWASMFixture\"") {
		t.Fatalf("expected Go-WASM mount, got %s", html)
	}

	entry := r.Manifest().Engines[0]
	if entry.Runtime != string(engine.RuntimeGoWASM) {
		t.Fatalf("unexpected runtime %q", entry.Runtime)
	}
	if entry.ProgramRef != "/assets/engines/fixture.wasm" {
		t.Fatalf("unexpected program ref %q", entry.ProgramRef)
	}
	if got := strings.Join(entry.RequiredCapabilities, " "); got != "clipboard wasm" {
		t.Fatalf("unexpected required capabilities %q", got)
	}

	head := gosx.RenderHTML(r.PageHead())
	if !strings.Contains(head, "/gosx/standard-go-wasm_exec.js") {
		t.Fatalf("Go-WASM engine must load the isolated standard-Go shim: %s", head)
	}
	if strings.Contains(head, `data-gosx-script="wasm-exec"`) {
		t.Fatalf("Go-WASM-only route must not load the TinyGo/shared shim: %s", head)
	}
	if strings.Contains(head, "/gosx/shared-runtime.wasm") {
		t.Fatalf("dedicated Go-WASM engine must not load shared runtime: %s", head)
	}
	preloads := gosx.RenderHTML(r.PreloadHints())
	if !strings.Contains(preloads, "href=\"/assets/engines/fixture.wasm\"") {
		t.Fatalf("expected dedicated module preload: %s", preloads)
	}
}

func TestMixedIslandAndGoWASMEngineOrdersDistinctRuntimeShims(t *testing.T) {
	r := NewRenderer("main")
	r.SetClientAssetPaths("/gosx/wasm_exec.js", "/gosx/patch.js", "/gosx/bootstrap.js")
	r.SetStandardGoWASMExecPath("/gosx/standard-go-wasm_exec.js")
	r.RenderIsland("Counter", nil, gosx.Text("0"))
	r.RenderEngine(engine.Config{
		Name:     "GoWASMFixture",
		Kind:     engine.KindSurface,
		Runtime:  engine.RuntimeGoWASM,
		WASMPath: "/assets/fixture.wasm",
	}, gosx.Text("fallback"))

	head := gosx.RenderHTML(r.PageHead())
	tinyGoAt := strings.Index(head, `data-gosx-script="wasm-exec"`)
	standardGoAt := strings.Index(head, `data-gosx-script="standard-go-wasm-exec"`)
	bootstrapAt := strings.Index(head, `data-gosx-script="bootstrap"`)
	if tinyGoAt < 0 || standardGoAt < 0 || bootstrapAt < 0 || !(standardGoAt < tinyGoAt && tinyGoAt < bootstrapAt) {
		t.Fatalf("runtime scripts must be standard Go, TinyGo, then bootstrap: %s", head)
	}
	if !strings.Contains(head, `data-gosx-script="standard-go-wasm-exec" data-gosx-script-load="dom"`) {
		t.Fatalf("standard-Go shim must use CSP-safe DOM loading: %s", head)
	}
	summary := r.Summary()
	if summary.WASMExecPath == "" || summary.StandardGoWASMExecPath == "" {
		t.Fatalf("mixed runtime summary omitted a loader: %#v", summary)
	}
}

func TestRenderEngineRejectsGoWASMWithoutModule(t *testing.T) {
	r := NewRenderer("main")
	node := r.RenderEngine(engine.Config{
		Name:    "MissingModule",
		Kind:    engine.KindSurface,
		Runtime: engine.RuntimeGoWASM,
	}, gosx.Text("server fallback"))
	html := gosx.RenderHTML(node)
	if !strings.Contains(html, "requires a WASMPath") {
		t.Fatalf("expected Go-WASM path validation error, got %s", html)
	}
	if len(r.Manifest().Engines) != 0 {
		t.Fatalf("invalid Go-WASM engine reached manifest: %#v", r.Manifest().Engines)
	}
}

func TestGoWASMEnginePreloadRecognizesVersionedURLAndEscapesHref(t *testing.T) {
	r := NewRenderer("main")
	r.SetClientAssetPaths("/gosx/wasm_exec.js", "/gosx/patch.js", "/gosx/bootstrap.js")
	r.RenderEngine(engine.Config{
		Name:     "VersionedGoWASM",
		Kind:     engine.KindWorker,
		Runtime:  engine.RuntimeGoWASM,
		WASMPath: `/assets/engine.wasm?v=abc&mode=fast`,
	}, gosx.Node{})

	preloads := gosx.RenderHTML(r.PreloadHints())
	if !strings.Contains(preloads, `rel="preload"`) || !strings.Contains(preloads, `type="application/wasm"`) {
		t.Fatalf("expected a WASM preload for versioned URL: %s", preloads)
	}
	if !strings.Contains(preloads, `href="/assets/engine.wasm?v=abc&amp;mode=fast"`) {
		t.Fatalf("expected escaped versioned href: %s", preloads)
	}
}

func TestRenderEngineRegistersManifestEntryAndMount(t *testing.T) {
	r := NewRenderer("main")
	props := json.RawMessage(`{"room":"abc","stroke":2}`)

	node := r.RenderEngine(engine.Config{
		Name:         "Whiteboard",
		Kind:         engine.KindSurface,
		WASMPath:     "/gosx/engines/Whiteboard.wasm",
		Capabilities: []engine.Capability{engine.CapCanvas, engine.CapAnimation},
		Props:        props,
	}, gosx.Text("loading"))

	html := gosx.RenderHTML(node)
	if !strings.Contains(html, `data-gosx-engine="Whiteboard"`) {
		t.Fatalf("expected engine mount markup, got %s", html)
	}
	if !strings.Contains(html, `data-gosx-enhance="engine"`) || !strings.Contains(html, `data-gosx-fallback="server"`) {
		t.Fatalf("expected engine enhancement contract, got %s", html)
	}
	if !strings.Contains(html, `data-gosx-engine-required-capabilities="wasm"`) {
		t.Fatalf("expected wasm requirement in engine mount markup, got %s", html)
	}
	if !strings.Contains(html, `loading`) {
		t.Fatalf("expected fallback content, got %s", html)
	}

	if len(r.Manifest().Engines) != 1 {
		t.Fatalf("expected one engine entry, got %d", len(r.Manifest().Engines))
	}

	entry := r.Manifest().Engines[0]
	if entry.Component != "Whiteboard" {
		t.Fatalf("unexpected component: %s", entry.Component)
	}
	if entry.MountID == "" {
		t.Fatal("expected mount id")
	}
	if string(entry.Props) != `{"room":"abc","stroke":2}` {
		t.Fatalf("unexpected props: %s", entry.Props)
	}
	if len(entry.RequiredCapabilities) != 1 || entry.RequiredCapabilities[0] != "wasm" {
		t.Fatalf("unexpected required capabilities: %#v", entry.RequiredCapabilities)
	}
}

func TestRenderVideoEngineRegistersBuiltinManifestContract(t *testing.T) {
	r := NewRenderer("main")

	node := r.RenderEngine(engine.Config{
		Name:         "GoSXVideo",
		Kind:         engine.KindVideo,
		Capabilities: []engine.Capability{engine.CapVideo, engine.CapFetch, engine.CapAudio},
		Props:        json.RawMessage(`{"src":"/media/promo.mp4"}`),
	}, gosx.Text("loading video"))

	html := gosx.RenderHTML(node)
	for _, snippet := range []string{
		`data-gosx-engine="GoSXVideo"`,
		`data-gosx-engine-kind="video"`,
		`data-gosx-enhance="video"`,
		`data-gosx-engine-capabilities="video fetch audio"`,
		`loading video`,
	} {
		if !strings.Contains(html, snippet) {
			t.Fatalf("expected %q in video engine mount %s", snippet, html)
		}
	}

	if len(r.Manifest().Engines) != 1 {
		t.Fatalf("expected one engine entry, got %d", len(r.Manifest().Engines))
	}
	entry := r.Manifest().Engines[0]
	if entry.Kind != string(engine.KindVideo) {
		t.Fatalf("expected video kind, got %q", entry.Kind)
	}
	if entry.ProgramRef != "" {
		t.Fatalf("built-in video engine should not require a program ref, got %q", entry.ProgramRef)
	}
	if entry.MountID == "" {
		t.Fatal("expected generated mount id for video engine")
	}
	if string(entry.Props) != `{"src":"/media/promo.mp4"}` {
		t.Fatalf("unexpected props: %s", entry.Props)
	}
}

func TestRenderEngineRejectsUnsupportedKind(t *testing.T) {
	r := NewRenderer("main")

	node := r.RenderEngine(engine.Config{
		Name: "Mystery",
		Kind: engine.Kind("teleport"),
	}, gosx.Text("loading"))

	html := gosx.RenderHTML(node)
	if !strings.Contains(html, `engine error: unsupported engine kind`) {
		t.Fatalf("expected unsupported kind error, got %s", html)
	}
	if len(r.Manifest().Engines) != 0 {
		t.Fatalf("expected no manifest entry for invalid engine, got %d", len(r.Manifest().Engines))
	}
}

func TestRenderEnginePropagatesPixelSurfaceContract(t *testing.T) {
	r := NewRenderer("main")
	cfg := engine.PixelSurface("RetroBoard", 160, 144,
		engine.WithScaling(engine.ScaleFill),
		engine.WithClearColor(1, 2, 3, 255),
		engine.WithVSync(false),
	)
	cfg.WASMPath = "/gosx/engines/RetroBoard.wasm"

	node := r.RenderEngine(cfg, gosx.Text("loading"))
	html := gosx.RenderHTML(node)
	if !strings.Contains(html, `data-gosx-pixel-width="160"`) {
		t.Fatalf("expected pixel width contract, got %s", html)
	}
	if !strings.Contains(html, `data-gosx-pixel-height="144"`) {
		t.Fatalf("expected pixel height contract, got %s", html)
	}
	if !strings.Contains(html, `data-gosx-pixel-scaling="fill"`) {
		t.Fatalf("expected pixel scaling contract, got %s", html)
	}
	if !strings.Contains(html, `data-gosx-engine-required-capabilities="pixel-surface canvas wasm"`) {
		t.Fatalf("expected pixel surface required capabilities, got %s", html)
	}

	if len(r.Manifest().Engines) != 1 {
		t.Fatalf("expected one engine entry, got %d", len(r.Manifest().Engines))
	}
	entry := r.Manifest().Engines[0]
	if entry.PixelSurface == nil {
		t.Fatal("expected pixel surface manifest entry")
	}
	if entry.PixelSurface.Width != 160 || entry.PixelSurface.Height != 144 {
		t.Fatalf("unexpected pixel surface size: %#v", entry.PixelSurface)
	}
	if entry.PixelSurface.Scaling != engine.ScaleFill {
		t.Fatalf("unexpected scaling: %q", entry.PixelSurface.Scaling)
	}
	if entry.PixelSurface.VSyncEnabled() {
		t.Fatal("expected pixel surface vsync disabled")
	}
	if got := entry.RequiredCapabilities; len(got) != 3 || got[0] != "pixel-surface" || got[1] != "canvas" || got[2] != "wasm" {
		t.Fatalf("unexpected required capabilities: %#v", got)
	}
}

func TestRenderWorkerEngineRegistersWithoutDOMShell(t *testing.T) {
	r := NewRenderer("main")

	node := r.RenderEngine(engine.Config{
		Name:     "SearchIndexer",
		Kind:     engine.KindWorker,
		WASMPath: "/gosx/engines/SearchIndexer.wasm",
	}, gosx.Node{})

	if html := gosx.RenderHTML(node); html != "" {
		t.Fatalf("worker engine should not emit DOM shell, got %q", html)
	}
	if len(r.Manifest().Engines) != 1 {
		t.Fatalf("expected one worker engine entry, got %d", len(r.Manifest().Engines))
	}
	if r.Manifest().Engines[0].MountID != "" {
		t.Fatalf("worker engine should not have mount id, got %q", r.Manifest().Engines[0].MountID)
	}
}

func TestBindHubAddsManifestEntryAndBootstrapsPage(t *testing.T) {
	r := NewRenderer("main")
	r.BindHub("presence", "/gosx/hub/presence", []hydrate.HubBinding{
		{Event: "snapshot", Signal: "$presence"},
	})

	if len(r.Manifest().Hubs) != 1 {
		t.Fatalf("expected one hub entry, got %d", len(r.Manifest().Hubs))
	}
	if r.Manifest().Hubs[0].Path != "/gosx/hub/presence" {
		t.Fatalf("unexpected hub path %q", r.Manifest().Hubs[0].Path)
	}

	head := gosx.RenderHTML(r.PageHead())
	if !strings.Contains(head, "gosx-manifest") {
		t.Fatal("missing manifest for hub page")
	}
	if !strings.Contains(head, "bootstrap-runtime.js") {
		t.Fatal("missing selective bootstrap for hub page")
	}
}

func TestBindHubInputAddsManifestInput(t *testing.T) {
	r := NewRenderer("main")
	r.BindHubInput("fight", "/ws/fight/abc", []hydrate.HubBinding{
		{Event: "tick", Signal: "$fight"},
	}, hydrate.HubInputConfig{
		Mode:        "fighting",
		Event:       "input",
		Player:      1,
		SendEveryMS: 16,
	})

	if len(r.Manifest().Hubs) != 1 {
		t.Fatalf("expected one hub entry, got %d", len(r.Manifest().Hubs))
	}
	if r.Manifest().Hubs[0].Input == nil {
		t.Fatal("missing hub input config")
	}
	if r.Manifest().Hubs[0].Input.Mode != "fighting" {
		t.Fatalf("unexpected hub input config %#v", r.Manifest().Hubs[0].Input)
	}
}

func TestBindHubWithRoundTripAddsManifestConfig(t *testing.T) {
	r := NewRenderer("main")
	r.BindHubWithRoundTrip("tabletop", "/ws/tabletop", []hydrate.HubBinding{
		{Event: "scene:update", SceneMountID: "scene", SceneCommands: true},
	}, hydrate.HubRoundTripConfig{Signal: "$rtt", PingEvent: "ping", PongEvent: "pong", IntervalMS: 1000})
	if len(r.Manifest().Hubs) != 1 || r.Manifest().Hubs[0].RoundTrip == nil {
		t.Fatalf("expected one hub round trip entry, got %#v", r.Manifest().Hubs)
	}
	if r.Manifest().Hubs[0].RoundTrip.Signal != "$rtt" {
		t.Fatalf("unexpected round trip config %#v", r.Manifest().Hubs[0].RoundTrip)
	}
}

func TestRendererSelectsSmallestPublishedRuntimeVariant(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		WASM:        buildmanifest.HashedAsset{File: "gosx-runtime.full.wasm", Hash: "full", Size: 40},
		WASMIslands: buildmanifest.HashedAsset{File: "gosx-runtime-islands.wasm", Hash: "islands", Size: 5},
		WASMVariants: map[string]buildmanifest.RuntimeVariantAsset{
			"core":   {HashedAsset: buildmanifest.HashedAsset{File: "gosx-runtime-core.wasm", Hash: "core", Size: 10}, Variant: "core", FeatureMask: 17},
			"engine": {HashedAsset: buildmanifest.HashedAsset{File: "gosx-runtime-engine.wasm", Hash: "engine", Size: 25}, Variant: "engine", FeatureMask: 27},
			"collab": {HashedAsset: buildmanifest.HashedAsset{File: "gosx-runtime-collab.wasm", Hash: "collab", Size: 28}, Variant: "collab", FeatureMask: 21},
			"full":   {HashedAsset: buildmanifest.HashedAsset{File: "gosx-runtime-full.wasm", Hash: "full", Size: 40}, Variant: "full", FeatureMask: 31},
		},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	r.RenderIsland("Counter", nil, gosx.Text("counter"))
	if got := r.Summary().RuntimePath; got != "/gosx/assets/runtime/gosx-runtime-core.wasm" {
		t.Fatalf("island runtime = %q, want core", got)
	}
	if got := r.selectedRuntimeRef().ManifestHash; got == "" {
		t.Fatal("selected runtime omitted manifest identity")
	}

	engineNode := r.RenderEngine(engine.Config{Name: "Board", Kind: engine.KindSurface, Runtime: engine.RuntimeShared}, gosx.Node{})
	_ = engineNode
	if got := r.Summary().RuntimePath; got != "/gosx/assets/runtime/gosx-runtime-engine.wasm" {
		t.Fatalf("island plus engine runtime = %q, want engine", got)
	}
}

func TestSetClientIdentityAddsManifestConfig(t *testing.T) {
	r := NewRenderer("main")
	r.SetClientIdentity(hydrate.ClientIdentityConfig{
		CookieName: "test_client",
		HeaderName: "X-Test-Client",
		Prefix:     "tc-",
	})

	if r.Manifest().ClientIdentity == nil {
		t.Fatal("missing client identity config")
	}
	if r.Manifest().ClientIdentity.HeaderName != "X-Test-Client" {
		t.Fatalf("unexpected identity config %#v", r.Manifest().ClientIdentity)
	}
}

func TestChecksum(t *testing.T) {
	sum1 := Checksum([]byte("hello"))
	sum2 := Checksum([]byte("hello"))
	sum3 := Checksum([]byte("world"))

	if sum1 != sum2 {
		t.Fatal("same input should produce same checksum")
	}
	if sum1 == sum3 {
		t.Fatal("different input should produce different checksum")
	}
}

func TestSerializeProps(t *testing.T) {
	data, err := SerializeProps(map[string]int{"count": 5})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "count") {
		t.Fatalf("expected 'count' in serialized props, got %q", string(data))
	}
}

func TestSerializePropsInvalid(t *testing.T) {
	_, err := SerializeProps(make(chan int))
	if err == nil {
		t.Fatal("expected error for non-serializable props")
	}
}

func TestManifestJSON(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.RenderIsland("Counter", map[string]int{"initial": 0}, gosx.Text("0"))

	jsonStr, err := r.ManifestJSON()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(jsonStr, "Counter") {
		t.Fatalf("expected 'Counter' in manifest JSON, got %q", jsonStr)
	}
}

func TestSetProgramAssetOverridesInferredProgramRef(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.SetProgramFormat("bin")
	r.SetProgramDir("/gosx/islands")
	r.SetProgramAsset("Counter", "/gosx/islands/Counter.abcd1234.gxi", "bin", "abcd1234")

	r.RenderIsland("Counter", nil, gosx.Text("0"))

	entry := r.Manifest().Islands[0]
	if entry.ProgramRef != "/gosx/islands/Counter.abcd1234.gxi" {
		t.Fatalf("expected hashed program ref, got %s", entry.ProgramRef)
	}
	if entry.ProgramFormat != "bin" {
		t.Fatalf("expected bin format, got %s", entry.ProgramFormat)
	}
	if entry.ProgramHash != "abcd1234" {
		t.Fatalf("expected program hash, got %s", entry.ProgramHash)
	}
}

func TestApplyBuildManifestUsesHashedRuntimeAndIslandAssets(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{
		Runtime: buildmanifest.RuntimeAssets{
			WASM:               buildmanifest.HashedAsset{File: "gosx-runtime.11111111.wasm", Hash: "11111111", Size: 10},
			WASMExec:           buildmanifest.HashedAsset{File: "wasm_exec.22222222.js", Hash: "22222222", Size: 20},
			StandardGoWASMExec: buildmanifest.HashedAsset{File: "standard-go-wasm_exec.2a2a2a2a.js", Hash: "2a2a2a2a", Size: 21},
			Bootstrap:          buildmanifest.HashedAsset{File: "bootstrap.33333333.js", Hash: "33333333", Size: 30},
			BootstrapRuntime:   buildmanifest.HashedAsset{File: "bootstrap-runtime.44444444.js", Hash: "44444444", Size: 31},
			Patch:              buildmanifest.HashedAsset{File: "patch.55555555.js", Hash: "55555555", Size: 40},
		},
		Islands: []buildmanifest.IslandAsset{
			{
				Name:        "Counter",
				Format:      "bin",
				HashedAsset: buildmanifest.HashedAsset{File: "Counter.55555555.gxi", Hash: "55555555", Size: 50},
			},
		},
	}

	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatalf("apply build manifest: %v", err)
	}

	r.RenderIsland("Counter", nil, gosx.Text("0"))

	headHTML := gosx.RenderHTML(r.BootstrapScript())
	if !strings.Contains(headHTML, `/gosx/assets/runtime/wasm_exec.22222222.js`) {
		t.Fatalf("missing hashed wasm_exec path: %s", headHTML)
	}
	if !strings.Contains(headHTML, `/gosx/assets/runtime/bootstrap-runtime.44444444.js`) {
		t.Fatalf("missing hashed selective bootstrap path: %s", headHTML)
	}

	entry := r.Manifest().Islands[0]
	if entry.ProgramRef != "/gosx/assets/islands/Counter.55555555.gxi" {
		t.Fatalf("expected hashed island program ref, got %s", entry.ProgramRef)
	}
	if entry.ProgramFormat != "bin" {
		t.Fatalf("expected bin format, got %s", entry.ProgramFormat)
	}
	if r.Manifest().Runtime.Path != "/gosx/assets/runtime/gosx-runtime.11111111.wasm" {
		t.Fatalf("unexpected runtime path: %s", r.Manifest().Runtime.Path)
	}
}

func TestApplyBuildManifestRejectsAmbiguousIslandAssetsBeforeMutation(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Islands: []buildmanifest.IslandAsset{
		{
			Name:        "Counter",
			Format:      "bin",
			HashedAsset: buildmanifest.HashedAsset{File: "Counter.aaaaaaaa.gxi", Hash: "aaaaaaaa", Size: 1},
		},
		{
			Name:        "Counter",
			Format:      "bin",
			HashedAsset: buildmanifest.HashedAsset{File: "Counter.bbbbbbbb.gxi", Hash: "bbbbbbbb", Size: 1},
		},
	}}

	err := r.ApplyBuildManifest(manifest, "/gosx/assets")
	if err == nil || !strings.Contains(err.Error(), "duplicate island asset name \"Counter\"") {
		t.Fatalf("ApplyBuildManifest error = %v, want ambiguous island rejection", err)
	}
	if asset, ok := r.programAssets["Counter"]; ok {
		t.Fatalf("ApplyBuildManifest partially installed an ambiguous asset: %+v", asset)
	}
}

func TestScene3DBackendsLoadOnlyThroughSceneSelection(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:                             buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapRuntime:                      buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
		BootstrapFeatureEngines:               buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: "engines"},
		BootstrapFeatureScene3D:               buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
		BootstrapFeatureScene3DCommand:        buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-command.js", Hash: "command"},
		BootstrapFeatureScene3DInstanceStream: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-instance-stream.js", Hash: "instream"},
		BootstrapFeatureScene3DWebGPU:         buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-webgpu.js", Hash: "webgpu"},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface}, gosx.Text(""))
	html := gosx.RenderHTML(r.BootstrapScript())
	if strings.Contains(html, `data-gosx-script="feature-scene3d-webgpu-loader"`) {
		t.Fatal("independent WebGPU loader bypasses Scene3D backend selection")
	}
	if !strings.Contains(html, `data-gosx-scene3d-webgpu-url="/gosx/assets/runtime/bootstrap-feature-scene3d-webgpu.js"`) {
		t.Fatalf("Scene3D script lacks WebGPU chunk URL: %s", html)
	}
	if !strings.Contains(html, `data-gosx-scene3d-command-url="/gosx/assets/runtime/bootstrap-feature-scene3d-command.js"`) {
		t.Fatalf("Scene3D script lacks command chunk URL: %s", html)
	}
	if !strings.Contains(html, `data-gosx-scene3d-instance-stream-url="/gosx/assets/runtime/bootstrap-feature-scene3d-instance-stream.js"`) {
		t.Fatalf("Scene3D script lacks instance-stream chunk URL: %s", html)
	}
}

// TestScene3DInstanceStreamURLIsUnconditionalLikeCommand proves the
// instance-stream sub-feature URL is emitted the same way the command URL
// is (unconditionally, whenever the manifest carries the asset) rather than
// gated behind a scene-content heuristic like compute/decompress: there is
// no scene-content signal that predicts a future handle.applyInstanceStream
// call, so a page with nothing but a single static engine and no compute
// particles, no compressed arrays, and no instanced meshes must still carry
// the URL -- otherwise instance-stream-bridge.ts has nothing to lazy-load
// from and a caller's first frame fails with no possible recovery.
func TestScene3DInstanceStreamURLIsUnconditionalLikeCommand(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:                             buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapRuntime:                      buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
		BootstrapFeatureEngines:               buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: "engines"},
		BootstrapFeatureScene3D:               buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
		BootstrapFeatureScene3DCommand:        buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-command.js", Hash: "command"},
		BootstrapFeatureScene3DInstanceStream: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-instance-stream.js", Hash: "instream"},
		BootstrapFeatureScene3DCompute:        buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-compute.js", Hash: "compute"},
		BootstrapFeatureScene3DDecompress:     buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-decompress.js", Hash: "decompress"},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	// A plain engine with no compute particles, no compressed arrays, no
	// generator descriptors and no instanced meshes: scene3DChunkNeeds()
	// (which gates compute/decompress) must report both false for this
	// scene, unlike the instance-stream URL.
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface}, gosx.Text(""))
	html := gosx.RenderHTML(r.BootstrapScript())
	if !strings.Contains(html, `data-gosx-scene3d-instance-stream-url=`) {
		t.Fatalf("plain scene, no compute/decompress content: instance-stream URL must still be present: %s", html)
	}
	if strings.Contains(html, `data-gosx-scene3d-compute-url=`) {
		t.Fatalf("plain scene: compute URL should be gated off (test setup assumption broken): %s", html)
	}
	if strings.Contains(html, `data-gosx-scene3d-decompress-url=`) {
		t.Fatalf("plain scene: decompress URL should be gated off (test setup assumption broken): %s", html)
	}
}

// TestSetBootstrapFeatureScene3DInstanceStreamPathAddsVersionQueryLikeCommand
// covers the compat URL override surface every SetBootstrapFeatureScene3DXPath
// method exposes: a caller that re-points a chunk at its BARE canonical path
// (rather than the asset-hashed filename ApplyBuildManifest's own
// AssetURL-based URLs already carry) gets a "?v=<hash>" query appended, but
// only when that bare canonical path is listed in versionCompatRuntimePath's
// switch. Before this fix, the instance-stream chunk's canonical path was
// absent from that switch, so this override path would have silently
// dropped the hash and returned an unversioned URL — server-side
// indistinguishable from a hand-written plain script tag, and cached
// forever the moment a production deploy changed its bytes.
func TestSetBootstrapFeatureScene3DInstanceStreamPathAddsVersionQueryLikeCommand(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:                             buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapFeatureScene3D:               buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
		BootstrapFeatureScene3DCommand:        buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-command.abc123.js", Hash: "commandhash"},
		BootstrapFeatureScene3DInstanceStream: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-instance-stream.def456.js", Hash: "instreamhash"},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	// Re-point both paths at their bare canonical (compat) form explicitly:
	// the same override a caller that wants the compat "?v=" URL scheme
	// instead of ApplyBuildManifest's asset-hashed-filename scheme already
	// has for the command chunk. compatRuntimeHash resolves the hash by
	// matching against the manifest ApplyBuildManifest already installed
	// above, regardless of the renderer's current path value.
	r.SetBootstrapFeatureScene3DCommandPath("/gosx/bootstrap-feature-scene3d-command.js")
	r.SetBootstrapFeatureScene3DInstanceStreamPath("/gosx/bootstrap-feature-scene3d-instance-stream.js")

	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface}, gosx.Text(""))
	html := gosx.RenderHTML(r.BootstrapScript())

	if !strings.Contains(html, `data-gosx-scene3d-command-url="/gosx/bootstrap-feature-scene3d-command.js?v=commandhash"`) {
		t.Fatalf("command URL should carry ?v=<hash> after an explicit compat-path override (test setup assumption broken): %s", html)
	}
	if !strings.Contains(html, `data-gosx-scene3d-instance-stream-url="/gosx/bootstrap-feature-scene3d-instance-stream.js?v=instreamhash"`) {
		t.Fatalf("instance-stream URL must carry ?v=<hash> too, matching the command URL's shape: %s", html)
	}
}

func TestScene3DWebGPULazyLoaderReceivesNonceAndIntegrity(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:                      buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapRuntime:               buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
		BootstrapFeatureEngines:        buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: "engines"},
		BootstrapFeatureScene3D:        buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
		BootstrapFeatureScene3DCommand: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-command.js", Hash: "command"},
		BootstrapFeatureScene3DWebGPU:  buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-webgpu.js", Hash: strings.Repeat("00", 32)},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface}, gosx.Text(""))

	html := gosx.RenderHTML(r.BootstrapScriptWithNonce("scene-nonce"))
	for _, snippet := range []string{
		`data-gosx-script="feature-scene3d"`,
		`nonce="scene-nonce"`,
		`data-gosx-scene3d-webgpu-integrity="sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="`,
	} {
		if !strings.Contains(html, snippet) {
			t.Fatalf("expected Scene3D WebGPU loader to include %q in %s", snippet, html)
		}
	}
}

// TestPreloadHintsSkipScene3DAlreadyEmittedAsScriptTag: PreloadHints() must
// not <link rel="preload" as="script"> a bundle BootstrapScript() ALSO emits
// as a same-document <script defer src="..."> tag — the browser's preload
// scanner already discovers deferred scripts at full priority during HTML
// parsing, so the extra preload adds nothing and, on a heavy page that
// delays script execution, trips Firefox's "preloaded but not used within a
// few seconds" warning. scene3d is the one selective feature bundle that IS
// always also emitted as a <script defer> tag (see BootstrapScript); engines/
// hubs/islands are fetched by client-side JS after bootstrap.js runs, so
// their preloads remain genuinely useful and must NOT be dropped.
func TestPreloadHintsSkipScene3DAlreadyEmittedAsScriptTag(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:               buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapRuntime:        buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
		BootstrapFeatureEngines: buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: "engines"},
		BootstrapFeatureHubs:    buildmanifest.HashedAsset{File: "bootstrap-feature-hubs.js", Hash: "hubs"},
		BootstrapFeatureScene3D: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface}, gosx.Text(""))

	preloads := gosx.RenderHTML(r.PreloadHints())
	if strings.Contains(preloads, `href="`+r.selectedBootstrapFeaturePath("scene3d")+`"`) {
		t.Fatalf("scene3d bundle must not be preloaded — it is already a same-document <script defer> tag: %s", preloads)
	}
	if !strings.Contains(preloads, "bootstrap-feature-engines") {
		t.Fatalf("engines bundle preload must be preserved (client-side fetched, never a same-document script tag): %s", preloads)
	}

	path := r.selectedBootstrapFeaturePath("engines")
	expected := `<link rel="preload" href="` + path + `" as="script" crossorigin="anonymous" referrerpolicy="no-referrer">`
	if !strings.Contains(preloads, expected) {
		t.Fatalf("regression: preload for engines path %q missing exact link tag (needs crossorigin and referrerpolicy in order)\nwant: %s\ngot:  %s", path, expected, preloads)
	}

	scripts := gosx.RenderHTML(r.BootstrapScript())
	if !strings.Contains(scripts, `data-gosx-script="feature-scene3d"`) || !strings.Contains(scripts, "bootstrap-feature-scene3d") {
		t.Fatalf("scene3d bundle must still be emitted as a deferred <script> tag: %s", scripts)
	}
}

func TestRendererUsesIslandOnlyRuntimeForIslandPages(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{
		Runtime: buildmanifest.RuntimeAssets{
			WASM:        buildmanifest.HashedAsset{File: "gosx-runtime.full.wasm", Hash: "full", Size: 100},
			WASMIslands: buildmanifest.HashedAsset{File: "gosx-runtime-islands.slim.wasm", Hash: "slim", Size: 50},
			WASMExec:    buildmanifest.HashedAsset{File: "wasm_exec.js", Hash: "exec", Size: 20},
			Bootstrap:   buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot", Size: 30},
			Patch:       buildmanifest.HashedAsset{File: "patch.js", Hash: "patch", Size: 40},
		},
	}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatalf("apply build manifest: %v", err)
	}

	r.RenderIsland("Counter", nil, gosx.Text("0"))

	manifestJSON, err := r.ManifestJSON()
	if err != nil {
		t.Fatalf("manifest json: %v", err)
	}
	if !strings.Contains(manifestJSON, `/gosx/assets/runtime/gosx-runtime-islands.slim.wasm`) {
		t.Fatalf("expected island-only runtime in manifest: %s", manifestJSON)
	}
	if strings.Contains(manifestJSON, `/gosx/assets/runtime/gosx-runtime.full.wasm`) {
		t.Fatalf("did not expect full runtime in island-only manifest: %s", manifestJSON)
	}
}

func TestRendererUsesIslandOnlyRuntimeForComputeIslandPages(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{
		Runtime: buildmanifest.RuntimeAssets{
			WASM:        buildmanifest.HashedAsset{File: "gosx-runtime.full.wasm", Hash: "full", Size: 100},
			WASMIslands: buildmanifest.HashedAsset{File: "gosx-runtime-islands.slim.wasm", Hash: "slim", Size: 50},
			WASMExec:    buildmanifest.HashedAsset{File: "wasm_exec.js", Hash: "exec", Size: 20},
			Bootstrap:   buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot", Size: 30},
			Patch:       buildmanifest.HashedAsset{File: "patch.js", Hash: "patch", Size: 40},
		},
	}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatalf("apply build manifest: %v", err)
	}
	if _, err := r.RegisterComputeIsland(ComputeIslandConfig{
		Name:                 "AIMatchmaker",
		Capabilities:         []engine.Capability{engine.CapCompute, engine.CapKeyboard},
		RequiredCapabilities: []engine.Capability{engine.CapWASM},
	}); err != nil {
		t.Fatalf("register compute island: %v", err)
	}

	manifestJSON, err := r.ManifestJSON()
	if err != nil {
		t.Fatalf("manifest json: %v", err)
	}
	if !strings.Contains(manifestJSON, `/gosx/assets/runtime/gosx-runtime-islands.slim.wasm`) {
		t.Fatalf("expected island-only runtime in compute manifest: %s", manifestJSON)
	}
	if strings.Contains(manifestJSON, `/gosx/assets/runtime/gosx-runtime.full.wasm`) {
		t.Fatalf("did not expect full runtime in compute-only manifest: %s", manifestJSON)
	}

	headHTML := gosx.RenderHTML(r.PageHead())
	if strings.Contains(headHTML, `/gosx/assets/runtime/patch.patch.js`) {
		t.Fatalf("compute-only page should not load DOM patch runtime: %s", headHTML)
	}
	summary := r.Summary()
	if summary.RuntimePath != "/gosx/assets/runtime/gosx-runtime-islands.slim.wasm" {
		t.Fatalf("expected slim compute runtime path, got %#v", summary)
	}
	if summary.PatchPath != "" {
		t.Fatalf("compute-only summary should not require patch runtime, got %#v", summary)
	}
}

func TestRendererKeepsFullRuntimeForSharedEnginePages(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{
		Runtime: buildmanifest.RuntimeAssets{
			WASM:        buildmanifest.HashedAsset{File: "gosx-runtime.full.wasm", Hash: "full", Size: 100},
			WASMIslands: buildmanifest.HashedAsset{File: "gosx-runtime-islands.slim.wasm", Hash: "slim", Size: 50},
			WASMExec:    buildmanifest.HashedAsset{File: "wasm_exec.js", Hash: "exec", Size: 20},
			Bootstrap:   buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot", Size: 30},
			Patch:       buildmanifest.HashedAsset{File: "patch.js", Hash: "patch", Size: 40},
		},
	}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatalf("apply build manifest: %v", err)
	}

	r.RenderIsland("Counter", nil, gosx.Text("0"))
	r.RenderEngine(engine.Config{
		Name:    "SharedScene",
		Kind:    engine.KindWorker,
		Runtime: engine.RuntimeShared,
	}, gosx.Text(""))

	manifestJSON, err := r.ManifestJSON()
	if err != nil {
		t.Fatalf("manifest json: %v", err)
	}
	if !strings.Contains(manifestJSON, `/gosx/assets/runtime/gosx-runtime.full.wasm`) {
		t.Fatalf("expected full runtime in shared-engine manifest: %s", manifestJSON)
	}
	if strings.Contains(manifestJSON, `/gosx/assets/runtime/gosx-runtime-islands.slim.wasm`) {
		t.Fatalf("did not expect island-only runtime for shared-engine manifest: %s", manifestJSON)
	}
}

func TestRendererVersionsCompatRuntimeURLsFromBuildManifest(t *testing.T) {
	root := t.TempDir()
	t.Setenv("GOSX_APP_ROOT", root)

	data := []byte(`{
  "runtime": {
    "wasm": {"file": "gosx-runtime.aaaabbbb.wasm", "hash": "aaaabbbb", "size": 10},
    "wasmExec": {"file": "wasm_exec.bbbbcccc.js", "hash": "bbbbcccc", "size": 20},
    "bootstrap": {"file": "bootstrap.ccccdddd.js", "hash": "ccccdddd", "size": 30},
    "bootstrapRuntime": {"file": "bootstrap-runtime.ddddeeee.js", "hash": "ddddeeee", "size": 32},
    "patch": {"file": "patch.eeeeffff.js", "hash": "eeeeffff", "size": 40}
  },
  "islands": [],
  "css": []
}`)
	if err := os.WriteFile(filepath.Join(root, "build.json"), data, 0644); err != nil {
		t.Fatalf("write manifest: %v", err)
	}

	r := NewRenderer("main")
	r.SetRuntime("/gosx/runtime.wasm", "", 0)
	r.RenderIsland("Counter", nil, gosx.Text("0"))

	headHTML := gosx.RenderHTML(r.PageHead())
	for _, snippet := range []string{
		`/gosx/runtime.wasm?v=aaaabbbb`,
		`/gosx/assets/runtime/wasm_exec.bbbbcccc.js`,
		runtimehost.ManagedPatchAsset.Path,
		`/gosx/assets/runtime/bootstrap-runtime.ddddeeee.js`,
	} {
		if !strings.Contains(headHTML, snippet) {
			t.Fatalf("expected %q in versioned compat head %s", snippet, headHTML)
		}
	}
	if got := r.Manifest().Runtime.Path; got != "/gosx/runtime.wasm?v=aaaabbbb" {
		t.Fatalf("unexpected versioned runtime path %q", got)
	}
}

func TestRendererSummaryIncludesVideoHLSPathForVideoPages(t *testing.T) {
	root := t.TempDir()
	t.Setenv("GOSX_APP_ROOT", root)

	r := NewRenderer("main")
	r.RenderEngine(engine.Config{
		Name: "PromoVideo",
		Kind: engine.KindVideo,
		Props: json.RawMessage(`{
			"src": "/media/promo.m3u8"
		}`),
	}, gosx.Text("loading"))

	headHTML := gosx.RenderHTML(r.PageHead())
	if !strings.Contains(headHTML, "/gosx/bootstrap-runtime.js") {
		t.Fatalf("expected selective bootstrap for video page, got %s", headHTML)
	}
	if strings.Contains(headHTML, "/gosx/wasm_exec.js") {
		t.Fatalf("did not expect wasm exec for video page, got %s", headHTML)
	}

	summary := r.Summary()
	if summary.HLSPath != "/gosx/hls.min.js" {
		t.Fatalf("expected default hls compat path, got %q", summary.HLSPath)
	}
}

func TestNewRendererAutoLoadsBuildManifestIslandPrograms(t *testing.T) {
	root := t.TempDir()
	t.Setenv("GOSX_APP_ROOT", root)

	data := []byte(`{
  "runtime": {
    "wasm": {"file": "gosx-runtime.aaaabbbb.wasm", "hash": "aaaabbbb", "size": 10},
    "wasmExec": {"file": "wasm_exec.bbbbcccc.js", "hash": "bbbbcccc", "size": 20},
    "bootstrap": {"file": "bootstrap.ccccdddd.js", "hash": "ccccdddd", "size": 30},
    "patch": {"file": "patch.ddddeeee.js", "hash": "ddddeeee", "size": 40}
  },
  "islands": [
    {
      "name": "Counter",
      "format": "bin",
      "file": "Counter.eeeeffff.gxi",
      "hash": "eeeeffff",
      "size": 50
    }
  ],
  "css": []
}`)
	if err := os.WriteFile(filepath.Join(root, "build.json"), data, 0644); err != nil {
		t.Fatalf("write manifest: %v", err)
	}

	r := NewRenderer("main")
	r.RenderIsland("Counter", nil, gosx.Text("0"))

	entry := r.Manifest().Islands[0]
	if entry.ProgramRef != "/gosx/assets/islands/Counter.eeeeffff.gxi" {
		t.Fatalf("expected hashed program ref from default build manifest, got %s", entry.ProgramRef)
	}
	if entry.ProgramFormat != "bin" {
		t.Fatalf("expected bin program format, got %s", entry.ProgramFormat)
	}
	if r.Manifest().Runtime.Path != "/gosx/assets/runtime/gosx-runtime.aaaabbbb.wasm" {
		t.Fatalf("expected hashed runtime path from default build manifest, got %s", r.Manifest().Runtime.Path)
	}
}

func TestNewRendererAutoLoadsBuildManifestFromDistRoot(t *testing.T) {
	root := t.TempDir()
	t.Setenv("GOSX_APP_ROOT", root)

	if err := os.MkdirAll(filepath.Join(root, "dist"), 0755); err != nil {
		t.Fatalf("mkdir dist: %v", err)
	}

	data := []byte(`{
  "runtime": {
    "wasm": {"file": "gosx-runtime.11112222.wasm", "hash": "11112222", "size": 10},
    "wasmExec": {"file": "wasm_exec.22223333.js", "hash": "22223333", "size": 20},
    "bootstrap": {"file": "bootstrap.33334444.js", "hash": "33334444", "size": 30},
    "patch": {"file": "patch.44445555.js", "hash": "44445555", "size": 40}
  },
  "islands": [],
  "css": []
}`)
	if err := os.WriteFile(filepath.Join(root, "dist", "build.json"), data, 0644); err != nil {
		t.Fatalf("write dist manifest: %v", err)
	}

	r := NewRenderer("main")
	r.RenderIsland("Counter", nil, gosx.Text("0"))

	headHTML := gosx.RenderHTML(r.PageHead())
	for _, snippet := range []string{
		`/gosx/assets/runtime/gosx-runtime.11112222.wasm`,
		`/gosx/assets/runtime/wasm_exec.22223333.js`,
	} {
		if !strings.Contains(headHTML, snippet) {
			t.Fatalf("expected %q in head %s", snippet, headHTML)
		}
	}
}

func TestLoadBuildManifestFromDisk(t *testing.T) {
	dir := t.TempDir()
	manifestPath := filepath.Join(dir, "build.json")
	data := []byte(`{
  "runtime": {
    "wasm": {"file": "gosx-runtime.aaaabbbb.wasm", "hash": "aaaabbbb", "size": 10},
    "wasmExec": {"file": "wasm_exec.bbbbcccc.js", "hash": "bbbbcccc", "size": 20},
    "bootstrap": {"file": "bootstrap.ccccdddd.js", "hash": "ccccdddd", "size": 30},
    "patch": {"file": "patch.ddddeeee.js", "hash": "ddddeeee", "size": 40}
  },
  "islands": [
    {"name": "Counter", "format": "json", "file": "Counter.eeeeffff.json", "hash": "eeeeffff", "size": 50}
  ],
  "css": []
}`)
	if err := os.WriteFile(manifestPath, data, 0644); err != nil {
		t.Fatalf("write manifest: %v", err)
	}

	r := NewRenderer("main")
	if err := r.LoadBuildManifest(manifestPath, "/static/assets"); err != nil {
		t.Fatalf("load build manifest: %v", err)
	}

	r.RenderIsland("Counter", nil, gosx.Text("0"))
	entry := r.Manifest().Islands[0]
	if entry.ProgramRef != "/static/assets/islands/Counter.eeeeffff.json" {
		t.Fatalf("unexpected program ref: %s", entry.ProgramRef)
	}
}

func TestRenderIslandFromProgramRendersInitialExpressions(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.SetProgramDir("/gosx/islands")

	node := r.RenderIslandFromProgram(program.CounterProgram(), nil)
	html := gosx.RenderHTML(node)

	if !strings.Contains(html, `data-gosx-island="Counter"`) {
		t.Fatal("missing island wrapper")
	}
	if !strings.Contains(html, ">0<") {
		t.Fatalf("expected initial count render, got %s", html)
	}
}

func TestRenderIslandFromProgramRendersDynamicAttrs(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.SetProgramDir("/gosx/islands")

	node := r.RenderIslandFromProgram(program.TabsProgram(), nil)
	html := gosx.RenderHTML(node)

	if !strings.Contains(html, `class="tab-btn active"`) {
		t.Fatalf("expected active tab class, got %s", html)
	}
	if !strings.Contains(html, `About: GoSX is a Go-native web platform.`) {
		t.Fatalf("expected initial tab content, got %s", html)
	}
}

// hasIslandManagedFormAttr reports whether html contains the bare
// gosx.ManagedFormAttr contract attribute as its own attribute, not merely
// as a prefix of a longer attribute sharing the same name (for example
// data-gosx-form-state) — see hasManagedFormAttr in
// route/managed_form_shorthand_test.go for the same rule applied to the
// file-program renderer's output.
func hasIslandManagedFormAttr(html string) bool {
	return strings.Contains(html, " "+gosx.ManagedFormAttr+" ") ||
		strings.Contains(html, " "+gosx.ManagedFormAttr+">")
}

// TestRenderIslandFromProgramExpandsManagedFormShorthand covers gosx#179
// F2: the island renderer was a third form render surface that never
// expanded data-gosx-managed. renderResolvedNodeInto (called through
// RenderIslandFromProgram -> renderProgramHTML -> RenderResolvedHTML) used
// to copy a resolved <form> node's attributes straight through, so an
// island form authored with the shorthand served with the raw attribute
// instead of the managed-form contract, unlike the same shorthand on a
// .gsx page rendered outside an island (route/fileprogram.go) or through
// the Go Node API (node.go). The navigation runtime still intercepted the
// unexpanded form client-side, so this was never a fail-open bug — only a
// mismatch between what the three render surfaces served.
func TestRenderIslandFromProgramExpandsManagedFormShorthand(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.SetProgramDir("/gosx/islands")

	prog := &program.Program{
		Name: "ShorthandForm",
		Nodes: []program.Node{
			{ // 0: form root, bare shorthand
				Kind: program.NodeElement,
				Tag:  "form",
				Attrs: []program.Attr{
					{Kind: program.AttrStatic, Name: "method", Value: "post"},
					{Kind: program.AttrStatic, Name: "action", Value: "/x/__actions/y"},
					{Kind: program.AttrBool, Name: "data-gosx-managed"},
				},
				Children: []program.NodeID{1},
			},
			{ // 1: input
				Kind: program.NodeElement,
				Tag:  "input",
				Attrs: []program.Attr{
					{Kind: program.AttrStatic, Name: "name", Value: "q"},
				},
			},
		},
		Root: 0,
	}

	node := r.RenderIslandFromProgram(prog, nil)
	html := gosx.RenderHTML(node)

	for _, want := range []string{
		`method="post"`,
		`action="/x/__actions/y"`,
		gosx.ManagedFormStateAttr + `="idle"`,
		gosx.EnhancementAttr + `="form"`,
		gosx.EnhancementLayerAttr + `="bootstrap"`,
		gosx.RuntimeFallbackAttr + `="native-form"`,
	} {
		if !strings.Contains(html, want) {
			t.Fatalf("expected %q in island-rendered managed-shorthand form html %q", want, html)
		}
	}
	if !hasIslandManagedFormAttr(html) {
		t.Fatalf("expected the bare %s attribute in island-rendered form html %q", gosx.ManagedFormAttr, html)
	}
	if strings.Contains(html, gosx.ManagedFormShorthandAttr) {
		t.Fatalf("expected shorthand attribute removed from island output, got %q", html)
	}
	// The shorthand must not add a mode attribute — the HTML method
	// attribute stays authoritative, matching node.go's and the
	// file-program renderer's expansion rule.
	if strings.Contains(html, gosx.ManagedFormModeAttr) {
		t.Fatalf("expected no %s from the shorthand alone, got %q", gosx.ManagedFormModeAttr, html)
	}
}

// TestRenderIslandFromProgramManagedFormShorthandFalseOptsOut is the
// island-render counterpart to the .gsx and Node-API opt-out tests: a
// falsy shorthand value must not expand, and must survive unchanged.
func TestRenderIslandFromProgramManagedFormShorthandFalseOptsOut(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.SetProgramDir("/gosx/islands")

	prog := &program.Program{
		Name: "ShorthandFormOptOut",
		Nodes: []program.Node{
			{
				Kind: program.NodeElement,
				Tag:  "form",
				Attrs: []program.Attr{
					{Kind: program.AttrStatic, Name: "action", Value: "/x/__actions/y"},
					{Kind: program.AttrStatic, Name: "data-gosx-managed", Value: "false"},
				},
			},
		},
		Root: 0,
	}

	node := r.RenderIslandFromProgram(prog, nil)
	html := gosx.RenderHTML(node)

	if !strings.Contains(html, `data-gosx-managed="false"`) {
		t.Fatalf("expected the literal opt-out attribute in island output, got %q", html)
	}
	if hasIslandManagedFormAttr(html) {
		t.Fatalf("expected no expansion for data-gosx-managed=\"false\" in island output, got %q", html)
	}
}

func TestLoadDefaultBuildManifestRespectsSetManifestRoot(t *testing.T) {
	// Create a temp dir with a build.json
	dir := t.TempDir()
	manifestData := []byte(`{"runtime":{"bootstrap":{"file":"bootstrap.abc123.js","hash":"abc123","size":100}},"islands":[],"css":[]}`)
	if err := os.WriteFile(filepath.Join(dir, "build.json"), manifestData, 0644); err != nil {
		t.Fatalf("write build.json: %v", err)
	}

	// Set the override and verify loadDefaultBuildManifest finds it
	SetManifestRoot(dir)
	t.Cleanup(ResetManifestRoot)

	manifest := loadDefaultBuildManifest()
	if manifest == nil {
		t.Fatalf("expected manifest to load from %s, got nil", dir)
	}
	if manifest.Runtime.Bootstrap.Hash != "abc123" {
		t.Errorf("manifest.Runtime.Bootstrap.Hash = %q, want \"abc123\"", manifest.Runtime.Bootstrap.Hash)
	}
}

func TestLoadDefaultBuildManifestEmptyOverrideReturnsNil(t *testing.T) {
	// Set an empty override — represents "dev mode, source tree has no manifest"
	SetManifestRoot("")
	t.Cleanup(ResetManifestRoot)

	if manifest := loadDefaultBuildManifest(); manifest != nil {
		t.Errorf("expected nil when override is empty, got %+v", manifest)
	}
}

func TestLoadDefaultBuildManifestNoOverrideFallsBackToCWD(t *testing.T) {
	// Legacy behavior: no SetManifestRoot call, should fall back to CWD.
	// We can't easily control CWD in a test, so just verify the function
	// doesn't panic and the override path isn't active.
	ResetManifestRoot()
	// Just call it; result depends on the test runner CWD.
	_ = loadDefaultBuildManifest()
}

func TestLoadDefaultBuildManifestOverrideMissingManifestReturnsNil(t *testing.T) {
	dir := t.TempDir()
	// Directory exists but has no build.json.
	SetManifestRoot(dir)
	t.Cleanup(ResetManifestRoot)

	if manifest := loadDefaultBuildManifest(); manifest != nil {
		t.Errorf("expected nil when override dir has no manifest, got %+v", manifest)
	}
}

// TestScene3DScriptCarriesLazyChunkURLs pins that the feature-scene3d script tag
// advertises the hashed URL of every chunk the browser fetches on demand.
//
// The WebGL2 renderer moved out of the base Scene3D chunk so a WebGPU-capable
// browser stops downloading roughly 34,000 brotli bytes it never runs. That
// saving only lands if the runtime can find the chunk. Without a hashed URL the
// runtime falls back to the unversioned path, which serves correctly but cannot
// be cached immutably; without any URL the fetch 404s and the page silently
// drops to the legacy vertex-colour renderer instead of PBR.
func TestScene3DScriptCarriesLazyChunkURLs(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:                        buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapRuntime:                 buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
		BootstrapFeatureEngines:          buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: "engines"},
		BootstrapFeatureScene3D:          buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
		BootstrapFeatureScene3DCommand:   buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-command.js", Hash: "command"},
		BootstrapFeatureScene3DHydrate:   buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-hydrate.js", Hash: "hydrate"},
		BootstrapFeatureScene3DWebGPU:    buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-webgpu.js", Hash: "webgpu"},
		BootstrapFeatureScene3DWebGL:     buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-webgl.js", Hash: "webgl"},
		BootstrapFeatureScene3DGLTF:      buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-gltf.js", Hash: "gltf"},
		BootstrapFeatureScene3DAnimation: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-animation.js", Hash: "anim"},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface}, gosx.Text(""))
	html := gosx.RenderHTML(r.BootstrapScript())

	if strings.Contains(html, `data-gosx-script="feature-scene3d-pipeline-recovery"`) {
		t.Fatal("recovery must load only inside the WebGPU renderer")
	}
	if strings.Contains(html, `data-gosx-scene3d-pipeline-recovery-url=`) {
		t.Fatal("the WebGPU renderer contains recovery and must not advertise a separate dependency")
	}
	for _, want := range []string{
		`data-gosx-scene3d-webgl-url="/gosx/assets/runtime/bootstrap-feature-scene3d-webgl.js"`,
		`data-gosx-scene3d-webgpu-url="/gosx/assets/runtime/bootstrap-feature-scene3d-webgpu.js"`,
		`data-gosx-scene3d-gltf-url="/gosx/assets/runtime/bootstrap-feature-scene3d-gltf.js"`,
		`data-gosx-scene3d-animation-url="/gosx/assets/runtime/bootstrap-feature-scene3d-animation.js"`,
		`data-gosx-scene3d-command-url="/gosx/assets/runtime/bootstrap-feature-scene3d-command.js"`,
	} {
		if !strings.Contains(html, want) {
			t.Errorf("feature-scene3d script is missing %s\ngot: %s", want, html)
		}
	}

	// The WebGL renderer must not be emitted as a script tag. It loads on
	// demand, and a tag here would defeat the whole saving.
	if strings.Contains(html, `src="/gosx/assets/runtime/bootstrap-feature-scene3d-webgl.js"`) {
		t.Errorf("WebGL chunk is eagerly loaded as a script tag: %s", html)
	}
	if strings.Contains(html, `feature-scene3d-hydrate`) {
		t.Errorf("static Scene3D page eagerly loaded the hydrate chunk: %s", html)
	}
}

func TestScene3DHydrateChunkIsProgramGatedOrderedAndIntegrityBound(t *testing.T) {
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:               buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapRuntime:        buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
		BootstrapFeatureEngines: buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: "engines"},
		BootstrapFeatureScene3D: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
		BootstrapFeatureScene3DHydrate: buildmanifest.HashedAsset{
			File:      "bootstrap-feature-scene3d-hydrate.js",
			Hash:      "hydrate",
			Integrity: "sha256-hydrate-integrity",
		},
	}}
	r := NewRenderer("main")
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	r.RenderEngine(engine.Config{
		Name:     "GoSXScene3D",
		Kind:     engine.KindSurface,
		Runtime:  engine.RuntimeShared,
		WASMPath: "/gosx/engines/scene.gxi",
	}, gosx.Text(""))
	html := gosx.RenderHTML(r.BootstrapScriptWithNonce("hydrate-nonce"))
	hydrateTagStart := `<script defer data-gosx-script="feature-scene3d-hydrate" src="/gosx/assets/runtime/bootstrap-feature-scene3d-hydrate.js"`
	hydrateAt := strings.Index(html, hydrateTagStart)
	if hydrateAt < 0 {
		t.Fatalf("shared Scene3D program omitted integrity-bound hydrate chunk: %s", html)
	}
	hydrateEnd := strings.Index(html[hydrateAt:], `</script>`)
	if hydrateEnd < 0 {
		t.Fatalf("shared Scene3D hydrate script is unterminated: %s", html)
	}
	hydrateTag := html[hydrateAt : hydrateAt+hydrateEnd]
	for _, attribute := range []string{
		`type="text/javascript"`,
		`crossorigin="anonymous"`,
		`referrerpolicy="no-referrer"`,
		`integrity="sha256-hydrate-integrity"`,
		`nonce="hydrate-nonce"`,
	} {
		if !strings.Contains(hydrateTag, attribute) {
			t.Fatalf("shared Scene3D hydrate script omitted %s: %s", attribute, hydrateTag)
		}
	}
	sceneAt := strings.Index(html, `data-gosx-script="feature-scene3d"`)
	if hydrateAt < 0 || sceneAt < 0 || hydrateAt >= sceneAt {
		t.Fatalf("hydrate chunk must execute before the main deferred Scene3D chunk: %s", html)
	}

	withoutCode := NewRenderer("main")
	if err := withoutCode.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	withoutCode.RenderEngine(engine.Config{
		Name:    "GoSXScene3D",
		Kind:    engine.KindSurface,
		Runtime: engine.RuntimeShared,
	}, gosx.Text(""))
	if got := gosx.RenderHTML(withoutCode.BootstrapScript()); strings.Contains(got, `feature-scene3d-hydrate`) {
		t.Fatalf("shared Scene3D entry without code loaded hydrate chunk: %s", got)
	}
}

// TestTextlayoutChunkIsNeverEmittedEagerly pins that the demand-loaded
// text-layout engine gets no script tag and no preload hint. Either one would
// download the chunk on every page and cancel the saving the client-side gate
// exists to capture.
func TestTextlayoutChunkIsNeverEmittedEagerly(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:                  buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapRuntime:           buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
		BootstrapFeatureIslands:    buildmanifest.HashedAsset{File: "bootstrap-feature-islands.js", Hash: "islands"},
		BootstrapFeatureTextlayout: buildmanifest.HashedAsset{File: "bootstrap-feature-textlayout.js", Hash: "textlayout"},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	r.RenderIsland("Counter", nil, gosx.Text(""))
	scripts := gosx.RenderHTML(r.BootstrapScript())
	hints := gosx.RenderHTML(r.PreloadHints())

	if strings.Contains(scripts, "bootstrap-feature-textlayout") {
		t.Errorf("text-layout chunk emitted as a script tag: %s", scripts)
	}
	if strings.Contains(hints, "bootstrap-feature-textlayout") {
		t.Errorf("text-layout chunk emitted as a preload hint: %s", hints)
	}
	// The resolved hashed URL must still be available to the runtime.
	if got := r.BootstrapFeatureTextlayoutPath(); got != "/gosx/assets/runtime/bootstrap-feature-textlayout.js" {
		t.Errorf("text-layout chunk URL not resolved from the manifest: %q", got)
	}
}

// TestScenePageNamesTheTextlayoutChunk guards the black-screen bug of
// 2026-09-29. A Scene3D page can request the text-layout chunk (a label, or a
// manifest the client's label test matches), so its summary must carry the
// hashed URL. Without it the client loads an unhashed /gosx/ URL that a
// hashed-only deployment does not serve.
func TestScenePageNamesTheTextlayoutChunk(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:                  buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapRuntime:           buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
		BootstrapFeatureEngines:    buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: "engines"},
		BootstrapFeatureScene3D:    buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
		BootstrapFeatureTextlayout: buildmanifest.HashedAsset{File: "bootstrap-feature-textlayout.c072.js", Hash: "c072"},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	r.RenderEngine(engine.Config{
		Name:  "GoSXScene3D",
		Kind:  engine.KindSurface,
		Props: json.RawMessage(`{"label":"A beach","labels":[{"id":"sign","text":"Blackglass"}]}`),
	}, gosx.Text(""))
	summary := r.Summary()
	if summary.BootstrapMode == "none" || !summary.Bootstrap {
		t.Fatalf("scene page ships no bootstrap: %+v", summary)
	}
	if got, want := summary.BootstrapFeatureTextLayoutPath, "/gosx/assets/runtime/bootstrap-feature-textlayout.c072.js"; got != want {
		t.Fatalf("summary text-layout chunk URL = %q, want %q", got, want)
	}
	if hints := gosx.RenderHTML(r.PreloadHints()); strings.Contains(hints, "bootstrap-feature-textlayout") {
		t.Errorf("text-layout chunk emitted as a preload hint: %s", hints)
	}
}

// scene3DChunkGateRenderer builds a renderer with every Scene3D chunk resolved
// from a manifest, then registers one GoSXScene3D engine with the given props.
// It returns the rendered bootstrap script markup.
func scene3DChunkGateRenderer(t *testing.T, props any) string {
	t.Helper()
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:                               buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapRuntime:                        buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
		BootstrapFeatureEngines:                 buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: "engines"},
		BootstrapFeatureScene3D:                 buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
		BootstrapFeatureScene3DCompute:          buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-compute.js", Hash: "compute"},
		BootstrapFeatureScene3DDecompress:       buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-decompress.js", Hash: "decompress"},
		BootstrapFeatureScene3DWalk:             buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-walk.js", Hash: "walk"},
		BootstrapFeatureScene3DModelPreparation: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-model-preparation.js", Hash: "preparation"},
		BootstrapFeatureScene3DVessel:           buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-vessel.js", Hash: "vessel"},
		BootstrapFeatureScene3DOceanQuery:       buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-ocean-query.js", Hash: "query"},
		BootstrapFeatureScene3DOceanFFT:         buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-ocean-fft.js", Hash: "fft"},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	r.RenderEngine(engine.Config{
		Name:  "GoSXScene3D",
		Kind:  engine.KindSurface,
		Props: raw,
	}, gosx.Text(""))
	return gosx.RenderHTML(r.BootstrapScript())
}

const (
	scene3DComputeURLAttr    = `data-gosx-scene3d-compute-url="/gosx/assets/runtime/bootstrap-feature-scene3d-compute.js"`
	scene3DDecompressURLAttr = `data-gosx-scene3d-decompress-url="/gosx/assets/runtime/bootstrap-feature-scene3d-decompress.js"`
)

// TestMinimalSceneGetsNoComputeOrDecompressURL is the headline of the "no free
// lunch" rule. A cube and one directional light run no particle simulation, no
// GPU cull, no quantized decoder and no point generator. The page must not
// advertise either chunk, because the runtime refuses to guess a path and can
// therefore never fetch bytes this scene cannot use.
func TestMinimalSceneGetsNoComputeOrDecompressURL(t *testing.T) {
	markup := scene3DChunkGateRenderer(t, map[string]any{
		"scene": map[string]any{
			"objects": []map[string]any{{"id": "cube", "kind": "box"}},
			"lights":  []map[string]any{{"id": "key", "kind": "directional"}},
		},
	})
	if strings.Contains(markup, "bootstrap-feature-scene3d-compute") {
		t.Errorf("a cube and a directional light must not advertise the compute chunk:\n%s", markup)
	}
	if strings.Contains(markup, "bootstrap-feature-scene3d-decompress") {
		t.Errorf("a cube and a directional light must not advertise the decompress chunk:\n%s", markup)
	}
}

// TestSceneWithParticlesReceivesTheComputeURL pins the other half of the gate.
// A chunk that is needed and not advertised is a dropped feature, not a smaller
// page: the runtime rejects rather than guesses, so a missing URL means the
// particles never appear.
func TestSceneWithParticlesReceivesTheComputeURL(t *testing.T) {
	markup := scene3DChunkGateRenderer(t, map[string]any{
		"scene": map[string]any{
			"computeParticles": []map[string]any{{"id": "sparks", "count": 512}},
		},
	})
	if !strings.Contains(markup, scene3DComputeURLAttr) {
		t.Errorf("a scene with a compute particle system must advertise the compute chunk:\n%s", markup)
	}
	if strings.Contains(markup, "bootstrap-feature-scene3d-decompress") {
		t.Errorf("plain particle arrays need no decompress chunk:\n%s", markup)
	}
}

// TestSceneWithInstancedMeshReceivesTheComputeURL covers the second path into
// the compute chunk. The WebGPU renderer culls instanced meshes on the GPU with
// a kernel that ships in the same file as the particle systems.
func TestSceneWithInstancedMeshReceivesTheComputeURL(t *testing.T) {
	markup := scene3DChunkGateRenderer(t, map[string]any{
		"scene": map[string]any{
			"instancedMeshes": []map[string]any{{"id": "meteors", "instanceCount": 4096}},
		},
	})
	if !strings.Contains(markup, scene3DComputeURLAttr) {
		t.Errorf("a scene with an instanced mesh must advertise the compute chunk:\n%s", markup)
	}
}

// TestSceneWithCompressedPointsReceivesTheDecompressURL pins the decompress
// gate. createSceneState decodes every compressed array as its first statement,
// so a scene that carries one and gets no URL renders nothing at all.
func TestSceneWithCompressedPointsReceivesTheDecompressURL(t *testing.T) {
	markup := scene3DChunkGateRenderer(t, map[string]any{
		"scene": map[string]any{
			"points": []map[string]any{{
				"id":                  "galaxy",
				"compressedPositions": []map[string]any{{"packed": "AAAA", "dim": 3}},
			}},
		},
	})
	if !strings.Contains(markup, scene3DDecompressURLAttr) {
		t.Errorf("a scene with a compressed point layer must advertise the decompress chunk:\n%s", markup)
	}
	if strings.Contains(markup, "bootstrap-feature-scene3d-compute") {
		t.Errorf("a point layer is not a particle system and needs no compute chunk:\n%s", markup)
	}
}

// TestSceneWithGeneratedPointsReceivesTheDecompressURL covers the second path
// into the decompress chunk: the procedural point generators ship beside the
// decoder because each calls the other.
func TestSceneWithGeneratedPointsReceivesTheDecompressURL(t *testing.T) {
	markup := scene3DChunkGateRenderer(t, map[string]any{
		"scene": map[string]any{
			"points": []map[string]any{{
				"id":        "starfield",
				"count":     20000,
				"generator": map[string]any{"kind": "box", "seed": 7},
			}},
		},
	})
	if !strings.Contains(markup, scene3DDecompressURLAttr) {
		t.Errorf("a generated point layer must advertise the decompress chunk:\n%s", markup)
	}
}

// TestCompressionPolicyAloneReceivesTheDecompressURL covers progressive and
// level-of-detail mode. Both drive the chunk after the first frame even when
// the first payload arrives as plain float arrays.
func TestCompressionPolicyAloneReceivesTheDecompressURL(t *testing.T) {
	markup := scene3DChunkGateRenderer(t, map[string]any{
		"compression": map[string]any{"lod": true, "lodThreshold": 20},
		"scene": map[string]any{
			"points": []map[string]any{{"id": "cloud", "positions": []float64{0, 0, 0}}},
		},
	})
	if !strings.Contains(markup, scene3DDecompressURLAttr) {
		t.Errorf("a level-of-detail policy must advertise the decompress chunk:\n%s", markup)
	}
}

// Required chunks download through scene-driven hints but execute only when
// the runtime needs them. Unrelated pages are covered by TestSceneDrivenPreloads.
func TestRequiredScene3DChunksPreloadWithoutEagerScriptTags(t *testing.T) {
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:                         buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapRuntime:                  buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
		BootstrapFeatureEngines:           buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: "engines"},
		BootstrapFeatureScene3D:           buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
		BootstrapFeatureScene3DCompute:    buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-compute.js", Hash: "compute"},
		BootstrapFeatureScene3DDecompress: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-decompress.js", Hash: "decompress"},
		BootstrapFeatureScene3DWalk:       buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-walk.js", Hash: "walk"},
		BootstrapFeatureScene3DVessel:     buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-vessel.js", Hash: "vessel"},
		BootstrapFeatureScene3DOceanQuery: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-ocean-query.js", Hash: "query"},
	}}
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]any{
		"compression": map[string]any{"lod": true},
		"scene": map[string]any{
			"computeParticles": []map[string]any{{"id": "sparks"}},
			"points":           []map[string]any{{"id": "cloud", "generator": map[string]any{"kind": "box"}}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: raw}, gosx.Text(""))
	scripts := gosx.RenderHTML(r.BootstrapScript())
	hints := gosx.RenderHTML(r.PreloadHints())

	// Both URLs must be advertised for this scene.
	for _, want := range []string{scene3DComputeURLAttr, scene3DDecompressURLAttr} {
		if !strings.Contains(scripts, want) {
			t.Fatalf("the gate did not advertise %s:\n%s", want, scripts)
		}
	}
	for _, chunk := range []string{
		"bootstrap-feature-scene3d-compute.js",
		"bootstrap-feature-scene3d-decompress.js",
	} {
		if strings.Contains(scripts, `src="/gosx/assets/runtime/`+chunk+`"`) {
			t.Errorf("%s is loaded eagerly as a script tag, which cancels the split:\n%s", chunk, scripts)
		}
		if !strings.Contains(hints, chunk) {
			t.Errorf("%s must be preloaded for this scene:\n%s", chunk, hints)
		}
	}
}

func TestSceneDrivenPreloads(t *testing.T) {
	cases := []struct {
		name, props  string
		scene        bool
		want, absent []string
	}{
		{"no scene", `{}`, false, nil, []string{"bootstrap-feature-scene3d", "as=\"image\"", "as=\"fetch\""}},
		{"WebGL only", `{"forceWebGL":true,"scene":{"objects":[{"texture":"/albedo.jpg?x=1&y=2"}]}}`, true, []string{"scene3d-webgl.js", `href="/albedo.jpg?x=1&amp;y=2" as="image" crossorigin="anonymous"`}, []string{"scene3d-webgpu.js", "scene3d-gltf.js", "scene3d-compute.js"}},
		{"WebGPU only", `{"scene":{"backendCaps":{"capable":["webgpu"]}}}`, true, []string{"scene3d-webgpu.js"}, []string{"scene3d-webgl.js", "scene3d-gltf.js"}},
		// With both backends possible the browser chooses at runtime, so
		// neither renderer chunk is hinted (each page downloads only the one
		// it runs).
		{"GPU fallback", `{"scene":{}}`, true, nil, []string{`scene3d-webgpu.js" as="script"`, `scene3d-webgl.js" as="script"`, "scene3d-gltf.js"}},
		{"unspecified backend verdict", `{"scene":{"backendCaps":{}}}`, true, nil, []string{`scene3d-webgpu.js" as="script"`, `scene3d-webgl.js" as="script"`}},
		{"backend aliases", `{"scene":{"backendCaps":{"capable":["WebGL2"]}}}`, true, []string{"scene3d-webgl.js"}, []string{"scene3d-webgpu.js"}},
		{"glTF preview", `{"scene":{"models":[{"src":"/full.glb","progressive":true,"previewSrc":"/preview.glb","fullSrc":"/full.glb","animation":"walk"},{"src":"/later.glb"}]}}`, true, []string{"scene3d-gltf.js", "scene3d-animation.js", `href="/preview.glb" as="fetch" crossorigin="anonymous"`}, []string{"href=\"/full.glb\"", "href=\"/later.glb\""}},
		{"compute and decompress", `{"compression":{},"scene":{"computeParticles":[{}]}}`, true, []string{"scene3d-compute.js", "scene3d-decompress.js"}, nil},
		{"instanced GLB", `{"scene":{"instancedGLBMeshes":[{"src":"/crowd.glb"}]}}`, true, []string{"scene3d-gltf.js", `href="/crowd.glb" as="fetch"`}, nil},
		{"instanced GLB texture", `{"scene":{"instancedGLBMeshes":[{"src":"/crowd.glb","texture":"/crowd.ktx2"},{"src":"/later.glb","texture":"/later.jpg"}]}}`, true, []string{"scene3d-gltf.js", `href="/crowd.ktx2" as="fetch" crossorigin="anonymous"`}, []string{"href=\"/later.jpg\""}},
		{"IBL", `{"scene":{"environment":{"ibl":{"radiance":{"uri":"/radiance.ktx2"},"irradiance":{"uri":"/irradiance.ktx2"},"brdfLUT":{"uri":"/brdf.ktx2"}}}}}`, true, []string{"scene3d-gltf.js", `href="/radiance.ktx2" as="fetch"`}, nil},
		{"texture containers", `{"forceWebGL":true,"scene":{"objects":[{"texture":"/unused.jpg","textureDescriptors":{"baseColor":{"uri":"/albedo.ktx2?v=1"}}}],"environment":{"envMap":"/lighting.hdr"}}}`, true, []string{"scene3d-gltf.js", `href="/albedo.ktx2?v=1" as="fetch"`, `href="/lighting.hdr" as="fetch"`}, []string{"/unused.jpg"}},
		{"materials of a mesh asset", `{"scene":{"environment":{"visBuffer":{"enabled":true,"materials":[{"color":"#fff"},{"normalMap":"/wall.ktx2"}]}}}}`, true, []string{"scene3d-gltf.js"}, nil},
		{"packed map of a mesh asset", `{"scene":{"environment":{"visBuffer":{"enabled":true,"materials":[{"ormMap":"/wall.ktx2"}]}}}}`, true, []string{"scene3d-gltf.js"}, nil},
		{"packed map of an object", `{"scene":{"objects":[{"textureDescriptors":{"orm":{"uri":"/wall.ktx2"}}}]}}`, true, []string{"scene3d-gltf.js"}, nil},
		{"mesh asset without maps", `{"scene":{"environment":{"visBuffer":true}}}`, true, nil, []string{"scene3d-gltf.js"}},
		{"animated crowd", `{"scene":{"instancedGLBMeshes":[{"src":"/crowd.glb","instances":[{"animation":"walk"}]}]}}`, true, []string{"scene3d-animation.js"}, nil},
		{"water", `{"scene":{"waterSystems":[{"tileTexture":"/tile.jpg","cubeMap":"/sky/{face}.jpg"}]}}`, true, []string{`href="/tile.jpg" as="image"`, `href="/sky/ypos.jpg" as="image"`}, []string{"yneg.jpg"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := NewRenderer("main")
			r.bootstrapRuntimePath = "/gosx/bootstrap-runtime.js"
			r.bootstrapFeatureScene3dPath = "/gosx/bootstrap-feature-scene3d.js"
			r.bootstrapFeatureScene3dWebGPUPath = "/gosx/bootstrap-feature-scene3d-webgpu.js"
			r.bootstrapFeatureScene3dWebGLPath = "/gosx/bootstrap-feature-scene3d-webgl.js"
			r.bootstrapFeatureScene3dGLTFPath = "/gosx/bootstrap-feature-scene3d-gltf.js"
			r.bootstrapFeatureScene3dAnimationPath = "/gosx/bootstrap-feature-scene3d-animation.js"
			r.bootstrapFeatureScene3dComputePath = "/gosx/bootstrap-feature-scene3d-compute.js"
			r.bootstrapFeatureScene3dDecompressPath = "/gosx/bootstrap-feature-scene3d-decompress.js"
			name := "OtherSurface"
			if tc.scene {
				name = "GoSXScene3D"
			}
			cfg := engine.Config{Name: name, Kind: engine.KindSurface, Props: json.RawMessage(tc.props)}
			r.RenderEngine(cfg, gosx.Text(""))
			r.RenderEngine(cfg, gosx.Text(""))
			hints := gosx.RenderHTML(r.PreloadHints())
			for _, absent := range tc.absent {
				if absent == "scene3d-webgpu.js" && strings.Contains(gosx.RenderHTML(r.BootstrapScript()), `data-gosx-script="feature-scene3d-webgpu-loader"`) {
					t.Error("WebGL-only scene emitted an eager WebGPU loader")
				}
			}
			for _, want := range tc.want {
				if !strings.Contains(hints, want) {
					t.Errorf("missing %q: %s", want, hints)
				}
			}
			for _, absent := range tc.absent {
				if strings.Contains(hints, absent) {
					t.Errorf("unexpected %q: %s", absent, hints)
				}
			}
			for _, line := range strings.Split(strings.TrimSpace(hints), "\n") {
				if line != "" && strings.Count(hints, line) > 1 {
					t.Errorf("duplicate hint: %s", line)
				}
			}
		})
	}
}

func TestScene3DWalkURLIsPropGated(t *testing.T) {
	for _, tc := range []struct {
		name  string
		props map[string]any
		want  bool
	}{
		{"absent", map[string]any{"controls": "first-person"}, false},
		{"null", map[string]any{"walk": nil}, false},
		{"object", map[string]any{"controls": "first-person", "walk": map[string]any{}}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			markup := scene3DChunkGateRenderer(t, tc.props)
			attr := `data-gosx-scene3d-walk-url="/gosx/assets/runtime/bootstrap-feature-scene3d-walk.js"`
			if strings.Contains(markup, attr) != tc.want {
				t.Fatalf("walk URL gate: %s", markup)
			}
			if strings.Contains(markup, `src="/gosx/assets/runtime/bootstrap-feature-scene3d-walk.js"`) {
				t.Fatal("walk chunk is eager")
			}
		})
	}
}

func TestScene3DModelPreparationURLIsAdvertisedWithoutEagerFetch(t *testing.T) {
	r := NewRenderer("main")
	m := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Bootstrap:                               buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
		BootstrapRuntime:                        buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
		BootstrapFeatureEngines:                 buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: "engines"},
		BootstrapFeatureScene3D:                 buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
		BootstrapFeatureScene3DModelPreparation: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-model-preparation.hash.js", Hash: "preparation"},
	}}
	if err := r.ApplyBuildManifest(m, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(`{"scene":{},"modelPreparation":true}`)}, gosx.Text(""))
	scripts := gosx.RenderHTML(r.BootstrapScript())
	url := "/gosx/assets/runtime/bootstrap-feature-scene3d-model-preparation.hash.js"
	if !strings.Contains(scripts, `data-gosx-scene3d-model-preparation-url="`+url+`"`) {
		t.Fatal("preparation URL missing")
	}
	if strings.Contains(scripts, `src="`+url+`"`) || strings.Contains(gosx.RenderHTML(r.PreloadHints()), url) {
		t.Fatal("opt-in preparation was eager")
	}
	if asset, ok := r.runtimeScriptAsset(url); !ok || asset.Hash != "preparation" {
		t.Fatal("preparation lost manifest identity")
	}
}

func TestScene3DModelPreparationURLRequiresExplicitOptIn(t *testing.T) {
	for _, tc := range []struct {
		name  string
		props map[string]any
		want  bool
	}{
		{"absent", map[string]any{}, false},
		{"null", map[string]any{"modelPreparation": nil}, false},
		{"false", map[string]any{"modelPreparation": false}, false},
		{"wrong-type", map[string]any{"modelPreparation": "true"}, false},
		{"true", map[string]any{"modelPreparation": true}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			markup := scene3DChunkGateRenderer(t, tc.props)
			if strings.Contains(markup, "data-gosx-scene3d-model-preparation-url=") != tc.want {
				t.Fatalf("preparation gate: %s", markup)
			}
			if strings.Contains(markup, `src="/gosx/bootstrap-feature-scene3d-model-preparation`) {
				t.Fatal("preparation executed eagerly")
			}
		})
	}
}

func TestRenderEngineWorkerThreadRecordsThreadAndRequiresHostChunk(t *testing.T) {
	r := NewRenderer("main")
	r.RenderEngine(engine.Config{
		Name:     "Sim",
		Kind:     engine.KindWorker,
		Runtime:  engine.RuntimeGoWASM,
		Thread:   engine.ThreadWorker,
		WASMPath: "/gosx/engines/sim.wasm",
	}, gosx.Node{})
	engines := r.Manifest().Engines
	if len(engines) != 1 || engines[0].Thread != "worker" {
		t.Fatalf("engine entries = %+v, want one with thread worker", engines)
	}
	raw, err := r.ManifestJSON()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(raw, `"thread":"worker"`) || !strings.Contains(raw, `"engine-worker"`) {
		t.Fatalf("manifest must carry thread and the engine-worker feature: %s", raw)
	}
	if got := r.FeaturePaths()["engine-worker"]; got == "" {
		t.Fatalf("FeaturePaths = %v, want engine-worker", r.FeaturePaths())
	}
}

func TestRenderEngineMainThreadOmitsThread(t *testing.T) {
	r := NewRenderer("main")
	r.RenderEngine(engine.Config{Name: "Sim", Kind: engine.KindWorker, Runtime: engine.RuntimeGoWASM, WASMPath: "/gosx/engines/sim.wasm"}, gosx.Node{})
	raw, err := r.ManifestJSON()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(raw, `"thread"`) || strings.Contains(raw, "engine-worker") {
		t.Fatalf("a main-thread engine must not mention the worker host: %s", raw)
	}
}

func TestRenderEngineWorkerThreadWithoutGoWASMIsRejected(t *testing.T) {
	r := NewRenderer("main")
	r.RenderEngine(engine.Config{Name: "Sim", Kind: engine.KindWorker, Thread: engine.ThreadWorker}, gosx.Node{})
	if len(r.Manifest().Engines) != 0 {
		t.Fatalf("a worker-thread engine without go-wasm must not register: %+v", r.Manifest().Engines)
	}
}

func TestRenderEngineWorkerModeAndForcedFallbackReachManifest(t *testing.T) {
	r := NewRenderer("main")
	r.RenderEngine(engine.Config{
		Name: "Sim", Kind: engine.KindWorker, Runtime: engine.RuntimeGoWASM, Thread: engine.ThreadWorker,
		WASMPath: "/gosx/engines/sim.wasm", Worker: engine.WorkerRequired, ForceWorkerFallback: true,
	}, gosx.Node{})
	engines := r.Manifest().Engines
	if len(engines) != 1 || engines[0].WorkerMode != "required" || !engines[0].ForceWorkerFallback {
		t.Fatalf("engine entries = %+v, want workerMode required and forced fallback", engines)
	}
	raw, err := r.ManifestJSON()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(raw, `"workerMode":"required"`) || !strings.Contains(raw, `"forceWorkerFallback":true`) {
		t.Fatalf("manifest must carry the worker policy: %s", raw)
	}
}

func TestRenderEngineWorkerModeWithoutWorkerThreadIsRejected(t *testing.T) {
	r := NewRenderer("main")
	r.RenderEngine(engine.Config{Name: "Sim", Kind: engine.KindWorker, Runtime: engine.RuntimeGoWASM, WASMPath: "/s.wasm", Worker: engine.WorkerRequired}, gosx.Node{})
	if len(r.Manifest().Engines) != 0 {
		t.Fatalf("a worker policy without a worker thread must not register: %+v", r.Manifest().Engines)
	}
}

func TestDeferredEngineHelperLoadsOnlyWhenUsed(t *testing.T) {
	const helper = "/gosx/assets/runtime/bootstrap-feature-deferred-engines.abcd.js"
	for _, deferred := range []bool{false, true} {
		r := NewRenderer("main")
		r.featureChunkPaths = map[string]string{"deferred-engines": helper}
		r.RenderEngine(engine.Config{Name: "Visual", Kind: engine.KindSurface, DeferUntilOpen: deferred}, gosx.Text("fallback"))
		html := gosx.RenderHTML(r.BootstrapScriptWithNonce("page-nonce"))
		index := strings.Index(html, helper)
		if (index >= 0) != deferred || (r.FeaturePaths()["deferred-engines"] == helper) != deferred {
			t.Fatalf("deferred=%v helper URL: %s", deferred, html)
		}
		if deferred {
			beforeBootstrap, _, found := strings.Cut(html, `data-gosx-script="bootstrap"`)
			if !found || !strings.Contains(beforeBootstrap, `src="`+helper+`"`) || !strings.Contains(beforeBootstrap, `nonce="page-nonce"`) {
				t.Fatal("expected an authorized helper before bootstrap")
			}
		}
		if strings.Contains(gosx.RenderHTML(r.PreloadHints()), helper) {
			t.Fatal("the script tag already requests the helper")
		}
	}
}

// Only the browser knows whether a page holds a canvas board or an engine
// surface. So every page with an engine publishes the URL of their chunk, and
// none loads it from its head. A static export stages what a page publishes.
func TestPagesWithEnginesPublishTheEngineSurfacesChunk(t *testing.T) {
	const chunk = "/gosx/assets/runtime/bootstrap-feature-engine-surfaces.abcd.js"
	render := func(fill func(*Renderer)) (path, head string) {
		r := NewRenderer("main")
		r.featureChunkPaths = map[string]string{"engine-surfaces": chunk}
		fill(r)
		return r.FeaturePaths()["engine-surfaces"], gosx.RenderHTML(gosx.Fragment(r.PreloadHints(), r.BootstrapScript()))
	}
	for _, runtime := range []engine.Runtime{engine.RuntimeNone, engine.RuntimeShared, engine.RuntimeKernel} {
		path, head := render(func(r *Renderer) {
			r.RenderEngine(engine.Config{Name: "Visual", Kind: engine.KindSurface, Runtime: runtime}, gosx.Text("fallback"))
		})
		if path != chunk || !strings.Contains(head, "bootstrap-feature-engines") || strings.Contains(head, chunk) {
			t.Errorf("runtime %q: published %q, head %s", runtime, path, head)
		}
	}
	if path, _ := render(func(r *Renderer) { r.BindHub("chat", "/hub", nil) }); path != "" {
		t.Errorf("a page without an engine publishes %q", path)
	}
}

func TestRenderEngineDefersUntilOpenInManifest(t *testing.T) {
	r := NewRenderer("main")
	r.RenderEngine(engine.Config{Name: "Visual", Kind: engine.KindSurface, DeferUntilOpen: true}, gosx.Text("fallback"))
	entries := r.Manifest().Engines
	if len(entries) != 1 || !entries[0].DeferUntilOpen {
		t.Fatalf("deferred engine missing from manifest: %#v", entries)
	}
	data, err := json.Marshal(entries[0])
	if err != nil || !strings.Contains(string(data), `"deferUntilOpen":true`) {
		t.Fatalf("deferred field missing: %s (%v)", data, err)
	}
}

func TestDeferredScene3DUsesInertScriptsAndKeepsMixedScenesEager(t *testing.T) {
	for _, mixed := range []bool{false, true} {
		r := NewRenderer("main")
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, DeferUntilOpen: true}, gosx.Text("fallback"))
		if mixed {
			r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface}, gosx.Text(""))
		}
		html := gosx.RenderHTML(r.BootstrapScriptWithNonce("test-nonce"))
		if got := strings.Contains(html, `<template id="gosx-deferred-scene3d">`); got == mixed {
			t.Fatalf("mixed=%v, scripts: %s", mixed, html)
		}
		if !strings.Contains(html, `nonce="test-nonce"`) {
			t.Fatalf("missing nonce: %s", html)
		}
		if !mixed && strings.Contains(gosx.RenderHTML(r.PreloadHints()), "bootstrap-feature-scene3d.js") {
			t.Fatal("deferred Scene3D must not preload")
		}
	}
}

func TestDeferredScene3DSkipsPreloadHints(t *testing.T) {
	r := NewRenderer("main")
	props := json.RawMessage(`{"forceWebGL":true,"scene":{"models":[{"src":"/lazy-model.glb"}],"objects":[{"kind":"cube","texture":"/lazy-texture.png"}]}}`)
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, WASMPath: "/lazy-scene.wasm", Runtime: engine.RuntimeGoWASM, Props: props, DeferUntilOpen: true}, gosx.Text("fallback"))
	hints := gosx.RenderHTML(r.PreloadHints())
	for _, url := range []string{"/lazy-scene.wasm", "/lazy-model.glb", "/lazy-texture.png", "bootstrap-feature-scene3d-webgl"} {
		if strings.Contains(hints, url) {
			t.Fatalf("deferred resource %q is preloaded: %s", url, hints)
		}
	}
}

// TestRenderIslandFromProgramFragmentRootRendersAllSiblings is the
// regression test for w1-vm-island-F7: RenderResolvedHTML rendered only
// node zero, so a fragment root lost every sibling after the first.
func TestRenderIslandFromProgramFragmentRootRendersAllSiblings(t *testing.T) {
	r := NewRenderer("main")
	r.SetBundle("main", "/gosx/runtime.wasm")
	r.SetProgramDir("/gosx/islands")

	prog := &program.Program{
		Name: "FragmentRoot",
		Nodes: []program.Node{
			{Kind: program.NodeFragment, Children: []program.NodeID{1, 2}},
			{Kind: program.NodeElement, Tag: "h1", Children: []program.NodeID{3}},
			{Kind: program.NodeElement, Tag: "p", Children: []program.NodeID{4}},
			{Kind: program.NodeText, Text: "Title"},
			{Kind: program.NodeText, Text: "Body"},
		},
		Root: 0,
	}
	node := r.RenderIslandFromProgram(prog, nil)
	html := gosx.RenderHTML(node)
	if !strings.Contains(html, "<h1>Title</h1>") {
		t.Fatalf("missing heading, got %s", html)
	}
	if !strings.Contains(html, "<p>Body</p>") {
		t.Fatalf("missing paragraph (fragment root lost siblings after the first), got %s", html)
	}
}

// TestExtractEventSlotsRejectsCyclicNodeGraph is the regression test for
// w1-vm-island-F1 on the server walk: a child referring back to an ancestor
// must stop the walk instead of recursing without bound.
func TestExtractEventSlotsRejectsCyclicNodeGraph(t *testing.T) {
	prog := &program.Program{
		Name: "Cyclic",
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1},
				Attrs: []program.Attr{{Kind: program.AttrEvent, Name: "onClick", Event: "pick"}}},
			{Kind: program.NodeElement, Tag: "span", Children: []program.NodeID{0}},
		},
		Root: 0,
	}
	slots := extractEventSlots(prog)
	if len(slots) != 1 || slots[0].HandlerName != "pick" {
		t.Fatalf("slots = %+v, want the single pick slot from the ancestor", slots)
	}

	// Control: a shared child in separate branches stays legal.
	shared := &program.Program{
		Name: "Shared",
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1, 1}},
			{Kind: program.NodeElement, Tag: "button", Children: []program.NodeID{2},
				Attrs: []program.Attr{{Kind: program.AttrEvent, Name: "onClick", Event: "pick"}}},
			{Kind: program.NodeText, Text: "x"},
		},
		Root: 0,
	}
	if slots := extractEventSlots(shared); len(slots) != 2 {
		t.Fatalf("shared-child slots = %+v, want 2", slots)
	}
}
