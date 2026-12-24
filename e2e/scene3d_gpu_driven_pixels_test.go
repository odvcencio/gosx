//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"math"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/chromedp/cdproto/input"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

// A ground slab, a wall that hides nine boxes, and a row of boxes on each side
// of it, all ordinary meshes. The last box spins behind the camera so the scene
// keeps drawing frames.
func gpuDrivenPixelProps(mode *scene.GPUDriven, shadows bool) scene.Props {
	yes, no := true, false
	nodes := []scene.Node{
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2.5, Direction: scene.Vector3{X: -0.5, Y: -0.8, Z: -0.3}, CastShadow: shadows},
	}
	add := func(id string, at scene.Vector3, size scene.Vector3, color string) {
		nodes = append(nodes, scene.Mesh{
			ID: id, Position: at, CastShadow: true, ReceiveShadow: true,
			Geometry: scene.BoxGeometry{Width: size.X, Height: size.Y, Depth: size.Z},
			Material: scene.StandardMaterial{Color: color, Roughness: 0.8},
		})
	}
	cube := scene.Vector3{X: 0.5, Y: 0.5, Z: 0.5}
	add("ground", scene.Vector3{Y: -0.9}, scene.Vector3{X: 9, Y: 0.2, Z: 8}, "#cccccc")
	add("wall", scene.Vector3{Y: 0.3, Z: 1.2}, scene.Vector3{X: 2.6, Y: 2.2, Z: 0.2}, "#8899aa")
	for i, x := range []float64{-0.7, 0, 0.7} {
		for j, z := range []float64{-0.4, -1.3, -2.2} {
			add("hidden-"+string(rune('a'+i*3+j)), scene.Vector3{X: x, Y: -0.4, Z: z}, cube, "#ff8800")
		}
	}
	for i, z := range []float64{1.0, 0, -1.0} {
		add("left-"+string(rune('a'+i)), scene.Vector3{X: -2.4, Y: -0.4, Z: z}, cube, "#ff8800")
		add("right-"+string(rune('a'+i)), scene.Vector3{X: 2.4, Y: -0.4, Z: z}, cube, "#2299ff")
	}
	// An authored instanced mesh, for the batch settings to name.
	nodes = append(nodes, scene.InstancedMesh{
		ID: "crates", Count: 3, CastShadow: true,
		Geometry:  scene.BoxGeometry{Width: 0.4, Height: 0.4, Depth: 0.4},
		Material:  scene.StandardMaterial{Color: "#44dd66", Roughness: 0.8},
		Positions: []scene.Vector3{{X: -1.2, Y: 1.8}, {Y: 1.8}, {X: 1.2, Y: 1.8}},
	})
	nodes = append(nodes, scene.Mesh{
		ID: "spinner", Position: scene.Vector3{Z: 40}, Spin: scene.Euler{Y: 1},
		Geometry: scene.SphereGeometry{Radius: 0.2, Segments: 8}, Material: scene.StandardMaterial{Color: "#ffffff"},
	})
	return scene.Props{
		Width: 320, Height: 240, Background: "#101020", AutoRotate: &no, PreferWebGPU: &yes,
		PickSignalNamespace: "pick",
		Camera:              scene.PerspectiveCamera{Position: scene.Vector3{Y: 1, Z: 6}, FOV: 55, Near: 0.1, Far: 60},
		Environment:         scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.35},
		GPUDriven:           mode,
		Graph:               scene.NewGraph(nodes...),
	}
}

const gpuDrivenPageHooks = recordPassLabels + `
	window.__indirect = 0; window.__wgpuErrors = []; window.__picks = [];
	window.__gosx_scene3d_gpu_driven_readback = true; // count what the GPU drew
	if (typeof GPURenderPassEncoder !== "undefined") {
		const draw = GPURenderPassEncoder.prototype.drawIndirect;
		GPURenderPassEncoder.prototype.drawIndirect = function() { window.__indirect++; return draw.apply(this, arguments); };
	}
	if (typeof GPUAdapter !== "undefined") {
		const request = GPUAdapter.prototype.requestDevice;
		GPUAdapter.prototype.requestDevice = async function(desc) {
			const device = await request.call(this, desc);
			device.addEventListener("uncapturederror", (e) => window.__wgpuErrors.push(String(e.error.message)));
			return device;
		};
	}
	document.addEventListener("gosx:scene3d:input", (e) => {
		if (e.detail && e.detail.kind === "pick" && e.detail.input) window.__picks.push(e.detail.input);
	}, true);
`

