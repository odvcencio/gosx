package scene

import (
	"encoding/json"
	"testing"
)

func TestMaterialDiffuseTransmissionSceneIR(t *testing.T) {
	const transmissionMap = "/textures/transmission.png"
	const colorMap = "/textures/color.png"
	color := [3]float64{0, 0, 0}
	mat := StandardMaterial{
		SpecularColorMap:            " high.png ",
		DiffuseTransmission:         0.65,
		DiffuseTransmissionColor:    &color,
		DiffuseTransmissionMap:      " " + transmissionMap + " ",
		DiffuseTransmissionColorMap: " " + colorMap + " ",
	}
	box := BoxGeometry{Width: 1, Height: 1, Depth: 1}
	props := Props{Graph: NewGraph(
		Mesh{ID: "surface", Geometry: box, Material: mat},
		InstancedMesh{ID: "batch", Count: 1, Geometry: box, Material: mat},
	)}
	ir := props.SceneIR()
	if len(ir.Objects) != 1 || len(ir.InstancedMeshes) != 1 {
		t.Fatalf("unexpected scene sizes %d/%d", len(ir.Objects), len(ir.InstancedMeshes))
	}
	for _, row := range []any{ir.Objects[0], ir.InstancedMeshes[0], ir.Objects[0].legacyProps(), ir.InstancedMeshes[0].legacyProps(), mat.legacyMaterial()} {
		data, err := json.Marshal(row)
		if err != nil {
			t.Fatal(err)
		}
		var wire map[string]any
		if err := json.Unmarshal(data, &wire); err != nil {
			t.Fatal(err)
		}
		if wire["specularColorMap"] != "high.png" || wire["diffuseTransmission"] != 0.65 || wire["diffuseTransmissionMap"] != transmissionMap || wire["diffuseTransmissionColorMap"] != colorMap {
			t.Fatalf("missing diffuse transmission fields in %s", data)
		}
		got, ok := wire["diffuseTransmissionColor"].([]any)
		if !ok || len(got) != 3 || got[0] != float64(0) || got[1] != float64(0) || got[2] != float64(0) {
			t.Fatalf("explicit black color was not preserved in %s", data)
		}
	}
	for _, desc := range []MaterialTextureDescriptors{ir.Objects[0].TextureDescriptors, ir.InstancedMeshes[0].TextureDescriptors} {
		assertTextureDescriptor(t, desc.SpecularColor, "high.png", TextureRoleSpecularColor, TextureColorSpaceSRGB, "rgb")
		assertTextureDescriptor(t, desc.DiffuseTransmission, transmissionMap, TextureRoleDiffuseTransmission, TextureColorSpaceLinear, "a")
		assertTextureDescriptor(t, desc.DiffuseTransmissionColor, colorMap, TextureRoleDiffuseTransmissionColor, TextureColorSpaceSRGB, "rgb")
	}
	defaults, err := json.Marshal(StandardMaterial{}.legacyMaterial())
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(defaults, &wire); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"diffuseTransmission", "diffuseTransmissionColor", "diffuseTransmissionMap", "diffuseTransmissionColorMap"} {
		if _, exists := wire[key]; exists {
			t.Errorf("unexpected default wire key %s in %s", key, defaults)
		}
	}
}

func TestMaterialDiffuseTransmissionNilColor(t *testing.T) {
	data, err := json.Marshal(StandardMaterial{DiffuseTransmission: 0.4}.legacyMaterial())
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(data, &wire); err != nil {
		t.Fatal(err)
	}
	if _, exists := wire["diffuseTransmissionColor"]; exists {
		t.Fatalf("nil color must omit key: %s", data)
	}
}

func TestMaterialDiffuseTransmissionImportedModel(t *testing.T) {
	// Import paths share the same model surface material lowering contract.
	mat := StandardMaterial{DiffuseTransmission: 0.3}
	data, err := json.Marshal(mat.legacyMaterial())
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(data, &wire); err != nil {
		t.Fatal(err)
	}
	if wire["diffuseTransmission"] != 0.3 {
		t.Fatalf("missing imported model material field: %s", data)
	}
}
