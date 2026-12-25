package preview

import (
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestDepthWriteReachesThePicture puts a see-through mesh behind an opaque one, which
// hides it only while it writes depth.
func TestDepthWriteReachesThePicture(t *testing.T) {
	half, on, off := 0.5, true, false
	green := func(option *bool, instanced bool) uint8 {
		t.Helper()
		ir := scene.SceneIR{Objects: []scene.ObjectIR{{ID: "behind", Kind: "box", Z: -1, Width: 1, Height: 1, Depth: 0.2, Color: "#00ff00", MaterialKind: "flat", Opacity: &half}}}
		if instanced {
			ir.InstancedMeshes = []scene.InstancedMeshIR{{ID: "front", Kind: "box", Count: 1, Width: 1, Height: 1, Depth: 0.2, Color: "#ff0000", MaterialKind: "flat",
				Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 1}, DepthWrite: option}}
		} else {
			ir.Objects = append(ir.Objects, scene.ObjectIR{ID: "front", Kind: "box", Z: 1, Width: 1, Height: 1, Depth: 0.2, Color: "#ff0000", MaterialKind: "flat", DepthWrite: option})
		}
		result := renderLines(t, ir)
		if len(result.Bundle.Diagnostics) != 0 {
			t.Errorf("the scene is reported: %+v", result.Bundle.Diagnostics)
		}
		return result.Image.RGBAAt(50, 50).G
	}
	for _, instanced := range []bool{false, true} {
		if hidden, still, painted := green(nil, instanced), green(&on, instanced), green(&off, instanced); hidden != 0 || still != 0 || painted < 90 {
			t.Errorf("instanced %v: the mesh behind adds %d by default, %d with DepthWrite on and %d with it off", instanced, hidden, still, painted)
		}
	}
}
