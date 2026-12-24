package scene

import (
	"bytes"
	"encoding/json"
	"log"
	"math"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene/capability"
)

func TestLazyFeaturesStandardScenesAreAllFalse(t *testing.T) {
	simpleBoxProps := Props{
		Width:  800,
		Height: 600,
		Graph: NewGraph(
			Mesh{ID: "box", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}},
			DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.2, Direction: Vec3(2, 4, 3)},
		),
	}
	simpleBoxJSON := simpleBoxProps.RawPropsJSON()

	// /demos/water-like scene: WaterSystem, elio computeBackend, selena materialBackend,
	// ComputeGraphs, Selena ShaderLayout, Environment with ACES + fog, DirectionalLight.
	waterDemoLikeProps := Props{
		Width:        1280,
		Height:       760,
		PreferWebGPU: Bool(true),
		Environment: Environment{
			AmbientColor:     "#a8cfda",
			AmbientIntensity: 0.16,
			Exposure:         1.06,
			ToneMapping:      "aces",
			FogColor:         "#030b12",
			FogDensity:       0.012,
		},
		ComputeGraphs: []ComputeGraph{
			{
				ID:     "water-sim",
				Module: map[string]any{"kernels": map[string]any{"step": map[string]any{}}},
			},
		},
		Graph: NewGraph(
			Mesh{
				ID:       "duck",
				Geometry: BoxGeometry{Width: 0.5, Height: 0.5, Depth: 0.5},
				Material: StandardMaterial{Color: "#ffcc00", Roughness: 0.4},
			},
			DirectionalLight{ID: "sun", Intensity: 1.4, Direction: Vec3(1.4, 2.8, -1.6)},
		),
	}
	waterLikeJSON := waterDemoLikeProps.RawPropsJSON()

	// Also test realistic raw /demos/water wire JSON including waterSystems,
	// computeBackend="elio", materialBackend="selena", and existing v0.61 features
	// (TAA{Upscale: true}, SMAA, GPUDriven, ComputeParticles).
	existingV061Props := Props{
		GPUDriven: &GPUDriven{Occlusion: true},
		PostFX: PostFX{
			Effects: []PostEffect{
				TAA{HistoryWeight: 0.9, ClampGamma: 1.0, DepthThreshold: 0.01, Upscale: true},
				SMAA{},
			},
		},
		Graph: NewGraph(
			DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: Vec3(1, 2, 3)},
			ComputeParticles{ID: "sparks", Count: 256, ComputeWGSL: "@compute @workgroup_size(64) fn main() {}"},
		),
	}

	cases := []struct {
		name string
		raw  []byte
	}{
		{"nil", nil},
		{"empty", []byte("")},
		{"whitespace", []byte("   \n\t ")},
		{"null", []byte("null")},
		{"empty object", []byte("{}")},
		{"array", []byte("[]")},
		{"invalid json", []byte("{invalid")},
		{"simple box + directional light (Props)", simpleBoxJSON},
		{"simple box + directional light (flat JSON)", []byte(`{"objects":[{"id":"box","kind":"box"}],"lights":[{"kind":"directional","intensity":1}]}`)},
		{"simple box + directional light (IR JSON)", []byte(`{"scene":{"objects":[{"id":"box","kind":"box"}],"lights":[{"kind":"directional","intensity":1}]}}`)},
		{"demos/water-like Props", waterLikeJSON},
		{"demos/water wire payload", []byte(`{"preferWebGPU":true,"scene":{"waterSystems":[{"id":"water-main","computeBackend":"elio","materialBackend":"selena","resolution":256}],"computeGraphs":[{"id":"water-main"}],"materials":[{"id":"duck","shaderLayout":{"context":["lightDir"]},"customUniforms":{"water":"gosx:water:water-main:state"}}],"lights":[{"kind":"directional"}]}}`)},
		{"v0.61 TAA upscale + SMAA + GPUDriven + ComputeParticles + DirectionalLight", existingV061Props.RawPropsJSON()},
		{"explicit disabled configs", []byte(`{"visBuffer":{"enabled":false,"hiZOcclusion":true},"vsm":{"enabled":false},"taau":{"enabled":false},"hairSSS":{"enabled":false},"gi":{"enabled":false},"pathTracer":{"enabled":false},"elioVFX":{"enabled":false},"elioSynth":{"enabled":false}}`)},
		{"empty config objects", []byte(`{"visBuffer":{},"vsm":{},"taau":{},"hairSSS":{},"gi":{},"pathTracer":{},"elioVFX":{},"elioSynth":{}}`)},
		{"null and false shorthands", []byte(`{"visBuffer":null,"vsm":false,"taau":null,"hairSSS":false,"gi":null,"pathTracer":false,"elioVFX":null,"elioSynth":false}`)},
		{"disabled taau postEffect", []byte(`{"scene":{"postEffects":[{"kind":"taau","enabled":false},{"kind":"taa","upscale":true}]}}`)},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			flags := DetectLazyFeatures(tc.raw)
			if flags.Any() {
				t.Fatalf("expected all-false LazyFeatureFlags, got %+v (keys=%v)", flags, flags.EnabledKeys())
			}
			if keys := flags.EnabledKeys(); keys != nil {
				t.Fatalf("expected nil EnabledKeys, got %v", keys)
			}
			for _, key := range AllLazyFeatureKeys() {
				if flags.Has(key) {
					t.Fatalf("expected Has(%q) == false", key)
				}
			}
		})
	}
}

