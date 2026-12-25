//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"m31labs.dev/gosx/scene"
)

// movingMeshes holds each moving mesh twice: green, and in a slightly larger red
// copy around it. The group of the red one also has a scale of nearly 1, so its
// meshes have always kept their own angles and the frame of the group. Green
// shows only where the two part.
func movingMeshes(t *testing.T) scene.Props {
	t.Helper()
	yes := true
	bar := func(id, hex string, size float64, at scene.Vector3, turned, spin scene.Euler, drift scene.Vector3) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.BoxGeometry{Width: 1.3 * size, Height: .3 * size, Depth: .3 * size}, Material: flat(hex),
			Position: at, Rotation: turned, Spin: spin, Drift: drift, DriftSpeed: .9, DriftPhase: 1, Pickable: &yes}
	}
	var nodes []scene.Node
	pair := func(id string, place scene.Vector3, tilt scene.Euler, at scene.Vector3, turned, spin scene.Euler, drift scene.Vector3) {
		nodes = append(nodes,
			scene.Group{Position: place, Rotation: tilt, Children: []scene.Node{bar(id, "#00ff00", 1, at, turned, spin, drift)}},
			scene.Group{Position: place, Rotation: tilt, Scale: scene.Vec3(1.0001, 1.0001, 1.0001),
				Children: []scene.Node{bar(id+"-ref", "#ff0000", 1.25, at, turned, spin, drift)}})
	}
	pair("past", scene.Vector3{X: -1.7, Y: 1.1}, scene.Euler{}, scene.Vector3{}, scene.Rotate(0, 2, .6), scene.Euler{Z: 1.3}, scene.Vector3{})
	pair("spins", scene.Vector3{X: 1.7, Y: -.9}, scene.Rotate(.5, .4, 1.2), scene.Vector3{}, scene.Euler{}, scene.Euler{Y: 1.1}, scene.Vector3{})
	pair("floats", scene.Vector3{X: -1.7, Y: -.9}, scene.Rotate(0, 0, 1.2), scene.Vector3{}, scene.Euler{}, scene.Euler{}, scene.Vector3{X: .7})
	// The window shows only the upper half of the canvas, and this one is clicked.
	pair("told", scene.Vector3{X: 1, Y: 1}, scene.Rotate(0, 0, 1.5707963267948966), scene.Vector3{}, scene.Euler{}, scene.Euler{X: .8}, scene.Vector3{})
	props := motionScene(nodes...)
	props.PickSignalNamespace = "pick"
	return props
}

// TestScene3DMovingMeshFrame draws meshes that spin and float past 90 degrees
// and in turned groups, then sends one of them live positions and clicks it.
func TestScene3DMovingMeshFrame(t *testing.T) {
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := openSettingStudio(t, backend)
			studio.browser.eval(t, `(() => {
				window.pickedMeshes = {};
				window.__gosx_set_input_batch = (json) => { Object.assign(window.pickedMeshes, JSON.parse(json)); return ""; };
			})()`, nil)
			studio.mount(t, movingMeshes(t))
			covered := func(name string) image.Image {
				t.Helper()
				var first, last image.Image
				for shot := range 6 {
					last = studio.shoot(t)
					if first == nil {
						first = last
					}
					studio.keep(t, fmt.Sprint("moving-", name, "-", shot), last)
					reds, _, _ := area(last, red)
					greens, x, y := area(last, green)
					if reds < 1500 || greens > 0 {
						t.Fatalf("%s: %d red pixels, and %d green ones around (%.0f, %.0f)", name, reds, greens, x, y)
					}
					time.Sleep(400 * time.Millisecond)
				}
				if differingPixels(first, last, 60) < 200 {
					t.Fatalf("%s: nothing moves", name)
				}
				return last
			}
			covered("start")

			// A bare patch means the axes of the group, which stands on its side.
			studio.live(t, `await handle.applyCommands(["told", "told-ref"].map((objectId) => ({kind: 2, objectId, data: {x: .5}})))`)
			covered("patch")
			// Without the red copies, the green meshes must be there and take a click.
			studio.live(t, `await handle.applyCommands(["past", "spins", "floats", "told"].map((id) => ({kind: 2, objectId: id + "-ref", data: {visible: false}})))`)
			greens := func(want scene.Vector3) (float64, float64) {
				t.Helper()
				const pixelsPerUnit = settingHeight / 2 / (6 * 0.4663)
				px, py := settingWidth/2+want.X*pixelsPerUnit, settingHeight/2-want.Y*pixelsPerUnit
				// A slow machine can still show the picture from before the command.
				_, err := studio.settled(t, true, func(picture image.Image) error {
					count, x, y := area(picture.(interface {
						SubImage(image.Rectangle) image.Image
					}).SubImage(image.Rect(int(px)-30, int(py)-30, int(px)+30, int(py)+30)), green)
					if count < 200 || x < px-5 || x > px+5 || y < py-5 || y > py+5 {
						return fmt.Errorf("%d green pixels around (%.0f, %.0f), want them around (%.0f, %.0f)", count, x, y, px, py)
					}
					return nil
				})
				if err != nil {
					t.Fatal(err)
				}
				return px, py
			}
			x, y := greens(scene.Vector3{X: 1, Y: 1.5})

			var corner struct{ X, Y float64 }
			studio.browser.eval(t, `(() => { const r = document.querySelector("#setting canvas").getBoundingClientRect(); return {X: r.x, Y: r.y}; })()`, &corner)
			if err := chromedp.Run(studio.browser.ctx, chromedp.MouseClickXY(corner.X+x, corner.Y+y)); err != nil {
				t.Fatal(err)
			}
			studio.browser.waitFor(t, `window.pickedMeshes["pick.selectedID"] === "told"`, 10*time.Second, "a click on the moved mesh to select it")

			// TransformPatch is a whole placement. It drops the frame of the group.
			payload, err := scene.MarshalCommands([]scene.Command{scene.SetTransformCommand("told", scene.TransformPatch{X: .5, ScaleX: 1, ScaleY: 1, ScaleZ: 1})})
			if err != nil {
				t.Fatal(err)
			}
			studio.live(t, `await handle.applyCommands(`+string(payload)+`)`)
			greens(scene.Vector3{X: .5})
			if errs := studio.browser.PageErrors(); len(errs) > 0 {
				t.Fatalf("page errors: %v", errs)
			}
		})
	}
}
