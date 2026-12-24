//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"testing"

	"m31labs.dev/gosx/scene"
)

// boxRow is a row of blue boxes, equal but for what edit changes.
func boxRow(edit func(i int, box *scene.Mesh)) scene.Props {
	nodes := []scene.Node{scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.2, Direction: scene.Vector3{X: -0.3, Y: -0.4, Z: -0.8}}}
	for i, x := range []float64{-2, -0.7, 0.7, 2} {
		box := scene.Mesh{ID: fmt.Sprintf("box-%d", i), Geometry: scene.BoxGeometry{Width: 0.9, Height: 0.9, Depth: 0.9}, Position: scene.Vector3{X: x, Y: 1},
			Material: scene.StandardMaterial{Color: "#2060c0", Roughness: 1}}
		if edit != nil {
			edit(i, &box)
		}
		nodes = append(nodes, box)
	}
	return scene.Props{
		Background:  "#000000",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 30},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.8},
		Graph:       scene.NewGraph(nodes...),
	}
}

// keepsBoxes wants the faces of all four boxes as they were, and nothing below the row.
func keepsBoxes(without, with image.Image) error {
	for i, x := range []int{67, 127, 192, 252} {
		face := image.Rect(x+8, 62, x+12, 66) // beside the diagonal of the front face
		if a, b := meanLight(without, face), meanLight(with, face); a < 50 || b < a-8 || b > a+8 {
			return fmt.Errorf("the face of box %d has light %.0f, want %.0f as in the plain row", i, b, a)
		}
	}
	if light := meanLight(with, image.Rect(145, 105, 175, 135)); light > 1 {
		return fmt.Errorf("the middle of the picture has light %.0f, want it black", light)
	}
	return nil
}

// TestScene3DSharedShapePixels draws meshes that share one shape, some of which
// need vertices of their own: a selected one for its outline, a mirrored one for
// the order of its corners.
func TestScene3DSharedShapePixels(t *testing.T) {
	runSettingCases(t, []settingCase{
		{name: "selected-boxes", without: boxRow(nil), check: keepsBoxes, with: boxRow(func(i int, box *scene.Mesh) {
			box.Selected, box.OutlineColor, box.OutlineWidth = i != 1, "#ffff00", 2
		})},
		{name: "mirrored-boxes", without: boxRow(nil), check: keepsBoxes, with: boxRow(func(i int, box *scene.Mesh) {
			if i != 1 {
				box.Scale = scene.Vector3{X: -1, Y: 1, Z: 1}
			}
		})},
	})
}
