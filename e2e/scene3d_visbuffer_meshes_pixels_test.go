//go:build e2e

package e2e

import (
	"encoding/json"
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// visMeshScene holds the meshes and materials the visibility buffer once got
// wrong, seen from the front so that upright faces fill much of the picture.
func visMeshScene(t *testing.T, feature map[string]any) map[string]any {
	t.Helper()
	yes, no := true, false
	grey := func() scene.StandardMaterial { return scene.StandardMaterial{Color: "#b0b0b0", Roughness: 0.7} }
	box := scene.BoxGeometry{Width: 1.3, Height: 1.3, Depth: 1.3}
	tinted := grey()
	tinted.SpecularColor = &[3]float64{1, 0, 0}
	soft := grey()
	soft.Subsurface, soft.DiffuseTransmission = 0.8, 0.8
	sheet := grey()
	sheet.DoubleSided = scene.Bool(true)
	props := scene.Props{
		Width: 320, Height: 240, Background: "#000000", AutoRotate: &no, PreferWebGPU: &yes,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 10}, FOV: 50, Near: 0.1, Far: 40},
		Environment: scene.Environment{AmbientColor: "#9a9a9a", AmbientIntensity: 0.5},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.4, Direction: scene.Vector3{X: -0.4, Y: -0.5, Z: -1}},
			scene.Mesh{ID: "plain", Geometry: box, Material: grey(), Position: scene.Vector3{X: -3, Y: 1.6}, Rotation: scene.Euler{Y: 0.6}},
			scene.Mesh{ID: "outlined", Geometry: box, Material: grey(), Position: scene.Vector3{Y: 1.6}, Rotation: scene.Euler{Y: 0.4},
				Selected: true, OutlineColor: "#ffff00", OutlineWidth: 2},
			scene.Mesh{ID: "mirrored", Geometry: box, Material: grey(), Position: scene.Vector3{X: 3, Y: 1.6}, Rotation: scene.Euler{Y: 0.5},
				Scale: scene.Vector3{X: -1, Y: 1, Z: 1}},
			scene.Mesh{ID: "sheet", Geometry: scene.PlaneGeometry{Width: 1.8, Height: 1.8}, Material: sheet,
				Position: scene.Vector3{X: -3, Y: -1.3}, Rotation: scene.Euler{X: -math.Pi / 2}},
			scene.Group{ID: "mirror", Scale: scene.Vector3{X: -1, Y: 1, Z: 1}, Children: []scene.Node{
				scene.Mesh{ID: "grouped", Geometry: box, Material: grey(), Position: scene.Vector3{X: 1, Y: -1.4}, Rotation: scene.Euler{Y: 0.5}},
			}},
			scene.Mesh{ID: "tinted", Geometry: scene.SphereGeometry{Radius: 0.8, Segments: 32}, Material: tinted, Position: scene.Vector3{X: 1.2, Y: -1.3}},
			scene.Mesh{ID: "soft", Geometry: box, Material: soft, Position: scene.Vector3{X: 3.3, Y: -1.3}, Rotation: scene.Euler{Y: 0.3}},
		),
	}
	raw, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if len(feature) > 0 {
		_, environment := lazySceneEnvironment(t, m)
		for key, value := range feature {
			environment[key] = value
		}
	}
	return m
}

// The picture with the visibility buffer on must be the normal renderer's, both
// for the meshes it draws and for the ones it leaves to the forward pass.
func TestScene3DVisBufferMeshPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	normal := shootWebGPUScene(t, root, "meshes-normal", visMeshScene(t, nil))
	total := normal.Bounds().Dx() * normal.Bounds().Dy()
	for _, variant := range []struct {
		name    string
		feature map[string]any
		passes  []string
	}{
		{"visbuffer", map[string]any{"visBuffer": map[string]any{"enabled": true}}, []string{"gosx-visbuffer-deferred-pbr"}},
		{"tiles", map[string]any{"visBuffer": map[string]any{"enabled": true, "tileClassify": true}},
			[]string{"gosx-visbuffer-tile-classified-selena-materials"}},
	} {
		t.Run(variant.name, func(t *testing.T) {
			got := shootWebGPUScene(t, root, "meshes-"+variant.name, visMeshScene(t, variant.feature), variant.passes...)
			differs := surfacePixels(normal, got, 10)
			t.Logf("%d of %d pixels differ from the normal renderer", differs, total)
			if differs > total/500 {
				t.Errorf("%d of %d pixels differ from the normal renderer; want under 0.2%%", differs, total)
			}
		})
	}
}

