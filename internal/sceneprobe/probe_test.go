package sceneprobe

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/scenechunks"
)

func TestProbeSkipsGeometryAndRecordsPresence(t *testing.T) {
	p := Decode(json.RawMessage(`{"preferCanvas":true,"scene":{"points":[{"positions":[` + strings.Repeat("1,", 1000) + `1],"compressedPositions":null}],"instancedMeshes":[{}]}}`))
	if p.Err != nil {
		t.Fatal(p.Err)
	}
	if !p.ComputeChunk || !p.DecompressChunk || p.WebGPU || p.WebGL {
		t.Fatalf("wrong decisions: %+v", p)
	}
	if p.Scene.Points[0].CompressedPositions.Truthy {
		t.Fatal("null must be false for startup gates")
	}
}

func TestJSONTruthiness(t *testing.T) {
	for _, raw := range []string{"null", "false", "0", "-0", "0.0", `""`} {
		if TruthyJSON(json.RawMessage(raw)) {
			t.Errorf("%s is false", raw)
		}
	}
	for _, raw := range []string{"true", "1", "-1", "[]", "{}", `"0"`} {
		if !TruthyJSON(json.RawMessage(raw)) {
			t.Errorf("%s is true", raw)
		}
	}
}

func TestMalformedOptionalFieldKeepsIndependentReaders(t *testing.T) {
	p := Decode(json.RawMessage(`{"timelines":true,"controlZoom":"bad","poster":"/scene.png","scene":{"models":[{"src":"/model.glb","textureDescriptors":{"BaseColor":{"URI":"/texture.ktx2"}}}]}}`))
	if p.Err == nil || p.PreloadErr != nil || p.ChunkErr != nil || p.PosterErr != nil {
		t.Fatal("malformed flag affected another reader")
	}
	if !p.Timelines || p.ControlZoom || p.Poster != "/scene.png" || p.ComputeChunk || p.DecompressChunk || p.Scene.Models[0].Src != "/model.glb" || p.Scene.Models[0].Textures()[0] != "/texture.ktx2" {
		t.Fatalf("fallback changed decisions: %+v", p)
	}
	// An unrelated malformed field must not drop independent feature
	// requirements the legacy fallback readers do not cover.
	p = Decode(json.RawMessage(`{"controlZoom":"bad","textAtlases":[{}]}`))
	if p.Err == nil {
		t.Fatal("expected zoom decode error")
	}
	if !p.NeedsTextAtlases() {
		t.Fatal("malformed controlZoom dropped TextAtlases requirement")
	}
}

func TestProbePreservesLegacyNormalization(t *testing.T) {
	for _, tc := range []struct {
		raw     string
		gpu, gl bool
	}{
		{`{}`, true, true},
		{`{"preferWebGL":false}`, true, false},
		{`{"preferCanvas":true}`, false, false},
		{`{"forceWebGL":true,"preferCanvas":true}`, false, true},
		{`{"requireWebGL":true,"preferWebGL":false}`, false, true},
		{`{"backendCaps":{"capable":["WeBgPu","WEBGL2"]}}`, true, true},
		{`{"backendCaps":{"capable":[]}}`, false, false},
		{`{"backendCaps":{"capable":["webgl2"]},"scene":{"backendCaps":{"capable":["WEBGPU"]}}}`, true, false},
	} {
		p := Decode(json.RawMessage(tc.raw))
		if p.Err != nil || p.WebGPU != tc.gpu || p.WebGL != tc.gl {
			t.Errorf("%s: backends = (%v, %v), error = %v", tc.raw, p.WebGPU, p.WebGL, p.Err)
		}
	}
	p := Decode(json.RawMessage(`{"poster":" /poster.png ","posterAlt":" padded alt ","scene":{"objects":[{"texture":"/fallback.png","normalMap":"/normal.png","textureDescriptors":{"BASECOLOR":{"URI":" /base.ktx2 "},"NoRmAl":{"uri":" \t "}}}]}}`))
	if p.Err != nil || p.Poster != "/poster.png" || p.PosterAlt != " padded alt " {
		t.Fatalf("poster normalization changed: %+v", p)
	}
	textures := p.Scene.Objects[0].Textures()
	if textures[0] != " /base.ktx2 " || textures[1] != "/normal.png" {
		t.Fatalf("texture descriptor case/empty fallback changed: %q", textures)
	}
}

