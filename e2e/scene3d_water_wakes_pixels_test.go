//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// readCausticsInit keeps the pool's caustics target readable and returns its
// red channel, the light on the floor.
const readCausticsInit = `
	window.__caustics = null;
	if (typeof GPUDevice !== "undefined") {
		const create = GPUDevice.prototype.createTexture;
		GPUDevice.prototype.createTexture = function (d) {
			if (d && d.label === "gosx-water-caustics-target") {
				const texture = create.call(this, { ...d, usage: d.usage | GPUTextureUsage.COPY_SRC });
				window.__caustics = { device: this, texture, size: d.size[0] };
				return texture;
			}
			return create.call(this, d);
		};
	}
	if (typeof GPUDevice !== "undefined") {
		// A rejected shader names its error in the console.
		const compile = GPUDevice.prototype.createShaderModule;
		GPUDevice.prototype.createShaderModule = function (d) {
			const module = compile.call(this, d);
			module.getCompilationInfo().then((info) => {
				for (const m of info.messages) if (m.type === "error") console.error("wgsl " + d.label + " " + m.lineNum + ":" + m.linePos + " " + m.message);
			});
			return module;
		};
	}
	window.__emitters = [];
	if (typeof GPUQueue !== "undefined") {
		const write = GPUQueue.prototype.writeBuffer;
		GPUQueue.prototype.writeBuffer = function (buffer, offset, data, start, size) {
			if (buffer.label === "water-wakes-emitters" && window.__emitters.length < 400 && (size === undefined ? data.length : size) > 0) {
				const floats = new Float32Array(data.buffer, data.byteOffset + (start || 0) * 4, 8);
				window.__emitters.push({ speed: floats[4], strength: floats[5] });
			}
			return write.apply(this, arguments);
		};
	}
	window.__readCaustics = async () => {
		const { device, texture, size } = window.__caustics;
		const buffer = device.createBuffer({ size: size * size * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
		const encoder = device.createCommandEncoder();
		encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: size * 4 }, [size, size, 1]);
		device.queue.submit([encoder.finish()]);
		await buffer.mapAsync(GPUMapMode.READ);
		const data = new Uint8Array(buffer.getMappedRange());
		const red = [];
		for (let i = 0; i < data.length; i += 4 * 61) red.push(data[i]);
		buffer.destroy();
		return red;
	};
`

type wakeShot struct {
	water    image.Image
	caustics []int
}

