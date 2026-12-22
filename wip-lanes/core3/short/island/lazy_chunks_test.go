package island

import (
	"encoding/json"
	"os/exec"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

func TestLazyChunkSpecRegistry(t *testing.T) {
	specs := LazyChunkSpecs()
	wantKeys := scene.AllLazyFeatureKeys()
	if len(specs) != 22 {
		t.Fatalf("got %d lazy chunks, want 22", len(specs))
	}

	if len(specs) != len(wantKeys) {
		t.Fatalf("len(LazyChunkSpecs()) = %d, want %d", len(specs), len(wantKeys))
	}
	for i, key := range wantKeys {
		spec := specs[i]
		if spec.Key != key {
			t.Fatalf("specs[%d].Key = %q, want %q", i, spec.Key, key)
		}
		if spec.FeatureName != "scene3d-"+key {
			t.Fatalf("specs[%d].FeatureName = %q, want %q", i, spec.FeatureName, "scene3d-"+key)
		}
		if spec.ChunkFile != "bootstrap-feature-scene3d-"+key+".js" {
			t.Fatalf("specs[%d].ChunkFile = %q", i, spec.ChunkFile)
		}
		if spec.DefaultPath != "/gosx/bootstrap-feature-scene3d-"+key+".js" {
			t.Fatalf("specs[%d].DefaultPath = %q", i, spec.DefaultPath)
		}
		if spec.DataAttr != "data-gosx-scene3d-"+key+"-url" {
			t.Fatalf("specs[%d].DataAttr = %q", i, spec.DataAttr)
		}
		if spec.IntegrityAttr != "data-gosx-scene3d-"+key+"-integrity" {
			t.Fatalf("specs[%d].IntegrityAttr = %q", i, spec.IntegrityAttr)
		}

		byKey, ok := LookupLazyChunkSpec(key)
		if !ok || byKey != spec {
			t.Fatalf("LookupLazyChunkSpec(%q) = (%+v, %v), want %+v", key, byKey, ok, spec)
		}
		byFeature, ok := LookupLazyChunkSpec(spec.FeatureName)
		if !ok || byFeature != spec {
			t.Fatalf("LookupLazyChunkSpec(%q) = (%+v, %v), want %+v", spec.FeatureName, byFeature, ok, spec)
		}
	}
	if _, ok := LookupLazyChunkSpec("unknown"); ok {
		t.Fatal("expected unknown feature key lookup to return false")
	}
}

func TestLazyZeroRegressionWireRuleForSimpleAndWaterScenes(t *testing.T) {
	// Zero/empty/all-false/unknown flag maps must return nil, emit 0 bytes, and
	// never invoke the resolver callback.
	for _, tc := range []struct {
		name  string
		flags map[string]bool
	}{
		{"nil", nil},
		{"empty", map[string]bool{}},
		{"all false", map[string]bool{"visbuffer": false, "vsm": false, "taau": false, "hair-sss": false, "gi": false, "pathtracer": false, "elio-vfx": false, "elio-synth": false, "studio-ibl": false, "planar-reflector": false, "selena-effect": false}},
		{"unknown key only", map[string]bool{"not-a-lazy-feature": true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			called := false
			resolved := ResolveLazyChunkURLs(tc.flags, func(spec LazyChunkSpec) string {
				called = true
				return "/unexpected/" + spec.ChunkFile
			})
			if called {
				t.Fatal("resolver must not be called when no Lazy feature is enabled")
			}
			if len(resolved) != 0 {
				t.Fatalf("expected 0 resolved URLs, got %+v", resolved)
			}
			if attrs := FormatLazyChunkDataAttrs(resolved); len(attrs) != 0 {
				t.Fatalf("expected 0 extra wire bytes, got %q", attrs)
			}
		})
	}

	// Real simple scene (box + directional light) and /demos/water-like scene
	// must resolve 0 Lazy URLs and emit 0 extra wire bytes.
	simpleBox := scene.Props{
		Graph: scene.NewGraph(
			scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}},
			scene.DirectionalLight{ID: "sun", Intensity: 1.0, Direction: scene.Vec3(1, 2, 3)},
		),
	}.RawPropsJSON()

	waterLike := scene.Props{
		Environment: scene.Environment{
			ToneMapping: "aces",
			FogColor:    "#030b12",
			FogDensity:  0.012,
		},
		ComputeGraphs: []scene.ComputeGraph{{ID: "water-main"}},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "duck", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}},
			scene.DirectionalLight{ID: "sun", Intensity: 1.4},
		),
	}.RawPropsJSON()

	for _, payload := range []struct {
		name string
		raw  []byte
	}{
		{"box + directional light", simpleBox},
		{"demos/water-like", waterLike},
		{"demos/water wire", []byte(`{"preferWebGPU":true,"scene":{"waterSystems":[{"id":"water-main","computeBackend":"elio","materialBackend":"selena"}],"computeGraphs":[{"id":"water-main"}]}}`)},
		{"invalid props", []byte(`{invalid`)},
	} {
		sceneFlags := scene.DetectLazyFeatures(payload.raw)
		if sceneFlags.Any() {
			t.Fatalf("%s: scene.DetectLazyFeatures unexpectedly enabled %+v", payload.name, sceneFlags)
		}
		islandFlags := DetectLazyChunkFlags(payload.raw)
		if len(islandFlags) != 0 {
			t.Fatalf("%s: island.DetectLazyChunkFlags unexpectedly enabled %+v", payload.name, islandFlags)
		}

		r := NewRenderer("main")
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(payload.raw)}, gosx.Text(""))
		flags := r.Scene3DLazyChunkFlags()
		if len(flags) != 0 {
			t.Fatalf("%s: Renderer.Scene3DLazyChunkFlags() = %+v, want empty", payload.name, flags)
		}
		if resolved := r.ResolveLazyChunks(flags); len(resolved) != 0 {
			t.Fatalf("%s: Renderer.ResolveLazyChunks() = %+v, want empty", payload.name, resolved)
		}
		var b strings.Builder
		AppendLazyChunkDataAttrs(&b, r.ResolveLazyChunks(flags))
		if b.Len() != 0 {
			t.Fatalf("%s: expected 0 bytes from AppendLazyChunkDataAttrs, got %q", payload.name, b.String())
		}
		html := expandChunkFiles(gosx.RenderHTML(gosx.Fragment(r.PreloadHints(), r.BootstrapScript())))
		for _, spec := range LazyChunkSpecs() {
			if strings.Contains(html, spec.ChunkFile) || strings.Contains(html, spec.DataAttr) {
				t.Fatalf("%s: HTML unexpectedly mentioned Lazy chunk %s", payload.name, spec.ChunkFile)
			}
		}
	}
}

