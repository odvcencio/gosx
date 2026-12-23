//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// flat is a solid unlit material.
func flat(color string) scene.Material {
	return scene.FlatMaterial{Color: color, Wireframe: scene.Bool(false)}
}

// outputScene is a white cube turned so that its edges cross the pixel grid,
// on black.
func outputScene(change func(*scene.Props)) scene.Props {
	p := scene.Props{
		Background:  "#000000",
		MSAASamples: 4, // a software GPU gets no antialiasing by default
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 50},
		Graph: scene.NewGraph(scene.Mesh{
			ID: "cube", Geometry: scene.CubeGeometry{Size: 1.6},
			Rotation: scene.Euler{X: 0.4, Y: 0.5, Z: 0.3}, Material: flat("#ffffff"),
		}),
	}
	if change != nil {
		change(&p)
	}
	return p
}

// outputColors is a saturated ball, where a change of color space shows.
func outputColors(change func(*scene.Props)) scene.Props {
	p := outputScene(nil)
	p.Environment = scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1}
	p.Graph = scene.NewGraph(scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1.2, Segments: 32},
		Material: scene.StandardMaterial{Color: "#d02020", Roughness: 0.6}})
	p.Background = "#10a040"
	if change != nil {
		change(&p)
	}
	return p
}

// outputReaders has a glass pane in front of a cube: the glass reads the frame
// drawn so far, so it shows whether that frame is there to read.
func outputReaders(change func(*scene.Props)) scene.Props {
	p := outputScene(nil)
	p.Environment = scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1}
	p.Graph = scene.NewGraph(
		scene.Mesh{ID: "behind", Geometry: scene.CubeGeometry{Size: 1.2}, Rotation: scene.Euler{Y: 0.5}, Material: flat("#e04020")},
		scene.Mesh{ID: "glass", Geometry: scene.SphereGeometry{Radius: 0.7, Segments: 32}, Position: scene.Vector3{X: 0.3, Z: 1.4},
			Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 0.05, Transmission: 1, IOR: scene.Float(1.3), Thickness: 0.4}},
	)
	if change != nil {
		change(&p)
	}
	return p
}

func identityPost(p *scene.Props) {
	p.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.ColorGrade{}}}
}

// outputDim is a lit ball at a low exposure, which auto exposure brightens.
func outputDim(auto bool) scene.Props {
	p := outputColors(nil)
	p.Environment.ToneMapping, p.Environment.Exposure = "aces", 0.2
	if auto {
		p.Environment.AutoExposure = &scene.AutoExposure{}
	}
	return p
}

// outputBlended has a half-clear ball over a cube under temporal upscaling.
func outputBlended(reactive bool) scene.Props {
	p := outputScene(nil)
	p.TAAU = &scene.TAAUConfig{Enabled: true, ReactiveMask: reactive}
	p.Graph = scene.NewGraph(
		scene.Mesh{ID: "behind", Geometry: scene.CubeGeometry{Size: 1.2}, Rotation: scene.Euler{Y: 0.5}, Material: flat("#e04020")},
		scene.Mesh{ID: "blended", Geometry: scene.SphereGeometry{Radius: 0.7, Segments: 32}, Position: scene.Vector3{X: 0.5, Z: 1},
			Material: scene.FlatMaterial{Color: "#20c0ff", Opacity: scene.Float(0.5), BlendMode: scene.BlendAlpha, Wireframe: scene.Bool(false)}},
	)
	return p
}

// outputPoints has a row of red points under a white cube, on a quality rung
// with this point budget.
func outputPoints(budget float64) scene.Props {
	p := outputScene(nil)
	points := scene.Points{ID: "row", Count: 40, Color: "#ff0000", Size: 8}
	for i := range points.Count {
		points.Positions = append(points.Positions, scene.Vector3{X: -2 + float64(i)/10, Y: -1.3})
	}
	p.Graph.Nodes = append(p.Graph.Nodes, points)
	p.QualityLadder = []scene.QualityRung{{Name: "only", PointBudgetScale: budget}}
	return p
}

// outputOrthographic is the cube seen without perspective.
func outputOrthographic(upscale bool) scene.Props {
	return outputScene(func(p *scene.Props) {
		p.OrthographicCamera = &scene.OrthographicCamera{Position: scene.Vector3{Z: 4}, Left: -2, Right: 2, Top: 1.5, Bottom: -1.5, Near: 0.1, Far: 50}
		if upscale {
			p.TAAU = &scene.TAAUConfig{Enabled: true, RenderScale: 0.5}
		}
	})
}

// onlyTheCubeIsLeft wants the red points gone.
func onlyTheCubeIsLeft(without, with image.Image) error {
	red := func(img image.Image) int {
		n, b := 0, img.Bounds()
		for y := b.Min.Y; y < b.Max.Y; y++ {
			for x := b.Min.X; x < b.Max.X; x++ {
				if r, g, _, _ := img.At(x, y).RGBA(); r>>8 > 100 && g>>8 < 60 {
					n++
				}
			}
		}
		return n
	}
	if before, after := red(without), red(with); before < 200 || after > 0 {
		return fmt.Errorf("%d red pixels of the points with a full budget, %d with none", before, after)
	}
	return nil
}

// edgePixels counts pixels that are neither the black background nor the light
// cube: the steps of an antialiased outline.
func edgePixels(img image.Image) int {
	n, b := 0, img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if r, _, _, _ := img.At(x, y).RGBA(); r>>8 > 20 && r>>8 < 130 {
				n++
			}
		}
	}
	return n
}

