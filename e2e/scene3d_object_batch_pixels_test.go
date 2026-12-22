//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"image/draw"
	"math"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

// Records the largest instanced triangle draw, so the test can tell whether
// meshes were batched, and keeps the pick signals.
const objectBatchProbe = `
window.__gosx_scene3d_render_truth = true;
// WebGL2 also instances equal meshes itself. Turn that off in both scenes, so
// that only batched records can draw the nine boxes together.
window.__gosx_scene3d_rigid_batches = false;
window.__instances = 0;
window.__signals = {};
window.__gosx_set_input_batch = (json) => { Object.assign(window.__signals, JSON.parse(json)); return ""; };
const note = (n) => { if (n > window.__instances) window.__instances = n; };
if (typeof WebGL2RenderingContext !== "undefined") for (const [name, at] of [["drawArraysInstanced", 3], ["drawElementsInstanced", 4]]) {
  const real = WebGL2RenderingContext.prototype[name];
  WebGL2RenderingContext.prototype[name] = function(...args) {
    // Colour draws only: shadow programs have no receiveShadow uniform, and the
    // renderer instances equal casters there with or without batches.
    const program = this.getParameter(this.CURRENT_PROGRAM);
    if (program && this.getUniformLocation(program, "u_receiveShadow")) note(args[at]);
    return real.apply(this, args);
  };
}
if (typeof GPURenderPassEncoder !== "undefined") for (const name of ["draw", "drawIndexed"]) {
  const real = GPURenderPassEncoder.prototype[name];
  GPURenderPassEncoder.prototype[name] = function(...args) { note(args[1] || 1); return real.apply(this, args); };
}
`

// Nine equal boxes over a ground slab, seen from straight above.
func objectBatchStage(backend string, movedX float64) scene.Props {
	yes, no := true, false
	nodes := []scene.Node{
		scene.Mesh{ID: "ground", Geometry: scene.BoxGeometry{Width: 20, Height: 0.1, Depth: 20}, Position: scene.Vector3{Y: -0.05},
			Material: scene.StandardMaterial{Color: "#d0d0d0", Roughness: 1}, ReceiveShadow: true},
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: 1, Y: -1, Z: 0.4}, CastShadow: true, ShadowSize: 1024, ShadowBias: 0.002},
	}
	for i := 0; i < 9; i++ {
		x := float64(i%3-1) * 2.2
		if i == 4 {
			x = movedX
		}
		mesh := scene.Mesh{ID: fmt.Sprintf("b%d", i), Geometry: scene.BoxGeometry{Width: 0.8, Height: 0.8, Depth: 0.8},
			Position: scene.Vector3{X: x, Y: 0.5, Z: float64(i/3-1) * 2.2},
			Material: scene.StandardMaterial{Color: "#e6855c", Roughness: 0.5}, CastShadow: true, ReceiveShadow: true, Pickable: &yes}
		nodes = append(nodes, mesh)
	}
	props := scene.Props{
		Width: 320, Height: 240, Background: "#101018", AutoRotate: &no, PickSignalNamespace: "pick",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 8, Z: 0.001}, Rotation: scene.Euler{X: -math.Pi / 2}, FOV: 60, Near: 0.1, Far: 30},
		Environment: scene.Environment{ToneMapping: "linear", AmbientColor: "#ffffff", AmbientIntensity: 0.2},
		Graph:       scene.NewGraph(nodes...),
	}
	if backend == "webgl" {
		props.ForceWebGL, props.RequireWebGL = &yes, &yes
	} else {
		props.PreferWebGPU = &yes
	}
	return props
}

