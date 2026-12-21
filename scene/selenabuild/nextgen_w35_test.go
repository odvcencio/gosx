package selenabuild

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/selena/hir"
	"m31labs.dev/selena/ir"
	"m31labs.dev/selena/materiallib"
	"m31labs.dev/selena/postchain"
	"m31labs.dev/selena/result"
	"m31labs.dev/selena/sim"
)

func TestCompilePBRModifierAndCreativeBeautyModules(t *testing.T) {
	compiled, err := CompilePBRModifier(hir.PBRModifierSpec{
		Name:   "Wave35Modifier",
		Fields: []hir.PBRModifierField{{Name: "roughness", Expr: "0.25"}},
	})
	if err != nil {
		t.Fatalf("CompilePBRModifier: %v", err)
	}
	for _, target := range []result.Target{result.TargetWGSL, result.TargetMetal, result.TargetGLES} {
		shader, ok := compiled.Artifact(target)
		if !ok {
			t.Fatalf("CompilePBRModifier omitted %s artifact", target)
		}
		if target == result.TargetGLES {
			if shader.Fragment == "" || !strings.Contains(shader.Fragment, "selenaSurface") {
				t.Fatalf("GLES PBR modifier did not emit its surface helper: %+v", shader)
			}
			continue
		}
		if shader.Source == "" || !strings.Contains(shader.Source, "selenaSurface") {
			t.Fatalf("%s PBR modifier emitted no surface helper: %q", target, shader.Source)
		}
	}

	modules := CreativeBeautyModules()
	want := []materiallib.Module{materiallib.NoiseNextGen, materiallib.SDFArt, materiallib.Stylized, materiallib.StudioIBL, materiallib.PBRSurface}
	if !reflect.DeepEqual(modules, want) {
		t.Fatalf("CreativeBeautyModules() = %v, want %v", modules, want)
	}
}

func testNextGenEffectSpec() sim.EffectSpec {
	return sim.EffectSpec{
		Name:          "Wave35Particles",
		ElementCount:  64,
		WorkgroupSize: 64,
		Fields:        []sim.StructField{{Name: "position", Type: sim.TypeF32}},
		Storage:       sim.StorageBufferSpec{Name: "particles", DoubleBuffered: true},
		StepBody: sim.StepBody{
			WGSL:  "destination_data[index].position = source_data[index].position;",
			Metal: "destination_data[index].position = source_data[index].position;",
		},
	}
}

func TestEmitSimEffectWGSLMetalAndRuntimeJSON(t *testing.T) {
	spec := testNextGenEffectSpec()
	wgsl, err := EmitSimEffectWGSL(spec)
	if err != nil {
		t.Fatalf("EmitSimEffectWGSL: %v", err)
	}
	if !strings.Contains(wgsl, "@compute") || !strings.Contains(wgsl, "@vertex") || !strings.Contains(wgsl, "@fragment") {
		t.Fatalf("WGSL effect is missing compute/render entry points: %s", wgsl)
	}

	metal, err := EmitSimEffectMetal(spec)
	if err != nil {
		t.Fatalf("EmitSimEffectMetal: %v", err)
	}
	if !strings.Contains(metal, "kernel") || !strings.Contains(metal, "vertex") || !strings.Contains(metal, "fragment") {
		t.Fatalf("Metal effect is missing compute/render entry points: %s", metal)
	}

	data, err := SimEffectRuntimeJSON(spec)
	if err != nil {
		t.Fatalf("SimEffectRuntimeJSON: %v", err)
	}
	var runtime map[string]any
	if err := json.Unmarshal(data, &runtime); err != nil {
		t.Fatalf("SimEffectRuntimeJSON returned invalid JSON %q: %v", data, err)
	}
	if runtime["name"] != spec.Name || runtime["element_count"] != float64(spec.ElementCount) || runtime["workgroup_size"] != float64(spec.WorkgroupSize) {
		t.Fatalf("runtime descriptor = %v", runtime)
	}
}

func TestPostChainBundleAndPresets(t *testing.T) {
	presets := postchain.Presets()
	if len(presets) != 6 {
		t.Fatalf("postchain.Presets() returned %d presets, want 6", len(presets))
	}
	for name, want := range presets {
		got, ok := PresetPostChain(name)
		if !ok || !reflect.DeepEqual(got.Passes(), want.Passes()) {
			t.Errorf("PresetPostChain(%q) = %v, %v; want %v", name, got.Passes(), ok, want.Passes())
		}
	}
	if _, ok := PresetPostChain("not-a-preset"); ok {
		t.Fatal("PresetPostChain accepted an unknown preset")
	}

	chain, ok := PresetPostChain("Cinematic")
	if !ok {
		t.Fatal("Cinematic preset is missing")
	}
	bundle, err := EmitPostChainBundle(chain)
	if err != nil {
		t.Fatalf("EmitPostChainBundle: %v", err)
	}
	if len(bundle.Passes) != chain.Len() || !json.Valid([]byte(bundle.DescriptorJSON)) {
		t.Fatalf("post-chain bundle has %d passes and descriptor %q", len(bundle.Passes), bundle.DescriptorJSON)
	}
	for _, pass := range bundle.Passes {
		if pass.WGSL == "" || pass.GLSL == "" || pass.MSL == "" {
			t.Errorf("post-chain pass %q has missing WGSL/GLSL/Metal output: %+v", pass.Name, pass)
		}
	}
}

func TestSelenaParamUIMetadataAndPresetExport(t *testing.T) {
	source := []byte(`material Ember {
    param glow : float = 0.4 // @range(0, 1) @step(0.05)
}`)
	metadata, err := ParseSelenaParamUIMetadata(source)
	if err != nil {
		t.Fatalf("ParseSelenaParamUIMetadata: %v", err)
	}
	if len(metadata.Controls) != 1 || metadata.Controls[0].Name != "glow" || metadata.Controls[0].Min != 0 || metadata.Controls[0].Max != 1 {
		t.Fatalf("parsed metadata = %+v", metadata)
	}

	exported := ExportSelenaPreset("Ember", map[string]any{"glow": 0.8})
	if !strings.Contains(exported, "@preset") || !strings.Contains(exported, "Ember") || !strings.Contains(exported, "glow=0.8") {
		t.Fatalf("ExportSelenaPreset = %q", exported)
	}
}

func TestEmitDerivativeHelperForShaderTargets(t *testing.T) {
	cases := []struct {
		target result.Target
		want   string
	}{
		{result.TargetWGSL, "dpdx"},
		{result.TargetMetal, "dfdx"},
		{result.TargetGLSL, "dFdx"},
		{result.TargetGLES, "dFdx"},
	}
	for _, tc := range cases {
		got, err := EmitDerivativeHelper(ir.DPDX, tc.target)
		if err != nil || got != tc.want {
			t.Errorf("EmitDerivativeHelper(DPDX, %s) = %q, %v; want %q", tc.target, got, err, tc.want)
		}
		got, err = EmitDerivativeHelper(ir.NormalFromHeight, tc.target)
		if err != nil || got != "normalFromHeight" {
			t.Errorf("EmitDerivativeHelper(NormalFromHeight, %s) = %q, %v", tc.target, got, err)
		}
	}
	if _, err := EmitDerivativeHelper(ir.DPDX, result.Target("unknown")); err == nil {
		t.Fatal("EmitDerivativeHelper accepted an unsupported target")
	}
	if _, err := EmitDerivativeHelper(ir.DerivativeOp("unknown"), result.TargetWGSL); err == nil {
		t.Fatal("EmitDerivativeHelper accepted an unsupported operation")
	}
}
