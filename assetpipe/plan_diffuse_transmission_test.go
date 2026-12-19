package assetpipe

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestPlanDiffuseTransmissionExtensionRecognition(t *testing.T) {
	for _, required := range []bool{false, true} {
		t.Run(map[bool]string{false: "used", true: "required"}[required], func(t *testing.T) {
			dir := t.TempDir()
			doc := map[string]any{
				"asset":          map[string]any{"version": "2.0"},
				"extensionsUsed": []string{"KHR_materials_diffuse_transmission"},
				"meshes":         []map[string]any{{"primitives": []map[string]any{{"attributes": map[string]any{"POSITION": 0}}}}},
			}
			if required {
				doc["extensionsRequired"] = []string{"KHR_materials_diffuse_transmission"}
			}
			path := filepath.Join(dir, "model.gltf")
			data, err := json.Marshal(doc)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, data, 0644); err != nil {
				t.Fatal(err)
			}
			report, err := Plan([]string{dir}, Options{})
			if err != nil {
				t.Fatal(err)
			}
			asset := findAsset(t, report, "model.gltf")
			assertAction(t, asset, "preserve-pbr-extensions", "candidate")
			if asset.GLTF == nil || !containsString(asset.GLTF.ExtensionsUsed, "KHR_materials_diffuse_transmission") {
				t.Fatalf("extension missing from probe: %+v", asset.GLTF)
			}
			if required && !containsString(asset.GLTF.ExtensionsRequired, "KHR_materials_diffuse_transmission") {
				t.Fatalf("required extension missing: %+v", asset.GLTF)
			}
		})
	}
}

func containsString(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
