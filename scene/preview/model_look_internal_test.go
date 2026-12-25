package preview

import (
	"bytes"
	"fmt"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// lookSquare is a square of a file with one material.
func lookSquare(material string) string {
	return writeModel(func(doc *gltfedit.Document) {
		square, zero := quad(doc, 1), 0
		square.Material = &zero
		setSection(doc, "materials", `[`+material+`]`)
		doc.Meshes = []gltfedit.Mesh{{Name: "square", Primitives: []gltfedit.Primitive{square}}}
	})
}

// lookVertices is the same square as the vertices of an ordinary mesh.
func lookVertices() *scene.MeshVertices {
	return &scene.MeshVertices{Count: 4, Indices: []uint32{0, 1, 2, 0, 2, 3},
		Positions: []float64{-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0},
		Normals:   []float64{0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1}, UVs: []float64{0, 1, 1, 1, 1, 0, 0, 0}}
}

// overStripe draws a record in front of a green wall that fills the right half.
func overStripe(t *testing.T, add func(*scene.SceneIR)) *Result {
	t.Helper()
	wall := scene.ObjectIR{ID: "wall", Kind: "box", X: 5, Y: 2.5, Z: -2, Width: 10, Height: 10, Depth: 0.1, MaterialKind: "flat", Color: "#208040"}
	ir := scene.SceneIR{Objects: []scene.ObjectIR{wall}, Environment: scene.EnvironmentIR{AmbientColor: "#ffffff", AmbientIntensity: 1}}
	add(&ir)
	result, err := RenderIR(ir, Options{Width: 64, Height: 64, Background: "#101020"})
	if err != nil {
		t.Fatal(err)
	}
	return result
}

// TestModelDrawsWithItsOwnOpacityAndBlendMode: a model with an opacity, a blend mode
// or a see-through material draws like an ordinary mesh with the same material, alone
// and in instances, whatever the alpha mode of the file says.
func TestModelDrawsWithItsOwnOpacityAndBlendMode(t *testing.T) {
	const surface = `"doubleSided":false,"pbrMetallicRoughness":{"metallicFactor":0,"roughnessFactor":0.5}`
	files := map[string]string{
		"opaque": lookSquare(`{` + surface + `}`), "blend": lookSquare(`{"alphaMode":"BLEND",` + surface + `}`),
		"cut out": lookSquare(`{"alphaMode":"MASK",` + surface + `}`),
		"bottle":  lookSquare(`{"extensions":{"KHR_materials_transmission":{"transmissionFactor":1}},` + surface + `}`),
	}
	red := func(opacity float64, blend string) scene.ObjectIR {
		return scene.ObjectIR{Color: "#cc2200", Roughness: 0.5, Opacity: &opacity, BlendMode: blend}
	}
	kind := func(name string, opacity *float64) scene.ObjectIR {
		return scene.ObjectIR{Color: "#cc2200", Roughness: 0.5, MaterialKind: name, Opacity: opacity}
	}
	solid := overStripe(t, func(ir *scene.SceneIR) {
		ir.Models = []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "m", Y: 2.5, Z: 4, Color: "#cc2200"}, Src: files["opaque"]}}
	})
	for _, tc := range []struct {
		name string
		look scene.ObjectIR
		on   []string
	}{
		{"opacity", red(0.5, ""), []string{"opaque", "blend"}},
		{"opacity zero", red(0, ""), []string{"opaque", "blend"}},
		{"opacity and blend mode", red(0.5, "alpha"), []string{"opaque", "blend"}},
		{"additive", red(1, "additive"), []string{"opaque", "blend"}},
		{"faint additive", red(0.5, "additive"), []string{"opaque", "blend"}},
		{"glass", kind("glass", nil), []string{"opaque", "blend", "cut out", "bottle"}},
		{"thick glass", kind("glass", scene.Float(0.8)), []string{"opaque", "blend", "cut out", "bottle"}},
		{"ghost", kind("ghost", nil), []string{"opaque", "blend", "cut out", "bottle"}},
		{"glow", kind("glow", nil), []string{"opaque", "blend", "cut out", "bottle"}},
	} {
		mesh := overStripe(t, func(ir *scene.SceneIR) {
			object := tc.look
			object.ID, object.Kind, object.Y, object.Z, object.Vertices = "m", "gltf-mesh", 2.5, 4, lookVertices()
			ir.Objects = append(ir.Objects, object)
		})
		if bytes.Equal(mesh.Image.Pix, solid.Image.Pix) {
			t.Fatalf("%s: the ordinary mesh is solid", tc.name)
		}
		for _, file := range tc.on {
			model := overStripe(t, func(ir *scene.SceneIR) {
				object := tc.look
				object.ID, object.Y, object.Z = "m", 2.5, 4
				ir.Models = []scene.ModelIR{{ObjectIR: object, Src: files[file]}}
			})
			batch := overStripe(t, func(ir *scene.SceneIR) {
				ir.InstancedGLBMeshes = []scene.InstancedGLBMeshIR{{ID: "m", Src: files[file], MaterialKind: tc.look.MaterialKind, Color: tc.look.Color,
					Roughness: tc.look.Roughness, Opacity: tc.look.Opacity, BlendMode: tc.look.BlendMode, Instances: []scene.MeshInstanceIR{{Y: 2.5, Z: 4}}}}
			})
			for name, got := range map[string]*Result{"model": model, "instances": batch} {
				if at := firstDifference(got.Image.Pix, mesh.Image.Pix); at >= 0 {
					x, y := at/4%64, at/256
					t.Errorf("%s on a %s file: the %s has %v at %d,%d, the mesh %v", tc.name, file, name, got.Image.RGBAAt(x, y), x, y, mesh.Image.RGBAAt(x, y))
				}
			}
		}
	}
}

