//go:build e2e

package e2e

import (
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

const mirrorPitch = 0.4636476 // atan(3/6): the camera looks at the origin.

func mirrorSceneProps(config *scene.PlanarReflectorConfig) scene.Props {
	// Solid, not wireframe: a mirror needs a surface.
	flat := func(color string) scene.Material {
		return scene.FlatMaterial{Color: color, Wireframe: scene.Bool(false)}
	}
	return scene.Props{
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 3, Z: 6}, Rotation: scene.Euler{X: -mirrorPitch}, FOV: 50, Near: 0.1, Far: 100},
		Environment: scene.Environment{PlanarReflector: config},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "floor", Geometry: scene.PlaneGeometry{Width: 8, Height: 8}, Material: flat("#303840")},
			scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.5, Segments: 32}, Position: scene.Vector3{X: -1.2, Y: 1.2}, Material: flat("#ff2020")},
			scene.Mesh{ID: "block", Geometry: scene.CubeGeometry{Size: 0.7}, Position: scene.Vector3{X: 1.2, Y: 0.9}, Material: flat("#20ff40")},
			// Two far markers: the render check wants more than a few colours.
			scene.Mesh{ID: "yellow", Geometry: scene.CubeGeometry{Size: 0.4}, Position: scene.Vector3{X: -3, Y: 0.3, Z: -3}, Material: flat("#ffd020")},
			scene.Mesh{ID: "blue", Geometry: scene.CubeGeometry{Size: 0.4}, Position: scene.Vector3{X: 3, Y: 0.3, Z: -3}, Material: flat("#3060ff")},
			steadySpinner(),
		),
	}
}

// mirrorScreen projects a world point to the 320x187 canvas of mirrorSceneProps.
func mirrorScreen(x, y, z float64) image.Point {
	y, z = y-3, z-6
	sin, cos := math.Sin(mirrorPitch), math.Cos(mirrorPitch)
	vy, vz := y*cos-z*sin, y*sin+z*cos
	f := 93.5 / math.Tan(25*math.Pi/180)
	return image.Pt(int(math.Round(160+x/-vz*f)), int(math.Round(93.5-vy/-vz*f)))
}

func colourAt(img image.Image, p image.Point) [3]int {
	return pixel8(img, img.Bounds().Min.X+p.X, img.Bounds().Min.Y+p.Y)
}

func reddish(c [3]int) bool  { return c[0] > 120 && c[0] > c[1]+60 && c[0] > c[2]+60 }
func greenish(c [3]int) bool { return c[1] > 120 && c[1] > c[0]+60 && c[1] > c[2]+60 }
func redPixels(img image.Image, area image.Rectangle) (n int) {
	for y := area.Min.Y; y < area.Max.Y; y++ {
		for x := area.Min.X; x < area.Max.X; x++ {
			if c := colourAt(img, image.Pt(x, y)); c[0] > c[1]+20 && c[0] > c[2]+20 {
				n++
			}
		}
	}
	return n
}

// TestScene3DPlanarReflectorPixels puts a red ball and a green block over a
// floor mirror. Each reflection must appear where the point mirrored in the
// floor projects.
func TestScene3DPlanarReflectorPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	off := shootBeauty(t, root, "mirror-off", "", mirrorSceneProps(nil))
	disabled := shootBeauty(t, root, "mirror-disabled", "", mirrorSceneProps(&scene.PlanarReflectorConfig{}))
	if n := differingPixels(off.img, disabled.img, 1); n != 0 {
		t.Errorf("a disabled mirror changed %d pixels", n)
	}
	if off.work.Draws != disabled.work.Draws || off.work.Passes != disabled.work.Passes || off.work.Created != disabled.work.Created {
		t.Errorf("a disabled mirror changed the GPU work: %+v, without it %+v", disabled.work, off.work)
	}
	sharp := shootBeauty(t, root, "mirror-on", "planar-reflector-mirror", mirrorSceneProps(&scene.PlanarReflectorConfig{Enabled: true, MirrorNode: "floor"}))
	ball, block := mirrorScreen(-1.2, -1.2, 0), mirrorScreen(1.2, -0.9, 0)
	t.Logf("reflections expected at ball %v, block %v", ball, block)
	if before, after := colourAt(off.img, ball), colourAt(sharp.img, ball); reddish(before) || !reddish(after) {
		t.Errorf("ball reflection at %v: %v without the mirror, %v with it", ball, before, after)
	}
	if before, after := colourAt(off.img, block), colourAt(sharp.img, block); greenish(before) || !greenish(after) {
		t.Errorf("block reflection at %v: %v without the mirror, %v with it", block, before, after)
	}
	// Nothing above the floor changes: the reflection stays on the mirror.
	for _, p := range []image.Point{mirrorScreen(-1.2, 1.2, 0), mirrorScreen(1.2, 0.9, 0), image.Pt(10, 10)} {
		if colourAt(off.img, p) != colourAt(sharp.img, p) {
			t.Errorf("pixel %v off the mirror changed from %v to %v", p, colourAt(off.img, p), colourAt(sharp.img, p))
		}
	}
	// The mirrored pass draws the two objects, and the mirror surface once.
	if sharp.work.Created > off.work.Created || sharp.work.Passes != off.work.Passes+1 {
		t.Errorf("steady frame with the mirror %+v, without it %+v", sharp.work, off.work)
	}
	// The first plane is the mirror when the scene names none.
	unnamed := shootBeauty(t, root, "mirror-default", "planar-reflector-mirror", mirrorSceneProps(&scene.PlanarReflectorConfig{Enabled: true}))
	if n := differingPixels(sharp.img, unnamed.img, 2); n != 0 {
		t.Errorf("the default mirror differs from the floor in %d pixels", n)
	}

	// A wide area around the ball's reflection, to see it spread.
	around := image.Rect(ball.X-45, ball.Y-45, ball.X+45, ball.Y+45)
	rough := shootBeauty(t, root, "mirror-rough", "planar-reflector-blur", mirrorSceneProps(&scene.PlanarReflectorConfig{Enabled: true, Roughness: 0.6}))
	blurred := shootBeauty(t, root, "mirror-rough-blur4", "planar-reflector-blur", mirrorSceneProps(&scene.PlanarReflectorConfig{Enabled: true, Roughness: 0.6, BlurPasses: 4}))
	sharpN, roughN, blurredN := redPixels(sharp.img, around), redPixels(rough.img, around), redPixels(blurred.img, around)
	t.Logf("red pixels around the reflection: sharp=%d rough=%d rough with 4 passes=%d", sharpN, roughN, blurredN)
	if differingPixels(sharp.img, rough.img, 8) < 200 || roughN <= sharpN {
		t.Errorf("roughness did not spread the reflection")
	}
	if differingPixels(rough.img, blurred.img, 8) < 200 {
		t.Errorf("more blur passes changed %d pixels", differingPixels(rough.img, blurred.img, 8))
	}
	if blurred.work.Created > off.work.Created {
		t.Errorf("a blurred mirror creates %.2f resources a frame, the scene without it %.2f", blurred.work.Created, off.work.Created)
	}
}