func TestLazyFeaturesIndividualOptInAndConfigContracts(t *testing.T) {
	cases := []struct {
		name      string
		flatJSON  string
		irJSON    string
		wantKey   string
		checkFlag func(LazyFeatureFlags) bool
		checkCfg  func(t *testing.T, f LazyFeatures)
	}{
		{
			name:     "visbuffer",
			flatJSON: `{"visBuffer":{"enabled":true,"meshletMaxVertices":64,"meshletMaxTriangles":32}}`,
			irJSON:   `{"scene":{"visBuffer":{"enabled":true,"meshletMaxVertices":64,"meshletMaxTriangles":32}}}`,
			wantKey:  LazyFeatureVisBuffer,
			checkFlag: func(f LazyFeatureFlags) bool {
				return f.VisBuffer
			},
			checkCfg: func(t *testing.T, f LazyFeatures) {
				t.Helper()
				if !f.VisBuffer.IsEnabled() || f.VisBuffer.MeshletMaxVertices != 64 || f.VisBuffer.MeshletMaxTriangles != 32 {
					t.Fatalf("unexpected VisBufferConfig: %+v", f.VisBuffer)
				}
			},
		},
		{
			name:     "vsm",
			flatJSON: `{"vsm":{"enabled":true,"virtualResolution":8192,"pageSize":128,"physicalPages":1024,"staticPageCache":true,"clipmapLevels":4}}`,
			irJSON:   `{"scene":{"vsm":{"enabled":true,"virtualResolution":8192,"pageSize":128,"physicalPages":1024,"staticPageCache":true,"clipmapLevels":4}}}`,
			wantKey:  LazyFeatureVSM,
			checkFlag: func(f LazyFeatureFlags) bool {
				return f.VSM
			},
			checkCfg: func(t *testing.T, f LazyFeatures) {
				t.Helper()
				if !f.VSM.IsEnabled() || f.VSM.VirtualResolution != 8192 || f.VSM.PageSize != 128 || f.VSM.PhysicalPages != 1024 || !f.VSM.StaticPageCache || f.VSM.ClipmapLevels != 4 {
					t.Fatalf("unexpected VSMConfig: %+v", f.VSM)
				}
			},
		},
		{
			name:     "taau",
			flatJSON: `{"taau":{"enabled":true,"renderScale":0.67,"reactiveMask":true,"historyWeight":0.92,"sharpness":0.25}}`,
			irJSON:   `{"scene":{"taau":{"enabled":true,"renderScale":0.67,"reactiveMask":true,"historyWeight":0.92,"sharpness":0.25}}}`,
			wantKey:  LazyFeatureTAAU,
			checkFlag: func(f LazyFeatureFlags) bool {
				return f.TAAU
			},
			checkCfg: func(t *testing.T, f LazyFeatures) {
				t.Helper()
				if !f.TAAU.IsEnabled() || f.TAAU.RenderScale != 0.67 || !f.TAAU.ReactiveMask || f.TAAU.HistoryWeight != 0.92 || f.TAAU.Sharpness != 0.25 {
					t.Fatalf("unexpected TAAUConfig: %+v", f.TAAU)
				}
			},
		},
		{
			name:     "hair-sss",
			flatJSON: `{"hairSSS":{"enabled":true,"hairMarschner":true,"subsurface":true,"ltcAreaLights":true,"scatterRadius":1.5,"sampleCount":16}}`,
			irJSON:   `{"scene":{"hair-sss":{"enabled":true,"hairMarschner":true,"subsurface":true,"ltcAreaLights":true,"scatterRadius":1.5,"sampleCount":16}}}`,
			wantKey:  LazyFeatureHairSSS,
			checkFlag: func(f LazyFeatureFlags) bool {
				return f.HairSSS
			},
			checkCfg: func(t *testing.T, f LazyFeatures) {
				t.Helper()
				if !f.HairSSS.IsEnabled() || !f.HairSSS.HairMarschner || !f.HairSSS.Subsurface || !f.HairSSS.LTCAreaLights || f.HairSSS.ScatterRadius != 1.5 || f.HairSSS.SampleCount != 16 {
					t.Fatalf("unexpected HairSSSConfig: %+v", f.HairSSS)
				}
			},
		},
		{
			name:     "gi",
			flatJSON: `{"gi":{"enabled":true,"mode":"hybrid","cascadeCount":6,"probeSpacing":2.0,"raysPerProbe":128,"hysteresis":0.95,"indirectStrength":1.1}}`,
			irJSON:   `{"scene":{"gi":{"enabled":true,"mode":"hybrid","cascadeCount":6,"probeSpacing":2.0,"raysPerProbe":128,"hysteresis":0.95,"indirectStrength":1.1}}}`,
			wantKey:  LazyFeatureGI,
			checkFlag: func(f LazyFeatureFlags) bool {
				return f.GI
			},
			checkCfg: func(t *testing.T, f LazyFeatures) {
				t.Helper()
				if !f.GI.IsEnabled() || f.GI.Mode != "hybrid" || f.GI.CascadeCount != 6 || f.GI.ProbeSpacing != 2.0 || f.GI.RaysPerProbe != 128 || f.GI.Hysteresis != 0.95 || f.GI.IndirectStrength != 1.1 {
					t.Fatalf("unexpected GIConfig: %+v", f.GI)
				}
			},
		},
		{
			name:     "pathtracer",
			flatJSON: `{"pathTracer":{"enabled":true,"maxBounces":6,"samplesPerPixel":2,"maxFrames":256,"restirDI":true,"restirGI":true,"svgf":true}}`,
			irJSON:   `{"scene":{"pathTracer":{"enabled":true,"maxBounces":6,"samplesPerPixel":2,"maxFrames":256,"restirDI":true,"restirGI":true,"svgf":true}}}`,
			wantKey:  LazyFeaturePathTracer,
			checkFlag: func(f LazyFeatureFlags) bool {
				return f.PathTracer
			},
			checkCfg: func(t *testing.T, f LazyFeatures) {
				t.Helper()
				if !f.PathTracer.IsEnabled() || f.PathTracer.MaxBounces != 6 || f.PathTracer.SamplesPerPixel != 2 || f.PathTracer.MaxFrames != 256 || !f.PathTracer.ReSTIRDI || !f.PathTracer.ReSTIRGI || !f.PathTracer.SVGF {
					t.Fatalf("unexpected PathTracerConfig: %+v", f.PathTracer)
				}
			},
		},
		{
			name:     "elio-vfx",
			flatJSON: `{"elioVFX":{"enabled":true,"maxParticles":65536,"depthCollision":true,"sdfCollision":true,"ribbonTrails":true,"xpbdCloth":true,"indirectCulling":true}}`,
			irJSON:   `{"scene":{"elio-vfx":{"enabled":true,"maxParticles":65536,"depthCollision":true,"sdfCollision":true,"ribbonTrails":true,"xpbdCloth":true,"indirectCulling":true}}}`,
			wantKey:  LazyFeatureElioVFX,
			checkFlag: func(f LazyFeatureFlags) bool {
				return f.ElioVFX
			},
			checkCfg: func(t *testing.T, f LazyFeatures) {
				t.Helper()
				if !f.ElioVFX.IsEnabled() || f.ElioVFX.MaxParticles != 65536 || !f.ElioVFX.DepthCollision || !f.ElioVFX.SDFCollision || !f.ElioVFX.RibbonTrails || !f.ElioVFX.XPBDCloth || !f.ElioVFX.IndirectCulling {
					t.Fatalf("unexpected ElioVFXConfig: %+v", f.ElioVFX)
				}
			},
		},
		{
			name:     "elio-synth",
			flatJSON: `{"elioSynth":{"enabled":true,"resolution":1024,"format":"rgba8unorm","generateMips":true,"normalMap":true,"ormMap":true}}`,
			irJSON:   `{"scene":{"elio-synth":{"enabled":true,"resolution":1024,"format":"rgba8unorm","generateMips":true,"normalMap":true,"ormMap":true}}}`,
			wantKey:  LazyFeatureElioSynth,
			checkFlag: func(f LazyFeatureFlags) bool {
				return f.ElioSynth
			},
			checkCfg: func(t *testing.T, f LazyFeatures) {
				t.Helper()
				if !f.ElioSynth.IsEnabled() || f.ElioSynth.Resolution != 1024 || f.ElioSynth.Format != "rgba8unorm" || !f.ElioSynth.GenerateMips || !f.ElioSynth.NormalMap || !f.ElioSynth.ORMMap {
					t.Fatalf("unexpected ElioSynthConfig: %+v", f.ElioSynth)
				}
			},
		},
	}

	for _, tc := range cases {
		for _, shape := range []struct {
			label string
			raw   string
		}{
			{"flat", tc.flatJSON},
			{"ir", tc.irJSON},
		} {
			t.Run(tc.name+"/"+shape.label, func(t *testing.T) {
				parsed := ParseLazyFeatures([]byte(shape.raw))
				if !tc.checkFlag(parsed.Flags) {
					t.Fatalf("expected flag %q true, got %+v", tc.wantKey, parsed.Flags)
				}
				if got := parsed.Flags.EnabledKeys(); !reflect.DeepEqual(got, []string{tc.wantKey}) {
					t.Fatalf("EnabledKeys() = %v, want [%s]", got, tc.wantKey)
				}
				if !parsed.Flags.Has(tc.wantKey) {
					t.Fatalf("Has(%q) = false", tc.wantKey)
				}
				tc.checkCfg(t, parsed)
			})
		}
	}
}

