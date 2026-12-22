//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// paint is one of the flat colors of these scenes.
type paint int

const (
	red paint = iota
	green
	blue
)

// area counts the pixels of a color and returns their middle.
func area(img image.Image, c paint) (count int, x, y float64) {
	b := img.Bounds()
	for py := b.Min.Y; py < b.Max.Y; py++ {
		for px := b.Min.X; px < b.Max.X; px++ {
			rgb := pixel8(img, px, py)
			if rgb[c] < 140 || rgb[(c+1)%3] > 90 || rgb[(c+2)%3] > 90 {
				continue
			}
			count++
			x, y = x+float64(px), y+float64(py)
		}
	}
	if count > 0 {
		x, y = x/float64(count), y/float64(count)
	}
	return count, x, y
}

// moved wants the color's middle to shift by about (dx, dy) pixels.
func moved(c paint, dx, dy float64) func(before, after image.Image) error {
	return func(before, after image.Image) error {
		n0, x0, y0 := area(before, c)
		n1, x1, y1 := area(after, c)
		if n0 < 50 || n1 < 50 {
			return fmt.Errorf("color %d covers %d and %d pixels", c, n0, n1)
		}
		if gx, gy := x1-x0, y1-y0; gx < dx-12 || gx > dx+12 || gy < dy-12 || gy > dy+12 {
			return fmt.Errorf("color %d moved by (%.0f, %.0f), want (%.0f, %.0f)", c, gx, gy, dx, dy)
		}
		return nil
	}
}

// covers wants the color to cover between low and high times as many pixels.
func covers(c paint, low, high float64) func(before, after image.Image) error {
	return func(before, after image.Image) error {
		n0, _, _ := area(before, c)
		n1, _, _ := area(after, c)
		if n0 < 50 || float64(n1) < low*float64(n0) || float64(n1) > high*float64(n0) {
			return fmt.Errorf("color %d covers %d pixels, then %d", c, n0, n1)
		}
		return nil
	}
}

func every(checks ...func(a, b image.Image) error) func(a, b image.Image) error {
	return func(a, b image.Image) error {
		for _, check := range checks {
			if err := check(a, b); err != nil {
				return err
			}
		}
		return nil
	}
}

func flat(hex string) scene.FlatMaterial {
	solid := false
	return scene.FlatMaterial{Color: hex, Wireframe: &solid}
}

func motionScene(nodes ...scene.Node) scene.Props {
	return scene.Props{
		Background:  "#101010",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 80},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1},
		// The white marker never moves, so no picture is one flat color.
		Graph: scene.NewGraph(append(nodes, scene.Mesh{ID: "marker", Geometry: scene.CubeGeometry{Size: 0.3}, Material: flat("#ffffff"),
			Position: scene.Vector3{X: -2.6, Y: -1.9}})...),
	}
}

func hold(node int, property string, values ...float64) scene.AnimationChannel {
	return scene.AnimationChannel{TargetNode: node, Property: property, Times: []float64{0, 100}, Values: append(values, values...)}
}

// One unit at the origin's depth is about 43 pixels.
func TestScene3DMotionSettings(t *testing.T) {
	batch := scene.InstancedMesh{ID: "batch", Count: 1, Geometry: scene.BoxGeometry{Width: 0.8, Height: 0.8, Depth: 0.8}, Material: flat("#ff0000"),
		Positions: []scene.Vector3{{X: -1.2, Y: 0.9}}}
	dots := scene.Points{ID: "dots", Positions: []scene.Vector3{{X: -1.2, Y: -0.6}}, Count: 1, Color: "#00ff00", Size: 30}
	bar := scene.Mesh{ID: "bar", Geometry: scene.BoxGeometry{Width: 1.6, Height: 0.3, Depth: 0.3}, Material: flat("#0000ff"), Position: scene.Vector3{X: 1.4}}
	clip := scene.AnimationClip{Name: "pose", Duration: 100, Channels: []scene.AnimationChannel{
		hold(0, "translation", 1.4, 0, 0),
		hold(1, "translation", 0, -0.8, 0),
		hold(2, "scale", 1, 4, 1),
	}}
	near := scene.Points{ID: "near", Positions: []scene.Vector3{{X: -1}}, Count: 1, Color: "#ff0000", Size: 30}
	far := scene.Points{ID: "far", Positions: []scene.Vector3{{X: 1}}, Count: 1, Color: "#00ff00", Size: 30}

	runSettingCases(t, []settingCase{
		{name: "clips", without: motionScene(batch, dots, bar), with: motionScene(batch, dots, bar, clip),
			check: every(moved(red, 60, 0), moved(green, 0, 34), covers(blue, 3, 5))},
		{name: "lod-points", without: motionScene(near, far),
			with:  motionScene(scene.LODGroup{ID: "lod", Levels: []scene.LODLevel{{Node: near}, {Node: far, Distance: 30}}}),
			check: every(covers(red, 0.9, 1.1), covers(green, 0, 0.05))},
	})
}

