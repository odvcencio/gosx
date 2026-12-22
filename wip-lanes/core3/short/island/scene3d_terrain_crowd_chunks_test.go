package island

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/scene"
)

// terrainCrowdScenePage renders one Scene3D engine and returns the bootstrap
// markup. A non-nil manifest stands in for a production build.
func terrainCrowdScenePage(t *testing.T, manifest *buildmanifest.Manifest, props json.RawMessage) string {
	t.Helper()
	r := NewRenderer("main")
	if manifest != nil {
		r.ApplyBuildManifest(manifest, "/games/x/gosx/assets")
	}
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: props}, gosx.Text(""))
	return expandChunkFiles(gosx.RenderHTML(gosx.Fragment(r.PreloadHints(), r.BootstrapScript())))
}

func marshalSceneProps(t *testing.T, props scene.Props) json.RawMessage {
	t.Helper()
	data, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// The terrain and crowd chunks are content-gated: a page advertises each one
// only when a scene declares terrain (or wind, or scatter bands) or a crowd,
// and nothing fetches either eagerly.
func TestScene3DTerrainAndCrowdURLsAreContentGated(t *testing.T) {
	terrain := scene.Props{}
	terrain.Environment.Terrain = &scene.Terrain{Heightmap: scene.GenerateHeightmap(scene.TerrainNoise{Seed: 1, Columns: 9, Rows: 9}), Width: 64, HeightScale: 8}
	crowd := scene.Props{}
	crowd.Environment.Crowds = []scene.Crowd{{ID: "stand", Stands: []scene.CrowdStand{{ID: "north", Shape: scene.CrowdShapeBowl, HalfWidth: 20, HalfDepth: 12, Rows: 4}}}}
	plain := scene.Props{Graph: scene.NewGraph(scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}})}

	const terrainAttr, crowdAttr, webgpuCrowdAttr = `data-gosx-scene3d-terrain-url="/gosx/bootstrap-feature-scene3d-terrain.js"`, `data-gosx-scene3d-crowd-url="/gosx/bootstrap-feature-scene3d-crowd.js"`, `data-gosx-scene3d-webgpu-crowd-url="/gosx/bootstrap-feature-scene3d-webgpu-crowd.js"`
	for _, tc := range []struct {
		name           string
		props          json.RawMessage
		terrain, crowd bool
	}{
		{"terrain", marshalSceneProps(t, terrain), true, false},
		{"crowd", marshalSceneProps(t, crowd), false, true},
		{"plain", marshalSceneProps(t, plain), false, false},
		{"wind", json.RawMessage(`{"scene":{"environment":{"wind":{"speed":3}}}}`), true, false},
		{"scatter band", json.RawMessage(`{"instancedMeshes":[{"id":"grass","lodGroup":"meadow"}]}`), true, false},
		{"empty crowd list", json.RawMessage(`{"environment":{"crowds":[],"terrain":null}}`), false, false},
		{"invalid props", json.RawMessage(`{invalid`), false, false},
	} {
		markup := terrainCrowdScenePage(t, nil, tc.props)
		if got := strings.Contains(markup, terrainAttr); got != tc.terrain {
			t.Errorf("%s: terrain URL advertised = %v, want %v\n%s", tc.name, got, tc.terrain, markup)
		}
		if got := strings.Contains(markup, crowdAttr); got != tc.crowd {
			t.Errorf("%s: crowd URL advertised = %v, want %v\n%s", tc.name, got, tc.crowd, markup)
		}
		if got := strings.Contains(markup, webgpuCrowdAttr); got != tc.crowd {
			t.Errorf("%s: webgpu-crowd URL advertised = %v, want %v\n%s", tc.name, got, tc.crowd, markup)
		}
		for _, eager := range []string{`src="/gosx/bootstrap-feature-scene3d-terrain.js"`, `src="/gosx/bootstrap-feature-scene3d-crowd.js"`, `src="/gosx/bootstrap-feature-scene3d-webgpu-crowd.js"`, `href="/gosx/bootstrap-feature-scene3d-terrain.js"`, `href="/gosx/bootstrap-feature-scene3d-crowd.js"`, `href="/gosx/bootstrap-feature-scene3d-webgpu-crowd.js"`} {
			if strings.Contains(markup, eager) {
				t.Errorf("%s: the chunk must not load eagerly: %s", tc.name, eager)
			}
		}
	}
}

