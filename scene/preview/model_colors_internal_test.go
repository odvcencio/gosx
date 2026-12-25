package preview

import (
	"image/color"
	"slices"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// paintedModel is an unlit square with the given vertex colors. change may alter it.
func paintedModel(kind, material string, change func(*gltfedit.Document, *gltfedit.Primitive), colors ...float64) string {
	return writeModel(func(doc *gltfedit.Document) {
		square, zero := quad(doc, 1), 0
		if len(colors) > 0 {
			square.Attributes["COLOR_0"] = addFloats(doc, kind, colors...)
		}
		square.Material = &zero
		if change != nil {
			change(doc, &square)
		}
		setSection(doc, "materials", `[`+material+`]`)
		doc.Meshes = []gltfedit.Mesh{{Name: "square", Primitives: []gltfedit.Primitive{square}}}
	})
}

func unlitMaterial(rest string) string {
	return `{"extensions":{"KHR_materials_unlit":{}},"doubleSided":true` + rest + `}`
}

func drawPainted(t *testing.T, ir scene.SceneIR) *Result {
	t.Helper()
	result, err := RenderIR(ir, Options{Width: 64, Height: 64, Background: "#000000"})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Bundle.Diagnostics) != 0 {
		t.Errorf("reports: %+v", result.Bundle.Diagnostics)
	}
	return result
}

// modelScene puts the model right in front of the default camera.
func modelScene(src string) scene.SceneIR {
	return scene.SceneIR{Models: []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "m", Y: 2.5, Z: 4}, Src: src}}}
}

// closeColor allows a rounding step or two of the 8-bit color that a material keeps.
func closeColor(a, b color.RGBA) bool {
	near := func(a, b uint8) bool { return max(a, b)-min(a, b) <= 2 }
	return near(a.R, b.R) && near(a.G, b.G) && near(a.B, b.B)
}

// TestModelVertexColorsTintTheMaterial: a vertex color draws like the same color in
// the material, whether the mesh stands alone, wears a skin, morphs, has no normals or
// indices, or comes in instances.
func TestModelVertexColorsTintTheMaterial(t *testing.T) {
	skin := func(doc *gltfedit.Document, square *gltfedit.Primitive) {
		square.Attributes["JOINTS_0"] = addFloats(doc, "VEC4", make([]float64, 16)...)
		square.Attributes["WEIGHTS_0"] = addFloats(doc, "VEC4", 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0)
		mesh, skin := 0, 0
		doc.AddNode(gltfedit.Node{Mesh: &mesh, Skin: &skin})
		doc.AddNode(gltfedit.Node{Name: "bone"})
		doc.Skins = []gltfedit.Skin{{Joints: []int{1}}}
		doc.MarkSkinsChanged()
	}
	shapes := map[string]func(*gltfedit.Document, *gltfedit.Primitive){
		"plain":   nil,
		"skinned": skin,
		"flat":    func(_ *gltfedit.Document, square *gltfedit.Primitive) { delete(square.Attributes, "NORMAL") },
		"morphed": func(doc *gltfedit.Document, square *gltfedit.Primitive) {
			square.Targets = []map[string]int{{"POSITION": addVec3(doc, make([]float64, 12)...)}}
		},
		"without index": func(_ *gltfedit.Document, square *gltfedit.Primitive) { square.Indices = nil },
	}
	colors := []float64{0.5, 0.25, 1, 0.5, 0.25, 1, 0.5, 0.25, 1, 0.5, 0.25, 1}
	for name, change := range shapes {
		tinted := drawPainted(t, modelScene(paintedModel("VEC3", unlitMaterial(`,"pbrMetallicRoughness":{"baseColorFactor":[0.5,1,0.5,1]}`), change, colors...)))
		want := drawPainted(t, modelScene(paintedModel("", unlitMaterial(`,"pbrMetallicRoughness":{"baseColorFactor":[0.25,0.25,0.5,1]}`), change)))
		got, expected := tinted.Image.RGBAAt(36, 30), want.Image.RGBAAt(36, 30)
		if !closeColor(got, expected) || expected.B < 40 {
			t.Errorf("%s: the vertex color gives %v, the same color in the material %v", name, got, expected)
		}
	}

	src := paintedModel("VEC3", unlitMaterial(""), nil, colors...)
	batch := drawPainted(t, scene.SceneIR{InstancedGLBMeshes: []scene.InstancedGLBMeshIR{{ID: "b", Src: src, Palette: []string{"#ff0000"},
		Instances: []scene.MeshInstanceIR{{Tint: 1, Y: 2.5, Z: 4}}}}})
	single := drawPainted(t, modelScene(src))
	if got, plain := batch.Image.RGBAAt(36, 30), single.Image.RGBAAt(36, 30); got.G != 0 || got.B != 0 || got.R != plain.R {
		t.Errorf("a red instance of the model has %v, want the red of %v alone", got, plain)
	}
}

