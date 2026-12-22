//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// Software raster must run for a dense mesh and draw what hardware draws, both
// from swRaster alone (which turns the visibility buffer on) and as the
// visibility buffer's hybridSW.
func TestScene3DSWRasterPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	hardware := shootWebGPUScene(t, root, "hw", denseScene(t, map[string]any{"visBuffer": map[string]any{"enabled": true}}), "gosx-visbuffer-deferred-pbr")
	total := hardware.Bounds().Dx() * hardware.Bounds().Dy()
	for name, features := range map[string]map[string]any{
		"swRaster": {"swRaster": map[string]any{"enabled": true}},
		"hybridSW": {"visBuffer": map[string]any{"enabled": true, "hybridSW": true}},
	} {
		t.Run(name, func(t *testing.T) {
			got, browser := openWebGPUScene(t, root, name, denseScene(t, features), "gosx-visbuffer-sw-raster", "gosx-visbuffer-sw-merge")
			var counts []struct{ HardwareTriangles, SoftwareTriangles, SoftwareMeshlets int }
			browser.eval(t, `window.__gosx_scene3d_visbuffer_wgpu_api.rasterCounts()`, &counts)
			if len(counts) != 1 || counts[0].SoftwareTriangles < 1000 || counts[0].HardwareTriangles < 1 {
				t.Fatalf("raster counts = %+v, want both paths in use", counts)
			}
			t.Logf("raster counts: %+v", counts[0])
			if differs := differingPixels(hardware, got, 14); differs > total/100 {
				t.Errorf("software raster differs from hardware at %d of %d pixels", differs, total)
			}
		})
	}
}

// ballsScene holds balls of many sizes, side by side on white. Their centres
// fall on pixel centres at rest, so that triangle edges run through the samples.
func ballsScene(t *testing.T, shift float64, features map[string]any) map[string]any {
	t.Helper()
	yes, no := true, false
	// Pixels per world unit at the balls' plane: half the height over tan(fov/2), over the distance.
	unit := 120 / math.Tan(25*math.Pi/180) / 10
	ball := scene.StandardMaterial{Color: "#a00000", Roughness: 1}
	var nodes []scene.Node
	for row, y := range []float64{40.5, 110.5, 185.5} {
		for col := 0; col < 5; col++ {
			radius := []float64{27.3, 11.7, 31.1, 17.9, 23.2}[(col+2*row)%5]
			nodes = append(nodes, scene.Mesh{ID: fmt.Sprintf("ball-%d-%d", row, col),
				Position: scene.Vector3{X: (32.5 + 64*float64(col) + shift - 160) / unit, Y: (120 - y - shift/2) / unit},
				Geometry: scene.SphereGeometry{Radius: radius / unit, Segments: 48 + 24*row}, Material: ball})
		}
	}
	raw, err := json.Marshal(scene.Props{
		Width: 320, Height: 240, Background: "#ffffff", AutoRotate: &no, PreferWebGPU: &yes,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 10}, FOV: 50, Near: 0.1, Far: 40},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.8},
		Graph:       scene.NewGraph(nodes...),
	})
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if len(features) > 0 {
		_, environment := lazySceneEnvironment(t, m)
		for key, value := range features {
			environment[key] = value
		}
	}
	return m
}

// holesInside counts the pixels that show background (green) although ordinary
// drawing covers them and all their neighbours with a ball.
func holesInside(want, got image.Image) (holes, inside int) {
	bounds := want.Bounds()
	for y := bounds.Min.Y + 1; y < bounds.Max.Y-1; y++ {
	pixels:
		for x := bounds.Min.X + 1; x < bounds.Max.X-1; x++ {
			for dy := -1; dy <= 1; dy++ {
				for dx := -1; dx <= 1; dx++ {
					if pixel8(want, x+dx, y+dy)[1] > 60 {
						continue pixels
					}
				}
			}
			inside++
			if pixel8(got, x, y)[1] > 90 {
				holes++
			}
		}
	}
	return holes, inside
}