func TestAnimatedGLBInstancesAdvertiseWebGPUCrowdShader(t *testing.T) {
	t.Setenv("GOSX_STATIC_EXPORT", "1")
	const batches = `"instancedGLBMeshes":[{"src":"rig.glb","instances":[{},{"animation":"walk"}]}]`
	for _, tc := range []struct {
		name, props string
		want        bool
	}{
		{"animated instance", `{` + batches + `}`, true},
		{"nested", `{"scene":{` + batches + `}}`, true},
		{"static", `{"instancedGLBMeshes":[{"src":"rig.glb","instances":[{}]}]}`, false},
		{"ordinary model", `{"models":[{"src":"rig.glb","animation":"walk"}]}`, false},
		{"WebGL only", `{"forceWebGL":true,` + batches + `}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := NewRenderer("main")
			r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(tc.props)}, gosx.Text(""))
			markup := expandChunkFiles(gosx.RenderHTML(gosx.Fragment(r.PreloadHints(), r.BootstrapScript())))
			const path = "/gosx/bootstrap-feature-scene3d-webgpu-crowd.js"
			if strings.Contains(markup, `data-gosx-scene3d-webgpu-crowd-url="`+path+`"`) != tc.want {
				t.Errorf("expected WebGPU crowd URL advertised = %t", tc.want)
			}
			if strings.Contains(markup, `href="`+path+`"`) || strings.Contains(markup, `src="`+path+`"`) {
				t.Error("the crowd shader must remain lazy")
			}
			if strings.Contains(markup, "data-gosx-scene3d-crowd-url=") {
				t.Error("skinned instances do not need the environment crowd module")
			}
			raw, err := r.ManifestJSON()
			if err != nil {
				t.Fatal(err)
			}
			var manifest hydrate.Manifest
			if err := json.Unmarshal([]byte(raw), &manifest); err != nil {
				t.Fatal(err)
			}
			if url := manifest.LazyChunks["scene3d-webgpu-crowd"]; (url != "") != tc.want {
				t.Errorf("WebGPU crowd URL in lazy manifest = %q, want advertised = %t", url, tc.want)
			}
		})
	}
}

// A production build advertises the hashed manifest URL under the asset base
// path, with its integrity digest, so a page under a subpath and a static
// export both fetch the right file.
func TestScene3DTerrainAndCrowdURLsUseTheBuildManifest(t *testing.T) {
	manifest := &buildmanifest.Manifest{}
	manifest.Runtime.BootstrapFeatureScene3D = buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.base1.js", Hash: "base1"}
	manifest.Runtime.Features = map[string]buildmanifest.HashedAsset{
		"scene3d-terrain":      {File: "bootstrap-feature-scene3d-terrain.t1.js", Hash: "t1", Integrity: "sha384-terrain"},
		"scene3d-crowd":        {File: "bootstrap-feature-scene3d-crowd.c1.js", Hash: "c1", Integrity: "sha384-crowd"},
		"scene3d-webgpu-crowd": {File: "bootstrap-feature-scene3d-webgpu-crowd.wc1.js", Hash: "wc1", Integrity: "sha384-webgpu-crowd"},
	}
	markup := terrainCrowdScenePage(t, manifest, json.RawMessage(`{"scene":{"environment":{"terrain":{"width":64},"crowds":[{"id":"stand"}]}}}`))
	for _, want := range []string{
		`data-gosx-scene3d-terrain-url="/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-terrain.t1.js"`,
		`data-gosx-scene3d-terrain-integrity="sha384-terrain"`,
		`data-gosx-scene3d-crowd-url="/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-crowd.c1.js"`,
		`data-gosx-scene3d-crowd-integrity="sha384-crowd"`,
		`data-gosx-scene3d-webgpu-crowd-url="/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-webgpu-crowd.wc1.js"`,
		`data-gosx-scene3d-webgpu-crowd-integrity="sha384-webgpu-crowd"`,
	} {
		if !strings.Contains(markup, want) {
			t.Fatalf("missing %s in\n%s", want, markup)
		}
	}
}

// The ribbon chunk is content-gated like the terrain and crowd chunks: only a
// scene that declares a ribbon advertises it, and a production build gives the
// hashed manifest URL.
func TestScene3DRibbonURLIsContentGated(t *testing.T) {
	withRibbon := scene.Props{Graph: scene.NewGraph(scene.Ribbon{ID: "trail", Capacity: 8, HeadWidth: 0.2})}
	plain := scene.Props{Graph: scene.NewGraph(scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}})}
	const attr = `data-gosx-scene3d-ribbon-url="/gosx/bootstrap-feature-scene3d-ribbon.js"`
	for _, tc := range []struct {
		name  string
		props json.RawMessage
		want  bool
	}{
		{"ribbon node", marshalSceneProps(t, withRibbon), true},
		{"flat props", json.RawMessage(`{"ribbons":[{"id":"trail"}]}`), true},
		{"plain", marshalSceneProps(t, plain), false},
		{"empty list", json.RawMessage(`{"ribbons":[]}`), false},
	} {
		markup := terrainCrowdScenePage(t, nil, tc.props)
		if got := strings.Contains(markup, attr); got != tc.want {
			t.Errorf("%s: ribbon URL advertised = %v, want %v\n%s", tc.name, got, tc.want, markup)
		}
		if strings.Contains(markup, `src="/gosx/bootstrap-feature-scene3d-ribbon.js"`) || strings.Contains(markup, `href="/gosx/bootstrap-feature-scene3d-ribbon.js"`) {
			t.Errorf("%s: the ribbon chunk must not load eagerly", tc.name)
		}
	}
	manifest := &buildmanifest.Manifest{}
	manifest.Runtime.BootstrapFeatureScene3D = buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.base1.js", Hash: "base1"}
	manifest.Runtime.Features = map[string]buildmanifest.HashedAsset{
		"scene3d-ribbon": {File: "bootstrap-feature-scene3d-ribbon.r1.js", Hash: "r1", Integrity: "sha384-ribbon"},
	}
	markup := terrainCrowdScenePage(t, manifest, json.RawMessage(`{"ribbons":[{"id":"trail"}]}`))
	for _, want := range []string{
		`data-gosx-scene3d-ribbon-url="/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-ribbon.r1.js"`,
		`data-gosx-scene3d-ribbon-integrity="sha384-ribbon"`,
	} {
		if !strings.Contains(markup, want) {
			t.Fatalf("missing %s in\n%s", want, markup)
		}
	}
}

// The deformable chunk is content-gated like the ribbon chunk: only a scene
// that declares an enabled deformable advertises it, and a production build
// gives the hashed manifest URL.
func TestScene3DDeformableURLIsContentGated(t *testing.T) {
	withDeformable := scene.Props{
		Graph:       scene.NewGraph(scene.Mesh{ID: "cape", Geometry: scene.BoxGeometry{Width: 1, Height: 2, Depth: 0.05}}),
		Deformables: []scene.Deformable{{ID: "cape-sim", TargetObjectID: "cape"}},
	}
	disabled := scene.Props{
		Graph:       scene.NewGraph(scene.Mesh{ID: "cape", Geometry: scene.BoxGeometry{Width: 1, Height: 2, Depth: 0.05}}),
		Deformables: []scene.Deformable{{ID: "cape-sim", TargetObjectID: "cape", Enabled: scene.Bool(false)}},
	}
	plain := scene.Props{Graph: scene.NewGraph(scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}})}
	const attr = `data-gosx-scene3d-deformable-url="/gosx/bootstrap-feature-scene3d-deformable.js"`
	for _, tc := range []struct {
		name  string
		props json.RawMessage
		want  bool
	}{
		{"deformable prop", marshalSceneProps(t, withDeformable), true},
		{"flat props", json.RawMessage(`{"deformables":[{"id":"cape-sim","targetObjectId":"cape"}]}`), true},
		{"disabled", marshalSceneProps(t, disabled), false},
		{"plain", marshalSceneProps(t, plain), false},
		{"empty list", json.RawMessage(`{"deformables":[]}`), false},
	} {
		markup := terrainCrowdScenePage(t, nil, tc.props)
		if got := strings.Contains(markup, attr); got != tc.want {
			t.Errorf("%s: deformable URL advertised = %v, want %v\n%s", tc.name, got, tc.want, markup)
		}
		if strings.Contains(markup, `src="/gosx/bootstrap-feature-scene3d-deformable.js"`) || strings.Contains(markup, `href="/gosx/bootstrap-feature-scene3d-deformable.js"`) {
			t.Errorf("%s: the deformable chunk must not load eagerly", tc.name)
		}
	}
	manifest := &buildmanifest.Manifest{}
	manifest.Runtime.BootstrapFeatureScene3D = buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.base1.js", Hash: "base1"}
	manifest.Runtime.Features = map[string]buildmanifest.HashedAsset{
		"scene3d-deformable": {File: "bootstrap-feature-scene3d-deformable.d1.js", Hash: "d1", Integrity: "sha384-deformable"},
	}
	markup := terrainCrowdScenePage(t, manifest, json.RawMessage(`{"deformables":[{"id":"cape-sim","targetObjectId":"cape"}]}`))
	for _, want := range []string{
		`data-gosx-scene3d-deformable-url="/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-deformable.d1.js"`,
		`data-gosx-scene3d-deformable-integrity="sha384-deformable"`,
	} {
		if !strings.Contains(markup, want) {
			t.Fatalf("missing %s in\n%s", want, markup)
		}
	}
}

func TestScene3DWaterControlFormsAndDOMRegionsURLsAreContentGated(t *testing.T) {
	withWater := scene.Props{Graph: scene.NewGraph(scene.WaterSystem{ID: "pool"})}
	plain := scene.Props{Graph: scene.NewGraph(scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}})}
	const (
		waterAttr      = `data-gosx-scene3d-webgpu-water-url="/gosx/bootstrap-feature-scene3d-webgpu-water.js"`
		formsAttr      = `data-gosx-scene3d-control-forms-url="/gosx/bootstrap-feature-scene3d-control-forms.js"`
		domRegionsAttr = `data-gosx-scene3d-dom-regions-url="/gosx/bootstrap-feature-scene3d-dom-regions.js"`
	)
	for _, tc := range []struct {
		name          string
		props         json.RawMessage
		water, domReg bool
	}{
		{"typed water", marshalSceneProps(t, withWater), true, false},
		{"flat water", json.RawMessage(`{"waterSystems":[{"id":"pool"}]}`), true, false},
		{"nested water", json.RawMessage(`{"scene":{"waterSystems":[{"id":"pool"}]}}`), true, false},
		{"scene3dRules", json.RawMessage(`{"scene3dRules":[{"target":"shader","uniform":"u"}]}`), false, true},
		{"nested scene3dBindings", json.RawMessage(`{"scene":{"scene3dBindings":[{"target":"shader","uniform":"u"}]}}`), false, true},
		{"cssUniforms", json.RawMessage(`{"cssUniforms":{"u":"--v"}}`), false, true},
		{"postEffects domRegions", json.RawMessage(`{"postEffects":[{"kind":"customPost","domRegions":{"selector":".card"}}]}`), false, true},
		{"plain", marshalSceneProps(t, plain), false, false},
		{"empty water and rules", json.RawMessage(`{"waterSystems":[],"scene3dRules":[],"cssUniforms":{}}`), false, false},
		{"invalid", json.RawMessage(`{invalid`), false, false},
	} {
		markup := terrainCrowdScenePage(t, nil, tc.props)
		if got := strings.Contains(markup, waterAttr); got != tc.water {
			t.Errorf("%s: webgpu-water advertised = %v, want %v\n%s", tc.name, got, tc.water, markup)
		}
		if got := strings.Contains(markup, formsAttr); got != tc.water {
			t.Errorf("%s: control-forms advertised = %v, want %v\n%s", tc.name, got, tc.water, markup)
		}
		if got := strings.Contains(markup, domRegionsAttr); got != tc.domReg {
			t.Errorf("%s: dom-regions advertised = %v, want %v\n%s", tc.name, got, tc.domReg, markup)
		}
		for _, eager := range []string{
			`src="/gosx/bootstrap-feature-scene3d-webgpu-water.js"`,
			`src="/gosx/bootstrap-feature-scene3d-control-forms.js"`,
			`src="/gosx/bootstrap-feature-scene3d-dom-regions.js"`,
		} {
			if strings.Contains(markup, eager) {
				t.Errorf("%s: chunk must not load eagerly: %s", tc.name, eager)
			}
		}
		r := NewRenderer("main")
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: tc.props}, gosx.Text(""))
		gates := r.Scene3DChunkGates()
		if gates["webgpu-water"] != tc.water || gates["control-forms"] != tc.water || gates["dom-regions"] != tc.domReg {
			t.Errorf("%s: Scene3DChunkGates() mismatch: %#v", tc.name, gates)
		}
	}
	manifest := &buildmanifest.Manifest{}
	manifest.Runtime.BootstrapFeatureScene3D = buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.base1.js", Hash: "base1"}
	manifest.Runtime.Features = map[string]buildmanifest.HashedAsset{
		"scene3d-webgpu-water":  {File: "bootstrap-feature-scene3d-webgpu-water.w1.js", Hash: "w1", Integrity: "sha384-water"},
		"scene3d-control-forms": {File: "bootstrap-feature-scene3d-control-forms.cf1.js", Hash: "cf1", Integrity: "sha384-forms"},
		"scene3d-dom-regions":   {File: "bootstrap-feature-scene3d-dom-regions.dr1.js", Hash: "dr1", Integrity: "sha384-domreg"},
	}
	markup := terrainCrowdScenePage(t, manifest, json.RawMessage(`{"scene":{"waterSystems":[{"id":"pool"}],"scene3dRules":[{"target":"shader","uniform":"u"}]}}`))
	for _, want := range []string{
		`data-gosx-scene3d-webgpu-water-url="/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-webgpu-water.w1.js"`,
		`data-gosx-scene3d-webgpu-water-integrity="sha384-water"`,
		`data-gosx-scene3d-control-forms-url="/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-control-forms.cf1.js"`,
		`data-gosx-scene3d-control-forms-integrity="sha384-forms"`,
		`data-gosx-scene3d-dom-regions-url="/games/x/gosx/assets/runtime/bootstrap-feature-scene3d-dom-regions.dr1.js"`,
		`data-gosx-scene3d-dom-regions-integrity="sha384-domreg"`,
	} {
		if !strings.Contains(markup, want) {
			t.Fatalf("missing %s in\n%s", want, markup)
		}
	}
}
