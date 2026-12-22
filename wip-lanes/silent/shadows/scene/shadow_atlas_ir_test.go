package scene_test

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/schema"
)

func shadowAtlasProps(atlas bool, atlasSize, atlasMaxPixels int) scene.Props {
	return scene.Props{
		Shadows: scene.Shadows{
			Atlas:          atlas,
			AtlasSize:      atlasSize,
			AtlasMaxPixels: atlasMaxPixels,
		},
		Graph: scene.NewGraph(scene.PointLight{
			ID:             "lamp",
			Color:          "#ffd9a0",
			Intensity:      2,
			Position:       scene.Vec3(1, 2, 3),
			Range:          20,
			CastShadow:     true,
			ShadowBias:     0.004,
			ShadowSize:     256,
			ShadowSoftness: 0.5,
		}),
	}
}

func TestShadowAtlasPropsReachSceneIRAndJSON(t *testing.T) {
	ir := shadowAtlasProps(true, 2048, 1048576).SceneIR()

	if !ir.ShadowAtlas {
		t.Fatal("SceneIR.ShadowAtlas = false, want true")
	}
	if ir.ShadowAtlasSize != 2048 {
		t.Fatalf("SceneIR.ShadowAtlasSize = %d, want 2048", ir.ShadowAtlasSize)
	}
	if ir.ShadowAtlasMaxPixels != 1048576 {
		t.Fatalf("SceneIR.ShadowAtlasMaxPixels = %d, want 1048576", ir.ShadowAtlasMaxPixels)
	}

	if len(ir.Lights) != 1 {
		t.Fatalf("SceneIR.Lights = %d records, want 1 point light", len(ir.Lights))
	}
	light := ir.Lights[0]
	if light.Kind != "point" {
		t.Fatalf("light kind = %q, want point", light.Kind)
	}
	if !light.CastShadow {
		t.Fatal("point light CastShadow = false, want true")
	}
	if light.ShadowBias != 0.004 {
		t.Fatalf("point light ShadowBias = %v, want 0.004", light.ShadowBias)
	}
	if light.ShadowSize != 256 {
		t.Fatalf("point light ShadowSize = %d, want 256", light.ShadowSize)
	}
	if light.ShadowSoftness != 0.5 {
		t.Fatalf("point light ShadowSoftness = %v, want 0.5", light.ShadowSoftness)
	}

	data, err := json.Marshal(ir)
	if err != nil {
		t.Fatalf("marshal SceneIR: %v", err)
	}
	for _, want := range []string{
		`"shadowAtlas":true`,
		`"shadowAtlasSize":2048`,
		`"shadowAtlasMaxPixels":1048576`,
		`"castShadow":true`,
		`"shadowBias":0.004`,
		`"shadowSize":256`,
		`"shadowSoftness":0.5`,
	} {
		if !strings.Contains(string(data), want) {
			t.Fatalf("SceneIR JSON missing %s: %s", want, data)
		}
	}

	var decoded scene.SceneIR
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatalf("unmarshal SceneIR: %v", err)
	}
	if !decoded.ShadowAtlas || decoded.ShadowAtlasSize != 2048 || decoded.ShadowAtlasMaxPixels != 1048576 {
		t.Fatalf("round-tripped atlas config = %v/%d/%d, want true/2048/1048576",
			decoded.ShadowAtlas, decoded.ShadowAtlasSize, decoded.ShadowAtlasMaxPixels)
	}
	if len(decoded.Lights) != 1 {
		t.Fatalf("round-tripped lights = %d, want 1", len(decoded.Lights))
	}
	got := decoded.Lights[0]
	if !got.CastShadow || got.ShadowBias != 0.004 || got.ShadowSize != 256 || got.ShadowSoftness != 0.5 {
		t.Fatalf("round-tripped point light shadow fields = %+v", got)
	}
}

func TestShadowAtlasLegacyPropsTransport(t *testing.T) {
	legacy := shadowAtlasProps(true, 2048, 1048576).LegacyProps()
	sceneMap, ok := legacy["scene"].(map[string]any)
	if !ok {
		t.Fatalf("LegacyProps scene = %T, want map[string]any", legacy["scene"])
	}
	if sceneMap["shadowAtlas"] != true {
		t.Fatalf("legacy shadowAtlas = %#v, want true", sceneMap["shadowAtlas"])
	}
	if sceneMap["shadowAtlasSize"] != 2048 {
		t.Fatalf("legacy shadowAtlasSize = %#v, want 2048", sceneMap["shadowAtlasSize"])
	}
	if sceneMap["shadowAtlasMaxPixels"] != 1048576 {
		t.Fatalf("legacy shadowAtlasMaxPixels = %#v, want 1048576", sceneMap["shadowAtlasMaxPixels"])
	}

	lights, ok := sceneMap["lights"].([]map[string]any)
	if !ok || len(lights) != 1 {
		t.Fatalf("legacy lights = %#v, want one point light record", sceneMap["lights"])
	}
	if lights[0]["castShadow"] != true {
		t.Fatalf("legacy point light castShadow = %#v, want true", lights[0]["castShadow"])
	}
	if lights[0]["shadowBias"] != 0.004 {
		t.Fatalf("legacy point light shadowBias = %#v, want 0.004", lights[0]["shadowBias"])
	}
	if lights[0]["shadowSize"] != 256 {
		t.Fatalf("legacy point light shadowSize = %#v, want 256", lights[0]["shadowSize"])
	}
	if lights[0]["shadowSoftness"] != 0.5 {
		t.Fatalf("legacy point light shadowSoftness = %#v, want 0.5", lights[0]["shadowSoftness"])
	}
}