// A large picture has more tiles of one material than a device takes in one row
// of a dispatch. The mesh must not disappear.
func TestScene3DVisBufferTilesOfLargePicture(t *testing.T) {
	no, yes := false, true
	props := propsMap(t, scene.Props{
		Width: 2720, Height: 1700, Background: "#000000", AutoRotate: &no, PreferWebGPU: &yes, MSAASamples: 1, MaxDevicePixelRatio: 1,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 3}, FOV: 60, Near: 0.1, Far: 100},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.8},
		Graph: scene.NewGraph(scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 20, Height: 20, Depth: 0.2},
			Material: scene.StandardMaterial{Color: "#b0b0b0", Roughness: 1}}),
	})
	// The canvas and the drawing on it have a cap each.
	props["maxPixels"], props["postFXMaxPixels"] = -1, scene.PostFXMaxPixelsUnbounded
	_, environment := lazySceneEnvironment(t, props)
	environment["visBuffer"] = map[string]any{"enabled": true, "tileClassify": true}
	got, browser := openWebGPUScene(t, e2eRepoRoot(t), "tiles-large", props, "gosx-visbuffer-tile-classified-selena-materials")
	var size [2]int
	browser.eval(t, `window.__wgpuTextureSizes["gosx-visbuffer-vis"] || [0, 0]`, &size)
	if tiles := ((size[0] + 7) / 8) * ((size[1] + 7) / 8); tiles <= 65535 {
		t.Fatalf("a picture of %v pixels has only %d tiles", size, tiles)
	}
	for _, at := range []image.Point{{4, 4}, {1360, 850}, {2715, 1695}} {
		if c := pixel8(got, at.X, at.Y); c[1] < 60 {
			t.Errorf("the pixel at %v is %v; the wall covers the whole picture", at, c)
		}
	}
}

// surfacePixels counts the pixels of got with a channel outside the range that
// channel takes within one pixel of the same place in want. An antialiased edge
// of want, which the visibility buffer draws hard, lies inside that range.
func surfacePixels(want, got image.Image, tolerance int) (count int) {
	channels := func(img image.Image, x, y int) [3]int {
		r, g, b, _ := img.At(x, y).RGBA()
		return [3]int{int(r >> 8), int(g >> 8), int(b >> 8)}
	}
	bounds := want.Bounds()
	for y := bounds.Min.Y + 1; y < bounds.Max.Y-1; y++ {
		for x := bounds.Min.X + 1; x < bounds.Max.X-1; x++ {
			low, high := [3]int{255, 255, 255}, [3]int{}
			for dy := -1; dy <= 1; dy++ {
				for dx := -1; dx <= 1; dx++ {
					for i, v := range channels(want, x+dx, y+dy) {
						low[i], high[i] = min(low[i], v), max(high[i], v)
					}
				}
			}
			for i, v := range channels(got, x, y) {
				if v < low[i]-tolerance || v > high[i]+tolerance {
					count++
					break
				}
			}
		}
	}
	return count
}

