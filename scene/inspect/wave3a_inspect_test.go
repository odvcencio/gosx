package inspect

import (
	"testing"
)

func TestWave3AInspectEnvironmentComputeGraphsAndSurfaceTextures(t *testing.T) {
	doc := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"objects": [
			{
				"id": "glass",
				"kind": "sphere",
				"thicknessMap": "/tex/thick.png",
				"shaderLayout": {
					"surfaceTextures": [
						{
							"name": "albedo",
							"uri": "/tex/albedo_fallback.ktx2",
							"previewURI": "/tex/albedo_preview.ktx2",
							"refinementURI": "/tex/albedo_refine.ktx2"
						},
						{
							"name": "liveSim",
							"uri": "gosx:elio:sim:field"
						}
					]
				}
			}
		],
		"environment": {
			"clusteredLighting": true,
			"sky": {"turbidity": 2.0},
			"ocean": {"waveHeight": 0.5},
			"haze": {"density": 0.01},
			"terrain": {"size": 100},
			"autoExposure": {"key": 0.18},
			"crowds": [{"id": "crowd-1"}],
			"ibl": {
				"radiance": {"uri": "/ibl/rad.ktx2", "width": 64, "height": 64, "mipLevels": 1},
				"irradiance": {"uri": "/ibl/irr.ktx2", "width": 16, "height": 16, "mipLevels": 1},
				"brdfLUT": {"uri": "/ibl/lut.ktx2", "width": 128, "height": 128, "mipLevels": 1}
			},
			"probes": [
				{
					"id": "p1",
					"position": {"x": 0, "y": 1, "z": 0},
					"influence": {"min": {"x": -4, "y": -2, "z": -4}, "max": {"x": 4, "y": 6, "z": 4}},
					"ibl": {
						"radiance": {"uri": "/ibl/p_rad.ktx2", "width": 64, "height": 64, "mipLevels": 1},
						"irradiance": {"uri": "/ibl/p_irr.ktx2", "width": 16, "height": 16, "mipLevels": 1},
						"brdfLUT": {"uri": "/ibl/p_lut.ktx2", "width": 128, "height": 128, "mipLevels": 1}
					}
				}
			]
		},
		"computeGraphs": [
			{
				"id": "sim",
				"module": {"version": 1, "kernels": {"k": {}}, "graphs": {"g": {}}}
			}
		]
	}`)

	root := t.TempDir()
	report, err := InspectJSON("scenes/wave3a.json", doc, Options{AssetRoots: []string{root}})
	if err != nil {
		t.Fatalf("InspectJSON failed: %v", err)
	}
	if report.Surface.ComputeGraphs != 1 {
		t.Fatalf("Surface.ComputeGraphs = %d, want 1", report.Surface.ComputeGraphs)
	}
	if report.Assets.EnvironmentMaps != 2 {
		t.Fatalf("Assets.EnvironmentMaps = %d, want 2 (global IBL + 1 probe)", report.Assets.EnvironmentMaps)
	}
	if report.Assets.Shaders < 1 {
		t.Fatalf("Assets.Shaders = %d, want >= 1 for ComputeGraph", report.Assets.Shaders)
	}
	for _, feat := range []string{
		"material.thicknessMap",
		"material.mipStreaming",
		"environment.ibl",
		"environment.probe",
		"environment.clusteredLighting",
		"environment.sky",
		"environment.ocean",
		"environment.haze",
		"environment.terrain",
		"environment.autoExposure",
		"environment.crowds",
		"compute.graph",
	} {
		if report.FeatureUse[feat] < 1 {
			t.Errorf("expected FeatureUse[%q] >= 1, got %d", feat, report.FeatureUse[feat])
		}
	}
	for _, diag := range report.Validation.Diagnostics {
		if diag.Code == "scene.asset.unresolved" && diag.Data != nil && diag.Data["src"] == "gosx:elio:sim:field" {
			t.Fatalf("live Elio ref must not trigger unresolved asset diagnostic: %+v", diag)
		}
	}
}
