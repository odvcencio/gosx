//go:build e2e

package e2e

import (
	"bytes"
	"fmt"
	"image"
	imagedraw "image/draw"
	"image/png"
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
					imagedraw.Draw(out, out.Bounds(), img, img.Bounds().Min, imagedraw.Src)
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
					imagedraw.Draw(shots[i][variant], shots[i][variant].Bounds(), img, img.Bounds().Min, imagedraw.Src)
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

// Boxes and sheets floating just over a floor, drawn one of three ways: as
// ordinary meshes, as one instanced mesh, or as a GPU-driven instanced mesh.
// The gap is about the size of the shadow bias, so the picture shows which face
// of a caster the shadow map holds. mirror draws each instance mirrored, which
// leaves a box looking the same and turns its winding over.
func shadowFaceStage(backend, draw string, mirror, casting bool) scene.Props {
	yes, no := true, false
	nodes := []scene.Node{
		scene.Mesh{ID: "ground", Geometry: scene.BoxGeometry{Width: 20, Height: 0.1, Depth: 20}, Position: scene.Vector3{Y: -0.05},
			Material: scene.StandardMaterial{Color: "#d0d0d0", Roughness: 1}, ReceiveShadow: true},
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: -0.5, Y: -0.8, Z: -0.35}, CastShadow: casting, ShadowSize: 1024, ShadowBias: 0.004},
	}
	box := scene.BoxGeometry{Width: 0.6, Height: 0.6, Depth: 0.6}
	// Height 1 is the depth an instanced plane has, so both kinds draw one size.
	sheet := scene.PlaneGeometry{Width: 0.6, Height: 1}
	material := scene.StandardMaterial{Color: "#e6855c", Roughness: 0.5}
	var boxes, sheets []scene.Vector3
	for i := 0; i < 20; i++ {
		p := scene.Vector3{X: float64(i%5-2) * 1.3, Y: 0.33, Z: float64(i/5)*1.3 - 2}
		if i >= 15 {
			p.Y = 0.25
			sheets = append(sheets, p)
		} else {
			boxes = append(boxes, p)
		}
	}
	for _, group := range []struct {
		id       string
		geometry scene.Geometry
		at       []scene.Vector3
	}{{"box", box, boxes}, {"sheet", sheet, sheets}} {
		if draw == "ordinary" {
			for i, p := range group.at {
				nodes = append(nodes, scene.Mesh{ID: fmt.Sprintf("%s%d", group.id, i), Geometry: group.geometry, Position: p, Material: material, CastShadow: true, ReceiveShadow: true})
			}
			continue
		}
		var scales []scene.Vector3
		for range group.at {
			x := 1.0
			if mirror {
				x = -1
			}
			scales = append(scales, scene.Vector3{X: x, Y: 1, Z: 1})
		}
		nodes = append(nodes, scene.InstancedMesh{ID: group.id, Count: len(group.at), Geometry: group.geometry, Material: material, Positions: group.at, Scales: scales, CastShadow: true, ReceiveShadow: true})
	}
	props := scene.Props{
		Width: 320, Height: 240, Background: "#101018", AutoRotate: &no,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 6, Z: 4}, Rotation: scene.Euler{X: -0.98}, FOV: 45, Near: 0.1, Far: 30},
		Environment: scene.Environment{ToneMapping: "linear", AmbientColor: "#ffffff", AmbientIntensity: 0.3},
		Graph:       scene.NewGraph(nodes...),
	}
	if draw == "gpu-driven" {
		props.GPUDriven = &scene.GPUDriven{}
	}
	if backend == "webgl" {
		props.ForceWebGL, props.RequireWebGL = &yes, &yes
	} else {
		props.PreferWebGPU = &yes
	}
	return props
}

// floorDifference counts the pixels that are bare floor in both pictures, lit or
// shadowed, and differ. The casters are orange and the floor grey, so this
// reads the shadows alone: not the edges of a caster, which the two backends
// smooth differently, nor how a mirrored instance is lit.
func floorDifference(a, b *image.RGBA) int {
	grey := func(p []uint8) bool { return max(p[0], p[1], p[2])-min(p[0], p[1], p[2]) < 8 }
	count := 0
	for i := 0; i < len(a.Pix); i += 4 {
		if p, q := a.Pix[i:i+3], b.Pix[i:i+3]; grey(p) && grey(q) && math.Abs(float64(p[0])-float64(q[0])) > 24 {
			count++
		}
	}
	return count
}

// However a caster is drawn, and on both backends, its shadow map holds the face
// turned away from the light, as for a single mesh. So the pictures match.
func TestScene3DInstancedShadowFacePixels(t *testing.T) {
	root := e2eRepoRoot(t)
	shot := func(t *testing.T, name, backend, draw string, mirror, casting, batched bool) *image.RGBA {
		init := objectBatchProbe + gpuDrivenPageHooks
		if !batched {
			init += "\nwindow.__gosx_scene3d_object_batches = false;"
		}
		url := renderUpgradeServer(t, root, renderUpgradePage(t, "stage", 320, 240, shadowFaceStage(backend, draw, mirror, casting)))
		browser := renderUpgradeBrowser(t, backend, 320, 240, init)
		browser.navigate(t, url+"/")
		assertCanvasPixelsRendered(t, browser, backend, "casters")
		time.Sleep(time.Second)
		img := stableStageShot(t, browser)
		out := image.NewRGBA(image.Rect(0, 0, img.Bounds().Dx(), img.Bounds().Dy()))
		imagedraw.Draw(out, out.Bounds(), img, img.Bounds().Min, imagedraw.Src)
		saveStageShot(t, "shadow-face-"+name, out)
		var dump bytes.Buffer
		_ = png.Encode(&dump, out)
		picEmit("shadow-face-"+name, dump.Bytes())
		var instances, indirect int
		browser.eval(t, `window.__instances`, &instances)
		browser.eval(t, `window.__indirect`, &indirect)
		if batched && instances < 9 {
			t.Fatalf("%s: the boxes were not batched: largest instanced draw %d", name, instances)
		}
		if draw == "gpu-driven" && indirect == 0 {
			t.Fatalf("%s: nothing was drawn indirectly", name)
		}
		if errs := browser.PageErrors(); len(errs) > 0 {
			t.Fatalf("page errors: %v", errs)
		}
		return out
	}
	single := shot(t, "webgpu-ordinary", "webgpu", "ordinary", false, true, false)
	area := single.Bounds().Dx() * single.Bounds().Dy()
	if diff := floorDifference(single, shot(t, "webgpu-unshadowed", "webgpu", "ordinary", false, false, false)); diff < area/100 {
		t.Fatalf("shadows change only %d of %d pixels, so the stage shows none", diff, area)
	}
	for _, c := range []struct {
		name, backend, draw string
		mirror, batched     bool
	}{
		{"webgpu-batched", "webgpu", "ordinary", false, true},
		{"webgpu-instanced", "webgpu", "instanced", false, false},
		{"webgpu-mirrored", "webgpu", "instanced", true, false},
		{"webgpu-gpu-driven", "webgpu", "gpu-driven", false, false},
		{"webgl-ordinary", "webgl", "ordinary", false, false},
		{"webgl-instanced", "webgl", "instanced", false, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			// The room is for the filtered rim of a shadow. A shadow taken from
			// the other face of a box changes several times this.
			if diff := floorDifference(single, shot(t, c.name, c.backend, c.draw, c.mirror, true, c.batched)); diff > area/1000 {
				t.Errorf("%d floor pixels differ from WebGPU drawing the same casters one at a time", diff)
			} else {
				t.Logf("%d floor pixels differ", diff)
			}
		})
	}
}
