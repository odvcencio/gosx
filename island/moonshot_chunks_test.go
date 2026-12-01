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

func TestMoonshotChunkSpecRegistry(t *testing.T) {
	specs := MoonshotChunkSpecs()
	wantKeys := scene.AllMoonshotFeatureKeys()
	if len(specs) != len(wantKeys) {
		t.Fatalf("len(MoonshotChunkSpecs()) = %d, want %d", len(specs), len(wantKeys))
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

		byKey, ok := LookupMoonshotChunkSpec(key)
		if !ok || byKey != spec {
			t.Fatalf("LookupMoonshotChunkSpec(%q) = (%+v, %v), want %+v", key, byKey, ok, spec)
		}
		byFeature, ok := LookupMoonshotChunkSpec(spec.FeatureName)
		if !ok || byFeature != spec {
			t.Fatalf("LookupMoonshotChunkSpec(%q) = (%+v, %v), want %+v", spec.FeatureName, byFeature, ok, spec)
		}
	}
	if _, ok := LookupMoonshotChunkSpec("unknown"); ok {
		t.Fatal("expected unknown feature key lookup to return false")
	}
}

func TestMoonshotZeroRegressionWireRuleForSimpleAndWaterScenes(t *testing.T) {
	// Zero/empty/all-false/unknown flag maps must return nil, emit 0 bytes, and
	// never invoke the resolver callback.
	for _, tc := range []struct {
		name  string
		flags map[string]bool
	}{
		{"nil", nil},
		{"empty", map[string]bool{}},
		{"all false", map[string]bool{"visbuffer": false, "vsm": false, "taau": false, "hair-sss": false, "gi": false, "pathtracer": false, "elio-vfx": false, "elio-synth": false}},
		{"unknown key only", map[string]bool{"not-a-moonshot-feature": true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			called := false
			resolved := ResolveMoonshotChunkURLs(tc.flags, func(spec MoonshotChunkSpec) string {
				called = true
				return "/unexpected/" + spec.ChunkFile
			})
			if called {
				t.Fatal("resolver must not be called when no Moonshot feature is enabled")
			}
			if len(resolved) != 0 {
				t.Fatalf("expected 0 resolved URLs, got %+v", resolved)
			}
			if attrs := FormatMoonshotChunkDataAttrs(resolved); len(attrs) != 0 {
				t.Fatalf("expected 0 extra wire bytes, got %q", attrs)
			}
		})
	}

	// Real simple scene (box + directional light) and /demos/water-like scene
	// must resolve 0 Moonshot URLs and emit 0 extra wire bytes.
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
		sceneFlags := scene.DetectMoonshotFeatures(payload.raw)
		if sceneFlags.Any() {
			t.Fatalf("%s: scene.DetectMoonshotFeatures unexpectedly enabled %+v", payload.name, sceneFlags)
		}
		islandFlags := DetectMoonshotChunkFlags(payload.raw)
		if len(islandFlags) != 0 {
			t.Fatalf("%s: island.DetectMoonshotChunkFlags unexpectedly enabled %+v", payload.name, islandFlags)
		}

		r := NewRenderer("main")
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(payload.raw)}, gosx.Text(""))
		flags := r.Scene3DMoonshotChunkFlags()
		if len(flags) != 0 {
			t.Fatalf("%s: Renderer.Scene3DMoonshotChunkFlags() = %+v, want empty", payload.name, flags)
		}
		if resolved := r.ResolveMoonshotChunks(flags); len(resolved) != 0 {
			t.Fatalf("%s: Renderer.ResolveMoonshotChunks() = %+v, want empty", payload.name, resolved)
		}
		var b strings.Builder
		r.writeMoonshotChunkURLs(&b, flags)
		if b.Len() != 0 {
			t.Fatalf("%s: expected 0 bytes from writeMoonshotChunkURLs, got %q", payload.name, b.String())
		}
		html := gosx.RenderHTML(gosx.Fragment(r.PreloadHints(), r.BootstrapScript()))
		for _, spec := range MoonshotChunkSpecs() {
			if strings.Contains(html, spec.ChunkFile) || strings.Contains(html, spec.DataAttr) {
				t.Fatalf("%s: HTML unexpectedly mentioned Moonshot chunk %s", payload.name, spec.ChunkFile)
			}
		}
	}
}