func TestScene3DObjectBatchPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			var shots [2][2]*image.RGBA
			for variant, unbatched := range []bool{false, true} {
				before := objectBatchStage(backend, 0)
				init := objectBatchProbe
				if unbatched {
					init += "\nwindow.__gosx_scene3d_object_batches = false;"
				}
				url := renderUpgradeServer(t, root, renderUpgradePage(t, "stage", 320, 240, before))
				browser := renderUpgradeBrowser(t, backend, 320, 240, init)
				browser.navigate(t, url+"/")
				assertCanvasPixelsRendered(t, browser, backend, "objects")
				rgba := func() *image.RGBA {
					img := stableStageShot(t, browser)
					out := image.NewRGBA(image.Rect(0, 0, img.Bounds().Dx(), img.Bounds().Dy()))
					draw.Draw(out, out.Bounds(), img, img.Bounds().Min, draw.Src)
					saveStageShot(t, fmt.Sprintf("object-batch-%s-%t", backend, unbatched), out)
					return out
				}
				shots[variant][0] = rgba()
				applyStageDiff(t, browser, 1, before, objectBatchStage(backend, 1.1), scene.DiffOptions{}, false)
				shots[variant][1] = rgba()
				if differingPixels(shots[variant][0], shots[variant][1], 24) < 200 {
					t.Fatalf("the moved box did not change the picture")
				}

				var instances int
				browser.eval(t, `window.__instances`, &instances)
				if !unbatched && instances < 9 {
					t.Fatalf("the boxes were not batched: largest instanced draw %d", instances)
				}
				if unbatched && instances > 1 {
					t.Fatalf("the control was batched: largest instanced draw %d", instances)
				}

				// The moved box is 1.1 units right of the centre, about 32 pixels.
				if err := chromedp.Run(browser.ctx, chromedp.MouseClickXY(192, 120)); err != nil {
					t.Fatal(err)
				}
				browser.waitFor(t, `window.__signals["pick.selectedID"] === "b4"`, 10*time.Second, "a click on the moved box to select it")
				if errs := browser.PageErrors(); len(errs) > 0 {
					t.Fatalf("page errors: %v", errs)
				}
			}
			for stage, name := range []string{"at rest", "after one box moved"} {
				t.Log(name)
				nativeGPUCompare(t, shots[0][stage], shots[1][stage])
			}
		})
	}
}

// The objects move while they stay batched: spin, a live event and a turned
// camera all change single slots of a batch, which each backend uploads alone.
func TestScene3DObjectBatchLivePixels(t *testing.T) {
	root := e2eRepoRoot(t)
	steps := []struct{ name, script string }{
		{"spinning boxes", `handle.setAnimationClock({timeSeconds: 0.3, paused: true})`},
		{"later in the spin", `handle.setAnimationClock({timeSeconds: 1.1, paused: true})`},
		{"after a live event moved one box", `document.dispatchEvent(new CustomEvent("gosx:hub:event", {detail: {event: "nudge", data: {x: 1.1}}})); handle.setAnimationClock({timeSeconds: 1.101, paused: true})`},
		{"camera over the right side", `handle.setCamera({x: 2.6, y: 6, z: 0.001, rotationX: -Math.PI / 2, fov: 36, near: 0.1, far: 30})`},
		{"camera over the left side", `handle.setCamera({x: -2.6, y: 6, z: 0.001, rotationX: -Math.PI / 2, fov: 36, near: 0.1, far: 30})`},
	}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			stage := objectBatchStage(backend, 0)
			for i, node := range stage.Graph.Nodes {
				mesh, ok := node.(scene.Mesh)
				if !ok || mesh.ID == "ground" {
					continue
				}
				mesh.Spin = scene.Euler{Y: 1}
				if mesh.ID == "b4" {
					mesh.Live = []string{"nudge"}
				}
				stage.Graph.Nodes[i] = mesh
			}
			shots := make([][2]*image.RGBA, len(steps))
			for variant, unbatched := range []bool{false, true} {
				init := objectBatchProbe
				if unbatched {
					init += "\nwindow.__gosx_scene3d_object_batches = false;"
				}
				url := renderUpgradeServer(t, root, renderUpgradePage(t, "stage", 320, 240, stage))
				browser := renderUpgradeBrowser(t, backend, 320, 240, init)
				browser.navigate(t, url+"/")
				assertCanvasPixelsRendered(t, browser, backend, "objects")
				for i, step := range steps {
					var ran bool
					browser.eval(t, `(() => { const handle = document.getElementById("stage").__gosxScene3DHandle; `+step.script+`; return true; })()`, &ran)
					img := stableStageShot(t, browser)
					shots[i][variant] = image.NewRGBA(image.Rect(0, 0, img.Bounds().Dx(), img.Bounds().Dy()))
					draw.Draw(shots[i][variant], shots[i][variant].Bounds(), img, img.Bounds().Min, draw.Src)
					saveStageShot(t, fmt.Sprintf("object-batch-live-%s-%d-%t", backend, i, unbatched), shots[i][variant])
					if i > 0 && differingPixels(shots[i-1][variant], shots[i][variant], 24) < 100 {
						t.Fatalf("%s did not change the picture (unbatched=%t)", step.name, unbatched)
					}
				}
				if errs := browser.PageErrors(); len(errs) > 0 {
					t.Fatalf("page errors: %v", errs)
				}
			}
			for i, step := range steps {
				t.Log(step.name)
				nativeGPUCompare(t, shots[i][0], shots[i][1])
			}
		})
	}
}
