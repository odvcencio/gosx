package scenechunks

import "testing"

func TestRegistryBrowserAndBuildContracts(t *testing.T) {
	seen := map[string]bool{}
	demand := map[int]bool{}
	for _, spec := range All() {
		if seen[spec.Key] {
			t.Fatalf("duplicate chunk %q", spec.Key)
		}
		seen[spec.Key] = true
		if spec.Content == "" || spec.APIKey == "" || len(spec.Sources) == 0 {
			t.Errorf("incomplete chunk contract: %+v", spec)
		}
		if spec.DemandOrder > 0 {
			if demand[spec.DemandOrder] {
				t.Fatalf("duplicate demand order %d", spec.DemandOrder)
			}
			demand[spec.DemandOrder] = true
		}
		for _, key := range []string{spec.Key, spec.FeatureName, spec.ChunkFile} {
			got, ok := Lookup(key)
			if !ok || got.Key != spec.Key {
				t.Errorf("lookup %q: %+v, %v", key, got, ok)
			}
		}
	}
	for i := 1; i <= len(demand); i++ {
		if !demand[i] {
			t.Errorf("missing demand order %d", i)
		}
	}
	if len(Legacy()) != 22 || Legacy()[11].Key != NeuralML || Legacy()[15].Key != Optics || Legacy()[16].Key != StudioIBL || Legacy()[17].Key != PlanarReflector || Legacy()[18].Key != SelenaEffect || Legacy()[19].Key != GPUDriven || Legacy()[20].Key != Foliage || Legacy()[21].Key != WaterWakes {
		t.Fatalf("public flag contract changed: %d entries", len(Legacy()))
	}
	for _, tc := range []struct {
		key, api, wgpu, bridge string
		legacy, demand         int
	}{
		{StudioIBL, "__gosx_scene3d_studio_ibl_api", "../runtime/scene3d/studio-ibl-wgpu.mts", "../runtime/scene3d/studio-ibl-bridge.ts", 17, 26},
		{PlanarReflector, "__gosx_scene3d_planar_reflector_api", "../runtime/scene3d/planar-reflector-wgpu.mts", "../runtime/scene3d/planar-reflector-bridge.ts", 18, 27},
	} {
		spec, ok := Lookup(tc.key)
		if !ok || spec.APIKey != tc.api || spec.LegacyOrder != tc.legacy || spec.DemandOrder != tc.demand || len(spec.Sources) != 2 || spec.Sources[0] != tc.wgpu || spec.Sources[1] != tc.bridge {
			t.Errorf("%s chunk contract = %+v, ok=%v", tc.key, spec, ok)
		}
	}
	selenaSpec, ok := Lookup(SelenaEffect)
	wantSelenaSources := []string{
		"../runtime/scene3d/selena-effect-wgpu.mts",
		"../runtime/scene3d/selena-effect-bridge.ts",
		"../runtime/scene3d/webgpu-frame-graph.mts",
		"../runtime/scene3d/flagship-pipeline.mts",
		"../runtime/scene3d/flagship-pipeline-bridge.ts",
		"../runtime/scene3d/selena-effect-entry.ts",
	}
	if !ok || selenaSpec.APIKey != "__gosx_scene3d_selena_effect_api" || selenaSpec.LegacyOrder != 19 || selenaSpec.DemandOrder != 28 || len(selenaSpec.Sources) != len(wantSelenaSources) {
		t.Errorf("%s chunk contract = %+v, ok=%v", SelenaEffect, selenaSpec, ok)
	} else {
		for i, want := range wantSelenaSources {
			if selenaSpec.Sources[i] != want {
				t.Errorf("%s source[%d] = %q, want %q", SelenaEffect, i, selenaSpec.Sources[i], want)
			}
		}
	}
	for _, tc := range []struct {
		key, api, content string
		demand, legacy    int
	}{
		{GPUDriven, "__gosx_scene3d_gpu_driven_api", "environment.gpuDriven.enabled", 29, 20},
		{Foliage, "__gosx_scene3d_foliage_api", "environment.foliage.enabled", 30, 21},
		{WaterWakes, "__gosx_scene3d_water_wakes_api", "environment.waterWakes.enabled", 31, 22},
	} {
		spec, ok := Lookup(tc.key)
		if !ok || spec.APIKey != tc.api || spec.Content != tc.content || spec.DemandOrder != tc.demand || spec.LegacyOrder != tc.legacy || !spec.FeatureAsset {
			t.Errorf("%s chunk contract = %+v, ok=%v", tc.key, spec, ok)
		}
	}
}

func TestRegistryCannotBeMutatedThroughResults(t *testing.T) {
	all := All()
	original := all[0].Sources[0]
	all[0].Sources[0] = "changed"
	lookup, _ := Lookup(all[0].Key)
	if lookup.Sources[0] != original {
		t.Fatal("All exposes registry source storage")
	}
	lookup.Sources[0] = "changed again"
	lookup, _ = Lookup(all[0].Key)
	if lookup.Sources[0] != original {
		t.Fatal("Lookup exposes registry source storage")
	}
	legacy := Legacy()
	source := legacy[0].Sources[0]
	legacy[0].Sources[0] = "changed"
	if Legacy()[0].Sources[0] != source {
		t.Fatal("Legacy exposes registry source storage")
	}
}