func TestLazyChunkResolutionParityAndManifestWiring(t *testing.T) {
	// Cross-check every individual feature between scene.DetectLazyFeatures
	// and island.DetectLazyChunkFlags + ResolveLazyChunkURLs.
	samples := []struct {
		key      string
		raw      string
		wantKeys []string
	}{
		{LazyChunkVisBuffer, `{"visBuffer":{"enabled":true}}`, []string{LazyChunkVisBuffer}},
		{LazyChunkVSM, `{"scene":{"vsm":{"enabled":true}}}`, []string{LazyChunkVSM}},
		{LazyChunkTAAU, `{"postEffects":[{"kind":"taau"}]}`, []string{LazyChunkTAAU}},
		{LazyChunkHairSSS, `{"scene":{"hair-sss":{"enabled":true}}}`, []string{LazyChunkHairSSS}},
		{LazyChunkGPUBVH, `{"scene":{"environment":{"gpuBVH":{"enabled":true}}}}`, []string{LazyChunkGPUBVH}},
		{LazyChunkGI, `{"gi":{"enabled":true}}`, []string{LazyChunkGPUBVH, LazyChunkGI}},
		{LazyChunkPathTracer, `{"scene":{"pathTracer":{"enabled":true}}}`, []string{LazyChunkGPUBVH, LazyChunkPathTracer}},
		{LazyChunkElioVFX, `{"scene":{"computeParticles":[{"elioVFX":{"enabled":true}}]}}`, []string{LazyChunkElioVFX}},
		{LazyChunkElioSynth, `{"scene":{"materials":[{"elioSynth":{"enabled":true}}]}}`, []string{LazyChunkElioSynth}},
		{LazyChunkWorldStream, `{"scene":{"environment":{"worldStream":{"enabled":true}}}}`, []string{LazyChunkWorldStream}},
		{LazyChunkPipelineIDBCache, `{"scene":{"environment":{"pipelineIDBCache":{"enabled":true}}}}`, []string{LazyChunkPipelineIDBCache}},
		{LazyChunkSWRaster, `{"scene":{"swRaster":{"enabled":true}}}`, []string{LazyChunkVisBuffer, LazyChunkSWRaster}},
		{LazyChunkVisBufferTile, `{"scene":{"visBuffer":{"enabled":false,"tileClassify":true}}}`, []string{LazyChunkVisBufferTile}},
		{LazyChunkRadianceCascades, `{"scene":{"radianceCascades":{"enabled":true}}}`, []string{LazyChunkRadianceCascades}},
		{LazyChunkOptics, `{"scene":{"optics":{"enabled":true}}}`, []string{LazyChunkOptics}},
	}

	manifest := &buildmanifest.Manifest{}
	manifest.Runtime.BootstrapFeatureScene3D = buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.base1.js", Hash: "base1"}
	manifest.Runtime.Features = map[string]buildmanifest.HashedAsset{}
	for _, spec := range LazyChunkSpecs() {
		manifest.Runtime.Features[spec.FeatureName] = buildmanifest.HashedAsset{
			File:      "bootstrap-feature-" + spec.FeatureName + ".h1.js",
			Hash:      "h1",
			Integrity: "sha384-" + spec.Key,
		}
	}

	for _, tc := range samples {
		t.Run(tc.key, func(t *testing.T) {
			sceneFlags := scene.DetectLazyFeatures([]byte(tc.raw))
			islandFlags := DetectLazyChunkFlags([]byte(tc.raw))
			want := []string{tc.key}
			if tc.key == LazyChunkSWRaster {
				want = tc.wantKeys // it turns the visibility buffer on
			}
			if !reflect.DeepEqual(sceneFlags.EnabledKeys(), want) {
				t.Fatalf("scene enabled keys = %v, want %v", sceneFlags.EnabledKeys(), want)
			}
			if len(islandFlags) != len(tc.wantKeys) {
				t.Fatalf("island flags = %+v, want keys %v", islandFlags, tc.wantKeys)
			}
			for _, wk := range tc.wantKeys {
				if !islandFlags[wk] {
					t.Fatalf("island flags missing %q: %+v", wk, islandFlags)
				}
			}

			r := NewRenderer("main")
			if err := r.ApplyBuildManifest(manifest, "/games/x/gosx/assets"); err != nil {
				t.Fatal(err)
			}
			r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(tc.raw)}, gosx.Text(""))

			resolved := r.ResolveLazyChunks(r.Scene3DLazyChunkFlags())
			if len(resolved) != len(tc.wantKeys) {
				t.Fatalf("len(resolved) = %d, want %d (%+v)", len(resolved), len(tc.wantKeys), resolved)
			}
			var files []string
			var wantIntegrity strings.Builder
			for i, wk := range tc.wantKeys {
				wantURL := "/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-" + wk + ".h1.js"
				if resolved[i].URL != wantURL || resolved[i].Integrity != "sha384-"+wk {
					t.Fatalf("resolved[%d] = %+v, want URL=%q Integrity=%q", i, resolved[i], wantURL, "sha384-"+wk)
				}
				files = append(files, wk+".h1.js")
				wantIntegrity.WriteString(` data-gosx-scene3d-` + wk + `-integrity="sha384-` + wk + `"`)
			}
			wantAttrs := ` data-gosx-scene3d-files-url="/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-,` + strings.Join(files, ",") + `"` + wantIntegrity.String()

			attrs := FormatLazyChunkDataAttrs(resolved)
			if attrs != wantAttrs {
				t.Fatalf("attrs = %q, want %q", attrs, wantAttrs)
			}
		})
	}
}

