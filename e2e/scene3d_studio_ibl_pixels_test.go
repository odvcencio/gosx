//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/scene"
)

// beautyShots is the folder the screenshots go to; empty writes none.
var beautyShots = flag.String("beauty.shots", os.Getenv("GOSX_E2E_SHOTS"), "folder for Scene3D beauty screenshots")

// countGPUWork counts resource creation, draws and submits, so that a test can
// compare what a setting costs in a steady frame.
const countGPUWork = `
	window.__gpu = { created: 0, draws: 0, submits: 0, passes: 0 };
	if (typeof GPUDevice !== "undefined") {
		for (const name of ["createBuffer", "createTexture", "createBindGroup", "createRenderPipeline", "createComputePipeline", "createSampler", "createShaderModule"]) {
			const create = GPUDevice.prototype[name];
			GPUDevice.prototype[name] = function () { window.__gpu.created++; return create.apply(this, arguments); };
		}
		for (const proto of [GPURenderPassEncoder.prototype, GPURenderBundleEncoder.prototype]) {
			for (const name of ["draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"]) {
				const draw = proto[name];
				proto[name] = function () { window.__gpu.draws++; return draw.apply(this, arguments); };
			}
		}
		for (const name of ["beginRenderPass", "beginComputePass"]) {
			const begin = GPUCommandEncoder.prototype[name];
			GPUCommandEncoder.prototype[name] = function () { window.__gpu.passes++; return begin.apply(this, arguments); };
		}
		const submit = GPUQueue.prototype.submit;
		GPUQueue.prototype.submit = function () { window.__gpu.submits++; return submit.apply(this, arguments); };
	}
`

type gpuWork struct {
	Created float64 `json:"created"`
	Draws   float64 `json:"draws"`
	Submits float64 `json:"submits"`
	Passes  float64 `json:"passes"`
}

type beautyShot struct {
	img image.Image
	// Work per submitted frame once the scene has settled.
	work gpuWork
}

// shootBeauty mounts props on WebGPU, waits for pass (when given), and returns
// the canvas and the GPU work of a steady frame. The PNG is written to
// GOSX_E2E_SHOTS when that names a folder.
func shootBeauty(t *testing.T, root, name, pass string, props scene.Props, assets ...map[string][]byte) beautyShot {
	t.Helper()
	yes := true
	props.PreferWebGPU = &yes
	raw, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	browser := renderUpgradeBrowser(t, "webgpu", 320, 320, recordPassLabels+countGPUWork)
	var files map[string][]byte
	if len(assets) > 0 {
		files = assets[0]
	}
	browser.navigate(t, renderUpgradeServerWithAssets(t, root, renderUpgradePage(t, "beauty", 320, 320, m), files)+"/")
	if pass != "" {
		var state string
		browser.eval(t, fmt.Sprintf(`(async () => {
			const until = performance.now() + 30000;
			while (!window.__passLabels.has(%q) && performance.now() < until) await new Promise((r) => setTimeout(r, 100));
			return window.__passLabels.has(%q) ? "" : Array.from(document.getElementById("beauty").attributes, (a) => a.name + "=" + a.value.slice(0, 80)).join(" ");
		})()`, pass, pass), &state)
		if state != "" {
			t.Logf("%s: no %s pass; mount: %s", name, pass, state)
		}
		requirePass(t, browser, pass)
	}
	assertCanvasPixelsRendered(t, browser, "webgpu", name)
	var window struct{ Before, After gpuWork }
	browser.eval(t, `(async () => {
		const frames = async (n) => { for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r)); };
		await frames(60);
		const before = { ...window.__gpu };
		await frames(60);
		return { Before: before, After: { ...window.__gpu } };
	})()`, &window)
	shot := beautyShot{}
	if frames := window.After.Submits - window.Before.Submits; frames > 0 {
		shot.work = gpuWork{
			Created: (window.After.Created - window.Before.Created) / frames,
			Draws:   (window.After.Draws - window.Before.Draws) / frames,
			Passes:  (window.After.Passes - window.Before.Passes) / frames,
			Submits: frames,
		}
	}
	data := browser.screenshotElement(t, "canvas")
	if dir := *beautyShots; dir != "" {
		if err := os.WriteFile(filepath.Join(dir, name+".png"), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if errs := browser.PageErrors(); len(errs) > 0 {
		t.Fatalf("%s: page errors: %v", name, errs)
	}
	if shot.img, err = png.Decode(bytes.NewReader(data)); err != nil {
		t.Fatal(err)
	}
	t.Logf("%s: %d frames, per frame created=%.2f draws=%.2f passes=%.2f", name, int(shot.work.Submits), shot.work.Created, shot.work.Draws, shot.work.Passes)
	return shot
}

// steadySpinner keeps the frame loop running; it sits behind the camera.
func steadySpinner() scene.Mesh {
	return scene.Mesh{ID: "spinner", Geometry: scene.CubeGeometry{Size: 0.1}, Position: scene.Vector3{Z: 40},
		Material: scene.FlatMaterial{Color: "#ffffff"}, Spin: scene.Euler{Y: 1}}
}

// litPixels counts the pixels of a rectangle that brightened by more than by.
func litPixels(off, on image.Image, area image.Rectangle, by float64) int {
	n := 0
	for y := area.Min.Y; y < area.Max.Y; y++ {
		for x := area.Min.X; x < area.Max.X; x++ {
			if lumaAt(on, x, y)-lumaAt(off, x, y) > by {
				n++
			}
		}
	}
	return n
}

func studioSphereProps(config *scene.StudioIBLConfig) scene.Props {
	return scene.Props{
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 100},
		Environment: scene.Environment{AmbientColor: "#202020", AmbientIntensity: 0.3, StudioIBL: config},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "chrome", Geometry: scene.SphereGeometry{Radius: 1.2, Segments: 64},
				Material: scene.StandardMaterial{Color: "#e8e8e8", Metalness: 1, Roughness: 0.04}},
			scene.DirectionalLight{ID: "fill", Color: "#ffffff", Intensity: 0.4, Direction: scene.Vector3{X: 1, Y: -0.3, Z: -0.6}},
			steadySpinner(),
		),
	}
}