func TestMoonshotChunkResolutionParityAndManifestWiring(t *testing.T) {
	// Cross-check every individual feature between scene.DetectMoonshotFeatures
	// and island.DetectMoonshotChunkFlags + ResolveMoonshotChunkURLs.
	samples := []struct {
		key string
		raw string
	}{
		{MoonshotChunkVisBuffer, `{"visBuffer":{"enabled":true}}`},
		{MoonshotChunkVSM, `{"scene":{"vsm":{"enabled":true}}}`},
		{MoonshotChunkTAAU, `{"postEffects":[{"kind":"taau"}]}`},
		{MoonshotChunkHairSSS, `{"scene":{"hair-sss":{"enabled":true}}}`},
		{MoonshotChunkGI, `{"gi":{"enabled":true}}`},
		{MoonshotChunkPathTracer, `{"scene":{"pathTracer":{"enabled":true}}}`},
		{MoonshotChunkElioVFX, `{"scene":{"computeParticles":[{"elioVFX":{"enabled":true}}]}}`},
		{MoonshotChunkElioSynth, `{"scene":{"materials":[{"elioSynth":{"enabled":true}}]}}`},
	}

	manifest := &buildmanifest.Manifest{}
	manifest.Runtime.BootstrapFeatureScene3D = buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.base1.js", Hash: "base1"}
	manifest.Runtime.Features = map[string]buildmanifest.HashedAsset{}
	for _, spec := range MoonshotChunkSpecs() {
		manifest.Runtime.Features[spec.FeatureName] = buildmanifest.HashedAsset{
			File:      "bootstrap-feature-" + spec.FeatureName + ".h1.js",
			Hash:      "h1",
			Integrity: "sha384-" + spec.Key,
		}
	}

	for _, tc := range samples {
		t.Run(tc.key, func(t *testing.T) {
			sceneFlags := scene.DetectMoonshotFeatures([]byte(tc.raw))
			islandFlags := DetectMoonshotChunkFlags([]byte(tc.raw))
			if !reflect.DeepEqual(sceneFlags.EnabledKeys(), []string{tc.key}) {
				t.Fatalf("scene enabled keys = %v, want [%s]", sceneFlags.EnabledKeys(), tc.key)
			}
			if len(islandFlags) != 1 || !islandFlags[tc.key] {
				t.Fatalf("island flags = %+v, want only %q", islandFlags, tc.key)
			}

			r := NewRenderer("main")
			if err := r.ApplyBuildManifest(manifest, "/games/x/gosx/assets"); err != nil {
				t.Fatal(err)
			}
			r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(tc.raw)}, gosx.Text(""))

			resolved := r.ResolveMoonshotChunks(r.Scene3DMoonshotChunkFlags())
			if len(resolved) != 1 {
				t.Fatalf("len(resolved) = %d, want 1", len(resolved))
			}
			wantURL := "/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-" + tc.key + ".h1.js"
			if resolved[0].URL != wantURL || resolved[0].Integrity != "sha384-"+tc.key {
				t.Fatalf("resolved[0] = %+v, want URL=%q Integrity=%q", resolved[0], wantURL, "sha384-"+tc.key)
			}

			attrs := FormatMoonshotChunkDataAttrs(resolved)
			wantAttrs := ` data-gosx-scene3d-` + tc.key + `-url="` + wantURL + `" data-gosx-scene3d-` + tc.key + `-integrity="sha384-` + tc.key + `"`
			if attrs != wantAttrs {
				t.Fatalf("attrs = %q, want %q", attrs, wantAttrs)
			}
		})
	}
}

func TestMoonshotChunkResolutionFilteringAndDeterminism(t *testing.T) {
	flags := map[string]bool{
		MoonshotChunkElioSynth: true,
		MoonshotChunkVisBuffer: true,
		MoonshotChunkTAAU:      true,
		MoonshotChunkGI:        false,
	}

	// Nil resolver falls back to DefaultPath in canonical registry order.
	defaultResolved := ResolveMoonshotChunkURLs(flags, nil)
	if len(defaultResolved) != 3 {
		t.Fatalf("len(defaultResolved) = %d, want 3", len(defaultResolved))
	}
	wantOrder := []string{MoonshotChunkVisBuffer, MoonshotChunkTAAU, MoonshotChunkElioSynth}
	for i, wantKey := range wantOrder {
		if defaultResolved[i].Spec.Key != wantKey || defaultResolved[i].URL != "/gosx/bootstrap-feature-scene3d-"+wantKey+".js" {
			t.Fatalf("defaultResolved[%d] = %+v, want key=%q", i, defaultResolved[i], wantKey)
		}
	}

	// Custom resolver returning empty string omits that feature cleanly.
	filtered := ResolveMoonshotChunkURLs(flags, func(spec MoonshotChunkSpec) string {
		if spec.Key == MoonshotChunkTAAU {
			return "   "
		}
		return "/cdn/" + spec.ChunkFile
	})
	if len(filtered) != 2 || filtered[0].Spec.Key != MoonshotChunkVisBuffer || filtered[1].Spec.Key != MoonshotChunkElioSynth {
		t.Fatalf("filtered = %+v", filtered)
	}

	// Repeated resolutions remain identical across 100 runs.
	first := FormatMoonshotChunkDataAttrs(defaultResolved)
	for i := 0; i < 100; i++ {
		got := FormatMoonshotChunkDataAttrs(ResolveMoonshotChunkURLs(flags, nil))
		if got != first {
			t.Fatalf("non-deterministic output on run %d: %q vs %q", i, got, first)
		}
	}
}

func TestMoonshotIslandProdDepsDoNotImportScene(t *testing.T) {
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
