//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// wakeProbeInit pauses the scene clock, moves it on 1/60 s per step and holds
// the animation-frame time still, so that every machine takes the same
// simulation steps however fast it draws. It asks
// for the low ocean tier, which runs the same wake code, and records what each
// test reads: validation errors, freed wake resources, emitter counts, window
// shifts, the canvas after a frame and the pool's caustics target.
const wakeProbeInit = `
	Object.defineProperty(Navigator.prototype, "hardwareConcurrency", { get: () => 2 });
	Object.defineProperty(Navigator.prototype, "deviceMemory", { get: () => 2 });
	{
		const raf = window.requestAnimationFrame.bind(window);
		window.requestAnimationFrame = (callback) => raf((time) => {
			const drawn = window.__frames.length;
			// Once a test steps the scene, frames carry one time: a pool's water
			// clock follows these, and its shaders move with that clock.
			callback(window.__stepping ? 1000 : time);
			// Read the canvas in the task that drew it.
			if (window.__grab && window.__frames.length > drawn) window.__compare();
		});
	}
	window.__errors = []; window.__gone = []; window.__frames = []; window.__grab = false; window.__rev = 0; window.__caustics = null;
	window.__send = (commands) => document.getElementById("wake-probe").dispatchEvent(new CustomEvent("gosx:scene3d:commands", { detail: { revision: ++window.__rev, commands } }));
	let previous = null, older = null, pen = null;
	const differ = (a, b) => {
		if (!a || !b) return -1;
		let n = 0;
		for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 2 || Math.abs(a[i + 1] - b[i + 1]) > 2 || Math.abs(a[i + 2] - b[i + 2]) > 2) n++;
		return n;
	};
	// Compares the frame just drawn with the two before it.
	window.__compare = () => {
		const canvas = document.querySelector("canvas");
		pen = pen || new OffscreenCanvas(canvas.width, canvas.height).getContext("2d", { willReadFrequently: true });
		pen.globalCompositeOperation = "copy"; // an empty read must not look unchanged
		pen.drawImage(canvas, 0, 0);
		const pixels = pen.getImageData(0, 0, canvas.width, canvas.height).data.slice(), frame = window.__frames[window.__frames.length - 1];
		if (frame) { frame.changed = differ(pixels, previous); frame.back = differ(pixels, older); frame.empty = !pixels.some((v) => v !== 0); }
		older = previous;
		previous = pixels;
	};
	// One step: the scene clock moves 1/60 s, the commands apply, and the step
	// returns when a frame at that time has been drawn.
	window.__clock = 100;
	window.__tick = async (commands) => {
		const handle = document.getElementById("wake-probe").__gosxScene3DHandle;
		window.__stepping = true;
		window.__clock += 1 / 60;
		handle.setAnimationClock({ timeSeconds: window.__clock, paused: true });
		if (commands) window.__send(commands);
		do { await new Promise((done) => window.requestAnimationFrame(done)); } while (handle.getAnimationClock().pending);
	};
	window.__wait = async (steps) => { for (let i = 0; i < steps; i++) await window.__tick(); return true; };
	window.__step = async (template, from, dx, steps) => {
		for (let i = 1; i <= steps; i++) await window.__tick(JSON.parse(template.replaceAll("98765.25", String(from + dx * i))));
		return from + dx * steps;
	};
	window.__state = () => {
		const mount = document.querySelector("[data-gosx-scene3d-mounted]") || document.getElementById("wake-probe");
		return JSON.stringify({ backend: mount.getAttribute("data-gosx-scene3d-backend") || "", errors: [...new Set(window.__errors)].slice(0, 3), gone: [...new Set(window.__gone)] });
	};
	if (typeof GPUQueue !== "undefined") {
		const write = GPUQueue.prototype.writeBuffer;
		GPUQueue.prototype.writeBuffer = function (buffer, offset, data) {
			if (buffer && buffer.label === "water-wakes-simulation-uniforms" && offset === 0) {
				const f = new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4);
				window.__frames.push({ count: f[2], shift: Math.abs(f[12]) + Math.abs(f[13]) });
			}
			return write.apply(this, arguments);
		};
		const pop = GPUDevice.prototype.popErrorScope;
		GPUDevice.prototype.popErrorScope = function () { return pop.call(this).then((e) => { if (e) window.__errors.push(String(e.message).slice(0, 200)); return e; }); };
		const createTexture = GPUDevice.prototype.createTexture;
		GPUDevice.prototype.createTexture = function (d) {
			if (d && d.label === "gosx-water-caustics-target") {
				const texture = createTexture.call(this, { ...d, usage: d.usage | GPUTextureUsage.COPY_SRC });
				window.__caustics = { device: this, texture, size: d.size[0] };
				return texture;
			}
			return createTexture.call(this, d);
		};
		for (const type of [GPUTexture, GPUBuffer]) {
			const destroy = type.prototype.destroy;
			type.prototype.destroy = function () { if (/^water-wakes-|^gosx-water-wake-/.test(this.label)) window.__gone.push(this.label); return destroy.apply(this, arguments); };
		}
	}
	// The floor light in all three colours, sampled.
	window.__readFloor = async () => {
		const { device, texture, size } = window.__caustics;
		const buffer = device.createBuffer({ size: size * size * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
		const encoder = device.createCommandEncoder();
		encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: size * 4 }, [size, size, 1]);
		device.queue.submit([encoder.finish()]);
		await buffer.mapAsync(GPUMapMode.READ);
		const data = new Uint8Array(buffer.getMappedRange()), out = [];
		for (let i = 0; i < data.length; i += 4 * 61) out.push(data[i], data[i + 1], data[i + 2]);
		buffer.destroy();
		return out;
	};
`