func TestLazyFeaturesShorthandAndNodeLevelOptIns(t *testing.T) {
	shorthands := []struct {
		raw  string
		want string
	}{
		{`{"visBuffer":true}`, LazyFeatureVisBuffer},
		{`{"vsm":true}`, LazyFeatureVSM},
		{`{"taau":true}`, LazyFeatureTAAU},
		{`{"postEffects":[{"kind":"taau"}]}`, LazyFeatureTAAU},
		{`{"scene":{"postFX":[{"kind":"taau"}]}}`, LazyFeatureTAAU},
		{`{"hairSSS":true}`, LazyFeatureHairSSS},
		{`{"scene":{"materials":[{"hairSSS":{"enabled":true}}]}}`, LazyFeatureHairSSS},
		{`{"gi":true}`, LazyFeatureGI},
		{`{"pathTracer":true}`, LazyFeaturePathTracer},
		{`{"elioVFX":true}`, LazyFeatureElioVFX},
		{`{"scene":{"computeParticles":[{"elioVFX":{"enabled":true}}]}}`, LazyFeatureElioVFX},
		{`{"elioSynth":true}`, LazyFeatureElioSynth},
		{`{"scene":{"objects":[{"elioSynth":{"enabled":true}}]}}`, LazyFeatureElioSynth},
	}

	for _, tc := range shorthands {
		flags := DetectLazyFeatures([]byte(tc.raw))
		if got := flags.EnabledKeys(); !reflect.DeepEqual(got, []string{tc.want}) {
			t.Fatalf("%s: EnabledKeys() = %v, want [%s]", tc.raw, got, tc.want)
		}
	}
}

