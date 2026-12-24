package preview

import (
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

func selectedBox(edit func(*scene.ObjectIR)) scene.SceneIR {
	box := scene.ObjectIR{ID: "box", Kind: "box", Width: 1, Height: 1, Depth: 1, Selected: true, Color: "#3070c0"}
	if edit != nil {
		edit(&box)
	}
	return scene.SceneIR{Objects: []scene.ObjectIR{box}}
}

func strokes(frame engine.RenderBundle) (out []engine.RenderObject) {
	for _, object := range frame.Objects {
		if object.VertexCount > 0 {
			out = append(out, object)
		}
	}
	return out
}

// TestSelectedMeshGlows: without an outline of its own a selected mesh is brighter,
// and a box with the same material that is not selected keeps its look.
func TestSelectedMeshGlows(t *testing.T) {
	glow := 0.2
	ir := selectedBox(func(o *scene.ObjectIR) { o.Emissive = &glow })
	plain := ir.Objects[0]
	plain.ID, plain.Selected, plain.OutlineColor = "plain", false, "#ff0000"
	ir.Objects = append(ir.Objects, plain)
	frame := BundleIR(ir, Options{})
	if len(strokes(frame)) != 0 || len(frame.InstancedMeshes) != 2 {
		t.Fatalf("%d strokes and %d meshes", len(strokes(frame)), len(frame.InstancedMeshes))
	}
	for i, want := range []float64{0.28, 0.2} {
		if got := frame.Materials[frame.InstancedMeshes[i].MaterialIndex].Emissive; !near([]float64{got}, []float64{want}) {
			t.Errorf("%s has Emissive %g, want %g", frame.InstancedMeshes[i].ID, got, want)
		}
	}
	wire := true
	frame = BundleIR(selectedBox(func(o *scene.ObjectIR) { o.Wireframe = &wire }), Options{})
	if got := frame.Materials[strokes(frame)[0].MaterialIndex].Emissive; got != 0 {
		t.Errorf("a selected wireframe has Emissive %g, want none", got)
	}
}

func TestSelectedMeshOutline(t *testing.T) {
	half := 0.5
	for name, tc := range map[string]struct {
		edit  func(*scene.ObjectIR)
		width float64
		color [4]float64
		blend string
	}{
		"color":       {func(o *scene.ObjectIR) { o.OutlineColor = "#00ff00" }, 3, [4]float64{0, 1, 0, 1}, ""},
		"width":       {func(o *scene.ObjectIR) { o.OutlineWidth = 6 }, 6, [4]float64{250. / 255, 204. / 255, 21. / 255, 1}, ""},
		"thin":        {func(o *scene.ObjectIR) { o.OutlineWidth = 0.5 }, 2, [4]float64{250. / 255, 204. / 255, 21. / 255, 1}, ""},
		"see-through": {func(o *scene.ObjectIR) { o.OutlineColor, o.Opacity = "#00ff00", &half }, 3, [4]float64{0, 1, 0, 1}, "alpha"},
	} {
		frame := BundleIR(selectedBox(tc.edit), Options{})
		drawn := strokes(frame)
		if len(drawn) != 1 || len(frame.InstancedMeshes) != 1 {
			t.Fatalf("%s: %d strokes and %d meshes, want one of each", name, len(drawn), len(frame.InstancedMeshes))
		}
		stroke := drawn[0]
		// Twelve edges of the box and a diagonal on each of its six sides.
		if stroke.VertexCount != 36 || stroke.LineWidth != tc.width {
			t.Errorf("%s: %d vertices, %g wide, want 36 and %g", name, stroke.VertexCount, stroke.LineWidth, tc.width)
		}
		if got := frame.WorldColors[stroke.VertexOffset*4 : stroke.VertexOffset*4+4]; !near(got, tc.color[:]) {
			t.Errorf("%s: color %v, want %v", name, got, tc.color)
		}
		material := frame.Materials[stroke.MaterialIndex]
		if material.Opacity != 1 || material.BlendMode != tc.blend {
			t.Errorf("%s: opacity %g and blend %q, want 1 and %q", name, material.Opacity, material.BlendMode, tc.blend)
		}
		if mesh := frame.Materials[frame.InstancedMeshes[0].MaterialIndex]; mesh.Emissive != 0 {
			t.Errorf("%s: an outlined mesh glows with %g", name, mesh.Emissive)
		}
	}
}
