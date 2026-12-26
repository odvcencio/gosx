package preview_test

import (
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene/preview"
)

func TestWave3ARenderJSONComputeGraphsEnvironmentAndShaderLib(t *testing.T) {
	doc := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"shaderLib": {"frag-1": "fn custom_frag() -> vec4<f32> { return vec4<f32>(1.0); }"},
		"objects": [
			{"id": "cube", "kind": "cube", "size": 1.2, "color": "#44aa88", "customFragmentWGSLRef": "frag-1"}
		],
		"lights": [
			{"id": "sun", "kind": "directional", "directionX": -0.4, "directionY": -1, "directionZ": -0.3, "intensity": 1.2}
		],
		"environment": {
			"clusteredLighting": true,
			"haze": {"density": 0.02},
			"autoExposure": {"key": 0.18},
			"lightModel": "physical",
			"sky": {"turbidity": 2},
			"ocean": {"waveHeight": 0.2, "spectrum": {}, "masks": ["hull"]},
			"terrain": {"size": 64},
			"wind": {"speed": 1},
			"crowds": [{"id": "c1"}],
			"ibl": {
				"radiance": {"uri": "/ibl/rad.ktx2"},
				"irradiance": {"uri": "/ibl/irr.ktx2"},
				"brdfLUT": {"uri": "/ibl/lut.ktx2"}
			},
			"probes": [
				{
					"id": "p1",
					"position": {"x": 0, "y": 1, "z": 0},
					"influence": {"min": {"x": -4, "y": -2, "z": -4}, "max": {"x": 4, "y": 6, "z": 4}},
					"ibl": {
						"radiance": {"uri": "/ibl/p_rad.ktx2"},
						"irradiance": {"uri": "/ibl/p_irr.ktx2"},
						"brdfLUT": {"uri": "/ibl/p_lut.ktx2"}
					}
				}
			]
		},
		"computeGraphs": [
			{"id": "wave-sim", "module": {"version": 1, "kernels": {"k": {}}, "graphs": {"g": {}}}}
		],
		"postEffects": [
			{"kind": "futureCustomEffect", "intensity": 0.5}
		]
	}`)

	result, err := preview.RenderJSON(doc, preview.Options{
		Width: 64, Height: 48, DisableShadows: true, DisablePostFX: true,
	})
	if err != nil {
		t.Fatalf("RenderJSON failed: %v", err)
	}
	if len(result.Bundle.InstancedMeshes) == 0 || result.Bundle.Materials[result.Bundle.InstancedMeshes[0].MaterialIndex].CustomFragmentWGSL == "" {
		t.Fatalf("expected SceneIR.UnmarshalJSON to inflate CustomFragmentWGSLRef from ShaderLib")
	}

	idxCG := slices.IndexFunc(result.Bundle.Diagnostics, func(d engine.RenderDiagnostic) bool {
		return d.Code == "scene.preview.unsupported_compute-graphs"
	})
	if idxCG < 0 {
		t.Fatalf("expected scene.preview.unsupported_compute-graphs diagnostic, got: %+v", result.Bundle.Diagnostics)
	}

	idxEnv := slices.IndexFunc(result.Bundle.Diagnostics, func(d engine.RenderDiagnostic) bool {
		return d.Code == "scene.preview.environment_fields_ignored"
	})
	if idxEnv < 0 {
		t.Fatalf("expected scene.preview.environment_fields_ignored diagnostic, got: %+v", result.Bundle.Diagnostics)
	}
	msg := result.Bundle.Diagnostics[idxEnv].Message
	for _, field := range []string{"autoExposure", "crowds", "haze", "ibl", "lightModel", "ocean.masks", "sky"} {
		if !strings.Contains(msg, field) {
			t.Errorf("ignored environment diagnostic missing %q: %s", field, msg)
		}
	}
	if !slices.ContainsFunc(result.Bundle.Diagnostics, func(d engine.RenderDiagnostic) bool { return strings.Contains(d.Message, "cannot draw this ground") }) {
		t.Errorf("the terrain without heights is not reported: %+v", result.Bundle.Diagnostics)
	}
	// The probe of the document names no BRDF model.
	if !slices.ContainsFunc(result.Bundle.Diagnostics, func(d engine.RenderDiagnostic) bool {
		return d.Code == "scene.preview.environment_probe_ignored" && d.Target == "p1"
	}) {
		t.Errorf("the unusable probe is not reported: %+v", result.Bundle.Diagnostics)
	}
}