func TestLazyChunkResolutionFilteringAndDeterminism(t *testing.T) {
	flags := map[string]bool{
		LazyChunkElioSynth: true,
		LazyChunkVisBuffer: true,
		LazyChunkTAAU:      true,
		LazyChunkGI:        false,
	}

	// Nil resolver falls back to DefaultPath in canonical registry order.
	defaultResolved := ResolveLazyChunkURLs(flags, nil)
	if len(defaultResolved) != 3 {
		t.Fatalf("len(defaultResolved) = %d, want 3", len(defaultResolved))
	}
	wantOrder := []string{LazyChunkVisBuffer, LazyChunkTAAU, LazyChunkElioSynth}
	for i, wantKey := range wantOrder {
		if defaultResolved[i].Spec.Key != wantKey || defaultResolved[i].URL != "/gosx/bootstrap-feature-scene3d-"+wantKey+".js" {
			t.Fatalf("defaultResolved[%d] = %+v, want key=%q", i, defaultResolved[i], wantKey)
		}
	}

	// Custom resolver returning empty string omits that feature cleanly.
	filtered := ResolveLazyChunkURLs(flags, func(spec LazyChunkSpec) string {
		if spec.Key == LazyChunkTAAU {
			return "   "
		}
		return "/cdn/" + spec.ChunkFile
	})
	if len(filtered) != 2 || filtered[0].Spec.Key != LazyChunkVisBuffer || filtered[1].Spec.Key != LazyChunkElioSynth {
		t.Fatalf("filtered = %+v", filtered)
	}

	// Repeated resolutions remain identical across 100 runs.
	first := FormatLazyChunkDataAttrs(defaultResolved)
	for i := 0; i < 100; i++ {
		got := FormatLazyChunkDataAttrs(ResolveLazyChunkURLs(flags, nil))
		if got != first {
			t.Fatalf("non-deterministic output on run %d: %q vs %q", i, got, first)
		}
	}
}

