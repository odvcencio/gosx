package inspect

import "testing"

func TestSurfaceMapsOnObjectsModelsAndInstances(t *testing.T) {
	doc := []byte(`{
	  "schema":"gosx.scene3d.ir.v1",
	  "objects":[{"id":"wall","kind":"box","ormMap":"/wall.png","heightMap":"/h.png","neuralBRDF":"/surface.mll","clearcoatNormalMap":"/coat.png"}],
	  "models":[{"id":"sign","src":"/sign.glb","specularColorMap":"/tint.png"}],
	  "instancedMeshes":[{"id":"tiles","kind":"box","count":1,"specularIntensityMap":"/spec.png"}],
	  "instancedGLBMeshes":[{"id":"props","src":"/post.glb","heightMap":"/h.png"}]
	}`)
	r, err := InspectJSON("scene.json", doc, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if r.Assets.Textures != 6 || r.Memory.TextureBytes != 6*defaultTextureBytes {
		t.Fatalf("material texture slots=%d, size=%d", r.Assets.Textures, r.Memory.TextureBytes)
	}
	for name, want := range map[string]int{"ormMap": 1, "heightMap": 2, "specularColorMap": 1, "specularIntensityMap": 1, "clearcoatNormalMap": 1, "neuralBRDF": 1} {
		if got := r.FeatureUse["material."+name]; got != want {
			t.Errorf("%s count=%d, want %d", name, got, want)
		}
	}
}