func keepsSmoothEdges(without, with image.Image) error {
	if want, got := edgePixels(without), edgePixels(with); want < 100 || got < want*6/10 {
		return fmt.Errorf("the outline has %d half-covered pixels with the post effect and %d without it", got, want)
	}
	return nil
}

// sameColors wants the two pictures to show the same colors.
func sameColors(without, with image.Image) error {
	if n := differingPixels(without, with, 12); n > 2000 {
		return fmt.Errorf("%d pixels changed color by more than 12 of 255", n)
	}
	return nil
}

// opaqueCorner wants the empty corner to stop showing the page behind it.
func opaqueCorner(without, with image.Image) error {
	_, _, before, _ := without.At(5, 5).RGBA()
	_, _, after, _ := with.At(5, 5).RGBA()
	if before>>8 < 200 || after>>8 > 40 {
		return fmt.Errorf("the corner has %d blue with a transparent canvas and %d with an opaque one", before>>8, after>>8)
	}
	return nil
}

func TestScene3DOutputSettings(t *testing.T) {
	runSettingCases(t, []settingCase{
		{name: "post-keeps-antialiasing", without: outputScene(nil), with: outputScene(identityPost), check: keepsSmoothEdges},
		{name: "one-sample-with-post", without: outputScene(identityPost), with: outputScene(func(p *scene.Props) {
			identityPost(p)
			p.MSAASamples = 1
		}), check: func(without, with image.Image) error {
			if a, b := edgePixels(without), edgePixels(with); a < 100 || b > a/4 {
				return fmt.Errorf("MSAASamples 1 leaves %d half-covered pixels of %d", b, a)
			}
			return nil
		}},
		{name: "glass-behind-post", without: outputReaders(func(p *scene.Props) {
			identityPost(p)
			p.MSAASamples = 1
		}), with: outputReaders(identityPost), check: sameColors},
		{name: "display-p3-keeps-colors", without: outputColors(nil), backends: []string{"webgpu"},
			with: outputColors(func(p *scene.Props) { p.WebGPUColorSpace = "display-p3" }), check: sameColors},
		{name: "display-p3-keeps-unlit-white", without: outputScene(nil), backends: []string{"webgpu"},
			with: outputScene(func(p *scene.Props) { p.WebGPUColorSpace = "display-p3" }), check: sameColors},
		{name: "auto-exposure-with-msaa", without: outputDim(false), with: outputDim(true)},
		{name: "reactive-mask-with-blended-mesh", without: outputBlended(false), with: outputBlended(true), backends: []string{"webgpu"}, check: sameColors},
		{name: "no-point-budget", without: outputPoints(1), with: outputPoints(scene.Zero), check: onlyTheCubeIsLeft},
		{name: "taau-orthographic", without: outputOrthographic(false), with: outputOrthographic(true), backends: []string{"webgpu"}, check: keepsSmoothEdges},
	})
}

// An opaque canvas stops showing the page behind it.
func TestScene3DOutputCanvasAlpha(t *testing.T) {
	no := false
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := openSettingStudio(t, backend)
			var painted bool
			studio.browser.eval(t, `(document.getElementById("setting").style.background = "#0000ff", true)`, &painted)
			clear := func(p *scene.Props) { p.Background = "transparent" }
			studio.compare(t, settingCase{name: "canvas-alpha-off", without: outputScene(clear), with: outputScene(func(p *scene.Props) {
				clear(p)
				p.CanvasAlpha = &no
			}), check: opaqueCorner})
		})
	}
}

// A shadow map that a rung redraws every eighth frame must still follow its
// caster when the scene then stands still.
func TestScene3DOutputShadowCadence(t *testing.T) {
	scenery := func(x float64, cadence int) scene.Props {
		p := outputScene(nil)
		p.Camera = scene.PerspectiveCamera{Position: scene.Vector3{Y: 4, Z: 5}, Rotation: scene.Euler{X: -0.65}, FOV: 50, Near: 0.1, Far: 50}
		p.Environment = scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.3}
		p.QualityLadder = []scene.QualityRung{{Name: "only", ExpensivePassCadence: cadence}}
		p.Graph = scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: -0.3, Y: -1}, CastShadow: true, ShadowSize: 1024, ShadowBias: 0.002},
			scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 8, Height: 0.2, Depth: 8}, Position: scene.Vector3{Y: -0.1}, Material: scene.StandardMaterial{Color: "#c0c0c0", Roughness: 0.9}, ReceiveShadow: true},
			scene.Mesh{ID: "caster", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Position: scene.Vector3{X: x, Y: 1.5}, Material: scene.StandardMaterial{Color: "#d06030", Roughness: 0.6}, CastShadow: true},
		)
		return p
	}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := openSettingStudio(t, backend)
			studio.mount(t, scenery(1.5, 1))
			want, err := studio.settled(t, false, func(image.Image) error { return nil })
			studio.keep(t, "cadence-fresh", want)
			if err != nil {
				t.Fatal(err)
			}
			studio.mount(t, scenery(-1.5, 8))
			if _, err := studio.settled(t, false, func(image.Image) error { return nil }); err != nil {
				t.Fatal(err)
			}
			time.Sleep(time.Second)
			var moved bool
			studio.browser.eval(t, `(async () => { await document.getElementById("setting").__gosxScene3DHandle.applyCommands([{ kind: 2, objectId: "caster", data: { x: 1.5 } }]); return true; })()`, &moved)
			got, err := studio.settled(t, false, func(got image.Image) error { return sameColors(want, got) })
			studio.keep(t, "cadence-moved", got)
			if err != nil {
				t.Error(err)
			}
		})
	}
}