type wakeProbe struct {
	name   string
	camera scene.PerspectiveCamera
	ocean  *scene.Ocean
	nodes  []scene.Node
	wakes  scene.WaterWakesConfig
	from   float64
	step   float64 // metres per 60 Hz frame
}

func oceanProbe(width float64) wakeProbe {
	calm := scene.OceanPreset("calm")
	return wakeProbe{name: "ocean", from: -14, step: 5.0 / 60,
		camera: scene.PerspectiveCamera{Position: scene.Vector3{Y: 18, Z: 18}, Rotation: scene.Euler{X: -math.Pi / 4}, FOV: 60, Near: 0.1, Far: 500},
		ocean:  &scene.Ocean{Spectrum: &calm, Presentation: &scene.OceanPresentation{TimeScale: 1e-6}},
		wakes:  scene.WaterWakesConfig{Enabled: true, Emitters: []scene.WaterWakeEmitter{{NodeID: "boat", Width: width}}}}
}

func poolProbe() wakeProbe {
	return wakeProbe{name: "pool", from: -0.8, step: 0.6 / 60,
		camera: scene.PerspectiveCamera{Position: scene.Vector3{Y: 2.6, Z: 1.8}, Rotation: scene.Euler{X: -0.97}, FOV: 55, Near: 0.1, Far: 50},
		nodes:  []scene.Node{scene.WaterSystem{ID: "pool", Resolution: 128, PoolWidth: 1, PoolHeight: 1, PoolLength: 1, SeedDrops: -1}},
		wakes: scene.WaterWakesConfig{Enabled: true, WaterWakeConfig: scene.WaterWakeConfig{WorldSize: 3, WaveSpeed: 0.8},
			Emitters: []scene.WaterWakeEmitter{{NodeID: "boat", Width: 0.15, Strength: 3}}}}
}

// An unseen body, far above the view: only its wake can be seen.
func hiddenBoat(x float64) scene.Node {
	return scene.Mesh{ID: "boat", Geometry: scene.SphereGeometry{Radius: 0.1}, Position: scene.Vector3{X: x, Y: 200}, Material: scene.StandardMaterial{Color: "#c03020"}}
}

func (w wakeProbe) props(boat scene.Node, wakes *scene.WaterWakesConfig) scene.Props {
	yes, no := true, false
	nodes := append([]scene.Node{
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: -0.4, Y: -0.7, Z: -0.5}}, boat}, w.nodes...)
	props := scene.Props{
		Width: 320, Height: 240, Background: "#203040", AutoRotate: &no, DragToRotate: &no, AdaptiveQuality: &no,
		PreferWebGPU: &yes, MaxDevicePixelRatio: 1, Camera: w.camera,
		Environment: scene.Environment{AmbientColor: "#8090a0", AmbientIntensity: 0.6, Ocean: w.ocean}, Graph: scene.NewGraph(nodes...),
	}
	if wakes != nil {
		config := *wakes
		props.Environment.WaterWakes = &config
	}
	return props
}