func TestNeedsSelenaLightingReadsMaterialLayouts(t *testing.T) {
	for raw, want := range map[string]bool{
		`{}`: false,
		`{"scene":{"objects":[{"shaderLayout":{"context":["cameraPos","sunDir","sunColor","ambient"]}}]}}`: false,
		`{"scene":{"objects":[{"shaderLayout":{"context":["resolution","spheres"]}}]}}`:                    false,
		`{"scene":{"objects":[{"shaderLayout":{"context":["cameraPos","lights","lightCount"]}}]}}`:         true,
		`{"scene":{"points":[{"shaderLayout":{"context":["fog"]}}]}}`:                                      true,
		`{"objects":[{"shaderLayout":{"textures":[{"name":"shadowMap1","engine":"shadowMap1"}]}}]}`:        true,
		`{"scene":{"instancedMeshes":[{"shaderLayout":{"textures":[{"name":"albedo"}]}}]}}`:                false,
	} {
		if got := Decode(json.RawMessage(raw)).NeedsSelenaLighting(); got != want {
			t.Errorf("%s: NeedsSelenaLighting = %v, want %v", raw, got, want)
		}
	}
	var nilProbe *Probe
	if nilProbe.NeedsSelenaLighting() {
		t.Fatal("nil probe needs lighting")
	}
}

func TestNeedsSelenaDataTextureReadsLayoutsAndReferences(t *testing.T) {
	for raw, want := range map[string]bool{
		`{}`: false,
		`{"scene":{"objects":[{"shaderLayout":{"textures":[{"name":"albedo"}]}}]}}`:                                                      false,
		`{"scene":{"objects":[{"shaderLayout":{"textures":[{"name":"albedo","format":"rgba8unorm"}]}}]}}`:                                false,
		`{"scene":{"objects":[{"shaderLayout":{"textures":[{"name":"spectrum","format":"r16float"}]}}]}}`:                                true,
		`{"scene":{"objects":[{"shaderLayout":{"textures":[{"name":"t","format":"rgba32float"}]}}]}}`:                                    true,
		`{"scene":{"objects":[{"shaderLayout":{"textures":[{"name":"t","sampleMode":"load"}]}}]}}`:                                       true,
		`{"objects":[{"shaderLayout":{"textures":[{"name":"t","sampleMode":"both"}]}}]}`:                                                 true,
		`{"scene":{"points":[{"customUniforms":{"spectrum":"gosx:data:spectrum"}}]}}`:                                                    true,
		`{"scene":{"instancedMeshes":[{"customUniforms":{"spectrum":{"resource":" gosx:data:a/b "}}}]}}`:                                 true,
		`{"scene":{"objects":[{"customUniforms":{"radiance":"gosx:environment:radiance","gain":[1,2]}}]}}`:                               false,
		`{"scene":{"objects":[{"shaderLayout":{"textures":[{"name":"s","engine":"shadowMap0"}]},"customUniforms":{"tint":[1,0,0,1]}}]}}`: false,
	} {
		if got := Decode(json.RawMessage(raw)).NeedsSelenaDataTexture(); got != want {
			t.Errorf("%s: NeedsSelenaDataTexture = %v, want %v", raw, got, want)
		}
	}
	var nilProbe *Probe
	if nilProbe.NeedsSelenaDataTexture() {
		t.Fatal("nil probe needs a data texture")
	}
}

func TestNeedsShaderWarmupAndTextAtlasesReadBothShapes(t *testing.T) {
	for raw, want := range map[string][2]bool{
		`{}`: {false, false},
		`{"shaderWarmup":null,"textAtlases":null}`:                     {false, false},
		`{"shaderWarmup":{"materials":[]}}`:                            {true, false},
		`{"scene":{"textAtlases":[{"id":"numbers"}]}}`:                 {false, true},
		`{"shaderWarmup":{"materials":[]},"textAtlases":[{"id":"a"}]}`: {true, true},
		`{"pipelineWarmup":[{"wgsl":""}]}`:                             {true, false},
		`{"scene":{"pipelineWarmup":[{"wgsl":""}]}}`:                   {true, false},
	} {
		probe := Decode(json.RawMessage(raw))
		if got := [2]bool{probe.NeedsShaderWarmup(), probe.NeedsTextAtlases()}; got != want {
			t.Errorf("%s: warm-up, text atlases = %v, want %v", raw, got, want)
		}
	}
	var nilProbe *Probe
	if nilProbe.NeedsShaderWarmup() || nilProbe.NeedsTextAtlases() {
		t.Fatal("a nil probe needs no opt-in chunk")
	}
}