type gpuDrivenShot struct {
	img      image.Image
	indirect int
	attrs    map[string]string
	picked   []string
	passes   []string
}

// Pixels of the box nearest the camera in the right-hand row, and of the box
// behind it.
var gpuDrivenClicks = [][2]float64{{261, 182}, {251, 165}}

func countAttr(t *testing.T, attrs map[string]string, name string) int {
	t.Helper()
	n, err := strconv.Atoi(attrs[name])
	if err != nil {
		t.Fatalf("attribute %s = %q: %v", name, attrs[name], attrs)
	}
	return n
}

func renderGPUDrivenShot(t *testing.T, root string, mode *scene.GPUDriven, shadows bool) gpuDrivenShot {
	t.Helper()
	page := renderUpgradePage(t, "scene3d-root", 320, 240, gpuDrivenPixelProps(mode, shadows))
	browser := renderUpgradeBrowser(t, "webgpu", 320, 240, gpuDrivenPageHooks)
	// A headless window can leave less than the canvas's height in view, and a
	// click below the viewport reaches nothing.
	if err := chromedp.Run(browser.ctx, chromedp.EmulateViewport(400, 320), chromedp.Navigate(renderUpgradeServer(t, root, page))); err != nil {
		t.Fatal(err)
	}
	assertCanvasPixelsRendered(t, browser, "webgpu", "gpu-driven pixel scene")
	time.Sleep(3 * time.Second)

	var shot gpuDrivenShot
	var raw []byte
	// The culling count trails the frame it counts and reads 0 until the first
	// answer. The first frame hides nothing, and a still scene draws no more
	// frames by itself; a screenshot makes it draw. The caller checks what the
	// wall hides in the end.
	for hidden, end := mode == nil, time.Now().Add(20*time.Second); ; time.Sleep(200 * time.Millisecond) {
		if err := chromedp.Run(browser.ctx, chromedp.Screenshot("canvas", &raw, chromedp.ByQuery)); err != nil {
			t.Fatal(err)
		}
		if hidden || time.Now().After(end) {
			break
		}
		browser.eval(t, `(() => {
			const root = document.getElementById("scene3d-root"), count = (name) => Number(root.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-" + name));
			const drawn = count("camera-visible") + count("late-visible");
			return drawn > 0 && drawn < count("instances");
		})()`, &hidden)
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	shot.img = img
	browser.eval(t, `window.__indirect`, &shot.indirect)
	browser.eval(t, `[...window.__passLabels]`, &shot.passes)
	browser.eval(t, `(() => {
		const out = {};
		for (const a of document.getElementById("scene3d-root").attributes) {
			if (a.name.startsWith("data-gosx-scene3d-webgpu-gpu-driven-")) out[a.name.slice(36)] = a.value;
		}
		return out;
	})()`, &shot.attrs)

	for _, at := range gpuDrivenClicks {
		var last string
		if err := chromedp.Run(browser.ctx, chromedp.Evaluate(`window.__picks = []`, nil)); err != nil {
			t.Fatal(err)
		}
		// A click can land before picking listens, and a loaded machine
		// publishes late, so click again only after a long wait.
		for try := 0; try < 3 && (last == "" || last == "null"); try++ {
			if err := chromedp.Run(browser.ctx,
				input.DispatchMouseEvent(input.MouseMoved, at[0], at[1]),
				input.DispatchMouseEvent(input.MousePressed, at[0], at[1]).WithButton(input.Left).WithClickCount(1),
				input.DispatchMouseEvent(input.MouseReleased, at[0], at[1]).WithButton(input.Left).WithClickCount(1),
			); err != nil {
				t.Fatal(err)
			}
			for wait := 0; wait < 20 && (last == "" || last == "null"); wait++ {
				time.Sleep(250 * time.Millisecond)
				browser.eval(t, `JSON.stringify(window.__picks.filter((p) => p.type === "select").at(-1) || null)`, &last)
			}
		}
		var detail map[string]any
		if err := json.Unmarshal([]byte(last), &detail); err != nil {
			t.Fatal(err)
		}
		t.Logf("pick at %v: %s", at, last)
		id, _ := detail["selectedID"].(string)
		shot.picked = append(shot.picked, id)
	}

	var errors []string
	browser.eval(t, `window.__wgpuErrors`, &errors)
	if len(errors) > 0 || len(browser.PageErrors()) > 0 {
		t.Fatalf("WebGPU errors %v, page errors %v", errors, browser.PageErrors())
	}
	return shot
}

func TestScene3DGPUDrivenPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	// The crates are culled and depth sorted by the controller, the rest by the
	// instancing culler.
	mode := &scene.GPUDriven{Occlusion: true, Batches: []scene.GPUDrivenBatch{scene.NewGPUDrivenBatch("crates",
		scene.WithDepthRadixSort(true), scene.WithLODThresholds([]scene.GPUDrivenLODLevel{{MeshID: "crates", IndexCount: 36}}))}}
	off := renderGPUDrivenShot(t, root, nil, true)
	on := renderGPUDrivenShot(t, root, mode, true)
	noShadow := renderGPUDrivenShot(t, root, mode, false)
	t.Logf("gpu-driven attributes: %v, indirect draws: %d", on.attrs, on.indirect)

	if off.indirect != 0 || on.indirect == 0 {
		t.Fatalf("indirect draws: off %d, on %d; want none, then some", off.indirect, on.indirect)
	}
	for _, label := range []string{"gpu-driven-cull-lod", "gpu-driven-radix-scatter-7"} {
		if slices.Contains(off.passes, label) || !slices.Contains(on.passes, label) {
			t.Fatalf("pass %s: off ran %v, on ran %v", label, off.passes, on.passes)
		}
	}
	if on.attrs["active"] != "true" {
		t.Fatalf("gpu-driven did not take the meshes: %v", on.attrs)
	}
	total := countAttr(t, on.attrs, "instances")
	drawn := countAttr(t, on.attrs, "camera-visible") + countAttr(t, on.attrs, "late-visible")
	if drawn <= 0 || drawn >= total {
		t.Fatalf("camera drew %d of %d instances, want the wall to hide some: %v", drawn, total, on.attrs)
	}
	if countAttr(t, on.attrs, "shadow-casters") <= 0 {
		t.Fatalf("no shadow casters drawn indirectly: %v", on.attrs)
	}
	area := on.img.Bounds().Dx() * on.img.Bounds().Dy()
	if diff := differingPixels(off.img, on.img, 6); diff > area/200 {
		t.Fatalf("gpu-driven changed %d of %d pixels", diff, area)
	}
	if diff := differingPixels(on.img, noShadow.img, 12); diff < area/200 {
		t.Fatalf("turning shadows off changed only %d pixels, so gpu-driven meshes cast no visible shadow", diff)
	}
	if off.picked[0] == "" || off.picked[0] != on.picked[0] || off.picked[1] != on.picked[1] {
		t.Fatalf("picks: off %q, on %q", off.picked, on.picked)
	}
}

