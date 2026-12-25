package preview

import (
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// strokeModel holds one primitive of the given mode with corners at x = 0, 1, 2 on
// a node that stands one unit up.
func strokeModel(mode int, fill func(*gltfedit.Document, *gltfedit.Primitive)) string {
	return writeModel(func(doc *gltfedit.Document) {
		primitive := gltfedit.Primitive{Mode: &mode, Material: new(int), Attributes: map[string]int{"POSITION": addVec3(doc, 0, 0, 0, 1, 0, 0, 2, 0, 0)}}
		setSection(doc, "materials", `[{"pbrMetallicRoughness":{"baseColorFactor":[1,0,0,0.5]},"alphaMode":"BLEND"}]`)
		if fill != nil {
			fill(doc, &primitive)
		}
		doc.Meshes = []gltfedit.Mesh{{Name: "stroke", Primitives: []gltfedit.Primitive{primitive}}}
		doc.AddNode(gltfedit.Node{Mesh: pointer(0), Translation: []float64{0, 1, 0}})
	})
}

func strokesOf(t *testing.T, src string) scene.SceneIR {
	t.Helper()
	ir, diagnostics := expandModels(scene.SceneIR{Models: []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "m", X: 5}, Src: src}}}, newTextureResolver(nil), 0)
	for _, d := range diagnostics {
		t.Errorf("%s: %s", d.Code, d.Message)
	}
	return ir
}

func TestModelLinesJoinTheirCorners(t *testing.T) {
	indices := func(doc *gltfedit.Document, primitive *gltfedit.Primitive) {
		index, err := doc.AddAccessorInts([]int32{2, 0}, "SCALAR", gltfedit.ComponentUnsignedShort, false, 0)
		if err != nil {
			t.Fatal(err)
		}
		primitive.Indices = &index
	}
	for name, tc := range map[string]struct {
		mode int
		fill func(*gltfedit.Document, *gltfedit.Primitive)
		want [][2]int
	}{
		"pairs": {1, func(doc *gltfedit.Document, primitive *gltfedit.Primitive) {
			primitive.Attributes["POSITION"] = addVec3(doc, 0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0)
		}, [][2]int{{0, 1}, {2, 3}}},
		"loop":          {2, nil, [][2]int{{0, 1}, {1, 2}, {2, 0}}},
		"strip":         {3, nil, [][2]int{{0, 1}, {1, 2}}},
		"indexed pairs": {1, indices, [][2]int{{2, 0}}},
	} {
		ir := strokesOf(t, strokeModel(tc.mode, tc.fill))
		if len(ir.Objects) != 1 || ir.Objects[0].Kind != "lines" || ir.Objects[0].ID != "m/stroke-lines-0" {
			t.Fatalf("%s: objects %+v", name, ir.Objects)
		}
		lines := ir.Objects[0]
		if !slices.Equal(lines.LineSegments, tc.want) {
			t.Errorf("%s: segments %v, want %v", name, lines.LineSegments, tc.want)
		}
		if lines.Points[2] != scene.Vec3(2, 1, 0) || !near(translation(lines.ParentMatrix), []float64{5, 0, 0}) {
			t.Errorf("%s: corner %v under %v", name, lines.Points[2], lines.ParentMatrix)
		}
		if lines.Color != "#ff0000" || *lines.Opacity != 0.5 || lines.BlendMode != "alpha" {
			t.Errorf("%s: color %s, opacity %v, blend %q", name, lines.Color, *lines.Opacity, lines.BlendMode)
		}
	}
}