func TestLazyFeaturesMergeOrderAndDeterminism(t *testing.T) {
	a := DetectLazyFeatures([]byte(`{"visBuffer":true,"taau":true,"elioSynth":true}`))
	b := DetectLazyFeatures([]byte(`{"scene":{"vsm":true,"gi":true}}`))
	merged := a.Merge(b)

	want := []string{
		LazyFeatureVisBuffer,
		LazyFeatureVSM,
		LazyFeatureTAAU,
		LazyFeatureGI,
		LazyFeatureElioSynth,
	}
	if got := merged.EnabledKeys(); !reflect.DeepEqual(got, want) {
		t.Fatalf("merged.EnabledKeys() = %v, want %v", got, want)
	}

	// Nil IsEnabled checks must never panic.
	if (*VisBufferConfig)(nil).IsEnabled() ||
		(*VSMConfig)(nil).IsEnabled() ||
		(*TAAUConfig)(nil).IsEnabled() ||
		(*HairSSSConfig)(nil).IsEnabled() ||
		(*GPUBVHConfig)(nil).IsEnabled() ||
		(*GIConfig)(nil).IsEnabled() ||
		(*PathTracerConfig)(nil).IsEnabled() ||
		(*ElioVFXConfig)(nil).IsEnabled() ||
		(*ElioSynthConfig)(nil).IsEnabled() ||
		(*FloatingOriginConfig)(nil).IsEnabled() ||
		(*WorldStreamConfig)(nil).IsEnabled() ||
		(*PipelineIDBCacheConfig)(nil).IsEnabled() ||
		(*SWRasterConfig)(nil).IsEnabled() ||
		(*RadianceCascadesConfig)(nil).IsEnabled() ||
		(*OpticsConfig)(nil).IsEnabled() {
		t.Fatal("nil config pointer must report IsEnabled() == false")
	}

	// Verify deterministic output across 100 repeated parses.
	payload, err := json.Marshal(map[string]any{
		"visBuffer":        VisBufferConfig{Enabled: true, HybridSW: true, TileClassify: true},
		"vsm":              VSMConfig{Enabled: true, PageSize: 128},
		"taau":             TAAUConfig{Enabled: true, RenderScale: 0.75},
		"hairSSS":          HairSSSConfig{Enabled: true, HairMarschner: true},
		"gpuBVH":           GPUBVHConfig{Enabled: true, MaxTriangles: 100000, RefitDynamic: true},
		"gi":               GIConfig{Enabled: true, Mode: "ddgi", RadianceCascades: true},
		"pathTracer":       PathTracerConfig{Enabled: true, SVGF: true, NeuralDenoise: true, DenoiseModel: "/denoise.mll"},
		"elioVFX":          ElioVFXConfig{Enabled: true, XPBDCloth: true},
		"elioSynth":        ElioSynthConfig{Enabled: true, Resolution: 512},
		"worldStream":      WorldStreamConfig{Enabled: true, CellSize: 512},
		"pipelineIDBCache": PipelineIDBCacheConfig{Enabled: true, MaxEntries: 64},
		"swRaster":         SWRasterConfig{Enabled: true},
		"optics":           OpticsConfig{Enabled: true},
		"studioIBL":        StudioIBLConfig{Enabled: true},
		"planarReflector":  PlanarReflectorConfig{Enabled: true},
		"selenaEffect":     SelenaEffectConfig{Enabled: true},
		"gpuDriven":        GPUDrivenConfig{Enabled: true},
		"foliage":          FoliageConfig{Enabled: true},
		"waterWakes":       WaterWakesConfig{Enabled: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	first := ParseLazyFeatures(payload)
	if !reflect.DeepEqual(first.Flags.EnabledKeys(), AllLazyFeatureKeys()) {
		t.Fatalf("all-enabled keys mismatch: %v vs %v", first.Flags.EnabledKeys(), AllLazyFeatureKeys())
	}
	for i := 0; i < 100; i++ {
		next := ParseLazyFeatures(payload)
		if !reflect.DeepEqual(next, first) {
			t.Fatalf("iteration %d produced non-deterministic parse: %+v vs %+v", i, next, first)
		}
	}
}

func TestLazyTypedEnvironmentAndPropsSceneIRZeroOverheadAndRoundTrip(t *testing.T) {
	// 1. Default scene and explicitly-disabled lazy structs emit zero extra bytes.
	baseProps := Props{
		Width:  800,
		Height: 600,
		Environment: Environment{
			AmbientColor:     "#ffffff",
			AmbientIntensity: 0.25,
		},
		Graph: NewGraph(Mesh{ID: "cube", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}}),
	}
	disabledProps := baseProps
	disabledProps.Environment.VisBuffer = &VisBufferConfig{Enabled: false}
	disabledProps.Environment.VSM = &VSMConfig{Enabled: false, VirtualResolution: 4096}
	disabledProps.Environment.GI = &GIConfig{Enabled: false, CascadeCount: 4}
	disabledProps.Environment.PathTracer = &PathTracerConfig{Enabled: false, MaxBounces: 4}
	disabledProps.Environment.TAAU = &TAAUConfig{Enabled: false, RenderScale: 0.5}
	disabledProps.Environment.HairSSS = &HairSSSConfig{Enabled: false, HairMarschner: true}
	disabledProps.Environment.GPUBVH = &GPUBVHConfig{Enabled: false}
	disabledProps.Environment.ElioVFX = &ElioVFXConfig{Enabled: false, MaxParticles: 1024}
	disabledProps.Environment.ElioSynth = &ElioSynthConfig{Enabled: false, Resolution: 256}
	disabledProps.Environment.FloatingOrigin = &FloatingOriginConfig{Enabled: false, CellSize: 512}
	disabledProps.Environment.WorldStream = &WorldStreamConfig{Enabled: false, CellSize: 512}
	disabledProps.Environment.PipelineIDBCache = &PipelineIDBCacheConfig{Enabled: false, MaxEntries: 32}
	disabledProps.Environment.SWRaster = &SWRasterConfig{Enabled: false}
	disabledProps.Environment.RadianceCascades = &RadianceCascadesConfig{Enabled: false, CascadeCount: 4}
	disabledProps.VisBuffer = &VisBufferConfig{Enabled: false}

	baseBytes, err := json.Marshal(baseProps)
	if err != nil {
		t.Fatal(err)
	}
	disabledBytes, err := json.Marshal(disabledProps)
	if err != nil {
		t.Fatal(err)
	}
	if string(baseBytes) != string(disabledBytes) {
		t.Fatalf("disabled Lazy configs leaked bytes:\nbase:     %s\ndisabled: %s", baseBytes, disabledBytes)
	}
	if DetectLazyFeatures(disabledBytes).Any() {
		t.Fatalf("disabled Lazy configs triggered feature detection: %+v", DetectLazyFeatures(disabledBytes))
	}
	if !(Environment{VisBuffer: &VisBufferConfig{Enabled: false}}).sceneIR().IsZero() {
		t.Fatal("disabled Lazy Environment must lower to IsZero() == true")
	}

	// 2. Populated Environment + AreaLights round-trips cleanly through SceneIR JSON & LegacyProps.
	enabledProps := Props{
		Environment: Environment{
			ToneMapping: "agx",
			VisBuffer:   &VisBufferConfig{Enabled: true, MeshletMaxVertices: 64, MeshletMaxTriangles: 124, HybridSW: true, TileClassify: true},
			VSM:         &VSMConfig{Enabled: true, VirtualResolution: 8192, PageSize: 128, PhysicalPages: 512, StaticPageCache: true},
			GI:          &GIConfig{Enabled: true, Mode: "hybrid", CascadeCount: 4, ProbeSpacing: 2.0, RaysPerProbe: 64, RadianceCascades: true},
			PathTracer:  &PathTracerConfig{Enabled: true, MaxBounces: 4, SamplesPerPixel: 2, MaxFrames: 128, ReSTIRDI: true, SVGF: true, NeuralDenoise: true, DenoiseModel: "/denoise.mll"},
			TAAU:        &TAAUConfig{Enabled: true, RenderScale: 0.67, ReactiveMask: true, Sharpness: 0.3},
			HairSSS:     &HairSSSConfig{Enabled: true, HairMarschner: true, Subsurface: true, LTCAreaLights: true, ScatterRadius: 1.2},
			GPUBVH:      &GPUBVHConfig{Enabled: true, MaxTriangles: 200000, RefitDynamic: true},
			ElioVFX:     &ElioVFXConfig{Enabled: true, MaxParticles: 32768, RibbonTrails: true, XPBDCloth: true},
			ElioSynth: &ElioSynthConfig{
				Enabled: true, Resolution: 1024, GenerateMips: true, NormalMap: true, ORMMap: true,
				Recipes: []any{
					map[string]any{"name": "basalt", "resolution": []int{256, 256}, "seed": 7},
				},
			},
			FloatingOrigin:   &FloatingOriginConfig{Enabled: true, CellSize: 512, ShiftThreshold: 1024, Hysteresis: 128, SnapToCell: true},
			WorldStream:      &WorldStreamConfig{Enabled: true, ManifestURI: "/world/cells.gws", CellSize: 512, LoadRadius: 2048},
			PipelineIDBCache: &PipelineIDBCacheConfig{Enabled: true, DBName: "gosx-pipelines", MaxEntries: 128},
			SWRaster:         &SWRasterConfig{Enabled: true},
			RadianceCascades: &RadianceCascadesConfig{Enabled: true, CascadeCount: 6},
			StudioIBL:        &StudioIBLConfig{Enabled: true},
			PlanarReflector:  &PlanarReflectorConfig{Enabled: true},
			SelenaEffect:     &SelenaEffectConfig{Enabled: true},
			GPUDriven:        &GPUDrivenConfig{Enabled: true},
			Foliage:          &FoliageConfig{Enabled: true},
			WaterWakes:       &WaterWakesConfig{Enabled: true},
			AreaLights: []AreaLight{
				{
					ID:         "key-panel",
					Shape:      AreaLightShapeRect,
					Position:   Vec3(0, 3, 2),
					Direction:  Vec3(0, -0.5, -0.86),
					Tangent:    Vec3(1, 0, 0),
					Width:      2.5,
					Height:     1.25,
					Color:      "#fff4e0",
					Intensity:  4.5,
					CastShadow: true,
					TwoSided:   false,
				},
				{
					ID:        "rim-tube",
					Shape:     AreaLightShapeTube,
					Position:  Vec3(-2, 2, -1),
					Normal:    Vec3(1, 0, 0),
					Tangent:   Vec3(0, 1, 0),
					Width:     1.8,
					Radius:    0.08,
					Color:     "#80d0ff",
					Intensity: 2.0,
					TwoSided:  true,
				},
			},
		},
	}

	ir := enabledProps.SceneIR()
	irBytes, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	var decodedIR SceneIR
	if err := json.Unmarshal(irBytes, &decodedIR); err != nil {
		t.Fatalf("unmarshal SceneIR: %v", err)
	}
	if !decodedIR.Environment.VisBuffer.IsEnabled() || !decodedIR.Environment.VSM.IsEnabled() ||
		!decodedIR.Environment.GI.IsEnabled() || !decodedIR.Environment.PathTracer.IsEnabled() ||
		!decodedIR.Environment.TAAU.IsEnabled() || !decodedIR.Environment.HairSSS.IsEnabled() ||
		!decodedIR.Environment.GPUBVH.IsEnabled() || !decodedIR.Environment.ElioVFX.IsEnabled() ||
		!decodedIR.Environment.ElioSynth.IsEnabled() || !decodedIR.Environment.FloatingOrigin.IsEnabled() ||
		!decodedIR.Environment.WorldStream.IsEnabled() || !decodedIR.Environment.PipelineIDBCache.IsEnabled() {
		t.Fatalf("SceneIR round-trip lost enabled lazy config: %+v", decodedIR.Environment)
	}
	if len(decodedIR.Environment.AreaLights) != 2 || decodedIR.Environment.AreaLights[1].Shape != AreaLightShapeTube || decodedIR.Environment.AreaLights[1].Radius != 0.08 {
		t.Fatalf("SceneIR round-trip lost AreaLights: %+v", decodedIR.Environment.AreaLights)
	}
	if len(decodedIR.Environment.ElioSynth.Recipes) != 1 {
		t.Fatalf("SceneIR round-trip lost ElioSynth.Recipes: %+v", decodedIR.Environment.ElioSynth)
	}

	rawProps := enabledProps.RawPropsJSON()
	parsed := ParseLazyFeatures(rawProps)
	if !reflect.DeepEqual(parsed.Flags.EnabledKeys(), AllLazyFeatureKeys()) {
		t.Fatalf("ParseLazyFeatures(Props.RawPropsJSON) = %v, want %v", parsed.Flags.EnabledKeys(), AllLazyFeatureKeys())
	}
	if len(parsed.AreaLights) != 2 {
		t.Fatalf("expected 2 AreaLights parsed, got %d", len(parsed.AreaLights))
	}

	// Verify top-level Props fields lower into SceneIR.Environment as well.
	topProps := Props{
		VisBuffer:      &VisBufferConfig{Enabled: true},
		FloatingOrigin: &FloatingOriginConfig{Enabled: true, CellSize: 256},
		AreaLights:     []AreaLight{{ID: "disk", Shape: AreaLightShapeDisk, Radius: 0.75, Intensity: 3.0}},
	}
	topIR := topProps.SceneIR()
	if !topIR.Environment.VisBuffer.IsEnabled() || !topIR.Environment.FloatingOrigin.IsEnabled() || len(topIR.Environment.AreaLights) != 1 {
		t.Fatalf("expected top-level Props fields to lower into SceneIR.Environment: %+v", topIR.Environment)
	}
	if _, ok := topProps.LegacyProps()["scene"].(map[string]any)["environment"]; !ok {
		t.Fatal("expected LegacyProps().scene.environment to contain lowered Lazy fields")
	}
}

func TestRectAreaLightLoadsLTCWithoutEnablingSSS(t *testing.T) {
	for _, src := range []string{`{"lights":[{"kind":"rect-area"}]}`, `{"scene":{"lights":[{"kind":"point"},{"kind":"rect-area"}]}}`} {
		got := ParseLazyFeatures([]byte(src))
		if !got.Flags.HairSSS || got.HairSSS != nil || len(got.AreaLights) > 0 {
			t.Errorf("rectangle must request the table alone, got %+v", got)
		}
	}
	if DetectLazyFeatures([]byte(`{"lights":[{"kind":"spot"}]}`)).HairSSS {
		t.Fatal("spot light requested LTC")
	}
}

func TestPathTracerOnlyLoadsNeuralChunkForActiveModel(t *testing.T) {
	for _, raw := range []string{
		`{"pathTracer":{"enabled":true,"neuralDenoise":true}}`,
		`{"pathTracer":{"enabled":true,"denoiseModel":"m.mll"}}`,
		`{"pathTracer":{"enabled":false,"neuralDenoise":true,"denoiseModel":"m.mll"}}`,
	} {
		if DetectLazyFeatures([]byte(raw)).NeuralML {
			t.Errorf("inactive model requested the ML chunk for %s", raw)
		}
	}
	raw := []byte(`{"environment":{"pathTracer":{"enabled":true,"neuralDenoise":true,"denoiseModel":"m.mll"}}}`)
	if !DetectLazyFeatures(raw).Map()[LazyFeatureNeuralML] {
		t.Fatal("denoiser did not request the ML chunk")
	}
}

func TestPipelineWarmupDescriptorsOnlyEmitWhenSet(t *testing.T) {
	defaultJSON, err := json.Marshal(Props{})
	if err != nil {
		t.Fatal(err)
	}
	if string(defaultJSON) != "{}" {
		t.Fatalf("unset pipeline warmup leaked bytes: %s", defaultJSON)
	}
	props := Props{PipelineWarmup: []PipelineWarmupDescriptor{{"label": "gbuffer", "variant": "wide"}}}
	data, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	if got, ok := decoded["pipelineWarmup"].([]any); !ok || len(got) != 1 {
		t.Fatalf("pipeline warmup descriptors did not round-trip: %s", data)
	}
}

func TestNewEnvironmentLazyConfigs(t *testing.T) {
	features := ParseLazyFeatures([]byte(`{"environment":{"gpuDriven":{"enabled":true},"foliage":{"enabled":true},"waterWakes":{"enabled":true}}}`))
	if !features.Flags.Has(LazyFeatureGPUDriven) || !features.Flags.Has(LazyFeatureFoliage) || !features.Flags.Has(LazyFeatureWaterWakes) {
		t.Fatalf("new environment lazy flags missing: %+v", features.Flags)
	}
	if !features.GPUDriven.IsEnabled() || !features.Foliage.IsEnabled() || !features.WaterWakes.IsEnabled() {
		t.Fatalf("new environment configs not preserved: %+v", features)
	}
	disabled := ParseLazyFeatures([]byte(`{"environment":{"gpuDriven":{"enabled":false},"foliage":false,"waterWakes":{}}}`))
	if disabled.Flags.Has(LazyFeatureGPUDriven) || disabled.Flags.Has(LazyFeatureFoliage) || disabled.Flags.Has(LazyFeatureWaterWakes) {
		t.Fatalf("disabled environment configs requested lazy chunks: %+v", disabled.Flags)
	}
}

func TestLazyFeatureFrontierChunkRequests(t *testing.T) {
	for _, raw := range []string{
		`{}`,
		`{"scene":{"objects":[{"id":"cube","kind":"box"}],"environment":{"toneMapping":"aces"}}}`,
	} {
		if flags := DetectLazyFeatures([]byte(raw)); flags.Any() {
			t.Errorf("unset frontier features requested chunks: %v", flags.EnabledKeys())
		}
	}

	cases := []struct {
		name string
		raw  string
		want []string
	}{
		{"software raster config", `{"scene":{"swRaster":{"enabled":true}}}`, []string{LazyFeatureVisBuffer, LazyFeatureSWRaster}},
		{"software raster visbuffer mode", `{"scene":{"visBuffer":{"enabled":false,"hybridSW":true}}}`, []string{LazyFeatureVisBuffer, LazyFeatureSWRaster}},
		{"visibility buffer tile classify", `{"scene":{"visBuffer":{"enabled":false,"tileClassify":true}}}`, []string{LazyFeatureVisBufferTile}},
		{"GI radiance cascades", `{"scene":{"gi":{"enabled":false,"radianceCascades":true}}}`, []string{LazyFeatureRadianceCascades}},
		{"radiance cascades config", `{"scene":{"radianceCascades":{"enabled":true}}}`, []string{LazyFeatureRadianceCascades}},
		{"optics config", `{"scene":{"optics":{"enabled":true}}}`, []string{LazyFeatureOptics}},
		{"agx tone mapping", `{"scene":{"toneMapping":"agx"}}`, []string{LazyFeatureOptics}},
		{"PBR neutral tone mapping", `{"environment":{"toneMapping":"pbr-neutral"}}`, []string{LazyFeatureOptics}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := DetectLazyFeatures([]byte(tc.raw)).EnabledKeys()
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("requested keys = %v, want exactly %v", got, tc.want)
			}
		})
	}
}