func TestProbeNeedsDepthFX(t *testing.T) {
	cases := map[string]bool{
		`{}`:                                  false,
		`{"postEffects":[{"kind":"bloom"}]}`:  false,
		`{"postEffects":[{"kind":"decals"}]}`: true,
		`{"postFX":[{"kind":"motionBlur"}]}`:  true,
		`{"scene":{"postEffects":[{"kind":"bloom"},{"kind":"decals"}]}}`: true,
		`{"postFX":{"effects":[{"kind":"decals"}]}}`:                     false,
		`{"postEffects":[null,7,{"kind":3}]}`:                            false,
	}
	for raw, want := range cases {
		p := Decode(json.RawMessage(raw))
		if p.Err != nil {
			t.Fatalf("%s: decode: %v", raw, p.Err)
		}
		if got := p.NeedsDepthFX(); got != want {
			t.Errorf("%s: NeedsDepthFX = %v, want %v", raw, got, want)
		}
	}
}

// Only a scene that lists an smaa effect fetches the SMAA chunk; FXAA and TAA
// do not, and neither does a scene with no post chain.
func TestProbeNeedsSMAA(t *testing.T) {
	cases := map[string]bool{
		`{}`:                                false,
		`{"postEffects":[{"kind":"fxaa"}]}`: false,
		`{"postFX":[{"kind":"taa"}]}`:       false,
		`{"postEffects":[{"kind":"smaa"}]}`: true,
		`{"postFX":[{"kind":"toneMapping"},{"kind":"smaa"}]}`: true,
		`{"scene":{"postEffects":[{"kind":"smaa"}]}}`:         true,
		`{"postEffects":[null,7,{"kind":3}]}`:                 false,
	}
	for raw, want := range cases {
		p := Decode(json.RawMessage(raw))
		if p.Err != nil {
			t.Fatalf("%s: decode: %v", raw, p.Err)
		}
		if got := p.NeedsSMAA(); got != want {
			t.Errorf("%s: NeedsSMAA = %v, want %v", raw, got, want)
		}
	}
	var nilProbe *Probe
	if nilProbe.NeedsSMAA() {
		t.Fatal("a nil probe needs no SMAA chunk")
	}
}

// The terrain chunk serves Environment.Terrain, Environment.Wind and scatter
// level-of-detail bands; the crowd chunk serves a non-empty Environment.Crowds.
// Both props shapes count, and empty or null values do not.
func TestNeedsTerrainAndCrowdsReadBothShapes(t *testing.T) {
	for raw, want := range map[string][2]bool{
		`{}`: {false, false},
		`{"environment":{"terrain":null,"wind":null,"crowds":null}}`:          {false, false},
		`{"environment":{"crowds":[]},"instancedMeshes":[{"lodGroup":""}]}`:   {false, false},
		`{"environment":{"crowds":{"id":"a"}}}`:                               {false, false},
		`{"environment":{"terrain":{"size":64}}}`:                             {true, false},
		`{"scene":{"environment":{"wind":{"speed":2}}}}`:                      {true, false},
		`{"scene":{"instancedMeshes":[{"id":"grass","lodGroup":"meadow"}]}}`:  {true, false},
		`{"scene":{"environment":{"crowds":[{"id":"north"}]}}}`:               {false, true},
		`{"environment":{"terrain":{"size":64},"crowds":[ {"id":"stand"} ]}}`: {true, true},
		`{"scene":{"objects":[{"id":"box","kind":"box","lodGroup":"x"}]}}`:    {false, false},
	} {
		probe := Decode(json.RawMessage(raw))
		if probe.Err != nil {
			t.Fatalf("%s: decode: %v", raw, probe.Err)
		}
		if got := [2]bool{probe.NeedsTerrain(), probe.NeedsCrowds()}; got != want {
			t.Errorf("%s: terrain, crowds = %v, want %v", raw, got, want)
		}
	}
	var nilProbe *Probe
	if nilProbe.NeedsTerrain() || nilProbe.NeedsCrowds() {
		t.Fatal("a nil probe needs no terrain or crowd chunk")
	}
}

