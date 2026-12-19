package preview

import (
	"math"
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/scene"
)

func TestMaterialIRPreviewFields(t *testing.T) {
	zero := 0.0
	color := [3]float64{.2, .3, .4}
	obj := scene.ObjectIR{MaterialKind: "standard", ORMMap: "orm.png", Roughness: .7, Metalness: .8, OcclusionStrength: &zero, SpecularIntensity: &zero, SpecularColor: &color, NormalMap: "n.png", HeightMap: "h.png", EmissiveMap: "e.png", ParallaxScale: .4}
	mat := materialFromObject(obj)
	if mat.ORMMap != "orm.png" || mat.RoughnessMap != "" || mat.MetalnessMap != "" || mat.OcclusionStrength == nil || *mat.OcclusionStrength != 0 || mat.SpecularIntensity == nil || *mat.SpecularIntensity != 0 || mat.SpecularColor == nil || mat.NormalMap != "n.png" || mat.HeightMap != "h.png" || mat.EmissiveMap != "e.png" {
		t.Fatalf("object material fields not preserved: %+v", mat)
	}
	inst := scene.InstancedMeshIR{MaterialKind: "standard", ORMMap: "orm.png", SpecularIntensity: &zero, SpecularColor: &color, SpecularIntensityMap: "si.png", SpecularColorMap: "sc.png", DiffuseTransmission: .5, DiffuseTransmissionColor: &color, DiffuseTransmissionMap: "weight.png", DiffuseTransmissionColorMap: "thin.png", HeightMap: "h.png", EmissiveMap: "e.png", ParallaxScale: .4}
	im := materialFromInstance(inst)
	if im.DiffuseTransmission != .5 || im.DiffuseTransmissionColor == nil || *im.DiffuseTransmissionColor != color || im.DiffuseTransmissionMap != "weight.png" || im.DiffuseTransmissionColorMap != "thin.png" || im.ORMMap != "orm.png" || im.SpecularIntensityMap != "si.png" || im.SpecularColorMap != "sc.png" || im.SpecularIntensity == nil || *im.SpecularIntensity != 0 || im.HeightMap != "h.png" || im.EmissiveMap != "e.png" {
		t.Fatalf("instance material fields not preserved: %+v", im)
	}
}

func TestTextureResolverMaterialSurface(t *testing.T) {
	root := t.TempDir()
	parent := filepath.Join(root, "public")
	if err := os.Mkdir(parent, 0755); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"packed.png", "h.png", "n.png", "e.png", "si.png", "sc.png", "../outside.png"} {
		if err := os.WriteFile(filepath.Join(parent, file), []byte("texture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	strength := .4
	obj := scene.ObjectIR{Roughness: .6, Metalness: .7, OcclusionStrength: &strength, ORMMap: "packed.png", RoughnessMap: "r.png", MetalnessMap: "m.png", OcclusionMap: "o.png", NormalMap: "n.png", HeightMap: "h.png", EmissiveMap: "e.png", SpecularIntensityMap: "si.png", SpecularColorMap: "sc.png", ParallaxScale: 8}
	resolver := newTextureResolver([]string{parent})
	raw := materialFromObject(obj)
	m := resolver.material(raw)
	if m.RoughnessMap != "" || m.MetalnessMap != "" || m.OcclusionMap != "" || m.ParallaxScale != .15 || *m.OcclusionStrength != .4 {
		t.Fatalf("packed settings: %+v", m)
	}
	for src, file := range map[string]string{m.ORMMap: "packed.png", m.HeightMap: "h.png", m.NormalMap: "n.png", m.SpecularColorMap: "sc.png", m.SpecularIntensityMap: "si.png", m.EmissiveMap: "e.png"} {
		want, err := filepath.EvalSymlinks(filepath.Join(parent, file))
		if err != nil || src != want {
			t.Fatalf("map %q got %q want %q (%v)", file, src, want, err)
		}
	}
	if len(resolver.misses) != 0 || m.Key == raw.Key || m.Key != resolver.material(raw).Key {
		t.Fatal("incorrect effective sources or texture key")
	}
	obj.HeightMap = "../outside.png"
	if got := resolver.material(materialFromObject(obj)).HeightMap; got != rejectedTextureSource(obj.HeightMap) {
		t.Fatal(got)
	}
	obj.ParallaxScale = math.NaN()
	if got := materialFromObject(obj); got.ParallaxScale != 0 || got.Key == "" {
		t.Fatal("nonfinite parallax changed material key")
	}
}

func TestBundleIRMaterialSnapshots(t *testing.T) {
	v := 0.0
	ir := scene.SceneIR{Objects: []scene.ObjectIR{{ID: "a", Kind: "box", SpecularIntensity: &v, OcclusionStrength: &v}}}
	frame := BundleIR(ir, Options{})
	v = 2
	if len(frame.Materials) != 1 {
		t.Fatal(len(frame.Materials))
	}
	m := frame.Materials[0]
	if m.SpecularIntensity == nil || *m.SpecularIntensity != 0 || m.OcclusionStrength == nil || *m.OcclusionStrength != 0 {
		t.Fatal("material pointer was not snapshotted")
	}
}
