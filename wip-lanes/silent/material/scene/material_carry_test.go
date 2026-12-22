package scene

import (
	"encoding/json"
	"reflect"
	"testing"
)

// filledStandardMaterial sets every field of a StandardMaterial, so a new field
// is checked without a change here.
func filledStandardMaterial(t *testing.T) StandardMaterial {
	t.Helper()
	var material StandardMaterial
	value := reflect.ValueOf(&material).Elem()
	for i := 0; i < value.NumField(); i++ {
		switch field := value.Field(i).Addr().Interface().(type) {
		case *string:
			*field = "/" + value.Type().Field(i).Name + ".png"
		case *float64:
			*field = 0.125
		case **float64:
			*field = Float(0.25)
		case **bool:
			*field = Bool(true)
		case **[3]float64:
			*field = &[3]float64{0.1, 0.2, 0.3}
		case **Detail:
			*field = &Detail{Ground: &DetailLayer{Albedo: "/ground.png"}}
		case **GeometricSpecularAA:
			*field = &GeometricSpecularAA{Variance: 0.5, Threshold: 0.5}
		case *MaterialBlendMode:
			*field = BlendAlpha
		case *AlphaCutoff:
			*field = Cutoff(0.5)
		default:
			t.Fatalf("StandardMaterial.%s has a type this test cannot fill", value.Type().Field(i).Name)
		}
	}
	return material
}

func wireKeys(t *testing.T, record any) map[string]any {
	t.Helper()
	data, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// materialCarriers lowers one material through every node that takes one and
// returns each record as the browser gets it.
func materialCarriers(t *testing.T, material Material) map[string]map[string]any {
	t.Helper()
	ir := Props{Graph: NewGraph(
		Mesh{ID: "mesh", Geometry: CubeGeometry{Size: 1}, Material: material},
		Model{ID: "model", Src: "/a.glb", Material: material, Attachments: []Attachment{{Name: "hat", Src: "/hat.glb", Joint: "head", Material: material}}},
		InstancedMesh{ID: "instanced", Count: 1, Geometry: CubeGeometry{Size: 1}, Material: material},
		InstancedGLBMesh{ID: "crowd", Src: "/a.glb", Material: material, Instances: []MeshInstance{{}}},
	)}.SceneIR()
	if len(ir.Objects) != 1 || len(ir.Models) != 1 || len(ir.InstancedMeshes) != 1 || len(ir.InstancedGLBMeshes) != 1 {
		t.Fatalf("lowered %d objects, %d models, %d instanced meshes, %d crowds", len(ir.Objects), len(ir.Models), len(ir.InstancedMeshes), len(ir.InstancedGLBMeshes))
	}
	return map[string]map[string]any{
		"Mesh":                    wireKeys(t, ir.Objects[0]),
		"Model":                   wireKeys(t, ir.Models[0]),
		"Attachment":              wireKeys(t, ir.Models[0].Attachments[0].Material),
		"InstancedMesh":           wireKeys(t, ir.InstancedMeshes[0]),
		"InstancedGLBMesh":        wireKeys(t, ir.InstancedGLBMeshes[0]),
		"Mesh legacy":             ir.Objects[0].legacyProps(),
		"Model legacy":            ir.Models[0].legacyProps(),
		"InstancedMesh legacy":    ir.InstancedMeshes[0].legacyProps(),
		"InstancedGLBMesh legacy": ir.InstancedGLBMeshes[0].legacyProps(),
	}
}

func TestMaterialFieldsReachEveryCarrier(t *testing.T) {
	standard := filledStandardMaterial(t)
	wanted := []string{}
	value := reflect.ValueOf(standard)
	for i := 0; i < value.NumField(); i++ {
		name := value.Type().Field(i).Name
		key := wireName(name)
		wanted = append(wanted, key)
	}
	for _, c := range []struct {
		name     string
		material Material
		keys     []string
	}{
		{"StandardMaterial", standard, wanted},
		{"CustomMaterial", CustomMaterial{StandardMaterial: standard}, []string{"detail", "ior", "specularIntensity", "specularColor", "rimColor", "rimPower", "rimStrength", "clearcoatMap", "iridescenceMap"}},
		{"FlatMaterial with a pass", FlatMaterial{RenderPass: RenderAlpha}, []string{"renderPass"}},
	} {
		for carrier, record := range materialCarriers(t, c.material) {
			for _, key := range c.keys {
				if _, ok := record[key]; !ok {
					t.Errorf("%s on %s: %q is not in the record", c.name, carrier, key)
				}
			}
		}
	}

	// The canonical material table must not merge materials that differ here.
	for _, key := range []string{"rimColor", "rimPower", "rimStrength", "clearcoatMap", "iridescenceMap"} {
		ir := Props{Graph: NewGraph(Mesh{ID: "mesh", Geometry: CubeGeometry{Size: 1}, Material: standard})}.CanonicalIR()
		if len(ir.Materials) != 1 || wireKeys(t, ir.Materials[0])[key] == nil {
			t.Errorf("%q is not in the canonical material", key)
		}
	}
}

// wireName is the JSON key of a StandardMaterial field.
func wireName(field string) string {
	switch field {
	case "ORMMap":
		return "ormMap"
	case "IOR":
		return "ior"
	case "NeuralBRDF":
		return "neuralBRDF"
	}
	return string(field[0]|0x20) + field[1:]
}