func TestNeedsTerrainTilesReadsBothShapes(t *testing.T) {
	for raw, want := range map[string]bool{
		`{}`:                               false,
		`{"environment":{"terrain":null}}`: false,
		`{"environment":{"terrain":{"size":64}}}`:                       false,
		`{"environment":{"terrain":{"tiles":[]}}}`:                      false,
		`{"environment":{"terrain":{"tiles":[{"id":"t0"}]}}}`:           true,
		`{"scene":{"environment":{"terrain":{"tiles":[]}}}}`:            false,
		`{"scene":{"environment":{"terrain":{"tiles":[{"id":"t0"}]}}}}`: true,
	} {
		probe := Decode(json.RawMessage(raw))
		if probe.Err != nil {
			t.Fatalf("%s: decode: %v", raw, probe.Err)
		}
		if got := probe.NeedsTerrainTiles(); got != want {
			t.Errorf("%s: NeedsTerrainTiles() = %v, want %v", raw, got, want)
		}
	}
	var nilProbe *Probe
	if nilProbe.NeedsTerrainTiles() {
		t.Fatal("a nil probe needs no terrain-tiles chunk")
	}
}

func TestProbeNeedsPostFX(t *testing.T) {
	// want: NeedsPostFX (both backends' chunks), NeedsWebGPUPostFX.
	cases := map[string][2]bool{
		`{}`:                                                                              {false, false},
		`{"postEffects":[{"kind":"bloom"}]}`:                                              {false, false},
		`{"postEffects":[{"kind":"decals"}]}`:                                             {false, false},
		`{"postEffects":[{"kind":"taa"}]}`:                                                {true, true},
		`{"postFX":[{"kind":"dof"}]}`:                                                     {true, true},
		`{"postEffects":[{"kind":"motionBlur"}]}`:                                         {false, true},
		`{"scene":{"postFX":[{"kind":"motionBlur"}]}}`:                                    {false, true},
		`{"environment":{"autoExposure":{}}}`:                                             {true, true},
		`{"environment":{"autoExposure":null}}`:                                           {false, false},
		`{"scene":{"environment":{"autoExposure":{"key":0.2}}}}`:                          {true, true},
		`{"environment":{"volumetricFog":{"enabled":true}}}`:                              {false, true},
		`{"environment":{"volumetricFog":{"enabled":false}}}`:                             {false, false},
		`{"environment":{"volumetricFog":null}}`:                                          {false, false},
		`{"scene":{"environment":{"volumetricFog":{"enabled":true,"baseDensity":0.02}}}}`: {false, true},
		`{"postEffects":[{"kind":"volumetricFog"}]}`:                                      {false, true},
		`{"scene":{"postEffects":[{"kind":"bloom"},{"kind":"taa"}]}}`:                     {true, true},
		`{"postFX":{"effects":[{"kind":"taa"}]}}`:                                         {false, false},
		`{"postEffects":[null,7,{"kind":3}]}`:                                             {false, false},
	}
	for raw, want := range cases {
		p := Decode(json.RawMessage(raw))
		if p.Err != nil {
			t.Fatalf("%s: decode: %v", raw, p.Err)
		}
		if got := [2]bool{p.NeedsPostFX(), p.NeedsWebGPUPostFX()}; got != want {
			t.Errorf("%s: NeedsPostFX, NeedsWebGPUPostFX = %v, want %v", raw, got, want)
		}
	}
	var nilProbe *Probe
	if nilProbe.NeedsPostFX() || nilProbe.NeedsWebGPUPostFX() || nilProbe.NeedsDepthFX() {
		t.Fatal("a nil probe needs no post-effect chunk")
	}
}

func TestNeedsComputeForWarmupOfComputeParticle(t *testing.T) {
	for raw, want := range map[string]bool{
		`{"shaderWarmup":{"particles":[{"compute":true}]}}`:               true,
		`{"scene":{"shaderWarmup":{"particles":[{"compute":true}]}}}`:     true,
		`{"shaderWarmup":{"particles":[{"soft":true},{"compute":true}]}}`: true,
		`{"shaderWarmup":{"particles":[{"soft":true,"compute":false}]}}`:  false,
		`{"shaderWarmup":{"materials":[]}}`:                               false,
		`{"shaderWarmup":{"materials":[{"instances":256}]}}`:              true,
		`{"shaderWarmup":{"materials":[{"instances":8}]}}`:                false,
	} {
		p := Decode(json.RawMessage(raw))
		if p.ComputeChunk != want {
			t.Errorf("%s: ComputeChunk = %v, want %v", raw, p.ComputeChunk, want)
		}
	}
}