// Every triangle edge must be covered: no background may show inside a ball,
// with every meshlet in software, with both rasterizers meeting inside one ball,
// or in hardware.
func TestScene3DSWRasterWatertight(t *testing.T) {
	root := e2eRepoRoot(t)
	for _, shift := range []float64{0, 0.25, 0.61} {
		normal := shootWebGPUScene(t, root, fmt.Sprintf("balls-normal-%g", shift), ballsScene(t, shift, nil))
		for _, variant := range []struct {
			name    string
			feature map[string]any
		}{
			{"hardware", map[string]any{"visBuffer": map[string]any{"enabled": true}}},
			{"software", map[string]any{"swRaster": map[string]any{"enabled": true, "thresholdPx": 64}}},
			{"both", map[string]any{"swRaster": map[string]any{"enabled": true, "thresholdPx": 2.5}}},
		} {
			t.Run(fmt.Sprintf("%s-%g", variant.name, shift), func(t *testing.T) {
				got, browser := openWebGPUScene(t, root, fmt.Sprintf("balls-%s-%g", variant.name, shift), ballsScene(t, shift, variant.feature), "gosx-visbuffer-deferred-pbr")
				var counts []struct{ HardwareTriangles, SoftwareTriangles int }
				browser.eval(t, `window.__gosx_scene3d_visbuffer_wgpu_api.rasterCounts()`, &counts)
				if len(counts) != 1 {
					t.Fatalf("raster counts = %+v", counts)
				}
				hw, sw := counts[0].HardwareTriangles, counts[0].SoftwareTriangles
				if (variant.name == "hardware") != (sw == 0) || (variant.name == "both" && hw == 0) {
					t.Fatalf("%s: %d hardware and %d software triangles", variant.name, hw, sw)
				}
				holes, inside := holesInside(normal, got)
				t.Logf("%d hardware and %d software triangles; %d holes in %d pixels", hw, sw, holes, inside)
				if inside < 10000 {
					t.Fatalf("only %d pixels inside the balls: the scene did not draw", inside)
				}
				if holes != 0 {
					t.Errorf("%d pixels inside a ball show the background", holes)
				}
			})
		}
	}
}

// seamScene is rows of finely tessellated balls, large enough in the picture that
// the default threshold splits single balls between the two rasterizers.
func seamScene(t *testing.T, features map[string]any) map[string]any {
	t.Helper()
	yes, no := true, false
	nodes := []scene.Node{
		scene.DirectionalLight{ID: "sun", Color: "#fff4e0", Intensity: 2, Direction: scene.Vector3{X: -0.5, Y: -0.8, Z: -0.35}},
		scene.Mesh{ID: "floor", Position: scene.Vector3{Y: -0.1}, Geometry: scene.BoxGeometry{Width: 40, Height: 0.2, Depth: 40},
			Material: scene.StandardMaterial{Color: "#8890a0", Roughness: 0.7}},
	}
	for row := 0; row < 5; row++ {
		for col := -3; col <= 3; col++ {
			nodes = append(nodes, scene.Mesh{ID: fmt.Sprintf("ball-%d-%d", row, col+3),
				Position: scene.Vector3{X: float64(col) * 2.2, Y: 0.8, Z: 1 - float64(row)*4.5},
				Geometry: scene.SphereGeometry{Radius: 0.75, Segments: 96}, Material: scene.StandardMaterial{Color: "#d0a060", Roughness: 0.7}})
		}
	}
	raw, err := json.Marshal(scene.Props{
		Width: 960, Height: 600, Background: "#101418", AutoRotate: &no, PreferWebGPU: &yes,
		Responsive: &no, AdaptiveQuality: &no, MaxDevicePixelRatio: 1, MaxPixels: scene.MaxPixelsUnbounded,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 4.5, Z: 11}, Rotation: scene.Euler{X: -0.3}, FOV: 45, Near: 0.1, Far: 100},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.35},
		Graph:       scene.NewGraph(nodes...),
	})
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	_, environment := lazySceneEnvironment(t, m)
	for key, value := range features {
		environment[key] = value
	}
	return m
}

// Where the hardware and software meshlets of one mesh meet, the picture is the
// one hardware draws alone: an edge they share is not left to the other.
func TestScene3DSWRasterSeams(t *testing.T) {
	root := e2eRepoRoot(t)
	hardware := shootWebGPUScene(t, root, "seam-hw", seamScene(t, map[string]any{"visBuffer": map[string]any{"enabled": true}}), "gosx-visbuffer-deferred-pbr")
	got := shootWebGPUScene(t, root, "seam-sw", seamScene(t, map[string]any{"swRaster": map[string]any{"enabled": true}}), "gosx-visbuffer-sw-merge")
	background := pixel8(hardware, 1, 1)
	isBackground := func(p [3]int) bool {
		return absInt(p[0]-background[0])+absInt(p[1]-background[1])+absInt(p[2]-background[2]) < 12
	}
	bounds := hardware.Bounds()
	holes := 0
	for y := 1; y < bounds.Dy()-1; y++ {
	pixels:
		for x := 1; x < bounds.Dx()-1; x++ {
			for dy := -1; dy <= 1; dy++ {
				for dx := -1; dx <= 1; dx++ {
					if isBackground(pixel8(hardware, x+dx, y+dy)) {
						continue pixels
					}
				}
			}
			p, q := pixel8(got, x, y), pixel8(hardware, x, y)
			// Darker towards the dark background: some samples of the pixel are empty.
			if p[0] < q[0]-25 && p[1] < q[1]-25 {
				holes++
				t.Logf("hole at %d,%d: %v, hardware %v", x, y, p, q)
			}
		}
	}
	if holes != 0 {
		t.Errorf("%d pixels inside a surface show the background", holes)
	}
}
