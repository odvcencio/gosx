package scene

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene/capability"
)

// TestLightKindFeaturesReachTheWireVerdict pins that per-light-kind shortfalls
// reach the author, not just the renderer console.
//
// capability.LightKindFeatures existed and was unit-tested before this, but
// collectFeatures never called it, so BackendCaps carried no light information
// and the honesty gate stayed blind. This test covers the wire path; the Matrix
// cells themselves are corroborated against renderer source in
// scene/capability/lights_test.go.
//
// Both PBR backends support rectangular emitters and light probes.
// Canvas2D reports the missing shading features.
func TestLightKindFeaturesReachTheWireVerdict(t *testing.T) {
	wired := runtimeFeatureCollectionWired(t, "capability.LightKindFeatures(")
	for _, tc := range []struct {
		name  string
		node  Node
		wants []capability.Feature
	}{
		{"rect-area", RectAreaLight{ID: "ra", Color: "#ffffff", Intensity: 1, Width: 2, Height: 1},
			[]capability.Feature{capability.FeatureRectAreaLight, capability.FeatureRectAreaSpecular}},
		{"light-probe", LightProbe{ID: "lp", Intensity: 1, Coefficients: []Vector3{Vec3(1, 1, 1)}},
			[]capability.Feature{capability.FeatureLightProbeSH}},
		{"point-light-none", PointLight{ID: "p", Color: "#ffffff", Intensity: 1}, nil},
	} {
		ir := Props{Graph: NewGraph(tc.node)}.SceneIR()
		if ir.BackendCaps == nil {
			t.Fatalf("%s: no BackendCaps on the wire", tc.name)
		}
		got := ir.BackendCaps.Degraded
		if tc.name == "light-probe" {
			for _, backend := range []capability.Backend{capability.BackendWebGL, capability.BackendWebGPU} {
				if slices.Contains(got[backend], capability.FeatureLightProbeSH) {
					t.Errorf("%s reports a degraded SH probe", backend)
				}
			}
		}
		if !wired {
			for _, feats := range got {
				for _, feature := range feats {
					if feature == capability.FeatureRectAreaLight ||
						feature == capability.FeatureRectAreaSpecular ||
						feature == capability.FeatureLightProbeSH {
						t.Errorf("%s: light feature %s leaked before the runtime collector phase", tc.name, feature)
					}
				}
			}
			continue
		}
		for _, want := range tc.wants {
			found := false
			for backend, feats := range got {
				if slices.Contains(feats, want) {
					if backend == capability.BackendWebGPU || backend == capability.BackendWebGL {
						t.Errorf("%s: %s is supported on %s", tc.name, want, backend)
					}
					found = true
				}
			}
			if !found {
				t.Errorf("%s: %s not reported as degraded anywhere; Degraded=%v", tc.name, want, got)
			}
		}
		if tc.wants == nil {
			for backend, feats := range got {
				for _, f := range feats {
					if f == capability.FeatureRectAreaLight || f == capability.FeatureRectAreaSpecular || f == capability.FeatureLightProbeSH {
						t.Errorf("%s: unexpected light feature %s on %s", tc.name, f, backend)
					}
				}
			}
		}
		// A light feature must never exclude a backend.
		if len(ir.BackendCaps.Capable) == 0 {
			t.Errorf("%s: light features excluded every backend", tc.name)
		}
	}
}

// What the browser gets for a light setting whose absence means something else.
func TestLightSettingsOnTheWire(t *testing.T) {
	strand := HairStrand{Points: []Vector3{{Y: 1}, {Y: 1.5}}, Widths: []float64{0.02, 0.01}}
	area := func(light AreaLight) any { return Environment{AreaLights: []AreaLight{light}} }
	hair := func(config HairSSSConfig) any { config.Enabled = true; return Environment{HairSSS: &config} }
	for _, tc := range []struct {
		name string
		env  any
		want string
		not  string
	}{
		{name: "an area light at the origin keeps its position", env: area(AreaLight{}), want: `"position":{}`},
		{name: "a zero area light intensity arrives", env: area(AreaLight{Intensity: Zero}), want: `"intensity":1e-30`},
		{name: "hair-sss alone leaves every effect on", env: hair(HairSSSConfig{}),
			want: `"hairSSS":{"enabled":true}`},
		{name: "choosing effects switches the others off", env: hair(HairSSSConfig{Subsurface: true}),
			want: `"hairMarschner":false,"subsurface":true,"ltcAreaLights":false`, not: `"hairMarschner":true`},
		{name: "hair alone", env: hair(HairSSSConfig{HairMarschner: true}),
			want: `"hairMarschner":true,"subsurface":false,"ltcAreaLights":false`},
		{name: "hair strands and material", env: hair(HairSSSConfig{Strands: []HairStrand{strand}, HairMaterial: &HairMaterial{Melanin: Zero}}),
			want: `"strands":[{"points":[{"y":1},{"y":1.5}],"widths":[0.02,0.01]}],"hairMaterial":{"melanin":1e-30}`},
	} {
		data, err := json.Marshal(Props{Environment: tc.env.(Environment)}.SceneIR().Environment)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(data), tc.want) || tc.not != "" && strings.Contains(string(data), tc.not) {
			t.Errorf("%s: got %s, want %s", tc.name, data, tc.want)
		}
	}
}