// A change that arrives after the first frame: the scene mounts, takes the
// commands, and the picture follows.
func TestScene3DMotionCommands(t *testing.T) {
	second := scene.Transition{Out: scene.TransitionTiming{Duration: 6 * time.Second, Easing: scene.Linear}}
	cube := func(id, hex string, at scene.Vector3) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.CubeGeometry{Size: 0.8}, Material: flat(hex), Position: at}
	}
	leaving := cube("leaving", "#ff0000", scene.Vector3{X: -1})
	leaving.Transition, leaving.OutState = second, &scene.MeshProps{Position: &scene.Vector3{X: 1.8}}
	parent := cube("parent", "#0000ff", scene.Vector3{X: -1, Y: -0.6})
	parent.Transition = scene.Transition{Update: scene.TransitionTiming{Duration: 50 * time.Millisecond}}
	parent.Children = []scene.Node{cube("child", "#ff0000", scene.Vector3{Y: 1.4})}
	painted := scene.Mesh{ID: "painted", Geometry: scene.CubeGeometry{Size: 1.4}, Material: scene.StandardMaterial{Color: "#0000ff", Roughness: 1}}

	cases := []struct {
		name     string
		scene    scene.Props
		commands string
		after    time.Duration
		check    func(before, after image.Image) error
	}{
		{"exit-halfway", motionScene(leaving), `[{kind: 1, objectId: "leaving", data: {}}]`, 3 * time.Second, moved(red, 60, 0)},
		{"exit-done", motionScene(leaving), `[{kind: 1, objectId: "leaving", data: {}}]`, 7 * time.Second, covers(red, 0, 0.02)},
		{"child-follows", motionScene(parent), `[{kind: 2, objectId: "parent", data: {x: 1}}]`, time.Second,
			every(moved(blue, 86, 0), moved(red, 86, 0))},
		{"material-patch", motionScene(painted), `[{kind: 19, data: {patches: [{target: "material", id: "painted", uniforms: {color: "#ff0000"}}]}}]`,
			time.Second, func(before, after image.Image) error {
				was, _, _ := area(before, blue)
				now, _, _ := area(after, red)
				if was < 500 || now < was*8/10 {
					return fmt.Errorf("%d blue pixels became %d red ones", was, now)
				}
				return nil
			}},
	}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := openSettingStudio(t, backend)
			for _, c := range cases {
				t.Run(c.name, func(t *testing.T) {
					studio.mount(t, c.scene)
					before, err := studio.settled(t, false, func(image.Image) error { return nil })
					if err != nil {
						t.Fatal(err)
					}
					sendCommands(t, studio, c.commands)
					time.Sleep(c.after)
					studio.check(t, c.name, before, c.check)
				})
			}
		})
	}
}

func sendCommands(t *testing.T, s *settingStudio, commands string) {
	t.Helper()
	s.browser.eval(t, `(async () => { await document.getElementById("setting").__gosxScene3DHandle.applyCommands(`+commands+`); })()`, nil)
}

// check takes a picture now and compares it with the one before the change.
func (s *settingStudio) check(t *testing.T, name string, before image.Image, check func(before, after image.Image) error) {
	t.Helper()
	after := s.shoot(t)
	s.keep(t, name+"-without", before)
	s.keep(t, name+"-with", after)
	if err := check(before, after); err != nil {
		t.Error(err)
	}
	if errs := s.browser.PageErrors(); len(errs) > 0 {
		t.Fatalf("page errors: %v", errs)
	}
}