// The level of detail, depth sort and light tile kernels, bound as the renderer
// binds them, on the browser's own device. The host is a stand-in: it hands the
// controller five instances of one batch and takes back its buffers.
const gpuDrivenControllerScript = `(async () => {
	await new Promise((resolve, reject) => {
		const script = document.createElement("script");
		script.src = "/gosx/bootstrap-feature-scene3d-gpu-driven.js";
		script.onload = resolve; script.onerror = () => reject(new Error("chunk did not load"));
		document.head.appendChild(script);
	});
	const adapter = await navigator.gpu.requestAdapter();
	const subgroups = adapter.features.has("subgroups");
	const out = { subgroupsAvailable: subgroups, runs: [] };
	for (const useSubgroups of subgroups ? [false, true] : [false]) {
		const device = await (await navigator.gpu.requestAdapter()).requestDevice({ requiredFeatures: useSubgroups ? ["subgroups"] : [] });
		device.pushErrorScope("validation");
		const transforms = new Float32Array(5 * 16);
		[[0, 0, 0.8, 0.2], [0, 0, 0.2, 0.05], [0, 0, 0.5, 0.2], [10, 0, 0.1, 0.2], [0, 0, 0.3, 0.05]].forEach(([x, y, z, s], i) => {
			transforms.set([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, y, z, 1], i * 16);
		});
		const result = {};
		const host = {
			view: () => ({ viewProjection: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]),
				planes: new Float32Array([1,0,0,2, -1,0,0,2, 0,1,0,2, 0,-1,0,2, 0,0,1,2, 0,0,-1,2]), width: 200, height: 200 }),
			batch: (id) => id === "crates" ? { mesh: { id, transforms }, count: 5, first: 7, content: 1, radius: 1, geometry: { vertexCount: 36 } } : null,
			geometry: () => ({ vertexCount: 12 }),
			setLOD: (id, lod) => { result.lod = lod; },
			setTransformRing: () => {},
		};
		const owner = {};
		const encoder = device.createCommandEncoder();
		const frame = window.__gosx_scene3d_gpu_driven_api.renderGPUDrivenFrame({
			owner, device, encoder, bundle: { instancedMeshes: [{ id: "far" }], _gosxGPUDrivenHost: host },
			lights: [{ kind: "point", x: 0, y: 0, z: 0, range: 0.1 }],
			environment: { gpuDriven: { enabled: true, batches: [{ name: "crates", sortByDepth: true, subgroupCulling: useSubgroups, lods: [
				{ meshId: "crates", minScreenRadius: 10, indexCount: 36 },
				{ meshId: "far", indexCount: 12, firstIndex: 3 },
			] }] } },
		});
		result.frame = frame;
		const state = owner._gosxGPUDrivenState;
		const batch = state.batches.get("crates").controller.buffers;
		const read = (buffer, bytes) => {
			const staging = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
			encoder.copyBufferToBuffer(buffer, 0, staging, 0, bytes);
			return async () => { await staging.mapAsync(GPUMapMode.READ); return Array.from(new Uint32Array(staging.getMappedRange())); };
		};
		const args = read(batch.indirectArgs, 80), visible = read(batch.visibleIndices, 40), order = read(batch.radixValues, 20);
		const masks = read(state.clusters.controller.buffers.clusterMasks, 144 * 32);
		device.queue.submit([encoder.finish()]);
		const error = await device.popErrorScope();
		result.error = error ? error.message : "";
		if (!error) {
			result.args = await args();
			const list = await visible();
			// Lanes race for slots within a level, so compare each level as a set.
			result.near = list.slice(0, result.args[1]).sort((a, b) => a - b);
			result.far = list.slice(5, 5 + result.args[6]).sort((a, b) => a - b);
			result.order = await order();
			const tiles = await masks();
			result.lit = tiles[(4 * 16 + 7) * 8];
			result.unlit = tiles[0];
		}
		delete result.lod;
		out.runs.push(result);
		window.__gosx_scene3d_gpu_driven_api.disposeGPUDriven(owner);
		device.destroy();
	}
	return JSON.stringify(out);
})()`