// An entry's instance count must not hide the rest of its material from the
// chunk gates.
func TestWarmupKeepsInstancedMaterialRecords(t *testing.T) {
	p := Decode(json.RawMessage(`{"shaderWarmup":{"materials":[{"instances":4,"shaderBackend":"selena"}]}}`))
	if got := len(p.ShaderWarmup.Materials); got != 1 {
		t.Fatalf("decoded %d warm-up materials, want 1", got)
	}
}

func TestWarmupKeepsValidFieldsBesideMalformedParticle(t *testing.T) {
	raw := json.RawMessage(`{"shaderWarmup":{"particles":[{"compute":"bad"},{"soft":true}],"postEffects":["motionBlur"]}}`)
	p := Decode(raw)
	if !p.ComputeChunk {
		t.Error("a particle whose compute flag is malformed must still select the compute chunk")
	}
	if !p.hasPostEffect("motionBlur") {
		t.Error("the warmup's motionBlur post effect was dropped with the malformed particle")
	}
	valid := Decode(json.RawMessage(`{"shaderWarmup":{"particles":[{"compute":true},"junk",7],"postEffects":["motionBlur"]}}`))
	if !valid.ComputeChunk || !valid.hasPostEffect("motionBlur") {
		t.Errorf("valid compute particle and post effect lost beside junk entries: compute=%v", valid.ComputeChunk)
	}
	if Decode(json.RawMessage(`{"shaderWarmup":{"particles":[{"compute":false}],"postEffects":["bloom"]}}`)).ComputeChunk {
		t.Error("a particle with compute false must not select the compute chunk")
	}
}

// The ribbon chunk serves a scene that declares at least one ribbon, in either
// props shape. An empty list does not count.
func TestNeedsRibbonsReadsBothShapes(t *testing.T) {
	for raw, want := range map[string]bool{
		`{}`:                                 false,
		`{"ribbons":[]}`:                     false,
		`{"ribbons":null}`:                   false,
		`{"ribbons":[{"id":"trail"}]}`:       true,
		`{"scene":{"ribbons":[{"id":"t"}]}}`: true,
		`{"scene":{"ribbons":[]}}`:           false,
		`{"points":[{"id":"p"}]}`:            false,
	} {
		probe := Decode(json.RawMessage(raw))
		if probe.Err != nil {
			t.Fatalf("%s: decode: %v", raw, probe.Err)
		}
		if got := probe.NeedsRibbons(); got != want {
			t.Errorf("%s: NeedsRibbons = %v, want %v", raw, got, want)
		}
	}
	var nilProbe *Probe
	if nilProbe.NeedsRibbons() {
		t.Fatal("a nil probe needs no ribbon chunk")
	}
}

// The deformable chunk serves a scene that declares at least one enabled
// deformable mesh, in either props shape. Empty lists and disabled entries
// do not count.
func TestNeedsDeformableReadsBothShapes(t *testing.T) {
	for raw, want := range map[string]bool{
		`{}`:                   false,
		`{"deformables":[]}`:   false,
		`{"deformables":null}`: false,
		`{"deformables":[{"id":"cape","enabled":false}]}`:                false,
		`{"deformables":[{"id":"cape","targetObjectId":"hero-cape"}]}`:   true,
		`{"scene":{"deformables":[{"id":"cape","targetObjectId":"c"}]}}`: true,
		`{"scene":{"deformables":[{"id":"cape","enabled":false}]}}`:      false,
		`{"ribbons":[{"id":"trail"}]}`:                                   false,
	} {
		probe := Decode(json.RawMessage(raw))
		if probe.Err != nil {
			t.Fatalf("%s: decode: %v", raw, probe.Err)
		}
		if got := probe.NeedsDeformable(); got != want {
			t.Errorf("%s: NeedsDeformable = %v, want %v", raw, got, want)
		}
	}
	var nilProbe *Probe
	if nilProbe.NeedsDeformable() {
		t.Fatal("a nil probe needs no deformable chunk")
	}
}