func wakeJSON(t *testing.T, value any) string {
	t.Helper()
	out, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func openWakeProbe(t *testing.T, w wakeProbe, props scene.Props, assets map[string][]byte, init ...string) *browserPage {
	t.Helper()
	browser := renderUpgradeBrowser(t, "webgpu", 320, 240, wakeProbeInit+strings.Join(init, ""))
	browser.navigate(t, renderUpgradeServerWithAssets(t, e2eRepoRoot(t), renderUpgradePage(t, "wake-probe", 320, 240, props), assets)+"/")
	assertCanvasPixelsRendered(t, browser, "webgpu", w.name)
	if props.Environment.WaterWakes != nil {
		browser.waitFor(t, `!!window.__gosx_scene3d_water_wakes_api`, 40*time.Second, "the water-wakes chunk")
	}
	browser.eval(t, `window.__wait(3)`, nil)
	return browser
}

// sail moves the body y metres up for some frames and returns where it got to.
func (w wakeProbe) sail(t *testing.T, browser *browserPage, y, from float64, frames int) float64 {
	t.Helper()
	move := wakeJSON(t, []scene.Command{scene.SetTransformCommand("boat", scene.TransformPatch{X: 98765.25, Y: y, ScaleX: 1, ScaleY: 1, ScaleZ: 1})})
	var x float64
	browser.eval(t, fmt.Sprintf(`window.__step(%s, %g, %g, %d)`, wakeJSON(t, move), from, w.step, frames), &x)
	return x
}

func (w wakeProbe) change(t *testing.T, browser *browserPage, x float64, from, to *scene.WaterWakesConfig) {
	t.Helper()
	diff := scene.DiffScene(w.props(hiddenBoat(x), from).SceneIR(), w.props(hiddenBoat(x), to).SceneIR(), scene.DiffOptions{})
	browser.eval(t, `window.__tick(`+wakeJSON(t, diff.Commands)+`)`, nil)
}

type wakeState struct {
	Backend string   `json:"backend"`
	Errors  []string `json:"errors"`
	Gone    []string `json:"gone"`
}

func healthy(t *testing.T, browser *browserPage, when string) wakeState {
	t.Helper()
	var raw string
	browser.eval(t, `window.__wait(2).then(() => window.__state())`, &raw)
	var state wakeState
	if err := json.Unmarshal([]byte(raw), &state); err != nil {
		t.Fatal(err)
	}
	if state.Backend != "webgpu" || len(state.Errors) > 0 || len(browser.PageErrors()) > 0 {
		t.Fatalf("%s: backend=%q errors=%v pageErrors=%v", when, state.Backend, state.Errors, browser.PageErrors())
	}
	return state
}

type wakeFrame struct {
	Count   float64 `json:"count"`
	Shift   float64 `json:"shift"`
	Changed int     `json:"changed"`
	Back    int     `json:"back"` // against the frame before the previous one
	Empty   bool    `json:"empty"`
}

func wakeFrames(t *testing.T, browser *browserPage) (frames []wakeFrame) {
	t.Helper()
	browser.eval(t, `window.__frames`, &frames)
	return frames
}

// A setting changes while the body moves: the page stays on WebGPU. Turned off,
// the wake's resources are freed.
func TestScene3DWaterWakesSettingChange(t *testing.T) {
	for _, w := range []wakeProbe{oceanProbe(1), poolProbe()} {
		t.Run(w.name, func(t *testing.T) {
			browser := openWakeProbe(t, w, w.props(hiddenBoat(w.from), &w.wakes), nil)
			x := w.sail(t, browser, 200, w.from, 8)
			healthy(t, browser, "before")
			faster := w.wakes
			faster.WaveSpeed = 0.7
			w.change(t, browser, x, &w.wakes, &faster)
			x = w.sail(t, browser, 200, x, 4)
			healthy(t, browser, "after WaveSpeed changed")
			w.change(t, browser, x, &faster, nil)
			state := healthy(t, browser, "turned off")
			want := []string{"water-wakes-surface", "water-wakes-caustics"}
			if w.ocean == nil {
				want = append(want, "gosx-water-wake-state")
			}
			for _, label := range want {
				if !slices.Contains(state.Gone, label) {
					t.Errorf("turned off, but %q was not freed (freed: %v)", label, state.Gone)
				}
			}
			damped := w.wakes
			damped.Damping = 0.9
			w.change(t, browser, x, nil, &damped)
			browser.eval(t, `window.__frames.length = 0`, nil)
			w.sail(t, browser, 200, x, 4)
			healthy(t, browser, "turned on again")
			if !slices.ContainsFunc(wakeFrames(t, browser), func(f wakeFrame) bool { return f.Count > 0 }) {
				t.Error("no wake after turning on again")
			}
		})
	}
}

// The simulated square moves with the body. No frame may draw the wake at the
// old place.
func TestScene3DWaterWakesWindowMove(t *testing.T) {
	ocean := oceanProbe(1)
	ocean.step = 0.25 // the window moves after 8 m, 32 steps
	for _, run := range []struct {
		wakeProbe
		warm, steps int
	}{{ocean, 6, 40}, {poolProbe(), 30, 75}} {
		w := run.wakeProbe
		t.Run(w.name, func(t *testing.T) {
			browser := openWakeProbe(t, w, w.props(hiddenBoat(w.from), &w.wakes), nil)
			x := w.sail(t, browser, 200, w.from, run.warm)
			browser.eval(t, `window.__frames.length = 0, window.__grab = true`, nil)
			w.sail(t, browser, 200, x, run.steps)
			healthy(t, browser, "after the run")
			frames := wakeFrames(t, browser)
			var changes []int
			for _, f := range frames {
				if f.Empty {
					t.Fatal("the canvas was read empty")
				}
				changes = append(changes, f.Changed)
			}
			slices.Sort(changes)
			median, moves := changes[len(changes)/2], 0
			for i, f := range frames {
				if i < 3 || i+1 >= len(frames) || f.Shift == 0 {
					continue
				}
				moves++
				back := frames[i+1].Back
				t.Logf("frame %d moved the square %v cells: %d pixels changed (median %d); the next frame differs from the one before the move by %d", i, f.Shift, f.Changed, median, back)
				if median == 0 {
					t.Fatal("the canvas did not change from frame to frame")
				}
				// Wake drawn at the old place is a jump that the next frame undoes. The
				// ocean's wake lies well inside its square, so its move may not jump at all;
				// a pool's wake can leave the square for good.
				if f.Changed > 3*median/2+600 && (w.ocean != nil || back < f.Changed/2) {
					t.Errorf("frame %d, where the square moved, jumped by %d pixels and back to within %d; a usual frame changes %d", i, f.Changed, back, median)
				}
			}
			if moves == 0 {
				t.Fatalf("the square never moved in %d frames", len(frames))
			}
		})
	}
}

// A mesh, a Static model and a skinned model that move all leave a wake.
func TestScene3DWaterWakesModels(t *testing.T) {
	yes := true
	white := color.RGBA{255, 255, 255, 255}
	assets := map[string][]byte{"/rigid.glb": uv1GLB(t, uv1Fixture{kind: "emissive", left: white, right: white}), "/skinned.glb": skinnedRigGLB(t)}
	for _, kind := range []string{"mesh", "static model", "skinned model"} {
		t.Run(kind, func(t *testing.T) {
			w := oceanProbe(1)
			w.ocean, w.wakes.Resolution = nil, 64 // only the wake sources are counted
			w.nodes = []scene.Node{scene.Mesh{ID: "marker", Geometry: scene.SphereGeometry{Radius: 3}, Material: scene.StandardMaterial{Color: "#60a060"}}}
			at := scene.Vector3{X: w.from}
			boat := hiddenBoat(w.from)
			y := 200.0
			switch kind {
			case "static model":
				boat, y = scene.Model{ID: "boat", Src: "/rigid.glb", Position: at, Static: &yes}, 0
			case "skinned model":
				boat, y = scene.Model{ID: "boat", Src: "/skinned.glb", Position: at, Animation: "lift", Loop: &yes}, 0
			}
			browser := openWakeProbe(t, w, w.props(boat, &w.wakes), assets)
			browser.eval(t, `new Promise((done) => setTimeout(done, 1500)).then(() => window.__wait(3)).then(() => { window.__frames.length = 0; return true; })`, nil)
			w.sail(t, browser, y, w.from, 30)
			healthy(t, browser, "after the run")
			moving := 0
			for _, f := range wakeFrames(t, browser) {
				if f.Count > 0 {
					moving++
				}
			}
			t.Logf("%d frames had a wake source", moving)
			if moving < 15 {
				t.Errorf("only %d of 30 moves of the %s made a wake source", moving, kind)
			}
		})
	}
}

func wakePNG(t *testing.T, data []byte) image.Image {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

// restart drops the wake, puts the body back and turns the wake on again with
// other settings, so that one page can compare runs that start alike.
func (w wakeProbe) restart(t *testing.T, browser *browserPage, from, to *scene.WaterWakesConfig, at scene.Vector3) {
	t.Helper()
	w.change(t, browser, at.X, from, nil)
	move := wakeJSON(t, []scene.Command{scene.SetTransformCommand("boat", scene.TransformPatch{X: at.X, Y: at.Y, Z: at.Z, ScaleX: 1, ScaleY: 1, ScaleZ: 1})})
	// Rewind the clock, so that shaders that move with time draw each run alike.
	browser.eval(t, `(window.__clock = 100, window.__tick(`+move+`).then(() => window.__tick()))`, nil)
	w.change(t, browser, at.X, nil, to)
}

func saveWakeShots(t *testing.T, name string, shots map[string][]byte) {
	t.Helper()
	dir := os.Getenv("GOSX_SHOT_DIR")
	if dir == "" {
		return
	}
	for suffix, data := range shots {
		if err := os.WriteFile(dir+"/"+name+"-"+suffix+".png", data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// changedPixels lists the pixels that differ between two pictures.
func changedPixels(a, b image.Image) (changed []image.Point) {
	bounds := a.Bounds()
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			r0, g0, b0, _ := a.At(x, y).RGBA()
			r, g, bl, _ := b.At(x, y).RGBA()
			if absDiff(r>>8, r0>>8) > 2 || absDiff(g>>8, g0>>8) > 2 || absDiff(bl>>8, b0>>8) > 2 {
				changed = append(changed, image.Pt(x, y))
			}
		}
	}
	return changed
}

// The guide's ocean emitter leaves a wake with strands in it, not one flat sheet.
func TestScene3DWaterWakesFoam(t *testing.T) {
	w := oceanProbe(2)
	w.from, w.step = -8, 7.0/60
	browser := openWakeProbe(t, w, w.props(hiddenBoat(w.from), &w.wakes), nil)
	still := browser.screenshotElement(t, "canvas") // a body at rest leaves no wake
	w.sail(t, browser, 200, w.from, 90)
	wake := browser.screenshotElement(t, "canvas")
	healthy(t, browser, "picture")
	saveWakeShots(t, "foam-ocean", map[string][]byte{"still": still, "wake": wake})
	after := wakePNG(t, wake)
	changed := changedPixels(wakePNG(t, still), after)
	colours := map[[3]uint32]int{}
	for _, p := range changed {
		r, g, b, _ := after.At(p.X, p.Y).RGBA()
		colours[[3]uint32{r >> 8, g >> 8, b >> 8}]++
	}
	flat := 0
	for key := range colours {
		near := 0
		for other, n := range colours {
			if absDiff(key[0], other[0]) <= 1 && absDiff(key[1], other[1]) <= 1 && absDiff(key[2], other[2]) <= 1 {
				near += n
			}
		}
		flat = max(flat, near)
	}
	t.Logf("%d pixels changed, %d of them one flat colour", len(changed), flat)
	if len(changed) < 500 {
		t.Fatalf("the wake changed only %d pixels", len(changed))
	}
	if flat*10 > len(changed)*3 {
		t.Errorf("%d of %d wake pixels are one flat colour", flat, len(changed))
	}
}

// Foam stays inside a rounded pool. The same run is drawn without and with
// foam: the water itself moves both times, so only the foam differs.
func TestScene3DWaterWakesRoundedPool(t *testing.T) {
	w := poolProbe()
	w.camera = scene.PerspectiveCamera{Position: scene.Vector3{Y: 3.4, Z: 0.02}, Rotation: scene.Euler{X: -1.565}, FOV: 45, Near: 0.1, Far: 50}
	pool := w.nodes[0].(scene.WaterSystem)
	pool.PoolShape, pool.CornerRadius = "rounded", 0.6
	w.nodes = []scene.Node{pool}
	bare := w.wakes
	bare.Emitters = []scene.WaterWakeEmitter{w.wakes.Emitters[0]}
	bare.Emitters[0].Foam = 1e-9
	start := scene.Vector3{X: -0.3, Y: 200, Z: -0.3}
	browser := openWakeProbe(t, w, w.props(scene.Mesh{ID: "boat", Geometry: scene.SphereGeometry{Radius: 0.1}, Position: start, Material: scene.StandardMaterial{Color: "#c03020"}}, &bare), nil)
	// Along the diagonal, into a corner.
	run := func() []byte {
		for i := 1; i <= 60; i++ {
			at := start.X + 1.1*float64(i)/60
			move := wakeJSON(t, []scene.Command{scene.SetTransformCommand("boat", scene.TransformPatch{X: at, Y: 200, Z: at, ScaleX: 1, ScaleY: 1, ScaleZ: 1})})
			browser.eval(t, `window.__tick(`+move+`)`, nil)
		}
		return browser.screenshotElement(t, "canvas")
	}
	water := run()
	w.restart(t, browser, &bare, &w.wakes, start)
	foam := run()
	healthy(t, browser, "picture")
	saveWakeShots(t, "foam-rounded", map[string][]byte{"water": water, "foam": foam})
	a := wakePNG(t, water)
	br, bg, bb, _ := a.At(2, 2).RGBA() // the background
	outside, inside := 0, 0
	for _, p := range changedPixels(a, wakePNG(t, foam)) {
		if r, g, b, _ := a.At(p.X, p.Y).RGBA(); r == br && g == bg && b == bb {
			outside++
		} else {
			inside++
		}
	}
	t.Logf("foam changed %d pixels of water and %d of background", inside, outside)
	if inside < 200 || outside > 5 {
		t.Errorf("inside %d, outside %d pixels changed", inside, outside)
	}
}

// Each caustics setting changes the light on the pool floor. One page draws the
// same run once per setting.
func TestScene3DWaterWakesCausticsSettings(t *testing.T) {
	w := poolProbe()
	start := scene.Vector3{X: w.from, Y: 200}
	browser := openWakeProbe(t, w, w.props(hiddenBoat(w.from), &w.wakes), nil)
	current := w.wakes
	floor := func(t *testing.T, caustics scene.WaterCaustics) (light []int) {
		t.Helper()
		next := w.wakes
		next.Caustics = caustics
		w.restart(t, browser, &current, &next, start)
		current = next
		w.sail(t, browser, 200, w.from, 45)
		browser.eval(t, `window.__readFloor()`, &light)
		healthy(t, browser, "floor")
		return light
	}
	count := func(a, b []int) (changed int) {
		for i := range a {
			if absDiff(uint32(a[i]), uint32(b[i])) > 2 {
				changed++
			}
		}
		return changed
	}
	plain := floor(t, scene.WaterCaustics{})
	noise := count(plain, floor(t, scene.WaterCaustics{}))
	t.Logf("the same settings twice: %d of %d values differ", noise, len(plain))
	if noise > 0 {
		t.Errorf("the same settings drew %d different values", noise)
	}
	for _, setting := range []struct {
		name     string
		caustics scene.WaterCaustics
	}{
		{"Intensity", scene.WaterCaustics{Intensity: 6}},
		{"IORRed", scene.WaterCaustics{IORRed: 1}},
		{"IORBlue", scene.WaterCaustics{IORBlue: 2}},
		{"Absorption", scene.WaterCaustics{Absorption: [3]float64{3, 3, 3}}},
		{"MaxIntensity", scene.WaterCaustics{MaxIntensity: 1}},
	} {
		changed := count(plain, floor(t, setting.caustics))
		t.Logf("%s: %d of %d values differ from the defaults", setting.name, changed, len(plain))
		if changed < 400 {
			t.Errorf("%s changed only %d values", setting.name, changed)
		}
	}
}
