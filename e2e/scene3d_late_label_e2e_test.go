//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"math"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// A scene without a label starts without the text layout engine. The first
// label that a live command adds has to load it, or it stays in the corner.
func TestScene3DLateLabel(t *testing.T) {
	props := func(nodes ...scene.Node) scene.Props {
		return scene.Props{
			Background: "#102030",
			Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 90, Near: 0.1, Far: 30},
			Graph:      scene.NewGraph(append([]scene.Node{scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: scene.FlatMaterial{Color: "#c04020"}}}, nodes...)...),
		}
	}
	page := shippedWebGLPage(t, props(), uv1Fixture{})
	page.waitFor(t, `window.mounted === true && !!document.getElementById("scene").__gosxScene3DHandle`, 75*time.Second, "the scene to mount")
	label := scene.Label{ID: "sign", Text: "late", Position: scene.Vector3{X: 3, Y: 1}}
	commands, err := json.Marshal(scene.DiffPropsCommands(props(), props(label)))
	if err != nil {
		t.Fatal(err)
	}
	page.eval(t, fmt.Sprintf(`(async () => { await document.getElementById("scene").__gosxScene3DHandle.applyCommands(%s); return true; })()`, commands), nil)

	// Half the height is 6 units at the depth of the label, which hangs 14 pixels above its point.
	const perUnit = shippedWebGLHeight / 2 / 6.0
	want := [2]float64{shippedWebGLWidth/2 + 3*perUnit, shippedWebGLHeight/2 - perUnit - 14}
	var got []float64
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		page.eval(t, `[...document.querySelectorAll('[data-gosx-scene-label]')].flatMap(label => { const box = label.getBoundingClientRect(); return [box.left + box.width / 2, box.bottom]; })`, &got)
		if len(got) == 2 && math.Abs(got[0]-want[0]) < 1 && math.Abs(got[1]-want[1]) < 1 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the middle of the label's bottom edge is at %v, want %v\n%s", got, want, page.Console())
		}
	}
}