func TestModelPointsKeepColorsSizesAndExtras(t *testing.T) {
	src := strokeModel(0, func(doc *gltfedit.Document, primitive *gltfedit.Primitive) {
		primitive.Attributes["COLOR_0"] = addFloats(doc, "VEC4", 1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 2, 0.4)
		primitive.Attributes["_POINT_SIZE"] = addFloats(doc, "SCALAR", 1, -2, 3)
		index, err := doc.AddAccessorInts([]int32{2, 1}, "SCALAR", gltfedit.ComponentUnsignedShort, false, 0)
		if err != nil {
			t.Fatal(err)
		}
		primitive.Indices = &index
		primitive.Extras = []byte(`{"size":9,"opacity":"thick","gosx":{"size":4,"style":"glow","x":0.5,"pointSizeScale":10}}`)
	})
	ir := strokesOf(t, src)
	if len(ir.Points) != 1 {
		t.Fatalf("points %+v", ir.Points)
	}
	cloud := ir.Points[0]
	if cloud.ID != "m/stroke-points-0" || cloud.Count != 2 || !near(cloud.Positions, []float64{2, 1, 0, 1, 1, 0}) {
		t.Errorf("cloud %s holds %d points at %v", cloud.ID, cloud.Count, cloud.Positions)
	}
	if !slices.Equal(cloud.Colors, []string{"#0000ff66", "#00ff00ff"}) || !near(cloud.Sizes, []float64{30, 0}) {
		t.Errorf("colors %v, sizes %v", cloud.Colors, cloud.Sizes)
	}
	if cloud.Size != 4 || cloud.Style != "glow" || cloud.X != 0.5 || cloud.Opacity != 0.5 || *cloud.DepthWrite || cloud.BlendMode != "alpha" {
		t.Errorf("settings %+v", cloud)
	}
}

// TestModelMaterialColorsLinesOnly: in the browser the material of a model changes
// its lines and leaves its points as the file has them.
func TestModelMaterialColorsLinesOnly(t *testing.T) {
	for mode, want := range map[int]string{0: "#ff0000", 3: "#00ff00"} {
		batch := []scene.InstancedGLBMeshIR{{ID: "b", Src: strokeModel(mode, nil), Color: "#00ff00", Instances: []scene.MeshInstanceIR{{X: 1}, {X: 2}}}}
		ir, _ := expandModels(scene.SceneIR{InstancedGLBMeshes: batch}, newTextureResolver(nil), 0)
		var colors []string
		var places []float64
		for _, cloud := range ir.Points {
			colors, places = append(colors, cloud.Color), append(places, cloud.ParentMatrix[12])
		}
		for _, lines := range ir.Objects {
			colors, places = append(colors, lines.Color), append(places, lines.ParentMatrix[12])
		}
		if !slices.Equal(colors, []string{want, want}) || !near(places, []float64{1, 2}) || len(ir.InstancedMeshes) != 0 {
			t.Errorf("mode %d: colors %v at %v, want %s at 1 and 2; %d meshes", mode, colors, places, want, len(ir.InstancedMeshes))
		}
	}
}

func TestModelStrokesReachTheFrameAndCountForFit(t *testing.T) {
	for _, mode := range []int{0, 3} {
		frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "m"}, Src: strokeModel(mode, nil), Fit: "contain", Bounds: 6})
		if len(frame.Points)+len(frame.Objects) != 1 {
			t.Errorf("mode %d: the frame holds %d clouds and %d lines", mode, len(frame.Points), len(frame.Objects))
		}
		ir, _ := expandModels(scene.SceneIR{Models: []scene.ModelIR{{Src: strokeModel(mode, nil), Fit: "contain", Bounds: 6}}}, newTextureResolver(nil), 0)
		placement := []float64(nil)
		if mode == 0 {
			placement = ir.Points[0].ParentMatrix
		} else {
			placement = ir.Objects[0].ParentMatrix
		}
		if !near(placement[:1], []float64{3}) || !near(translation(placement), []float64{-3, -3, 0}) {
			t.Errorf("mode %d: a file two units wide gets %v for Bounds 6", mode, placement)
		}
	}
}