// firstDifference returns the first byte where two pictures are more than a
// rounding step apart, or -1.
func firstDifference(a, b []byte) int {
	for i := range a {
		if max(a[i], b[i])-min(a[i], b[i]) > 1 {
			return i
		}
	}
	return -1
}

// TestModelKeepsTheAlphaModeOfItsFile lists what does not touch the choice of the file.
func TestModelKeepsTheAlphaModeOfItsFile(t *testing.T) {
	lamp := `"emissiveFactor":[1,0,0],"extensions":{"KHR_materials_emissive_strength":{"emissiveStrength":3}}`
	files := map[string]string{"opaque": lookSquare(`{` + lamp + `}`), "blend": lookSquare(`{"alphaMode":"BLEND",` + lamp + `}`), "cut out": lookSquare(`{"alphaMode":"MASK",` + lamp + `}`)}
	look := func(m engine.RenderMaterial) string {
		return fmt.Sprintf("pass %q blend %q opacity %v cutoff %v glow %v", m.RenderPass, m.BlendMode, m.Opacity, m.AlphaCutoff, m.Emissive)
	}
	for _, tc := range []struct {
		name, file string
		look       scene.ObjectIR
		want       string
	}{
		{"color", "opaque", scene.ObjectIR{Color: "#ff0000"}, `pass "opaque" blend "" opacity 1 cutoff 0 glow 3`},
		{"full opacity", "opaque", scene.ObjectIR{Opacity: scene.Float(1)}, `pass "opaque" blend "" opacity 1 cutoff 0 glow 3`},
		{"full opacity", "blend", scene.ObjectIR{Opacity: scene.Float(1)}, `pass "alpha" blend "alpha" opacity 1 cutoff 0 glow 3`},
		{"half opacity", "blend", scene.ObjectIR{Opacity: scene.Float(0.5)}, `pass "alpha" blend "alpha" opacity 0.5 cutoff 0 glow 3`},
		{"half opacity", "cut out", scene.ObjectIR{Opacity: scene.Float(0.6)}, `pass "opaque" blend "" opacity 0.6 cutoff 0.5 glow 3`},
		{"half opacity without the cutoff", "cut out", scene.ObjectIR{Opacity: scene.Float(0.6), AlphaCutoff: scene.CutoffDisabled()}, `pass "" blend "" opacity 0.6 cutoff 0 glow 3`},
		{"a pass", "blend", scene.ObjectIR{RenderPass: "additive"}, `pass "additive" blend "" opacity 1 cutoff 0 glow 3`},
		{"matte", "opaque", scene.ObjectIR{MaterialKind: "matte"}, `pass "opaque" blend "" opacity 1 cutoff 0 glow 3`},
		{"glow", "cut out", scene.ObjectIR{MaterialKind: "glow"}, `pass "" blend "" opacity 0.92 cutoff 0 glow 3`},
		{"glow with a cutoff", "cut out", scene.ObjectIR{MaterialKind: "glow", AlphaCutoff: scene.Cutoff(0.1)}, `pass "" blend "" opacity 0.92 cutoff 0.1 glow 3`},
	} {
		frame := bundleModel(scene.ModelIR{ObjectIR: tc.look, Src: files[tc.file]})
		if got := look(frame.Materials[frame.InstancedMeshes[0].MaterialIndex]); got != tc.want {
			t.Errorf("%s on a %s file: %s, want %s", tc.name, tc.file, got, tc.want)
		}
	}
}

