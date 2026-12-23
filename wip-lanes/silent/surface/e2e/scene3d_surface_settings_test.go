//go:build e2e

package e2e

import (
	"context"
	"fmt"
	"image"
	"math"
	"testing"
	"time"

	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/kb"

	"m31labs.dev/gosx/scene"
)

// surfaceMatches counts the pixels of a part of the picture that match, and
// gives the middle of them.
func surfaceMatches(img image.Image, part image.Rectangle, match func(r, g, b int) bool) (n int, x, y float64) {
	for py := part.Min.Y; py < part.Max.Y; py++ {
		for px := part.Min.X; px < part.Max.X; px++ {
			c := pixel8(img, px, py)
			if match(int(c[0]), int(c[1]), int(c[2])) {
				n++
				x += float64(px)
				y += float64(py)
			}
		}
	}
	if n > 0 {
		x, y = x/float64(n), y/float64(n)
	}
	return n, x, y
}

var (
	surfaceAll    = image.Rect(0, 0, settingWidth, settingHeight)
	surfaceRed    = func(r, g, b int) bool { return r > 150 && g < 90 && b < 90 }
	surfaceGreen  = func(r, g, b int) bool { return g > 150 && r < 90 && b < 90 }
	surfaceYellow = func(r, g, b int) bool { return r > 180 && g > 140 && b < 110 }
	surfaceWhite  = func(r, g, b int) bool { return r > 180 && g > 180 && b > 180 }
)

// surfaceCount wants the number of matching pixels of a part to be between low
// and high without the setting and with it.
func surfaceCount(part image.Rectangle, match func(r, g, b int) bool, without, with [2]int) func(image.Image, image.Image) error {
	return func(a, b image.Image) error {
		before, _, _ := surfaceMatches(a, part, match)
		after, _, _ := surfaceMatches(b, part, match)
		if before < without[0] || before > without[1] || after < with[0] || after > with[1] {
			return fmt.Errorf("%d pixels without the setting and %d with it in %v, want %v and %v", before, after, part, without, with)
		}
		return nil
	}
}

// surfaceMoves wants the middle of the matching pixels to move by about dx, dy.
func surfaceMoves(match func(r, g, b int) bool, dx, dy float64) func(image.Image, image.Image) error {
	return func(a, b image.Image) error {
		before, ax, ay := surfaceMatches(a, surfaceAll, match)
		after, bx, by := surfaceMatches(b, surfaceAll, match)
		if before == 0 || after == 0 || math.Abs(bx-ax-dx) > 12 || math.Abs(by-ay-dy) > 12 {
			return fmt.Errorf("the picture moves by %.0f, %.0f (%d and %d pixels), want about %.0f, %.0f", bx-ax, by-ay, before, after, dx, dy)
		}
		return nil
	}
}