// TestScene3DStudioIBLPixels turns generated studio lighting on for a smooth
// metal sphere. The sphere must show the studio's lights and nothing else
// may change.
func TestScene3DStudioIBLPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	off := shootBeauty(t, root, "studio-ibl-off", "", studioSphereProps(nil))
	disabled := shootBeauty(t, root, "studio-ibl-disabled", "", studioSphereProps(&scene.StudioIBLConfig{}))
	if n := differingPixels(off.img, disabled.img, 1); n != 0 {
		t.Errorf("a disabled studio changed %d pixels", n)
	}
	if off.work.Draws != disabled.work.Draws || off.work.Passes != disabled.work.Passes || off.work.Created != disabled.work.Created {
		t.Errorf("a disabled studio changed the GPU work: %+v, without it %+v", disabled.work, off.work)
	}
	studio := shootBeauty(t, root, "studio-ibl-on", "studio-ibl-generate-pass", studioSphereProps(&scene.StudioIBLConfig{Enabled: true}))
	// The key softbox reflects in the upper left of the sphere, at (142, 66).
	key := image.Rect(122, 48, 162, 84)
	if n := litPixels(off.img, studio.img, key, 60); n < 100 {
		t.Errorf("the key light lit %d pixels of its spot on the sphere; want at least 100", n)
	}
	corners := []image.Rectangle{image.Rect(0, 0, 40, 40), image.Rect(280, 147, 320, 187)}
	for _, corner := range corners {
		if n := litPixels(off.img, studio.img, corner, 3); n != 0 {
			t.Errorf("the studio changed %d background pixels in %v", n, corner)
		}
	}
	// The maps are generated once: a steady frame creates nothing more than without them.
	if studio.work.Created > off.work.Created || studio.work.Passes != off.work.Passes || studio.work.Draws != off.work.Draws {
		t.Errorf("steady frame with the studio %+v, without it %+v", studio.work, off.work)
	}
	for _, preset := range []string{"sunset", "cyber-neon"} {
		other := shootBeauty(t, root, "studio-ibl-"+preset, "studio-ibl-generate-pass", studioSphereProps(&scene.StudioIBLConfig{Enabled: true, Preset: preset}))
		if n := differingPixels(studio.img, other.img, 16); n < 2000 {
			t.Errorf("preset %s differs from studio in %d pixels; want at least 2000", preset, n)
		}
	}
}