func TestLazyIslandProdDepsDoNotImportScene(t *testing.T) {
	out, err := exec.Command("go", "list", "-deps", "-f", "{{.ImportPath}}", ".").Output()
	if err != nil {
		t.Skipf("go list unavailable: %v", err)
	}
	for _, pkg := range strings.Fields(string(out)) {
		if pkg == "m31labs.dev/gosx/scene" {
			t.Fatalf("package island production dependencies must not import %s", pkg)
		}
	}
}

func TestLazyTypedEnvironmentHTMLAttrsFloatingOriginAreaLightsAndWBOIT(t *testing.T) {
	manifest := &buildmanifest.Manifest{}
	manifest.Runtime.BootstrapFeatureScene3D = buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.b1.js", Hash: "b1"}
	manifest.Runtime.BootstrapFeatureScene3DPostFXWebGPU = buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-postfx-webgpu.p1.js", Hash: "p1", Integrity: "sha384-postfx"}
	manifest.Runtime.Features = map[string]buildmanifest.HashedAsset{}
	for _, spec := range LazyChunkSpecs() {
		manifest.Runtime.Features[spec.FeatureName] = buildmanifest.HashedAsset{
			File:      "bootstrap-feature-" + spec.FeatureName + ".h1.js",
			Hash:      "h1",
			Integrity: "sha384-" + spec.Key,
		}
	}

	// Default scene emits zero Lazy and zero postfx-webgpu attrs.
	defaultProps := scene.Props{
		Graph: scene.NewGraph(scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}}),
	}.RawPropsJSON()
	rDefault := NewRenderer("main")
	if err := rDefault.ApplyBuildManifest(manifest, "/assets"); err != nil {
		t.Fatal(err)
	}
	rDefault.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(defaultProps)}, gosx.Text(""))
	defaultHTML := expandChunkFiles(gosx.RenderHTML(rDefault.BootstrapScript()))
	for _, spec := range LazyChunkSpecs() {
		if strings.Contains(defaultHTML, spec.DataAttr) {
			t.Fatalf("default HTML unexpectedly emitted %s", spec.DataAttr)
		}
	}
	if strings.Contains(defaultHTML, "data-gosx-scene3d-postfx-webgpu-url") {
		t.Fatal("default HTML unexpectedly emitted postfx-webgpu")
	}

	// Typed scene.Props with FloatingOrigin, AreaLights, GI, and WBOIT emits exact hashed URLs + SRI integrity.
	optedProps := scene.Props{
		Environment: scene.Environment{
			GI:             &scene.GIConfig{Enabled: true, CascadeCount: 4},
			FloatingOrigin: &scene.FloatingOriginConfig{Enabled: true, CellSize: 512},
			AreaLights:     []scene.AreaLight{{ID: "panel", Shape: scene.AreaLightShapeRect, Width: 2, Height: 1, Intensity: 3}},
		},
		PostFX: scene.PostFX{Effects: []scene.PostEffect{scene.WBOIT{}}},
	}.RawPropsJSON()
	rOpted := NewRenderer("main")
	if err := rOpted.ApplyBuildManifest(manifest, "/assets"); err != nil {
		t.Fatal(err)
	}
	rOpted.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(optedProps)}, gosx.Text(""))
	optedHTML := expandChunkFiles(gosx.RenderHTML(rOpted.BootstrapScript()))
	for _, want := range []string{
		`data-gosx-scene3d-hair-sss-url="/assets/runtime/bootstrap-feature-scene3d-hair-sss.h1.js"`,
		`data-gosx-scene3d-hair-sss-integrity="sha384-hair-sss"`,
		`data-gosx-scene3d-gpu-bvh-url="/assets/runtime/bootstrap-feature-scene3d-gpu-bvh.h1.js"`,
		`data-gosx-scene3d-gpu-bvh-integrity="sha384-gpu-bvh"`,
		`data-gosx-scene3d-gi-url="/assets/runtime/bootstrap-feature-scene3d-gi.h1.js"`,
		`data-gosx-scene3d-gi-integrity="sha384-gi"`,
		`data-gosx-scene3d-world-stream-url="/assets/runtime/bootstrap-feature-scene3d-world-stream.h1.js"`,
		`data-gosx-scene3d-world-stream-integrity="sha384-world-stream"`,
		`data-gosx-scene3d-postfx-webgpu-url="/assets/runtime/bootstrap-feature-scene3d-postfx-webgpu.p1.js"`,
		`data-gosx-scene3d-postfx-webgpu-integrity="sha384-postfx"`,
	} {
		if !strings.Contains(optedHTML, want) {
			t.Fatalf("opted-in HTML missing %s\nHTML:\n%s", want, optedHTML)
		}
	}
	if strings.Count(optedHTML, "data-gosx-scene3d-gpu-bvh-url") != 1 {
		t.Fatalf("expected gpu-bvh URL emitted once on feature-scene3d tag, got:\n%s", optedHTML)
	}
}