func TestScene3DSurfaceSettings(t *testing.T) {
	box := func(id, color string, x, size float64) scene.Mesh {
		return scene.Mesh{ID: id, Position: scene.Vector3{X: x}, Geometry: scene.CubeGeometry{Size: size}, Material: scene.FlatMaterial{Color: color, Wireframe: scene.Bool(false)}}
	}
	// stage is a camera that looks at the middle from 4 units away.
	stage := func(change func(*scene.Props), nodes ...scene.Node) scene.Props {
		p := scene.Props{
			Background: "#102030",
			Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 50},
			Graph:      scene.NewGraph(nodes...),
		}
		if change != nil {
			change(&p)
		}
		return p
	}
	green := box("mark", "#00c000", -1.9, 0.3)
	green.Material = scene.FlatMaterial{Color: "#00c000"} // its own look: a wire cube
	pair := func(change func(*scene.Props)) scene.Props {
		return stage(change, box("red", "#e02020", 0, 0.8), green)
	}

	// An upright panel of 1.6 by 1 units with a red face.
	panel := func(change func(*scene.HTMLSurface)) scene.Props {
		s := scene.HTMLSurface{ID: "panel", Rotation: scene.Euler{X: -math.Pi / 2}, SurfaceWidth: 1.6, SurfaceHeight: 1,
			TextureWidth: 320, TextureHeight: 200,
			Markup: `<div style="width:320px;height:200px;background:#e02020"></div>`}
		if change != nil {
			change(&s)
		}
		return stage(nil, green, s)
	}
	away := func(s *scene.HTMLSurface) { s.Rotation = scene.Euler{X: math.Pi / 2} }

	selected := func(material scene.Material, change func(*scene.Mesh)) scene.Props {
		m := scene.Mesh{ID: "part", Geometry: scene.CubeGeometry{Size: 1.2}, Rotation: scene.Euler{X: 0.5, Y: 0.6}, Material: material}
		if change != nil {
			change(&m)
		}
		return stage(nil, m)
	}
	selectionOutline := surfaceCount(surfaceAll, surfaceYellow, [2]int{0, 0}, [2]int{300, 2500})
	flatRed := scene.FlatMaterial{Color: "#e02020", Wireframe: scene.Bool(false)}

	// A surface with its own shader, which draws no generated edges.
	selena, _, err := scene.CompileSelenaMaterial([]byte(`material Plain {
    vertex(geo) -> vec4 {
        return mvp * vec4f(geo.position, 1.0)
    }
    surface(geo) -> color {
        return rgb(0.8, 0.1, 0.1)
    }
}`), scene.SelenaMaterialOptions{})
	if err != nil {
		t.Fatal(err)
	}

	// A white sweep in front of a red background, with a box that shades it.
	sweep := func(o scene.CycloramaOptions) scene.Props {
		o.Radius, o.Height, o.BackgroundColor = 2.5, 2.5, "#ffffff"
		return scene.Props{
			Background:  "#c01010",
			Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 2.2, Z: 3.2}, Rotation: scene.Euler{X: -0.35}, FOV: 55, Near: 0.1, Far: 60},
			Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.25},
			Graph: scene.NewGraph(
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.2, Direction: scene.Vector3{X: -0.7, Y: -1, Z: -0.2}, CastShadow: true, ShadowSize: 1024},
				scene.CycloramaFloor(o),
				scene.Mesh{ID: "block", Position: scene.Vector3{Y: 0.6}, Geometry: scene.CubeGeometry{Size: 0.7}, CastShadow: true, Material: scene.FlatMaterial{Color: "#00c000", Wireframe: scene.Bool(false)}},
			),
		}
	}
	kept := scene.CycloramaOptions{FadeStart: 0.98, FadeEnd: 1, ShadowStrength: 1}

	// Drift moves a mesh only in the browser; at speed 0 it holds it still.
	tagged := func(drift float64) scene.Props {
		mesh := box("body", "#e02020", 0, 0.6)
		mesh.Drift = scene.Vector3{X: drift}
		return stage(nil, mesh, scene.Label{ID: "tag", Text: "TAG", Target: "body", Position: scene.Vector3{X: 1.2}, Background: "#ffffff", Color: "#000000"})
	}
	runSettingCases(t, []settingCase{
		{name: "autorotate", moving: true, without: pair(nil), with: pair(func(p *scene.Props) {
			p.AutoRotate, p.ControlRotateSpeed = scene.Bool(true), 4
		})},
		{name: "camera-orbit-target-at-mount", without: pair(func(p *scene.Props) { p.Controls = scene.ControlOrbit }), with: pair(func(p *scene.Props) {
			p.Controls = scene.ControlOrbit
			p.Camera.Orbit = &scene.Orbit{Target: scene.Vector3{X: 0.8}}
		}), check: surfaceMoves(surfaceRed, -52, 0)},
		{name: "selected", without: selected(flatRed, nil), with: selected(flatRed, func(m *scene.Mesh) { m.Selected = true }), check: selectionOutline},
		{name: "selected-outline-color", without: selected(flatRed, nil), with: selected(flatRed, func(m *scene.Mesh) {
			m.Selected, m.OutlineColor, m.OutlineWidth = true, "#00ff00", 5
		}), check: surfaceCount(surfaceAll, surfaceGreen, [2]int{0, 0}, [2]int{600, 4000})},

		{name: "selected-selena", without: selected(selena, nil), with: selected(selena, func(m *scene.Mesh) { m.Selected = true }), check: selectionOutline},

		{name: "html-scale", without: panel(nil), with: panel(func(s *scene.HTMLSurface) { s.Scale = 1.5 }),
			check: surfaceCount(surfaceAll, surfaceRed, [2]int{5000, 14000}, [2]int{14000, 30000})},
		{name: "html-anchor", without: panel(nil), with: panel(func(s *scene.HTMLSurface) { s.AnchorX, s.AnchorY = scene.Zero, scene.Zero }),
			check: surfaceMoves(surfaceRed, 52, 32)},
		{name: "html-one-side", without: panel(func(s *scene.HTMLSurface) { away(s); s.DoubleSided = true }), with: panel(away),
			check: surfaceCount(surfaceAll, surfaceRed, [2]int{5000, 14000}, [2]int{0, 0})},
		{name: "html-size-in-world-units", without: panel(nil), with: panel(func(s *scene.HTMLSurface) {
			s.SurfaceWidth, s.SurfaceHeight, s.Width, s.Height = 0, 0, 3, 2
		}), check: surfaceCount(surfaceAll, surfaceRed, [2]int{5000, 14000}, [2]int{20000, 50000})},
		{name: "html-text-quad", without: panel(nil), with: panel(func(s *scene.HTMLSurface) {
			s.RenderMode, s.Markup = scene.HTMLSurfaceRenderGPUTextQuad, ""
			s.TextQuad = &scene.HTMLTextQuad{Text: "GO", Color: "#ffffff", Background: "#108010", Font: "sans-serif", Weight: "700", CellWidth: 320, CellHeight: 200}
		}), check: surfaceCount(surfaceAll, surfaceWhite, [2]int{0, 0}, [2]int{100, 6000})},

		{name: "label-behind-a-box", without: stage(nil, box("wall", "#e02020", 0, 1), scene.Label{ID: "tag", Text: "HIDDEN", Position: scene.Vector3{Z: -1}, Background: "#ffffff", Color: "#000000"}),
			with:  stage(nil, box("wall", "#e02020", 0, 1), scene.Label{ID: "tag", Text: "HIDDEN", Position: scene.Vector3{Z: -1}, Background: "#ffffff", Color: "#000000", Occlude: true}),
			check: surfaceCount(surfaceAll, surfaceWhite, [2]int{300, 20000}, [2]int{0, 0})},

		{name: "label-follows-its-moving-target", without: tagged(0), with: tagged(-1), check: surfaceMoves(surfaceWhite, -64, 0)},

		{name: "cyclorama-fade", without: sweep(kept), with: sweep(scene.CycloramaOptions{FadeStart: 0.3, FadeEnd: 0.6, ShadowStrength: 1}),
			check: surfaceCount(image.Rect(0, 0, settingWidth, 60), surfaceRed, [2]int{0, 10000}, [2]int{17000, 19200})},
		{name: "cyclorama-shadow-strength", without: sweep(kept), with: sweep(scene.CycloramaOptions{FadeStart: 0.98, FadeEnd: 1, ShadowStrength: scene.Zero}),
			check: changesPixels(400, 12)},

		{name: "ocean-horizon-light", backends: []string{"webgpu"}, without: surfaceMetal("studio"), with: surfaceMetal("ocean-horizon")},
	})
}

