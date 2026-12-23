//go:build e2e

package e2e

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// pondScene is a pool seen from above and in front, with a marker cube beside
// it so that a picture without water is not empty.
func pondScene(water []scene.Node, change func(*scene.Props)) scene.Props {
	nodes := []scene.Node{
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: -0.4, Y: -0.7, Z: -0.5}},
		scene.Mesh{ID: "marker", Geometry: scene.CubeGeometry{Size: 0.3}, Position: scene.Vector3{X: -1.7, Y: 0.2}, Material: scene.FlatMaterial{Color: "#ffcc00"}},
	}
	p := scene.Props{
		Background:  "#203040",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 2.6, Z: 1.8}, Rotation: scene.Euler{X: -0.97}, FOV: 55, Near: 0.1, Far: 50},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.5},
		Graph:       scene.NewGraph(append(nodes, water...)...),
	}
	if change != nil {
		change(&p)
	}
	return p
}

func pool(change func(*scene.WaterSystem)) scene.WaterSystem {
	// Small textures and grids, because software rendering draws every pass of a
	// frame. The surface is coarser than the simulation, as on small devices.
	w := scene.WaterSystem{ID: "pool", Resolution: 64, SurfaceResolution: 32, CausticsResolution: 64, ObjectTextureResolution: 128, ObjectShadowResolution: 64, PoolWidth: 1, PoolHeight: 1, PoolLength: 1, ShallowColor: "#7ad1eb", DeepColor: "#082e57"}
	if change != nil {
		change(&w)
	}
	return w
}

func pond(change func(*scene.WaterSystem)) scene.Props {
	return pondScene([]scene.Node{pool(change)}, nil)
}

var (
	poolMiddle = image.Rect(120, 90, 200, 150)
	leftHalf   = image.Rect(0, 0, 160, 240)
	rightHalf  = image.Rect(160, 0, 320, 240)
)

func meanIn(img image.Image, area image.Rectangle) (mean [3]float64) {
	area = area.Add(img.Bounds().Min)
	for y := area.Min.Y; y < area.Max.Y; y++ {
		for x := area.Min.X; x < area.Max.X; x++ {
			p := pixel8(img, x, y)
			for c := range mean {
				mean[c] += float64(p[c])
			}
		}
	}
	for c := range mean {
		mean[c] /= float64(area.Dx() * area.Dy())
	}
	return mean
}

// rougher is the mean step between neighbouring pixels: waves raise it.
func rougher(img image.Image, area image.Rectangle) (sum float64) {
	area = area.Add(img.Bounds().Min)
	for y := area.Min.Y; y < area.Max.Y; y++ {
		for x := area.Min.X; x < area.Max.X-1; x++ {
			a, b := pixel8(img, x, y), pixel8(img, x+1, y)
			sum += math.Abs(float64(a[0]-b[0])) + math.Abs(float64(a[1]-b[1])) + math.Abs(float64(a[2]-b[2]))
		}
	}
	return sum / float64(area.Dx()*area.Dy())
}

func changesIn(area image.Rectangle, count int) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		n := 0
		for y := area.Min.Y; y < area.Max.Y; y++ {
			for x := area.Min.X; x < area.Max.X; x++ {
				a, b := pixel8(without, x, y), pixel8(with, x, y)
				if max(a[0]-b[0], b[0]-a[0])+max(a[1]-b[1], b[1]-a[1])+max(a[2]-b[2], b[2]-a[2]) > 12 {
					n++
				}
			}
		}
		if n < count {
			return fmt.Errorf("the setting changes %d pixels in %v, want at least %d", n, area, count)
		}
		return nil
	}
}

// turns wants the middle of the pool to gain the channel over the other two.
func turns(channel int, by float64) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		lead := func(m [3]float64) float64 { return m[channel] - (m[(channel+1)%3]+m[(channel+2)%3])/2 }
		before, after := lead(meanIn(without, poolMiddle)), lead(meanIn(with, poolMiddle))
		if after-before < by {
			return fmt.Errorf("channel %d leads by %.1f without and %.1f with, want a gain of %.0f", channel, before, after, by)
		}
		return nil
	}
}