// A static model takes patches in place, and a canonical IR draws its nodes.
func TestScene3DMotionModelsAndIR(t *testing.T) {
	glb := uv1GLB(t, uv1Fixture{kind: "emissive", left: color.RGBA{255, 0, 0, 255}, right: color.RGBA{0, 255, 0, 255}})
	model := motionScene(scene.Model{ID: "quad", Src: "/quad.glb", Scale: scene.Vector3{X: 0.6, Y: 0.6, Z: 0.6}})
	entering := motionScene(scene.Model{ID: "quad", Src: "/quad.glb", Scale: scene.Vector3{X: 0.6, Y: 0.6, Z: 0.6},
		Transition: scene.Transition{In: scene.TransitionTiming{Duration: 8 * time.Second, Easing: scene.Linear}},
		InState:    &scene.ModelProps{Position: &scene.Vector3{X: -2}}})
	ir := scene.LowerScene3D(scene.Scene3DProps{
		Camera:      scene.IRCamera{Kind: "perspective", Z: 6, FOV: 50, Near: 0.1, Far: 80},
		Environment: scene.IREnvironment{AmbientColor: "#ffffff", AmbientIntensity: 1},
		Materials:   []scene.IRMaterial{{Kind: "flat", Color: "#ff0000"}},
		Nodes:       []scene.IRNode{scene.LowerMesh(scene.MeshElementProps{ID: "box", Kind: "box", Width: 1, Height: 1, Depth: 1})},
	})
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := &settingStudio{backend: backend, pictures: map[string]image.Image{}, patience: 20 * time.Second}
			studio.browser = newBrowserPage(t, e2eChromePath(t), renderUpgradeFlags(backend), settingWidth+80, settingHeight+80, "", 5*time.Minute)
			page := renderUpgradePage(t, "setting", settingWidth, settingHeight, studio.props(t, motionScene()))
			studio.browser.navigate(t, renderUpgradeServerWithAssets(t, e2eRepoRoot(t), page, map[string][]byte{"/quad.glb": glb})+"/")
			studio.browser.eval(t, countLoadingScripts, nil)
			studio.waitForFrame(t)

			for name, c := range map[string]struct {
				commands string
				check    func(before, after image.Image) error
			}{
				"model-scale":    {`[{kind: 16, data: {models: [{id: "quad", scaleX: 0.3}]}}]`, every(covers(red, 0.4, 0.6), covers(green, 0.4, 0.6))},
				"model-hidden":   {`[{kind: 16, data: {models: [{id: "quad", visible: false}]}}]`, covers(red, 0, 0.02)},
				"model-uniforms": {`[{kind: 19, data: {patches: [{target: "model", id: "quad", uniforms: {emissive: 0}}]}}]`, covers(red, 0, 0.05)},
			} {
				t.Run(name, func(t *testing.T) {
					studio.mount(t, model)
					before, err := studio.settled(t, false, func(image.Image) error { return nil })
					if err != nil {
						t.Fatal(err)
					}
					sendCommands(t, studio, c.commands)
					time.Sleep(time.Second)
					studio.check(t, name, before, c.check)
				})
			}
			t.Run("model-entry", func(t *testing.T) {
				studio.mount(t, model)
				settled, err := studio.settled(t, false, func(image.Image) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				studio.mount(t, entering)
				// About halfway from InState.
				time.Sleep(3 * time.Second)
				studio.check(t, "model-entry", settled, func(before, after image.Image) error {
					_, x0, _ := area(before, red)
					n, x1, _ := area(after, red)
					if n < 50 || x0-x1 < 15 || x0-x1 > 75 {
						return fmt.Errorf("the entering model is at x %.0f (%d pixels), its place is %.0f", x1, n, x0)
					}
					return nil
				})
			})
			t.Run("canonical-ir", func(t *testing.T) {
				raw, err := json.Marshal(ir)
				if err != nil {
					t.Fatal(err)
				}
				var payload map[string]any
				if err := json.Unmarshal(raw, &payload); err != nil {
					t.Fatal(err)
				}
				props := studio.props(t, scene.Props{})
				delete(props, "scene")
				props["scene"], props["camera"] = payload, payload["camera"]
				studio.mounts++
				remountScene3DCycle(t, studio.browser, "setting", props, studio.mounts)
				studio.waitForFrame(t)
				img := studio.shoot(t)
				studio.keep(t, "canonical-ir-with", img)
				if n, _, _ := area(img, red); n < 200 {
					t.Errorf("the IR's box covers %d red pixels", n)
				}
			})
		})
	}
}