// Settings of the effect features that a browser reads must survive lowering.
func TestEffectSettingsReachTheSceneIR(t *testing.T) {
	floor := 0.0
	stone := SynthTexture("stone")
	ir := Props{
		Environment: Environment{
			ElioVFX: &ElioVFXConfig{
				Enabled: true, Position: Vec3(1, 2, 3), Radius: Zero, Rate: 120, Color: "tomato",
				Gravity: Vec3(0, -1, 0), Floor: &floor, DepthCollision: true, SDFCollision: true,
				RibbonTrails: true, XPBDCloth: true, Cloth: ElioCloth{Columns: 8, Color: "#123456"}, IndirectCulling: true,
			},
			ElioSynth: &ElioSynthConfig{Enabled: true, Resolution: 256, Format: "rgba16float", NormalMap: true, ORMMap: true},
		},
		Graph: NewGraph(
			Mesh{ID: "dressed", Geometry: BoxGeometry{}, Material: StandardMaterial{Texture: stone, RoughnessMap: "/own.png"}},
			Mesh{ID: "plain", Geometry: BoxGeometry{}, Material: StandardMaterial{Texture: "/wall.png"}},
			ComputeParticles{ID: "sparks", Count: 4, Material: ParticleMaterial{}},
			Decal{ID: "hidden", Opacity: Zero},
			Decal{ID: "unset"},
		),
	}.SceneIR()
	wire, err := json.Marshal(ir.Environment)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`"position":{"x":1,"y":2,"z":3}`, `"radius":1e-30`, `"rate":120`, `"color":"tomato"`, `"gravity":{"y":-1}`, `"floor":0`,
		`"depthCollision":true`, `"sdfCollision":true`, `"ribbonTrails":true`, `"xpbdCloth":true`, `"columns":8`, `"indirectCulling":true`,
		`"resolution":256`, `"format":"rgba16float"`, `"generateMips":false`, `"normalMap":true`, `"ormMap":true`,
	} {
		if !strings.Contains(string(wire), want) {
			t.Errorf("environment lacks %s: %s", want, wire)
		}
	}
	dressed, plain := ir.Objects[0], ir.Objects[1]
	if dressed.NormalMap != stone || dressed.MetalnessMap != stone || dressed.OcclusionMap != stone || dressed.RoughnessMap != "/own.png" {
		t.Errorf("recipe maps = %q %q %q %q", dressed.NormalMap, dressed.RoughnessMap, dressed.MetalnessMap, dressed.OcclusionMap)
	}
	if plain.NormalMap != "" || plain.RoughnessMap != "" {
		t.Errorf("a plain texture gained recipe maps: %+v", plain)
	}
	// scene.Zero hides a decal; an unset opacity stays opaque.
	for i, want := range []float64{0, 1} {
		if got := ir.Objects[2+i].Opacity; got == nil || math.Abs(*got-want) > 1e-6 {
			t.Errorf("decal %s opacity = %v, want %g", ir.Objects[2+i].ID, got, want)
		}
	}
	if ir.BackendCaps == nil || !slices.Contains(ir.BackendCaps.Degraded[capability.BackendWebGL], capability.FeatureElioVFX) {
		t.Errorf("WebGL is not told about elio-vfx: %+v", ir.BackendCaps)
	}
}