func TestDamagedModelStrokesAreReported(t *testing.T) {
	corners := func(indices ...int32) func(*gltfedit.Document, *gltfedit.Primitive) {
		return func(doc *gltfedit.Document, primitive *gltfedit.Primitive) {
			index, _ := doc.AddAccessorInts(indices, "SCALAR", gltfedit.ComponentUnsignedShort, false, 0)
			primitive.Indices = &index
		}
	}
	for name, src := range map[string]string{
		"three corners for pairs": strokeModel(1, nil),
		"one corner for pairs":    strokeModel(1, corners(1)),
		"one corner for a strip":  strokeModel(3, corners(1)),
		"one corner for a loop":   strokeModel(2, corners(1)),
	} {
		// Without a usable pair the corners would join in order.
		frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "m"}, Src: src})
		if len(frame.Objects) != 0 || !slices.ContainsFunc(frame.Diagnostics, func(d engine.RenderDiagnostic) bool { return strings.Contains(d.Message, "do not fit primitive mode") }) {
			t.Errorf("%s: %d lines, reports %+v", name, len(frame.Objects), frame.Diagnostics)
		}
	}
	for name, fill := range map[string]func(*gltfedit.Document, *gltfedit.Primitive){
		"index past the end": func(doc *gltfedit.Document, primitive *gltfedit.Primitive) {
			index, _ := doc.AddAccessorInts([]int32{7}, "SCALAR", gltfedit.ComponentUnsignedShort, false, 0)
			primitive.Indices = &index
		},
		"too few colors": func(doc *gltfedit.Document, primitive *gltfedit.Primitive) {
			primitive.Attributes["COLOR_0"] = addFloats(doc, "VEC3", 1, 1, 1)
		},
		"too few sizes": func(doc *gltfedit.Document, primitive *gltfedit.Primitive) {
			primitive.Attributes["SIZE"] = addFloats(doc, "SCALAR", 1)
		},
	} {
		frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "m"}, Src: strokeModel(0, fill)})
		if !slices.ContainsFunc(frame.Diagnostics, func(d engine.RenderDiagnostic) bool { return strings.Contains(d.Message, "could not load") }) {
			t.Errorf("%s: no report in %+v", name, frame.Diagnostics)
		}
	}
}

// TestModelVertexColorsAreReported proves the row "glTF model parts" of the support
// table: colors per vertex change nothing in the picture, and the preview says so.
func TestModelVertexColorsAreReported(t *testing.T) {
	picture := func(painted bool) *Result {
		result, err := RenderIR(scene.SceneIR{Models: []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "m"}, Src: writeModel(func(doc *gltfedit.Document) {
			square := quad(doc, 1)
			if painted {
				square.Attributes["COLOR_0"] = addFloats(doc, "VEC3", 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0)
			}
			doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{square}}}
		})}}}, Options{Width: 32, Height: 32})
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	painted, plain := picture(true), picture(false)
	if !same(painted, plain) {
		t.Error("vertex colors change the picture; update scene/capability/native.go")
	}
	reported := func(result *Result) bool {
		return slices.ContainsFunc(result.Bundle.Diagnostics, func(d engine.RenderDiagnostic) bool {
			return d.Code == "scene.preview.model_partial" && strings.Contains(d.Message, "vertex colors")
		})
	}
	if !reported(painted) || reported(plain) {
		t.Errorf("reports: painted %v, plain %v", painted.Bundle.Diagnostics, plain.Bundle.Diagnostics)
	}
}

// TestModelLinesSpinByTheirExtras: a file may turn its lines over time, and a model
// adds no motion of its own to them.
func TestModelLinesSpinByTheirExtras(t *testing.T) {
	pathOf := func(extras string, seconds float64) engine.RenderBundle {
		src := strokeModel(3, func(_ *gltfedit.Document, primitive *gltfedit.Primitive) { primitive.Extras = []byte(extras) })
		return BundleIR(scene.SceneIR{Models: []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "m", X: 5, SpinX: 1, ShiftX: 1}, Src: src}}}, Options{Time: seconds})
	}
	turned, spun := pathOf(`{"rotationZ":1.5}`, 0), pathOf(`{"rotationZ":0.5,"spinZ":0.5}`, 2)
	if len(turned.WorldPositions) == 0 || !near(spun.WorldPositions, turned.WorldPositions) {
		t.Errorf("after two seconds the lines are at %v, want %v", spun.WorldPositions, turned.WorldPositions)
	}
}
