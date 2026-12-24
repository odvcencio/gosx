//go:build e2e

package e2e

import (
	"bytes"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// A grass patch 4 m wide lies on y = 0. A red slab stands between it and the
// camera, and a blue wall stands behind it.
func TestScene3DFoliagePixelsOnWebGPU(t *testing.T) {
	root := e2eRepoRoot(t)
	type setup struct {
		density, wind float64
		post          bool
		ball          bool
		trample       []string
		terrain       bool
		canopy        bool
		envMap        bool
		still         bool // no spinner: the grass alone keeps the frame loop running
	}
	shoot := func(t *testing.T, s setup) (*browserPage, image.Image) {
		t.Helper()
		yes, no := true, false
		field := scene.NewFoliageField(
			scene.WithFoliageWind(s.wind, 3),
			scene.WithFoliageDensity(s.density),
			scene.WithFoliageColors("#2a6010", "#b0e040"),
			scene.WithFoliageTrampleNodes(s.trample...),
		)
		field.BladeCount, field.FieldSize, field.BladeWidth = 4000, 4, 0.06
		nodes := []scene.Node{
			scene.Mesh{ID: "front", Geometry: scene.BoxGeometry{Width: 0.5, Height: 0.7, Depth: 0.1}, Position: scene.Vector3{X: -0.7, Y: 0.55, Z: 3}, Material: scene.FlatMaterial{Color: "#ff0000", Wireframe: &no}},
			scene.Mesh{ID: "behind", Geometry: scene.BoxGeometry{Width: 1.6, Height: 1.2, Depth: 0.1}, Position: scene.Vector3{X: 1, Y: 0.6, Z: -2.6}, Material: scene.FlatMaterial{Color: "#0000ff", Wireframe: &no}},
			// Off screen. It keeps the frame loop running, so the wind moves.
			scene.Mesh{ID: "spinner", Geometry: scene.BoxGeometry{Width: 0.1, Height: 0.1, Depth: 0.1}, Position: scene.Vector3{Z: 40}, Material: scene.FlatMaterial{Color: "#ffffff", Wireframe: &no}, Spin: scene.Euler{Y: 1}},
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2.5, Direction: scene.Vector3{X: -0.3, Y: -1, Z: -0.4}},
		}
		if s.still {
			nodes = append(nodes[:2], nodes[3:]...)
		}
		if s.canopy {
			// Above the camera's view of the grass; only its shadow shows.
			nodes[len(nodes)-1] = scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2.5, Direction: scene.Vector3{Y: -1}, CastShadow: true, ShadowSize: 1024, ShadowBias: 0.002}
			nodes = append(nodes, scene.Mesh{ID: "canopy", Geometry: scene.BoxGeometry{Width: 2, Height: 0.1, Depth: 4}, Position: scene.Vector3{X: -1, Y: 2.6}, Material: scene.FlatMaterial{Color: "#808080", Wireframe: &no}, CastShadow: true})
		}
		if s.ball {
			nodes = append(nodes, scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.25, Segments: 12}, Position: scene.Vector3{Y: 0.3, Z: 0.8}, Material: scene.FlatMaterial{Color: "#ffffff", Wireframe: &no}})
		}
		// Without antialiasing a bare frame has too few colours to count as
		// rendered. These sit above the grass and match in both frames.
		for i, hue := range []string{"#00ff00", "#ffff00", "#ff00ff"} {
			nodes = append(nodes, scene.Mesh{ID: "swatch" + hue[1:], Geometry: scene.BoxGeometry{Width: 0.3, Height: 0.3, Depth: 0.3}, Position: scene.Vector3{X: -2.4 + 0.6*float64(i), Y: 2.8}, Material: scene.FlatMaterial{Color: hue, Wireframe: &no}})
		}
		props := scene.Props{
			Width: 320, Height: 240, Background: "#101820", AutoRotate: &no, PreferWebGPU: &yes, AdaptiveQuality: &no,
			Camera: scene.PerspectiveCamera{Position: scene.Vector3{Y: 1.5, Z: 6}, FOV: 50, Near: 0.1, Far: 60},
			Environment: scene.Environment{
				AmbientColor: "#ffffff", AmbientIntensity: 0.3,
				Foliage: &scene.FoliageConfig{Enabled: true, Field: &field},
			},
			Graph: scene.NewGraph(nodes...),
		}
		if s.envMap {
			props.Environment.EnvironmentMap = "/env.png"
		}
		if s.post {
			props.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.Bloom{Strength: 0.2, Threshold: 0.9}}}
		}
		if s.terrain {
			// A ramp from 0 m at x=0 to 1.2 m at x=2, narrower than the field.
			heights, err := scene.HeightmapFromFunc(33, 33, func(u, v float64) float64 { return u })
			if err != nil {
				t.Fatal(err)
			}
			props.Environment.Terrain = &scene.Terrain{Heightmap: heights, Position: scene.Vector3{X: 1}, Width: 2, Depth: 2, HeightScale: 1.2}
		}
		browser := renderUpgradeBrowser(t, "webgpu", 320, 240, recordPassLabels)
		sky := image.NewRGBA(image.Rect(0, 0, 4, 2))
		draw.Draw(sky, sky.Bounds(), image.NewUniform(color.RGBA{R: 255, B: 255, A: 255}), image.Point{}, draw.Src)
		var encoded bytes.Buffer
		if err := png.Encode(&encoded, sky); err != nil {
			t.Fatal(err)
		}
		browser.navigate(t, renderUpgradeServerWithAssets(t, root, renderUpgradePage(t, "foliage", 320, 240, props), map[string][]byte{"/env.png": encoded.Bytes()})+"/")
		requirePass(t, browser, "procedural-foliage-simulation")
		assertCanvasPixelsRendered(t, browser, "webgpu", "foliage")
		return browser, canvasImage(t, browser)
	}
	// Grass of density 0 runs the same passes and draws no blades.
	for _, post := range []bool{false, true} {
		name := "post-off"
		if post {
			name = "post-on"
		}
		t.Run(name, func(t *testing.T) {
			_, bare := shoot(t, setup{density: 0, post: post})
			browser, grass := shoot(t, setup{density: 1, post: post, wind: 0.6, still: !post})
			changed := differingPixels(bare, grass, 4)
			redBefore, redAfter := countColour(bare, isRed), countColour(grass, isRed)
			blueBefore, blueAfter := countColour(bare, isBlue), countColour(grass, isBlue)
			t.Logf("changed=%d red %d->%d blue %d->%d", changed, redBefore, redAfter, blueBefore, blueAfter)
			if changed < 2000 {
				t.Errorf("grass changed only %d pixels", changed)
			}
			// With effects the slab's antialiased edge blends with the bright grass
			// next to it, so only its inside must stay as it was.
			if lost := lostInside(bare, grass, isRed); redBefore < 200 || lost != 0 || !post && redAfter != redBefore {
				t.Errorf("the slab in front must cover the grass: %d red pixels before, %d after, %d lost inside", redBefore, redAfter, lost)
			}
			if blueAfter > blueBefore*9/10 || blueAfter == 0 {
				t.Errorf("the grass must cover part of the wall behind it: %d blue pixels before, %d after", blueBefore, blueAfter)
			}
			time.Sleep(700 * time.Millisecond)
			if moved := differingPixels(grass, canvasImage(t, browser), 4); moved < 100 {
				t.Errorf("wind moved only %d pixels", moved)
			}
			if errs := browser.PageErrors(); len(errs) > 0 {
				t.Errorf("page errors: %v", errs)
			}
		})
	}
	t.Run("trample", func(t *testing.T) {
		_, standing := shoot(t, setup{density: 1, ball: true})
		_, pressed := shoot(t, setup{density: 1, ball: true, trample: []string{"ball"}})
		if changed := differingPixels(standing, pressed, 4); changed < 100 {
			t.Errorf("the ball pressed only %d pixels of grass", changed)
		}
	})
	t.Run("shadow", func(t *testing.T) {
		_, open := shoot(t, setup{density: 1})
		_, shaded := shoot(t, setup{density: 1, canopy: true})
		// The canopy covers x < 0: the left half darkens, the right half does not.
		bounds := open.Bounds()
		left, right := bounds, bounds
		left.Min.Y, right.Min.Y = bounds.Dy()/2, bounds.Dy()/2
		left.Max.X, right.Min.X = bounds.Dx()/3, bounds.Dx()*2/3
		leftBefore, leftAfter := meanLuma(open, left), meanLuma(shaded, left)
		rightBefore, rightAfter := meanLuma(open, right), meanLuma(shaded, right)
		t.Logf("left %.1f->%.1f right %.1f->%.1f", leftBefore, leftAfter, rightBefore, rightAfter)
		if leftAfter > leftBefore*0.75 {
			t.Errorf("grass under the canopy stayed bright: %.1f, was %.1f", leftAfter, leftBefore)
		}
		if rightAfter < rightBefore*0.9 {
			t.Errorf("grass in the open darkened: %.1f, was %.1f", rightAfter, rightBefore)
		}
	})
	t.Run("environment-light", func(t *testing.T) {
		_, plain := shoot(t, setup{density: 1})
		_, lit := shoot(t, setup{density: 1, envMap: true})
		// A magenta environment raises the red and blue of the grass.
		grass := plain.Bounds()
		grass.Min.Y = grass.Dy() * 3 / 5
		before, after := meanBlue(plain, grass), meanBlue(lit, grass)
		t.Logf("blue %.1f->%.1f", before, after)
		if after < before+4 {
			t.Errorf("the environment did not colour the grass: blue %.1f, was %.1f", after, before)
		}
	})
	t.Run("terrain", func(t *testing.T) {
		_, bare := shoot(t, setup{density: 0, terrain: true})
		_, grass := shoot(t, setup{density: 1, terrain: true})
		// The terrain spans screen columns from the middle to the right. Grass on
		// it climbs with the slope; none floats beside it.
		top := func(from, to int) (int, int) {
			highest, count := bare.Bounds().Dy(), 0
			for x := from; x < to; x++ {
				for y := 0; y < bare.Bounds().Dy(); y++ {
					p, q := pixel8(bare, x, y), pixel8(grass, x, y)
					if max(p[0]-q[0], q[0]-p[0], p[1]-q[1], q[1]-p[1], p[2]-q[2], q[2]-p[2]) > 4 {
						highest, count = min(highest, y), count+1
					}
				}
			}
			return highest, count
		}
		_, outside := top(0, 150)
		low, lowCount := top(165, 180)
		high, highCount := top(215, 230)
		t.Logf("outside=%d low end top=%d (%d) high end top=%d (%d)", outside, low, lowCount, high, highCount)
		if outside != 0 {
			t.Errorf("%d pixels of grass stand beside the terrain", outside)
		}
		if lowCount < 100 || highCount < 100 || high > low-20 {
			t.Errorf("the grass does not climb the slope: top %d at the low end, %d at the high end", low, high)
		}
	})
}