// TestGearAndLinesTakeTheLookOfTheirModel: gear on a joint and the lines of a file
// follow the same rule as the triangles of the model.
func TestGearAndLinesTakeTheLookOfTheirModel(t *testing.T) {
	visor := scene.AttachmentIR{Name: "visor", Src: lookSquare(`{}`), Joint: "root", Material: &scene.ObjectIR{ID: "visor", Kind: "attachment", Opacity: scene.Float(0.7), BlendMode: "alpha"}}
	frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "m"}, Src: gearRig(false, false), Attachments: []scene.AttachmentIR{visor}})
	if got := frame.Materials[meshNamed(t, frame, "m/visor/square-prim-0").MaterialIndex]; got.RenderPass != "" || got.BlendMode != "alpha" || got.Opacity != 0.7 {
		t.Errorf("the visor has pass %q, blend mode %q and opacity %v", got.RenderPass, got.BlendMode, got.Opacity)
	}
	ir, _ := expandModels(scene.SceneIR{Models: []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "m", BlendMode: "additive"}, Src: strokeModel(3, nil)}}}, newTextureResolver(nil), 0)
	if len(ir.Objects) != 1 || ir.Objects[0].RenderPass != "" || ir.Objects[0].BlendMode != "additive" {
		t.Errorf("the lines are %+v, want additive ones without the pass of the file", ir.Objects)
	}
}

// TestSeeThroughInstancesAreSortedByDistance: the order of the instances in a batch
// does not change the picture, and a batch looks like separate models.
func TestSeeThroughInstancesAreSortedByDistance(t *testing.T) {
	file := lookSquare(`{"doubleSided":true,"pbrMetallicRoughness":{"metallicFactor":0,"roughnessFactor":0.5}}`)
	half := 0.5
	at := func(id string, z float64, tint int) scene.MeshInstanceIR {
		return scene.MeshInstanceIR{ID: id, Y: 2.5, Z: z, Tint: tint}
	}
	batch := func(instances ...scene.MeshInstanceIR) *Result {
		return overStripe(t, func(ir *scene.SceneIR) {
			ir.InstancedGLBMeshes = []scene.InstancedGLBMeshIR{{ID: "b", Src: file, Color: "#ffffff", Opacity: &half, Palette: []string{"#ff0000", "#0000ff"}, Instances: instances}}
		})
	}
	near, far := at("near", 4, 1), at("far", 3, 2)
	first, second := batch(near, far), batch(far, near)
	if d := firstDifference(first.Image.Pix, second.Image.Pix); d >= 0 {
		t.Errorf("the order of the instances changes the picture at byte %d", d)
	}
	models := overStripe(t, func(ir *scene.SceneIR) {
		for _, m := range []struct {
			id, color string
			z         float64
		}{{"near", "#ff0000", 4}, {"far", "#0000ff", 3}} {
			ir.Models = append(ir.Models, scene.ModelIR{ObjectIR: scene.ObjectIR{ID: m.id, Y: 2.5, Z: m.z, Color: m.color, Opacity: &half}, Src: file})
		}
	})
	if d := firstDifference(first.Image.Pix, models.Image.Pix); d >= 0 {
		t.Errorf("a batch and separate models differ at byte %d", d)
	}
	if p := first.Image.RGBAAt(16, 32); p.R <= p.B {
		t.Errorf("the near red square does not lie over the far blue one: %v", p)
	}
}
