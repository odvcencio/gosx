package scene

import (
	"encoding/json"
	"math"
	"testing"
)

func TestMaterialReliefSceneIR(t *testing.T) {
	const orm, height = "/textures/orm.png", "/textures/height.png"
	mat := StandardMaterial{NeuralBRDF: " /models/pbr.mll ", ORMMap: " " + orm + " ", HeightMap: " " + height + " ", ParallaxScale: 0.04, SpecularIntensityMap: " /spec.png ", SpecularColorMap: " /tint.png "}
	box := BoxGeometry{Width: 1, Height: 1, Depth: 1}
	props := Props{Graph: NewGraph(
		Mesh{ID: "surface", Geometry: box, Material: mat},
		InstancedMesh{ID: "batch", Count: 1, Geometry: box, Material: mat},
	)}
	ir := props.SceneIR()
	if len(ir.Objects) != 1 || len(ir.InstancedMeshes) != 1 {
		t.Fatalf("unexpected scene sizes %d/%d", len(ir.Objects), len(ir.InstancedMeshes))
	}
	obj, inst := ir.Objects[0], ir.InstancedMeshes[0]
	for _, desc := range []MaterialTextureDescriptors{obj.TextureDescriptors, inst.TextureDescriptors} {
		assertTextureDescriptor(t, desc.ORM, orm, TextureRoleData, TextureColorSpaceLinear, "rgba")
		assertTextureDescriptor(t, desc.SpecularIntensity, "/spec.png", TextureRoleSpecularIntensity, TextureColorSpaceLinear, "a")
		assertTextureDescriptor(t, desc.SpecularColor, "/tint.png", TextureRoleSpecularColor, TextureColorSpaceSRGB, "rgb")
		assertTextureDescriptor(t, desc.Height, height, TextureRoleData, TextureColorSpaceLinear, "r")
	}
	check := func(v any) {
		t.Helper()
		data, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		var row map[string]any
		if err = json.Unmarshal(data, &row); err != nil {
			t.Fatal(err)
		}
		if row["neuralBRDF"] != "/models/pbr.mll" || row["ormMap"] != orm || row["heightMap"] != height || row["specularIntensityMap"] != "/spec.png" || row["specularColorMap"] != "/tint.png" || row["parallaxScale"] != 0.04 {
			t.Fatalf("missing relief fields in %s", data)
		}
	}
	check(obj)
	check(inst)
	check(obj.legacyProps())
	check(inst.legacyProps())
	check(mat.legacyMaterial())
	canonical := props.CanonicalIR()
	if len(canonical.Materials) == 0 {
		t.Fatal("missing canonical materials")
	}
	for _, m := range canonical.Materials {
		check(m)
	}
}

func TestMaterialReliefScale(t *testing.T) {
	for _, scale := range []float64{0, -0.1, math.NaN(), math.Inf(1)} {
		m := StandardMaterial{ParallaxScale: scale}
		row := m.legacyMaterial()
		for _, key := range []string{"ormMap", "heightMap", "parallaxScale"} {
			if _, ok := row[key]; ok {
				t.Errorf("unexpected %s for scale %v", key, scale)
			}
		}
	}
	var record ObjectIR
	applyStandardMaterialToObjectIR(&record, StandardMaterial{HeightMap: "height.png", ParallaxScale: 1})
	if record.ParallaxScale != 0.15 {
		t.Fatalf("parallaxScale=%v", record.ParallaxScale)
	}
}

func TestNeuralBRDFLazyDemand(t *testing.T) {
	for _, kind := range []string{"objects", "materials", "instancedMeshes", "models"} {
		for _, url := range []string{"", " ", "/models/pbr.mll"} {
			raw, err := json.Marshal(map[string]any{kind: []map[string]any{{"neuralBRDF": url}}})
			if err != nil {
				t.Fatal(err)
			}
			if got := DetectLazyFeatures(raw).NeuralML; got != (len(url) > 1) {
				t.Errorf("flags for %s %q: %v", kind, url, got)
			}
		}
	}
}