// edgeScene is light shapes on a dark background: slanted faces, a ball, and a
// rod about a pixel wide. A tone mapping effect makes ordinary drawing resolve
// its samples in linear light too, as the visibility buffer's pipeline does.
func edgeScene(t *testing.T, feature map[string]any) map[string]any {
	t.Helper()
	yes, no := true, false
	light := scene.StandardMaterial{Color: "#b0b0b0", Roughness: 1}
	raw, err := json.Marshal(scene.Props{
		Width: 320, Height: 240, Background: "#101418", AutoRotate: &no, PreferWebGPU: &yes,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 10}, FOV: 50, Near: 0.1, Far: 40},
		PostFX:      scene.PostFX{Effects: []scene.PostEffect{scene.Tonemap{}}},
		MSAASamples: 4, // whatever the browser's capability tier
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.8},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "steep", Geometry: scene.BoxGeometry{Width: 2, Height: 3, Depth: 0.2}, Material: light,
				Position: scene.Vector3{X: -3.6}, Rotation: scene.Euler{Z: 0.31}},
			scene.Mesh{ID: "shallow", Geometry: scene.BoxGeometry{Width: 3, Height: 2, Depth: 0.2}, Material: light,
				Position: scene.Vector3{Y: 1.6}, Rotation: scene.Euler{Z: 0.14}},
			scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1.4, Segments: 64}, Material: light,
				Position: scene.Vector3{Y: -1.7}},
			scene.Mesh{ID: "rod", Geometry: scene.BoxGeometry{Width: 0.035, Height: 6, Depth: 0.035}, Material: light,
				Position: scene.Vector3{X: 3.6}, Rotation: scene.Euler{Z: -0.09}},
		),
	})
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	_, environment := lazySceneEnvironment(t, m)
	for key, value := range feature {
		environment[key] = value
	}
	return m
}

// edgeShades counts the pixels partly covered by a shape, and the rows in which
// the rod on the right shows at all.
func edgeShades(img image.Image) (between, rodRows int) {
	// Green is the channel the shapes and the background differ in.
	background := pixel8(img, 1, 1)[1]
	shape := pixel8(img, 160, 162)[1] // the middle of the ball
	margin := (shape - background) / 10
	bounds := img.Bounds()
	for y := 0; y < bounds.Dy(); y++ {
		rod := false
		for x := 0; x < bounds.Dx(); x++ {
			green := pixel8(img, x, y)[1]
			if green > background+margin && green < shape-margin {
				between++
			}
			rod = rod || (x > 230 && green > background+margin)
		}
		if rod {
			rodRows++
		}
	}
	return between, rodRows
}

// Edges are as smooth as ordinary drawing makes them, thin shapes do not break
// up, and everything else is unchanged.
func TestScene3DVisBufferEdgePixels(t *testing.T) {
	root := e2eRepoRoot(t)
	normal := shootWebGPUScene(t, root, "edges-normal", edgeScene(t, nil))
	wantShades, wantRows := edgeShades(normal)
	if wantShades < 300 || wantRows < 100 {
		t.Fatalf("ordinary drawing: %d partly covered pixels and %d rod rows; the scene did not draw", wantShades, wantRows)
	}
	total := normal.Bounds().Dx() * normal.Bounds().Dy()
	for _, variant := range []struct {
		name    string
		feature map[string]any
		pass    string
	}{
		{"visbuffer", map[string]any{"visBuffer": map[string]any{"enabled": true}}, "gosx-visbuffer-deferred-pbr"},
		{"tiles", map[string]any{"visBuffer": map[string]any{"enabled": true, "tileClassify": true}}, "gosx-visbuffer-tile-classified-selena-materials"},
		{"swraster", map[string]any{"swRaster": map[string]any{"enabled": true, "thresholdPx": 64}}, "gosx-visbuffer-sw-merge"},
	} {
		t.Run(variant.name, func(t *testing.T) {
			got := shootWebGPUScene(t, root, "edges-"+variant.name, edgeScene(t, variant.feature), variant.pass)
			shades, rows := edgeShades(got)
			differs := differingPixels(normal, got, 24)
			t.Logf("%d partly covered pixels (ordinary %d), %d rod rows (ordinary %d), %d pixels differ", shades, wantShades, rows, wantRows, differs)
			if shades < wantShades*9/10 {
				t.Errorf("%d partly covered pixels; ordinary drawing has %d", shades, wantShades)
			}
			if rows < wantRows*98/100 {
				t.Errorf("the rod shows in %d rows; ordinary drawing shows it in %d", rows, wantRows)
			}
			if differs > total/500 {
				t.Errorf("%d of %d pixels differ from ordinary drawing; want under 0.2%%", differs, total)
			}
		})
	}
}
