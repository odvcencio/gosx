package schema

import (
	"slices"
	"strings"
	"testing"
)

func hasDiagCode(r Report, code string) bool {
	return slices.ContainsFunc(r.Diagnostics, func(d Diagnostic) bool { return d.Code == code })
}

func TestWave3AValidComputeGraphEnvironmentAndInstancedGLB(t *testing.T) {
	doc := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"instancedGLBMeshes": [
			{"id": "trees", "src": "/models/tree.glb", "instances": [{"position": [0, 0, 0]}]}
		],
		"gpuDriven": {"occlusion": true, "shadowCulling": false},
		"environment": {
			"clusteredLighting": true,
			"autoExposure": {"minExposure": 0.25, "maxExposure": 4.0, "key": 0.18, "speedUp": 3, "speedDown": 1},
			"ibl": {
				"radiance": {"uri": "/ibl/rad.ktx2", "role": "env", "colorSpace": "linear", "width": 64, "height": 64, "mipLevels": 2},
				"irradiance": {"uri": "/ibl/irr.ktx2", "role": "env", "colorSpace": "linear", "width": 16, "height": 16, "mipLevels": 1},
				"brdfLUT": {"uri": "/ibl/lut.ktx2", "role": "lut", "colorSpace": "linear", "width": 128, "height": 128, "mipLevels": 1},
				"roughnessPerLevel": [0.0, 1.0]
			},
			"probes": [
				{
					"id": "room-1",
					"position": {"x": 0, "y": 1, "z": 0},
					"influence": {"min": {"x": -4, "y": -2, "z": -4}, "max": {"x": 4, "y": 6, "z": 4}},
					"blendDistance": 0.5,
					"ibl": {
						"radiance": {"uri": "/ibl/p_rad.ktx2", "role": "env", "colorSpace": "linear", "width": 64, "height": 64, "mipLevels": 2},
						"irradiance": {"uri": "/ibl/p_irr.ktx2", "role": "env", "colorSpace": "linear", "width": 16, "height": 16, "mipLevels": 1},
						"brdfLUT": {"uri": "/ibl/p_lut.ktx2", "role": "lut", "colorSpace": "linear", "width": 128, "height": 128, "mipLevels": 1}
					}
				}
			]
		},
		"postEffects": [
			{"kind": "taa", "upscale": true}
		],
		"computeGraphs": [
			{
				"id": "wind-sim",
				"tier": "compute",
				"module": {
					"version": 1,
					"kernels": {"advect": {"wgsl": "@compute @workgroup_size(1) fn main() {}"}},
					"graphs": {"main": {"passes": []}}
				}
			}
		]
	}`)

	report := ValidateJSON(doc, Options{Strict: true})
	if !report.Valid {
		t.Fatalf("expected valid Wave 3A document, got diagnostics: %+v", report.Diagnostics)
	}
	if hasDiagCode(report, "scene.gpu_driven.no_instanced_meshes") {
		t.Fatalf("gpuDriven with instancedGLBMeshes must not warn no_instanced_meshes: %+v", report.Diagnostics)
	}
}

func TestWave3ARejectsMalformedComputeGraphEnvironmentAndUpscale(t *testing.T) {
	doc := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"environment": {
			"autoExposure": {"minExposure": 4.0, "maxExposure": 1.0},
			"ibl": {
				"radiance": {"uri": "/ibl/rad.png", "width": 64, "height": 32, "mipLevels": 2},
				"irradiance": {"uri": "/ibl/irr.ktx2", "width": 16, "height": 16, "mipLevels": 2},
				"brdfLUT": {"uri": "/ibl/lut.ktx2"}
			},
			"probes": [
				{
					"id": "",
					"position": {"x": 0, "y": 0, "z": 0},
					"influence": {"min": {"x": 1, "y": 1, "z": 1}, "max": {"x": 0, "y": 0, "z": 0}},
					"blendDistance": -1
				}
			]
		},
		"postEffects": [
			{"kind": "taa", "upscale": "yes"}
		],
		"computeGraphs": [
			{"id": "dup"},
			{"id": "dup", "module": {"version": 1, "kernels": {"k": {}}, "graphs": {"g": {}}}}
		]
	}`)

	report := ValidateJSON(doc, Options{Strict: true})
	if report.Valid {
		t.Fatalf("expected invalid Wave 3A document to fail validation")
	}
	for _, code := range []string{
		"scene.environment.invalid_ibl",
		"scene.environment.invalid_probes",
		"scene.environment.invalid_auto_exposure",
		"scene.post_effect.invalid_upscale",
		"scene.compute_graph.module_missing",
		"scene.id.duplicate",
	} {
		if !hasDiagCode(report, code) {
			var got []string
			for _, d := range report.Diagnostics {
				got = append(got, d.Code)
			}
			t.Errorf("expected diagnostic %q in [%s]", code, strings.Join(got, ", "))
		}
	}
}
