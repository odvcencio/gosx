package preview

import (
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestSpritesFollowTheirRecord checks the place and the size against numbers
// worked out by hand. The camera sees 6 world units of height at the origin.
func TestSpritesFollowTheirRecord(t *testing.T) {
	src := testImageURL(8, 4)
	fov := 2 * math.Atan(0.5) * 180 / math.Pi
	perspective := scene.Props{Camera: scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 6), FOV: fov, Near: 0.1, Far: 100}}
	parallel := scene.Props{OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 6), Left: -4, Right: 4, Top: 3, Bottom: -3, Near: 0.1, Far: 100}}
	for _, tc := range []struct {
		name                       string
		props                      scene.Props
		node                       scene.Node
		time                       float64
		x, y, width, height, depth float64
	}{
		{"defaults", perspective, scene.Sprite{Src: src}, 0, 80, 60, 25, 25, 6},
		{"a missing height is the width", perspective, scene.Sprite{Src: src, Width: 2}, 0, 80, 60, 40, 40, 6},
		{"scale", perspective, scene.Sprite{Src: src, Width: 2, Height: 1, Scale: 0.5}, 0, 80, 60, 20, 10, 6},
		{"nearer is larger", perspective, scene.Sprite{Src: src, Width: 1, Position: scene.Vec3(1, 1, 3)}, 0, 120, 20, 40, 40, 3},
		{"group", perspective, scene.Group{Position: scene.Vec3(1, 0, 0), Rotation: scene.Euler{Z: math.Pi / 2}, Children: []scene.Node{scene.Sprite{Src: src, Width: 1, Position: scene.Vec3(1, 0, 0)}}}, 0, 100, 40, 20, 20, 6},
		{"drift", perspective, scene.Sprite{Src: src, Width: 1, Shift: scene.Vec3(2, 0, 3), DriftSpeed: math.Pi / 2}, 1, 80, 60, 40, 40, 3},
		{"parallel", parallel, scene.Sprite{Src: src, Width: 1, Position: scene.Vec3(1, 1, 3)}, 0, 100, 40, 20, 20, 3},
	} {
		tc.props.Graph = scene.NewGraph(tc.node)
		frame := Bundle(tc.props, Options{Width: 160, Height: 120, Time: tc.time})
		if len(frame.Sprites) != 1 {
			t.Errorf("%s: %d sprites", tc.name, len(frame.Sprites))
			continue
		}
		s := frame.Sprites[0]
		for i, pair := range [][2]float64{{s.Position.X, tc.x}, {s.Position.Y, tc.y}, {s.Width, tc.width}, {s.Height, tc.height}, {s.Depth, tc.depth}} {
			if math.Abs(pair[0]-pair[1]) > 1e-3 {
				t.Errorf("%s: value %d = %v, want %v", tc.name, i, pair[0], pair[1])
			}
		}
	}
	for name, sprite := range map[string]scene.Sprite{
		"behind the camera": {Src: src, Position: scene.Vec3(0, 0, 7)},
		"far to the side":   {Src: src, Position: scene.Vec3(9, 0, 0)},
	} {
		perspective.Graph = scene.NewGraph(sprite)
		if frame := Bundle(perspective, Options{Width: 160, Height: 120}); len(frame.Sprites) != 0 {
			t.Errorf("%s: %+v", name, frame.Sprites)
		}
	}
	perspective.Graph = scene.NewGraph(scene.Sprite{Src: src, Priority: 3, Occlude: true, ID: "flag"})
	if s := Bundle(perspective, Options{Width: 160, Height: 120}).Sprites[0]; s.Priority != 3 || !s.Occlude || s.ID != "flag" {
		t.Errorf("lost fields: %+v", s)
	}
}

// TestAMissingSpriteImageIsReported draws nothing, as a page does.
func TestAMissingSpriteImageIsReported(t *testing.T) {
	base := renderProbe(t, probeScene())
	ir := probeScene()
	ir.Sprites = []scene.SpriteIR{{ID: "flag", Src: "/missing/flag.png", Width: 1}}
	result := renderProbe(t, ir)
	if !same(result, base) {
		t.Error("a missing image draws something")
	}
	if messageFor(result, "scene.native.texture_placeholder") == "" {
		t.Errorf("a missing image is not reported: %+v", result.Bundle.Diagnostics)
	}
}