// TestModelVertexColorsBlendBetweenCorners: each corner keeps its color, and the
// middle of an edge has half of both.
func TestModelVertexColorsBlendBetweenCorners(t *testing.T) {
	picture := drawPainted(t, modelScene(paintedModel("VEC3", unlitMaterial(""), nil, 1, 0, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0)))
	row := make([]color.RGBA, 0, 64)
	for x := range 64 {
		if c := picture.Image.RGBAAt(x, 32); c.R|c.B != 0 {
			row = append(row, c)
		}
	}
	if len(row) < 10 {
		t.Fatalf("the square covers %d pixels", len(row))
	}
	first, middle, last := row[1], row[len(row)/2], row[len(row)-2]
	if first.R < 200 || first.B > 120 || last.B < 200 || last.R > 120 || max(middle.R, middle.B)-min(middle.R, middle.B) > 20 {
		t.Errorf("left %v, middle %v, right %v; want red to blue", first, middle, last)
	}
}

// TestModelVertexColorsCarryOpacity: the fourth number fades a blended material,
// cuts a cutout material, and changes nothing in an opaque one.
func TestModelVertexColorsCarryOpacity(t *testing.T) {
	at := func(alphaMode string, opacity float64) color.RGBA {
		white := []float64{1, 1, 1, opacity}
		src := paintedModel("VEC4", unlitMaterial(alphaMode), nil, slices.Concat(white, white, white, white)...)
		return drawPainted(t, modelScene(src)).Image.RGBAAt(36, 30)
	}
	full, black := at("", 1), color.RGBA{A: 255}
	if full.G < 200 {
		t.Fatalf("a white square has %v", full)
	}
	if got := at("", 0.3); got != full {
		t.Errorf("an opaque material shows %v with opacity 0.3, want %v", got, full)
	}
	if got := at(`,"alphaMode":"BLEND"`, 0.3); got.G == 0 || got.G >= full.G-20 {
		t.Errorf("a blended material shows %v with opacity 0.3", got)
	}
	if cut, kept := at(`,"alphaMode":"MASK","alphaCutoff":0.5`, 0.3), at(`,"alphaMode":"MASK","alphaCutoff":0.5`, 0.7); cut != black || kept != full {
		t.Errorf("a cutout at 0.5 shows %v with opacity 0.3 and %v with 0.7", cut, kept)
	}
}

// TestDamagedVertexColorsAreReported: a model whose colors do not fit its vertices
// does not load, and the preview says why.
func TestDamagedVertexColorsAreReported(t *testing.T) {
	for name, src := range map[string]string{
		"too few":     paintedModel("VEC3", unlitMaterial(""), nil, 1, 0, 0),
		"two numbers": paintedModel("VEC2", unlitMaterial(""), nil, 1, 0, 1, 0, 1, 0, 1, 0),
	} {
		frame := BundleIR(modelScene(src), Options{})
		if !slices.ContainsFunc(frame.Diagnostics, func(d engine.RenderDiagnostic) bool { return d.Target == "m" }) {
			t.Errorf("%s: no report in %+v", name, frame.Diagnostics)
		}
	}
}