// TestScene3DWaterWakesPixels moves an unseen body across the water with wakes
// on and off. A still body leaves the water as it is; a moving one changes it.
func TestScene3DWaterWakesPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	yes, no := true, false
	calm := scene.OceanPreset("calm")
	for _, water := range []struct {
		name   string
		reach  float64 // the body runs from -reach to +reach along x
		camera scene.PerspectiveCamera
		ocean  *scene.Ocean
		optics *scene.OpticsConfig // a feature that renders the scene in HDR
		nodes  []scene.Node
		wakes  scene.WaterWakesConfig
		pool   bool
	}{
		{
			name: "ocean", reach: 8,
			camera: scene.PerspectiveCamera{Position: scene.Vector3{Y: 16, Z: 16}, Rotation: scene.Euler{X: -math.Pi / 4}, FOV: 60, Near: 0.1, Far: 500},
			// A nearly stopped sea, so that two shots can be compared.
			ocean: &scene.Ocean{Spectrum: &calm, Presentation: &scene.OceanPresentation{TimeScale: 1e-6}},
			wakes: scene.WaterWakesConfig{Enabled: true, Emitters: []scene.WaterWakeEmitter{{NodeID: "body", Width: 2, Strength: 2}}},
		},
		{
			name: "ocean-optics", reach: 8, optics: &scene.OpticsConfig{Enabled: true},
			camera: scene.PerspectiveCamera{Position: scene.Vector3{Y: 16, Z: 16}, Rotation: scene.Euler{X: -math.Pi / 4}, FOV: 60, Near: 0.1, Far: 500},
			// A nearly stopped sea, so that two shots can be compared.
			ocean: &scene.Ocean{Spectrum: &calm, Presentation: &scene.OceanPresentation{TimeScale: 1e-6}},
			wakes: scene.WaterWakesConfig{Enabled: true, Emitters: []scene.WaterWakeEmitter{{NodeID: "body", Width: 2, Strength: 2}}},
		},
		{
			name: "pool", reach: 0.7, pool: true,
			camera: scene.PerspectiveCamera{Position: scene.Vector3{Y: 2.6, Z: 1.8}, Rotation: scene.Euler{X: -0.97}, FOV: 55, Near: 0.1, Far: 50},
			nodes:  []scene.Node{scene.WaterSystem{ID: "pool", Resolution: 128, PoolWidth: 1, PoolHeight: 1, PoolLength: 1, SeedDrops: -1}},
			wakes: scene.WaterWakesConfig{Enabled: true,
				WaterWakeConfig: scene.WaterWakeConfig{WorldSize: 3, WaveSpeed: 0.8},
				// Software frames are about a second long, so the body is measured as slow and the wake scales down.
				Emitters: []scene.WaterWakeEmitter{{NodeID: "body", Width: 0.15, Strength: 3}}},
		},
	} {
		t.Run(water.name, func(t *testing.T) {
			stage := func(x float64, wakes bool) scene.Props {
				nodes := append([]scene.Node{
					scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: -0.4, Y: -0.7, Z: -0.5}},
					// Far above the view: only its wake can be seen.
					scene.Mesh{ID: "body", Geometry: scene.SphereGeometry{Radius: 0.1}, Position: scene.Vector3{X: x, Y: 200}, Material: scene.StandardMaterial{Color: "#ff0000"}},
				}, water.nodes...)
				props := scene.Props{
					Width: 320, Height: 240, Background: "#203040", AutoRotate: &no, DragToRotate: &no, AdaptiveQuality: &no,
					PreferWebGPU: &yes, MaxDevicePixelRatio: 1, Camera: water.camera,
					Environment: scene.Environment{AmbientColor: "#8090a0", AmbientIntensity: 0.6, Ocean: water.ocean, Optics: water.optics},
					Graph:       scene.NewGraph(nodes...),
				}
				if wakes {
					config := water.wakes
					props.Environment.WaterWakes = &config
				}
				return props
			}
			run := func(wakes bool) (still, moved wakeShot) {
				browser := renderUpgradeBrowser(t, "webgpu", 320, 240, recordPassLabels+readCausticsInit)
				browser.navigate(t, renderUpgradeServer(t, root, renderUpgradePage(t, "wake-stage", 320, 240, stage(-water.reach, wakes)))+"/")
				assertCanvasPixelsRendered(t, browser, "webgpu", water.name)
				shoot := func() (shot wakeShot) {
					img, err := png.Decode(bytes.NewReader(browser.screenshotElement(t, "canvas")))
					if err != nil {
						t.Fatal(err)
					}
					shot.water = img
					if water.pool {
						browser.eval(t, `window.__readCaustics()`, &shot.caustics)
					}
					return shot
				}
				time.Sleep(3 * time.Second) // the pool and the sea settle
				still = shoot()
				const steps = 14 // software WebGPU draws about a frame a second
				x := -water.reach
				for i := 1; i <= steps; i++ {
					next := -water.reach + 2*water.reach*float64(i)/steps
					commands, err := json.Marshal(scene.DiffScene(stage(x, wakes).SceneIR(), stage(next, wakes).SceneIR(), scene.DiffOptions{}).Commands)
					if err != nil {
						t.Fatal(err)
					}
					browser.eval(t, fmt.Sprintf(`(async () => {
						document.getElementById('wake-stage').dispatchEvent(new CustomEvent('gosx:scene3d:commands', {detail: {revision: %d, commands: %s}}));
						for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r));
						return true;
					})()`, i, commands), nil)
					x = next
				}
				// At once: a few seconds later the wake has spread and faded.
				moved = shoot()
				if wakes {
					requirePass(t, browser, "gosx-water-wake-sim")
					var fed string
					browser.eval(t, `JSON.stringify(window.__emitters.slice(-8))`, &fed)
					t.Logf("last emitter uploads: %s", fed)
					if water.pool {
						requirePass(t, browser, "gosx-water-wake-compose")
						requirePass(t, browser, "gosx-water-wake-caustic-gain")
					}
				}
				var backend string
				browser.eval(t, `document.querySelector('[data-gosx-scene3d-mounted]').getAttribute('data-gosx-scene3d-backend')`, &backend)
				if backend != "webgpu" || len(browser.PageErrors()) > 0 {
					t.Fatalf("backend=%q pageErrors=%v console=%s", backend, browser.PageErrors(), browser.Console())
				}
				return still, moved
			}
			plainStill, plainMoved := run(false)
			wakeStill, wakeMoved := run(true)
			if dir := os.Getenv("GOSX_SHOT_DIR"); dir != "" {
				for name, shot := range map[string]wakeShot{"plain-still": plainStill, "plain-moved": plainMoved, "wake-still": wakeStill, "wake-moved": wakeMoved} {
					var out bytes.Buffer
					if err := png.Encode(&out, shot.water); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(dir, water.name+"-"+name+".png"), out.Bytes(), 0o644); err != nil {
						t.Fatal(err)
					}
				}
			}
			if n := differingPixels(plainStill.water, plainMoved.water, 2); n != 0 {
				t.Fatalf("the water without wakes changed by %d pixels; the comparison needs a still sea", n)
			}
			if n := differingPixels(plainStill.water, wakeStill.water, 2); n != 0 {
				t.Errorf("a still body changed %d pixels", n)
			}
			n := differingPixels(plainMoved.water, wakeMoved.water, 2)
			t.Logf("moving body: %d pixels changed", n)
			if n < 200 {
				t.Errorf("a moving body changed only %d pixels", n)
			}
			if water.pool {
				count := func(a, b []int) (changed int) {
					for i := range a {
						if d := a[i] - b[i]; d > 2 || d < -2 {
							changed++
						}
					}
					return changed
				}
				if c := count(plainStill.caustics, wakeStill.caustics); c != 0 {
					t.Errorf("a still body changed %d caustic samples", c)
				}
				t.Logf("brightest floor sample: plain %d, wakes %d", slices.Max(plainMoved.caustics), slices.Max(wakeMoved.caustics))
				c := count(plainMoved.caustics, wakeMoved.caustics)
				t.Logf("moving body: %d of %d caustic samples changed", c, len(wakeMoved.caustics))
				if c < 100 {
					t.Errorf("only %d caustic samples changed under the pool water", c)
				}
			}
		})
	}
}