func meanLuma(img image.Image, area image.Rectangle) float64 {
	sum := 0.0
	for y := area.Min.Y; y < area.Max.Y; y++ {
		for x := area.Min.X; x < area.Max.X; x++ {
			sum += lumaAt(img, x, y)
		}
	}
	return sum / float64(area.Dx()*area.Dy())
}

func meanBlue(img image.Image, area image.Rectangle) float64 {
	sum := 0.0
	for y := area.Min.Y; y < area.Max.Y; y++ {
		for x := area.Min.X; x < area.Max.X; x++ {
			_, _, b, _ := img.At(x, y).RGBA()
			sum += float64(b >> 8)
		}
	}
	return sum / float64(area.Dx()*area.Dy())
}

func canvasImage(t *testing.T, browser *browserPage) image.Image {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(browser.screenshotElement(t, "canvas")))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

func isRed(r, g, b uint32) bool  { return r > 150 && g < 70 && b < 70 }
func isBlue(r, g, b uint32) bool { return b > 150 && r < 70 && g < 70 }

// lostInside counts the pixels that match in before with all their neighbours,
// and no longer match in after.
func lostInside(before, after image.Image, match func(r, g, b uint32) bool) int {
	matches := func(img image.Image, x, y int) bool {
		r, g, b, _ := img.At(x, y).RGBA()
		return match(r>>8, g>>8, b>>8)
	}
	lost := 0
	for y := before.Bounds().Min.Y; y < before.Bounds().Max.Y; y++ {
		for x := before.Bounds().Min.X; x < before.Bounds().Max.X; x++ {
			inside := true
			for i := 0; i < 9 && inside; i++ {
				inside = matches(before, x+i%3-1, y+i/3-1)
			}
			if inside && !matches(after, x, y) {
				lost++
			}
		}
	}
	return lost
}

func countColour(img image.Image, match func(r, g, b uint32) bool) int {
	count := 0
	for y := img.Bounds().Min.Y; y < img.Bounds().Max.Y; y++ {
		for x := img.Bounds().Min.X; x < img.Bounds().Max.X; x++ {
			r, g, b, _ := img.At(x, y).RGBA()
			if match(r>>8, g>>8, b>>8) {
				count++
			}
		}
	}
	return count
}