func TestScene3DGPUDrivenControllerOnDevice(t *testing.T) {
	root := e2eRepoRoot(t)
	browser := renderUpgradeBrowser(t, "webgpu", 320, 240, "")
	url := renderUpgradeServer(t, root, []byte(`<!doctype html><html><head></head><body></body></html>`))
	if err := chromedp.Run(browser.ctx, chromedp.Navigate(url)); err != nil {
		t.Fatal(err)
	}
	var raw string
	browser.eval(t, gpuDrivenControllerScript, &raw)
	t.Log(raw)
	var out struct {
		SubgroupsAvailable bool
		Runs               []struct {
			Error                  string
			Args, Near, Far, Order []int
			Lit, Unlit             int
		}
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		t.Fatal(err)
	}
	for i, run := range out.Runs {
		if run.Error != "" {
			t.Fatalf("run %d: WebGPU validation: %s", i, run.Error)
		}
		// Each level's arguments: vertex count, instances, first vertex, first instance.
		if want := []int{36, 2, 0, 0, 0, 9, 2, 3, 0, 0}; !slices.Equal(run.Args[:10], want) {
			t.Fatalf("run %d: draw arguments %v, want %v", i, run.Args[:10], want)
		}
		// Appended indices are offset by the batch's first record, 7.
		if !slices.Equal(run.Near, []int{7, 9}) || !slices.Equal(run.Far, []int{8, 11}) {
			t.Fatalf("run %d: near %v far %v, want [7 9] and [8 11]", i, run.Near, run.Far)
		}
		if want := []int{3, 1, 4, 2, 0}; !slices.Equal(run.Order, want) {
			t.Fatalf("run %d: depth order %v, want %v", i, run.Order, want)
		}
		if run.Lit != 1 || run.Unlit != 0 {
			t.Fatalf("run %d: light tile masks %d and %d, want 1 in the middle and 0 in the corner", i, run.Lit, run.Unlit)
		}
	}
}