// A species too dense to place is left out, and the server says so.
func TestScatterTooDenseSaysSo(t *testing.T) {
	var out bytes.Buffer
	log.SetOutput(&out)
	defer log.SetOutput(os.Stderr)
	flat := &Terrain{Heightmap: &Heightmap{Columns: 2, Rows: 2, Data: []uint16{0, 0, 0, 0}}, Width: 1000}
	s := Scatter{Terrain: flat, Species: []ScatterSpecies{{Name: "moss", Density: 100, LODs: []ScatterLOD{{Geometry: BoxGeometry{}}}}}}
	if placed := len(s.Placements()); placed != 0 || !strings.Contains(out.String(), `"moss" is left out`) {
		t.Fatalf("placed %d, logged %q", placed, out.String())
	}
}

func TestBareElioSynthTurnsEveryMapOn(t *testing.T) {
	cfg := ParseLazyFeatures(json.RawMessage(`{"scene":{"environment":{"elioSynth":true}}}`)).ElioSynth
	if cfg == nil || !cfg.GenerateMips || !cfg.NormalMap || !cfg.ORMMap {
		t.Fatalf("elioSynth: true = %+v", cfg)
	}
}

func TestSynthTextureWithoutSynthSaysSo(t *testing.T) {
	for name, config := range map[string]*ElioSynthConfig{"none": nil, "off": {}} {
		var out bytes.Buffer
		log.SetOutput(&out)
		defer log.SetOutput(os.Stderr)
		props := Props{
			Environment: Environment{ElioSynth: config},
			Graph:       NewGraph(Mesh{ID: name, Geometry: BoxGeometry{}, Material: StandardMaterial{NormalMap: SynthTexture("stone-" + name)}}),
		}
		props.SceneIR()
		if !strings.Contains(out.String(), "elio-synth://stone-"+name) {
			t.Errorf("synth %s: logged %q", name, out.String())
		}
	}
}