func TestDiffDetectsShadowAtlasConfigChanges(t *testing.T) {
	previous := shadowAtlasProps(true, 2048, 1048576).SceneIR()

	cases := []struct {
		name string
		next scene.SceneIR
		want string
	}{
		{"atlas toggled", shadowAtlasProps(false, 2048, 1048576).SceneIR(), "ShadowAtlas"},
		{"atlas size changed", shadowAtlasProps(true, 4096, 1048576).SceneIR(), "ShadowAtlasSize"},
		{"atlas budget changed", shadowAtlasProps(true, 2048, 2097152).SceneIR(), "ShadowAtlasMaxPixels"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			diff := scene.DiffScene(previous, tc.next, scene.DiffOptions{})
			if !slices.Contains(diff.RemountFields, tc.want) {
				t.Fatalf("RemountFields = %v, want %q", diff.RemountFields, tc.want)
			}
		})
	}

	same := scene.DiffScene(previous, previous, scene.DiffOptions{})
	if len(same.RemountFields) != 0 {
		t.Fatalf("identical scenes RemountFields = %v, want none", same.RemountFields)
	}
}

func TestSchemaRejectsNegativeShadowAtlasMaxPixels(t *testing.T) {
	positive := schema.ValidateJSON(
		[]byte(`{"shadowAtlas":true,"shadowAtlasSize":2048,"shadowAtlasMaxPixels":1048576}`),
		schema.Options{Strict: true},
	)
	if !positive.Valid {
		t.Fatalf("positive atlas config rejected: %+v", positive.Diagnostics)
	}

	cases := []struct {
		name    string
		payload string
		path    string
	}{
		{"negative max pixels", `{"shadowAtlasMaxPixels":-1}`, "shadowAtlasMaxPixels"},
		{"negative size", `{"shadowAtlasSize":-2048}`, "shadowAtlasSize"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			report := schema.ValidateJSON([]byte(tc.payload), schema.Options{Strict: true})
			if report.Valid {
				t.Fatalf("expected invalid report for %s", tc.payload)
			}
			found := false
			for _, diagnostic := range report.Diagnostics {
				if diagnostic.Path == tc.path {
					found = true
				}
			}
			if !found {
				t.Fatalf("no diagnostic at path %q: %+v", tc.path, report.Diagnostics)
			}
		})
	}

	schemaText := string(schema.JSONSchema())
	for _, field := range []string{`"shadowAtlas"`, `"shadowAtlasSize"`, `"shadowAtlasMaxPixels"`} {
		if !strings.Contains(schemaText, field) {
			t.Fatalf("embedded schema missing %s", field)
		}
	}
}

func TestShadowSettingsArriveInTheBrowser(t *testing.T) {
	no := false
	cases := []struct {
		name  string
		props scene.Props
		want  []string
	}{
		{"point light", scene.Props{Graph: scene.NewGraph(scene.PointLight{ID: "lamp", CastShadow: true, ShadowBias: 0.02, ShadowSize: 512, ShadowSoftness: 0.5})},
			[]string{`"castShadow":true`, `"shadowBias":0.02`, `"shadowSize":512`, `"shadowSoftness":0.5`}},
		{"terrain without shadow", scene.Props{Environment: scene.Environment{Terrain: &scene.Terrain{Heightmap: flatShadowHeightmap(t), Width: 8, Depth: 8, HeightScale: 1, CastShadow: &no}}},
			[]string{`"castShadow":false`}},
		{"virtual shadow maps", scene.Props{Environment: scene.Environment{VSM: &scene.VSMConfig{Enabled: true, VirtualResolution: 4096, PageSize: 256, PhysicalPages: 64, StaticPageCache: true, ClipmapLevels: 3}}},
			[]string{`"virtualResolution":4096`, `"pageSize":256`, `"physicalPages":64`, `"staticPageCache":true`, `"clipmapLevels":3`}},
		{"volumetric light", scene.Props{Environment: scene.Environment{VolumetricFog: &scene.VolumetricFogConfig{Enabled: true, Lights: []scene.VolumetricLight{{Kind: scene.VolumetricLightPoint, CastShadow: true}}}}},
			[]string{`"volumetricFog":{`, `"castShadow":true`}},
	}
	for _, c := range cases {
		raw, err := json.Marshal(c.props)
		if err != nil {
			t.Fatal(err)
		}
		for _, want := range c.want {
			if !strings.Contains(string(raw), want) {
				t.Errorf("%s: %s is missing from %s", c.name, want, raw)
			}
		}
	}
}

func flatShadowHeightmap(t *testing.T) *scene.Heightmap {
	t.Helper()
	ground, err := scene.HeightmapFromFunc(9, 9, func(_, _ float64) float64 { return 0 })
	if err != nil {
		t.Fatal(err)
	}
	return ground
}