// cubeGeometry is a cube of the given size whose centre sits at (x, 0, 0) in the
// mesh's own space, not at its origin.
func cubeGeometry(x, size float64) scene.BufferGeometry {
	var g scene.BufferGeometry
	half := size / 2
	for axis := 0; axis < 3; axis++ {
		for _, side := range []float64{-1, 1} {
			var n, u, v [3]float64
			n[axis], u[(axis+1)%3], v[(axis+2)%3] = side, side, 1
			for _, c := range [][2]float64{{-1, -1}, {1, -1}, {1, 1}, {-1, -1}, {1, 1}, {-1, 1}} {
				var p [3]float64
				for i := range p {
					p[i] = (n[i] + c[0]*u[i] + c[1]*v[i]) * half
				}
				g.Positions = append(g.Positions, p[0]+x, p[1], p[2])
				g.Normals = append(g.Normals, n[0], n[1], n[2])
			}
		}
	}
	return g
}

// MinScreenRadius is a radius on screen, so a level must change where the
// mesh's bounding sphere, seen at its distance, crosses it. Each of four meshes
// is drawn twice: with a threshold just under its radius on screen, which keeps
// the detailed mesh, and just over it, which draws the far level, a small cube.
func TestScene3DGPUDrivenLODRadiusPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	const width, height, distance, fov, offset = 480, 240, 6.0, 50.0, 3.0
	perUnit := height / 2 / math.Tan(fov*math.Pi/360) / distance
	cube := 0.9 * math.Sqrt(3) / 2 // the corner of a 0.9 cube
	shapes := []struct {
		name          string
		detail, far   scene.Geometry
		scale, radius float64
		// The mesh's centre in its own space.
		centre float64
	}{
		// The off-centre mesh goes first, at the left edge, so its origin is
		// out of view: a cull sphere around the origin must still keep it.
		{"off-centre", cubeGeometry(offset, 0.9), cubeGeometry(offset, 0.2), 1, cube, offset},
		{"sphere", scene.SphereGeometry{Radius: 0.8, Segments: 32}, scene.BoxGeometry{Width: 0.2, Height: 0.2, Depth: 0.2}, 1, 0.8, 0},
		{"box", scene.BoxGeometry{Width: 0.9, Height: 0.9, Depth: 0.9}, scene.BoxGeometry{Width: 0.2, Height: 0.2, Depth: 0.2}, 1, cube, 0},
		{"scaled", scene.SphereGeometry{Radius: 0.4, Segments: 32}, scene.BoxGeometry{Width: 0.1, Height: 0.1, Depth: 0.1}, 2, 0.8, 0},
	}
	nodes := []scene.Node{scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: -0.3, Y: -0.5, Z: -1}}}
	// Something behind the camera turns, so the scene keeps drawing frames.
	nodes = append(nodes, scene.Mesh{ID: "spinner", Position: scene.Vector3{Z: 40}, Spin: scene.Euler{Y: 1},
		Geometry: scene.SphereGeometry{Radius: 0.2, Segments: 8}, Material: scene.StandardMaterial{Color: "#ffffff"}})
	mode := &scene.GPUDriven{}
	type probe struct {
		name   string
		x, y   int
		detail bool
	}
	var probes []probe
	for column, shape := range shapes {
		for row, detail := range []bool{true, false} {
			at := scene.Vector3{X: -4.2 + 2.8*float64(column), Y: 1.4 - 2.8*float64(row)}
			id := fmt.Sprintf("%s-%d", shape.name, row)
			threshold := shape.radius * perUnit * 0.97
			if !detail {
				threshold = shape.radius * perUnit * 1.03
			}
			add := func(id string, geometry scene.Geometry, position scene.Vector3) {
				nodes = append(nodes, scene.InstancedMesh{ID: id, Count: 1, Geometry: geometry, Positions: []scene.Vector3{position},
					Scales:   []scene.Vector3{{X: shape.scale, Y: shape.scale, Z: shape.scale}},
					Material: scene.StandardMaterial{Color: "#e6855c", Roughness: 0.8}})
			}
			add(id, shape.detail, scene.Vector3{X: at.X - shape.centre*shape.scale, Y: at.Y})
			add(id+"-far", shape.far, scene.Vector3{Z: 40}) // behind the camera
			mode.Batches = append(mode.Batches, scene.NewGPUDrivenBatch(id, scene.WithLODThresholds([]scene.GPUDrivenLODLevel{
				{MeshID: id, MinScreenRadius: float32(threshold)}, {MeshID: id + "-far"}})))
			// 0.3 units right of the centre: inside every detailed mesh, outside every far one.
			probes = append(probes, probe{id, width/2 + int(math.Round((at.X+0.3)*perUnit)), height/2 - int(math.Round(at.Y*perUnit)), detail})
		}
	}
	yes, no := true, false
	props := scene.Props{Width: width, Height: height, Background: "#101020", AutoRotate: &no, PreferWebGPU: &yes,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: distance}, FOV: fov, Near: 0.1, Far: 30},
		Environment: scene.Environment{ToneMapping: "linear", AmbientColor: "#ffffff", AmbientIntensity: 0.4},
		GPUDriven:   mode, Graph: scene.NewGraph(nodes...)}
	browser := renderUpgradeBrowser(t, "webgpu", width, height, gpuDrivenPageHooks)
	if err := chromedp.Run(browser.ctx, chromedp.EmulateViewport(width+80, height+80), chromedp.Navigate(renderUpgradeServer(t, root, renderUpgradePage(t, "stage", width, height, props)))); err != nil {
		t.Fatal(err)
	}
	assertCanvasPixelsRendered(t, browser, "webgpu", "levels of detail")
	browser.waitFor(t, `window.__passLabels.has("gpu-driven-cull-lod")`, 30*time.Second, "the level of detail pass")
	time.Sleep(time.Second)
	img := stableStageShot(t, browser)
	saveStageShot(t, "gpu-driven-lod-radius", img)
	drawn := func(x, y int) bool {
		p := pixel8(img, img.Bounds().Min.X+x, img.Bounds().Min.Y+y)
		return p[0] > 130 // the mesh is orange, the background a dark blue
	}
	for _, p := range probes {
		if centre := p.x - int(math.Round(0.3*perUnit)); !drawn(centre, p.y) {
			t.Errorf("%s: nothing drawn at %d,%d", p.name, centre, p.y)
		} else if got := drawn(p.x, p.y); got != p.detail {
			t.Errorf("%s: detailed mesh drawn = %t, want %t", p.name, got, p.detail)
		}
	}
	var errors []string
	browser.eval(t, `window.__wgpuErrors`, &errors)
	if len(errors) > 0 || len(browser.PageErrors()) > 0 {
		t.Fatalf("WebGPU errors %v, page errors %v", errors, browser.PageErrors())
	}
}