// A traced setting must reach the browser with the value the author gave, and
// the scene must say which renderers go without it.
func TestTracedSettingsArriveAndAreReported(t *testing.T) {
	for _, c := range []struct {
		name    string
		env     Environment
		want    []string // substrings of the lowered scene
		feature capability.Feature
	}{
		{"path tracer switches off", Environment{PathTracer: &PathTracerConfig{Enabled: true, MaxFrames: -1}},
			[]string{`"restirDI":false`, `"restirGI":false`, `"svgf":false`, `"maxFrames":-1`}, capability.FeaturePathTracing},
		{"path tracer switches on", Environment{PathTracer: &PathTracerConfig{Enabled: true, ReSTIRDI: true, ReSTIRGI: true, SVGF: true}},
			[]string{`"restirDI":true`, `"restirGI":true`, `"svgf":true`}, capability.FeaturePathTracing},
		{"global illumination", Environment{GI: &GIConfig{Enabled: true, Mode: GIModeRadianceCascades, IndirectStrength: Zero, Hysteresis: Zero}},
			[]string{`"mode":"radiance-cascades"`, `"indirectStrength":1e-30`, `"hysteresis":1e-30`}, capability.FeatureGlobalIllumination},
		{"tree", Environment{GPUBVH: &GPUBVHConfig{Enabled: true, MaxTriangles: 10, RefitDynamic: true}},
			[]string{`"maxTriangles":10`, `"refitDynamic":true`}, capability.FeatureGPUBVH},
		{"sharpening off", Environment{TAAU: &TAAUConfig{Enabled: true, Sharpness: Zero}},
			[]string{`"sharpness":1e-30`}, ""},
	} {
		props := Props{Environment: c.env, Graph: NewGraph(Mesh{ID: "box", Geometry: CubeGeometry{Size: 1}})}
		raw, err := json.Marshal(props)
		if err != nil {
			t.Fatal(err)
		}
		for _, want := range c.want {
			if !strings.Contains(string(raw), want) {
				t.Errorf("%s: the scene lacks %s: %s", c.name, want, raw)
			}
		}
		if c.feature == "" {
			continue
		}
		caps := props.SceneIR().BackendCaps
		if caps == nil || !slices.Contains(caps.Degraded[capability.BackendWebGL], c.feature) ||
			slices.Contains(caps.Degraded[capability.BackendWebGPU], c.feature) {
			t.Errorf("%s: want %s degraded on WebGL2 only, got %+v", c.name, c.feature, caps)
		}
	}
}