// surfaceMetal is a mirror ball under a generated studio light.
func surfaceMetal(preset string) scene.Props {
	return scene.Props{
		Background:  "#000000",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 3}, FOV: 50, Near: 0.1, Far: 50},
		Environment: scene.Environment{StudioIBL: &scene.StudioIBLConfig{Enabled: true, Preset: preset}},
		Graph: scene.NewGraph(scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1, Segments: 48},
			Material: scene.StandardMaterial{Color: "#ffffff", Metalness: 1, Roughness: 0.15}}),
	}
}

// An interactive panel takes the pointer and the wheel where it is drawn, its
// controls stay reachable with the keyboard, and a portal node carries the
// page's own element and gives it back.
func TestScene3DSurfaceHTMLControls(t *testing.T) {
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			s := openSettingStudio(t, backend)
			camera := scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 50}
			s.mount(t, scene.Props{Background: "#102030", Camera: camera, Graph: scene.NewGraph(scene.HTMLSurface{
				ID: "panel", Rotation: scene.Euler{X: -math.Pi / 2}, SurfaceWidth: 1.6, SurfaceHeight: 1,
				TextureWidth: 320, TextureHeight: 200, Interactive: true,
				Markup: `<div style="width:320px;height:200px;background:#e02020">` +
					`<button id="go" style="display:block;width:320px;height:100px;background:#e02020" onclick="window.pressed=(window.pressed||0)+1">Go</button>` +
					`<div id="list" style="height:100px;overflow:auto"><div style="height:100px;background:#108010"></div>` +
					`<div style="height:100px;background:#1010c0"></div></div></div>`,
			})})
			var at struct{ X, Y float64 }
			s.browser.waitFor(t, `document.querySelector('[data-gosx-scene-html-texture-mirror="true"]') !== null`, 20*time.Second, "the panel is drawn")
			s.browser.eval(t, `(() => { const r = document.querySelector("canvas").getBoundingClientRect(); return { X: r.left + r.width / 2, Y: r.top + r.height / 2 }; })()`, &at)

			// A click before the renderer has the panel is lost, so try again.
			pressed, clicks := 0, 0
			for pressed == 0 && clicks < 20 {
				s.browser.run(t, chromedp.MouseClickXY(at.X, at.Y-16))
				time.Sleep(250 * time.Millisecond)
				s.browser.eval(t, `window.pressed || 0`, &pressed)
				clicks++
			}
			t.Logf("pressed %d after %d clicks", pressed, clicks)
			if pressed != 1 {
				t.Fatalf("a click on the drawn button presses it %d times", pressed)
			}

			listed := func() int {
				n, _, _ := surfaceMatches(s.shoot(t), surfaceAll, func(r, g, b int) bool { return b > 150 && r < 90 && g < 90 })
				return n
			}
			if n := listed(); n != 0 {
				t.Fatalf("%d pixels of the second list item show before scrolling", n)
			}
			s.browser.run(t, chromedp.ActionFunc(func(ctx context.Context) error {
				return input.DispatchMouseEvent(input.MouseWheel, at.X, at.Y+16).WithDeltaY(100).Do(ctx)
			}))
			deadline := time.Now().Add(10 * time.Second)
			for listed() < 1500 {
				if time.Now().After(deadline) {
					t.Fatalf("the wheel does not scroll the drawn list: %d pixels of the second item", listed())
				}
				time.Sleep(100 * time.Millisecond)
			}

			s.browser.eval(t, `document.activeElement.blur()`, nil)
			focused := false
			for range 8 {
				s.browser.run(t, chromedp.KeyEvent(kb.Tab))
				if s.browser.eval(t, `document.activeElement.id === "go"`, &focused); focused {
					break
				}
			}
			if !focused {
				t.Fatal("Tab does not reach the button of the panel")
			}
			s.browser.run(t, chromedp.KeyEvent(kb.Enter))
			s.browser.waitFor(t, `window.pressed === 2`, 5*time.Second, "Enter presses the focused button")
			var hidden bool
			s.browser.eval(t, `document.activeElement.closest('[aria-hidden="true"]') !== null`, &hidden)
			if hidden {
				t.Fatal("the focused button is hidden from assistive technology")
			}

			s.browser.eval(t, `(() => { const d = document.createElement("div"); d.id = "portal-me"; d.textContent = "Mine"; document.body.appendChild(d); })()`, nil)
			s.mount(t, scene.Props{Background: "#102030", Camera: camera, Graph: scene.NewGraph(
				scene.Mesh{ID: "mark", Geometry: scene.CubeGeometry{Size: 1}, Material: scene.FlatMaterial{Color: "#ffffff"}},
				scene.HTML{ID: "portal", Mode: scene.HTMLPortal, Selector: "#portal-me"},
			)})
			s.browser.waitFor(t, `document.getElementById("portal-me").closest("[data-gosx-scene-html]") !== null`, 10*time.Second, "the element moves into the scene")
			s.mount(t, scene.Props{Background: "#102030", Camera: camera, Graph: scene.NewGraph(
				scene.Mesh{ID: "mark", Geometry: scene.CubeGeometry{Size: 1}, Material: scene.FlatMaterial{Color: "#ffffff"}},
			)})
			s.browser.waitFor(t, `document.getElementById("portal-me").parentNode === document.body`, 10*time.Second, "the element returns to its place")
			if errs := s.browser.PageErrors(); len(errs) > 0 {
				t.Fatalf("page errors: %v", errs)
			}
		})
	}
}