func TestSelenaGatesInspectNestedRecords(t *testing.T) {
	for _, tc := range []struct {
		raw            string
		lighting, data bool
	}{
		{`{"postEffects":[{"kind":"customPost","uniforms":{"lut":"gosx:data:grade"}}]}`, false, true},
		{`{"postEffects":[{"customPost":{"uniforms":{"lut":"gosx:data:grade"}}}]}`, false, true},
		{`{"scene":{"models":[{"materialOverride":{"shaderLayout":{"context":["lights"]}}}]} }`, true, false},
		{`{"scene":{"models":[{"materialOverride":{"customUniforms":{"coat":"gosx:data:coat"}}}]} }`, false, true},
		{`{"models":[{"materialOverride":{"renderShaderLayout":{"context":["lights"]},"renderUniforms":{"coat":"gosx:data:coat"}}}]}`, true, true},
		{`{"scene":{"computeParticles":[{"renderShaderLayout":{"context":["fog"]}}]} }`, true, false},
		{`{"scene":{"computeParticles":[{"renderUniforms":{"spark":"gosx:data:spark"}}]} }`, false, true},
		{`{"computeParticles":[{"renderShaderLayout":{"context":["fog"]},"renderUniforms":{"spark":"gosx:data:spark"}}]}`, true, true},
		{`{"shaderWarmup":{"postEffects":[{"uniforms":{"blur":"gosx:data:blur"}}]}}`, false, true},
		{`{"shaderWarmup":{"postEffects":[{"shaderLayout":{"context":["lights"]}}]}}`, true, false},
		{`{"scene":{"shaderWarmup":{"postEffects":[{"customPost":{"uniforms":{"blur":"gosx:data:blur"}}}]}}}`, false, true},
	} {
		p := Decode(json.RawMessage(tc.raw))
		if p.NeedsSelenaLighting() != tc.lighting {
			t.Errorf("%s: NeedsSelenaLighting = %v, want %v", tc.raw, p.NeedsSelenaLighting(), tc.lighting)
		}
		if p.NeedsSelenaDataTexture() != tc.data {
			t.Errorf("%s: NeedsSelenaDataTexture = %v, want %v", tc.raw, p.NeedsSelenaDataTexture(), tc.data)
		}
	}
}

func TestProbeDetectsNewEnvironmentLazyChunks(t *testing.T) {
	for _, tc := range []struct {
		raw string
		key string
	}{
		{`{"environment":{"studioIBL":{"enabled":true}}}`, scenechunks.StudioIBL},
		{`{"scene":{"environment":{"planarReflector":{"enabled":true}}}}`, scenechunks.PlanarReflector},
		{`{"environment":{"selenaEffect":{"enabled":true}}}`, scenechunks.SelenaEffect},
		{`{"environment":{"selenaPostChain":{"enabled":true}}}`, scenechunks.SelenaEffect},
		{`{"environment":{"frameGraph":{"enabled":true}}}`, scenechunks.SelenaEffect},
		{`{"environment":{"gpuDriven":{"enabled":true}}}`, scenechunks.GPUDriven},
		{`{"environment":{"foliage":{"enabled":true}}}`, scenechunks.Foliage},
		{`{"environment":{"waterWakes":{"enabled":true}}}`, scenechunks.WaterWakes},
	} {
		p := Decode(json.RawMessage(tc.raw))
		if p.Err != nil {
			t.Fatalf("%s: decode: %v", tc.raw, p.Err)
		}
		if !p.LazyChunkFlags()[tc.key] {
			t.Errorf("%s: lazy chunk %q was not detected: %v", tc.raw, tc.key, p.LazyChunkFlags())
		}
	}
	for _, raw := range []string{
		`{"environment":{"studioIBL":{"enabled":false}}}`,
		`{"environment":{"planarReflector":{"enabled":false}}}`,
		`{"environment":{"selenaEffect":{"enabled":false},"selenaPostChain":null,"frameGraph":{}}}`,
		`{"environment":{"gpuDriven":{"enabled":false},"foliage":false,"waterWakes":{}}}`,
	} {
		if flags := Decode(json.RawMessage(raw)).LazyChunkFlags(); len(flags) != 0 {
			t.Errorf("%s: disabled chunk got flags %v", raw, flags)
		}
	}
}