func flatPNG(c color.RGBA) string {
	img := image.NewRGBA(image.Rect(0, 0, 4, 4))
	for i := 0; i < 16; i++ {
		img.SetRGBA(i%4, i/4, c)
	}
	var data bytes.Buffer
	_ = png.Encode(&data, img)
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(data.Bytes())
}

// TestScene3DWaterSettings draws each WaterSystem and Ocean setting without and
// with it.
func TestScene3DWaterSettings(t *testing.T) {
	bare := pondScene(nil, nil)
	plain := pond(nil)
	box := scene.Mesh{ID: "post", Geometry: scene.CubeGeometry{Size: 0.5}, Position: scene.Vector3{X: 1.6, Y: 0.3}, Material: scene.FlatMaterial{Color: "#ff2020"}}
	below := func(change func(*scene.WaterSystem)) scene.Props {
		return pondScene([]scene.Node{pool(change)}, func(p *scene.Props) {
			p.Camera = scene.PerspectiveCamera{Position: scene.Vector3{Y: -0.6, Z: 0.7}, Rotation: scene.Euler{X: 0.6}, FOV: 70, Near: 0.05, Far: 50}
		})
	}
	buoy := func(change func(*scene.WaterSystem)) scene.Props {
		return pondScene([]scene.Node{
			scene.Mesh{ID: "buoy", Geometry: scene.SphereGeometry{Radius: 0.2, Segments: 24}, Position: scene.Vector3{X: 0.5, Y: 0.1}, Material: scene.StandardMaterial{Color: "#d040a0"}, CastShadow: true},
			pool(func(w *scene.WaterSystem) {
				w.ActiveObject, w.ObjectX, w.ObjectRadius = "buoy", 0.5, 0.25
				if change != nil {
					change(w)
				}
			}),
		}, nil)
	}
	small := func(id string, x float64) scene.Node {
		return scene.Group{ID: id + "-at", Position: scene.Vector3{X: x}, Children: []scene.Node{
			pool(func(w *scene.WaterSystem) { w.ID, w.PoolWidth, w.PoolLength = id, 0.5, 0.5 }),
		}}
	}
	sea := func(masks []string) scene.Props {
		return scene.Props{
			Background: "#203040",
			Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Y: 8, Z: 8}, Rotation: scene.Euler{X: -math.Pi / 4}, FOV: 55, Near: 0.1, Far: 500},
			Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.5,
				Ocean: &scene.Ocean{WaveHeight: 0.05, Presentation: &scene.OceanPresentation{TimeScale: scene.Zero}, Masks: masks}},
			Graph: scene.NewGraph(
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: -0.4, Y: -0.7, Z: -0.5}},
				// The volume itself is nearly invisible.
				scene.Mesh{ID: "hold", Geometry: scene.BoxGeometry{Width: 4, Height: 2, Depth: 4}, Material: scene.StandardMaterial{Color: "#000000", Opacity: scene.Float(0.01)}},
			),
		}
	}

	runSettingCases(t, []settingCase{
		{name: "water-draws", without: bare, with: plain, moving: true, check: changesIn(poolMiddle, 3000)},
		{name: "deep-color", without: plain, with: pond(func(w *scene.WaterSystem) { w.DeepColor, w.ShallowColor = "rgb(200, 0, 0)", "#ff6040" }), moving: true, check: turns(0, 40)},
		{name: "above-water-color", without: plain, with: pond(func(w *scene.WaterSystem) { w.AboveWaterColor = scene.Vec3(3, 0.2, 0.2) }), moving: true, check: turns(0, 20)},
		{name: "no-refraction", without: pond(func(w *scene.WaterSystem) { w.DeepColor, w.ShallowColor = "#400040", "#40ff40" }),
			with: pond(func(w *scene.WaterSystem) { w.DeepColor, w.ShallowColor, w.NoRefraction = "#400040", "#40ff40", true }), moving: true, check: changesIn(poolMiddle, 1500)},
		{name: "cube-map-folder", without: plain, with: pond(func(w *scene.WaterSystem) { w.CubeMap = flatPNG(color.RGBA{R: 255, A: 255}) + "#{face}" }), moving: true, check: turns(0, 8)},
		{name: "no-reflection", without: pond(func(w *scene.WaterSystem) { w.CubeMap = flatPNG(color.RGBA{R: 255, A: 255}) + "#{face}" }),
			with: pond(func(w *scene.WaterSystem) {
				w.CubeMap, w.NoReflection = flatPNG(color.RGBA{R: 255, A: 255})+"#{face}", true
			}), moving: true, check: func(without, with image.Image) error { return turns(0, 8)(with, without) }},
		{name: "other-content", without: bare, with: pondScene([]scene.Node{pool(nil), box}, nil), moving: true, check: func(without, with image.Image) error {
			if at := meanIn(with, image.Rect(265, 90, 285, 110)); at[0] < at[2]+40 {
				if err := changesIn(rightHalf, 3000)(without, with); err != nil {
					return err
				}
			}
			for y := 0; y < 240; y++ {
				for x := 200; x < 320; x++ {
					if p := pixel8(with, x, y); p[0] > 180 && p[1] < 80 && p[2] < 80 {
						return nil
					}
				}
			}
			return fmt.Errorf("the red post beside the water is not drawn")
		}},
		{name: "pool-under-a-sky", without: pondScene([]scene.Node{pool(nil)}, func(p *scene.Props) {
			p.Environment.Sky = &scene.Sky{Mode: "gradient", TopColor: "#3060a0", HorizonColor: "#a0c0e0", BottomColor: "#405060"}
		}), with: pondScene([]scene.Node{pool(func(w *scene.WaterSystem) { no := false; w.RenderPool = &no })}, func(p *scene.Props) {
			p.Environment.Sky = &scene.Sky{Mode: "gradient", TopColor: "#3060a0", HorizonColor: "#a0c0e0", BottomColor: "#405060"}
		}), moving: true, check: changesPixels(300, 12)},
		{name: "follow-camera", without: pond(func(w *scene.WaterSystem) { w.LightDirection = scene.Vector3{Y: 0.2, Z: -1} }),
			with: pond(func(w *scene.WaterSystem) { w.LightDirection, w.FollowCamera = scene.Vector3{Y: 0.2, Z: -1}, true }), moving: true, check: changesPixels(200, 6)},
		{name: "group", without: plain, with: pondScene([]scene.Node{scene.Group{ID: "at", Position: scene.Vector3{X: 1.2}, Children: []scene.Node{pool(nil)}}}, nil),
			moving: true, check: func(without, with image.Image) error {
				// Water leaves the left half of the pool and covers more of the right.
				return changesIn(image.Rect(70, 90, 110, 150), 1500)(without, with)
			}},
		{name: "second-system", without: pondScene([]scene.Node{small("left", -0.6)}, nil),
			with: pondScene([]scene.Node{small("left", -0.6), small("right", 0.6)}, nil), moving: true, check: changesIn(rightHalf, 1500)},
		{name: "drifting-object", without: buoy(nil), with: buoy(func(w *scene.WaterSystem) { w.ObjectDriftX, w.ObjectDriftZ = 0.4, 0.4 }),
			moving: true, check: func(without, with image.Image) error {
				if a, b := rougher(without, poolMiddle), rougher(with, poolMiddle); b < a+0.5 {
					return fmt.Errorf("no waves from the drifting object: roughness %.2f without, %.2f with", a, b)
				}
				return nil
			}},
		{name: "below-shader", backends: []string{"webgl"}, without: below(nil), with: below(func(w *scene.WaterSystem) {
			w.SurfaceBelowFragmentGLSL = "#version 300 es\nprecision highp float;\nout vec4 color;\nvoid main() { color = vec4(0.0, 1.0, 0.0, 1.0); }"
		}), moving: true, check: turns(1, 60)},
		{name: "ocean-mask", without: sea(nil), with: sea([]string{"hold"}), check: changesIn(poolMiddle, 2500)},
	})
}