func TestNeedsWebGPUCrowdRequiresWebGPU(t *testing.T) {
	var nilProbe *Probe
	if nilProbe.NeedsWebGPUCrowd() {
		t.Fatal("nil probe must not request WebGPU crowd chunk")
	}
	p := &Probe{WebGPU: false}
	p.Environment.Crowds.Any = true
	if p.NeedsWebGPUCrowd() {
		t.Fatal("WebGL-only environment crowd must not request WebGPU crowd chunk")
	}
	p.WebGPU = true
	if !p.NeedsWebGPUCrowd() {
		t.Fatal("WebGPU-enabled environment crowd must request WebGPU crowd chunk")
	}
}

func TestNeedsShadowAtlas(t *testing.T) {
	for _, tc := range []struct {
		props string
		want  bool
	}{
		{`{"scene":{"lights":[{"kind":"directional","castShadow":true}],"objects":[{"id":"box","color":"#fff"}]}}`, false},
		{`{"scene":{"lights":[{"kind":"spot","castShadow":true}],"environment":{"terrain":{"size":10}}}}`, true},
		{`{"scene":{"lights":[{"kind":"directional","castShadow":true}],"objects":[{"id":"flag","customVertex":"p.y += 1.0;"}]}}`, true},
		{`{"scene":{"lights":[{"kind":"directional","castShadow":true}],"materials":[{"shaderLayout":{}}]}}`, true},
		{`{"lights":[{"kind":"directional","castShadow":true}],"scene":{"models":[{"materialOverride":{"customVertex":"p.y += 1.0;"}}]}}`, true},
		{`{"scene":{"objects":[{"id":"flag","customVertex":"p.y += 1.0;"}]}}`, false},
		{`{"scene":{"lights":[{"kind":"point"}]}}`, false},
		{`{"scene":{"lights":[{"kind":"point","castShadow":true}]}}`, true},
		{`{"shadowAtlas":true}`, true},
		{`{"scene":{"environment":{"volumetricFog":{"density":0.1}}}}`, true},
		{`{"scene":{"postEffects":[{"kind":"volumetric"}]}}`, true},
		{`{}`, false},
	} {
		p := Decode(json.RawMessage(tc.props))
		if p.Err != nil || p.NeedsShadowAtlas() != tc.want {
			t.Errorf("%s: NeedsShadowAtlas = %v (err %v), want %v", tc.props, p.NeedsShadowAtlas(), p.Err, tc.want)
		}
	}
}

func TestNeedsOcean(t *testing.T) {
	for props, want := range map[string]bool{
		`{"scene":{"environment":{"ocean":{}}}}`:                                   true,
		`{"environment":{"ocean":{"waveHeight":1}}}`:                               true,
		`{"scene":{"objects":7,"environment":{"ocean":{}}}}`:                       true, // a malformed field elsewhere
		`{"scene":{"environment":{"ocean":null}}}`:                                 false,
		`{"scene":{"environment":{"ocean":true}}}`:                                 false,
		`{"scene":{"objects":[{"id":"ocean"}],"environment":{"sky":{}}}}`:          false,
		`{"scene":{"environment":{"terrain":{"size":10}},"nodes":[{"ocean":{}}]}}`: false,
		`{}`: false,
	} {
		if got := Decode(json.RawMessage(props)).NeedsOcean(); got != want {
			t.Errorf("%s: NeedsOcean = %v, want %v", props, got, want)
		}
	}
}

func TestProbeNeedsScreenFX(t *testing.T) {
	for raw, want := range map[string]bool{
		`{"postEffects":[{"kind":"ssao"}]}`:                        true,
		`{"scene":{"postEffects":[{"kind":"gtao"}]}}`:              true,
		`{"postFX":[{"kind":"ssr"}]}`:                              true,
		`{"postEffects":[{"kind":"wboit"}]}`:                       true,
		`{"environment":{"optics":{"enabled":true,"glare":true}}}`: true,
		`{"environment":{"optics":{"glare":true}}}`:                false, // optics are off
		`{"environment":{"optics":{"enabled":true}}}`:              false,
		`{"postEffects":[{"kind":"bloom"}]}`:                       false,
	} {
		p := Decode(json.RawMessage(raw))
		if p.Err != nil {
			t.Fatalf("%s: decode: %v", raw, p.Err)
		}
		if got := p.NeedsScreenFX(); got != want {
			t.Errorf("%s: NeedsScreenFX = %v, want %v", raw, got, want)
		}
	}
}
