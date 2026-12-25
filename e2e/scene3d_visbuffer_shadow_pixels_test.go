//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"image"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"testing"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

// visShadowScene looks straight down at two ground slabs. A block floats over
// each and a 45 degree sun throws its shadow to the right. The left slab
// receives shadows; the right slab does not.
func visShadowScene(t *testing.T, castShadow bool, feature map[string]any) map[string]any {
	t.Helper()
	yes, no := true, false
	ground := func(id string, x float64, receive bool) scene.Mesh {
		return scene.Mesh{ID: id, Position: scene.Vector3{X: x, Y: -0.25}, ReceiveShadow: receive,
			Geometry: scene.BoxGeometry{Width: 3.9, Height: 0.5, Depth: 6},
			Material: scene.StandardMaterial{Color: "#d8d2c4", Roughness: 0.8}}
	}
	block := func(id string, x float64) scene.Mesh {
		return scene.Mesh{ID: id, Position: scene.Vector3{X: x, Y: 1.2}, CastShadow: true,
			Geometry: scene.BoxGeometry{Width: 1.1, Height: 0.3, Depth: 2.2},
			Material: scene.StandardMaterial{Color: "#e6855c", Roughness: 0.6}}
	}
	props := scene.Props{
		Width: 320, Height: 240, Background: "#000000", AutoRotate: &no, PreferWebGPU: &yes,
		Camera: scene.PerspectiveCamera{Position: scene.Vector3{Y: 8, Z: 0.001}, Rotation: scene.Euler{X: -math.Pi / 2}, FOV: 55, Near: 0.1, Far: 30},
		Environment: scene.Environment{AmbientColor: "#8a8a8a", AmbientIntensity: 0.4,
			SkyColor: "#b0c4e0", SkyIntensity: 0.25, GroundColor: "#554433", GroundIntensity: 0.25},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#fff5e0", Intensity: 1.6, Direction: scene.Vector3{X: 1, Y: -1},
				CastShadow: castShadow, ShadowSize: 1024, ShadowCascades: 3, ShadowBias: 0.004},
			ground("receiving", -2.05, true), ground("plain", 2.05, false),
			block("caster-left", -2.9), block("caster-right", 1.2),
		),
	}
	raw, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if len(feature) > 0 {
		_, environment := lazySceneEnvironment(t, m)
		for key, value := range feature {
			environment[key] = value
		}
	}
	return m
}

const recordWGPUErrors = recordPassLabels + `
	window.__wgpuErrors = [];
	window.__wgpuTextureSizes = {}; // of the latest texture with each label
	if (typeof GPUAdapter !== "undefined") {
		const request = GPUAdapter.prototype.requestDevice;
		GPUAdapter.prototype.requestDevice = async function(...args) {
			const device = await request.apply(this, args);
			window.__wgpuDevice = device;
			device.addEventListener("uncapturederror", (ev) => window.__wgpuErrors.push(String(ev.error && ev.error.message)));
			const createTexture = device.createTexture;
			device.createTexture = function(descriptor) {
				const texture = createTexture.call(this, descriptor);
				window.__wgpuTextureSizes[texture.label] = [texture.width, texture.height];
				return texture;
			};
			return device;
		};
	}
`

// shootWebGPUScene renders props on WebGPU, waits for the passes, and returns
// the canvas. A validation error fails the test. GOSX_SHOT_DIR keeps the image.
func shootWebGPUScene(t *testing.T, root, name string, props map[string]any, passes ...string) image.Image {
	t.Helper()
	img, _ := openWebGPUScene(t, root, name, props, passes...)
	return img
}

// openWebGPUScene is shootWebGPUScene that also returns the live page.
func openWebGPUScene(t *testing.T, root, name string, props map[string]any, passes ...string) (image.Image, *browserPage) {
	t.Helper()
	return openWebGPUSceneWithAssets(t, root, name, props, nil, passes...)
}

func openWebGPUSceneWithAssets(t *testing.T, root, name string, props map[string]any, assets map[string][]byte, passes ...string) (image.Image, *browserPage) {
	t.Helper()
	width, height := 320, 240
	if w, ok := props["width"].(float64); ok {
		width, height = int(w), int(props["height"].(float64))
	}
	browser := renderUpgradeBrowser(t, "webgpu", width, height, recordWGPUErrors)
	if width > 320 { // the whole canvas must be on screen to be shot
		if err := chromedp.Run(browser.ctx, chromedp.EmulateViewport(int64(width+40), int64(height+40))); err != nil {
			t.Fatal(err)
		}
	}
	browser.navigate(t, renderUpgradeServerWithAssets(t, root, renderUpgradePage(t, "feature-shot", width, height, props), assets)+"/")
	for _, pass := range passes {
		requirePass(t, browser, pass)
	}
	return shootWebGPUPage(t, browser, name), browser
}

// shootWebGPUPage takes a picture of an open scene once it has settled.
func shootWebGPUPage(t *testing.T, browser *browserPage, name string) image.Image {
	t.Helper()
	// With no pass to wait for, the scene may not have mounted yet.
	var settled bool
	browser.eval(t, `(async () => {
		const until = performance.now() + 60000;
		while (!document.querySelector('[data-gosx-scene3d-mounted][data-gosx-scene3d-backend]') && performance.now() < until) await new Promise((r) => setTimeout(r, 50));
		for (let i = 0; i < 40; i++) await new Promise((r) => requestAnimationFrame(r));
		// Animation frames go on while a slow GPU is still at the first picture.
		await window.__wgpuDevice?.queue.onSubmittedWorkDone();
		for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r));
		return true;
	})()`, &settled)
	var backend string
	browser.eval(t, `document.querySelector('[data-gosx-scene3d-mounted]')?.getAttribute('data-gosx-scene3d-backend')||''`, &backend)
	shot := browser.screenshotElement(t, "canvas")
	if dir := os.Getenv("GOSX_SHOT_DIR"); dir != "" {
		if err := os.WriteFile(filepath.Join(dir, name+".png"), shot, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var errs []string
	browser.eval(t, `window.__wgpuErrors || []`, &errs)
	if backend != "webgpu" || len(errs) > 0 || len(browser.PageErrors()) > 0 {
		t.Fatalf("%s: backend=%q validation=%v pageErrors=%v console=%s", name, backend, errs, browser.PageErrors(), browser.Console())
	}
	img, err := png.Decode(bytes.NewReader(shot))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

// The visibility buffer must shade and shadow the scene like the normal
// renderer, with virtual shadow maps off and on.
func TestScene3DVisBufferShadowPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	enabled := map[string]any{"enabled": true}
	normal := shootWebGPUScene(t, root, "normal", visShadowScene(t, true, nil))
	unshadowed := shootWebGPUScene(t, root, "normal-unshadowed", visShadowScene(t, false, nil))
	total := normal.Bounds().Dx() * normal.Bounds().Dy()
	if shadowed := differingPixels(normal, unshadowed, 16); shadowed < total/40 {
		t.Fatalf("the scene casts too little shadow to compare: %d of %d pixels", shadowed, total)
	}
	for _, variant := range []struct {
		name    string
		feature map[string]any
		pass    string
	}{
		{"csm", map[string]any{"visBuffer": enabled}, "gosx-visbuffer-cascade-shadow"},
		{"vsm", map[string]any{"visBuffer": enabled, "vsm": enabled}, "gosx-visbuffer-vsm-shadow"},
	} {
		t.Run(variant.name, func(t *testing.T) {
			got := shootWebGPUScene(t, root, variant.name, visShadowScene(t, true, variant.feature),
				"gosx-visbuffer-deferred-pbr", variant.pass)
			// Silhouettes and shadow edges may differ by a pixel; flat areas may not.
			differs := differingPixels(normal, got, 14)
			t.Logf("%d of %d pixels differ from the normal renderer", differs, total)
			if differs > total*3/100 {
				t.Errorf("%d of %d pixels differ from the normal renderer; want under 3%%", differs, total)
			}
		})
	}
}

// Where a surface's edge lies over another surface's shadow, the pixels on the
// edge stay shaded: no light fringe around the block.
func TestScene3DVisBufferShadowedEdgePixels(t *testing.T) {
	root := e2eRepoRoot(t)
	edge := func(feature map[string]any) map[string]any {
		yes, no := true, false
		raw, err := json.Marshal(scene.Props{
			Width: 320, Height: 240, Background: "#000000", AutoRotate: &no, PreferWebGPU: &yes,
			Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 8, Z: 0.001}, Rotation: scene.Euler{X: -math.Pi / 2}, FOV: 55, Near: 0.1, Far: 30},
			Environment: scene.Environment{AmbientColor: "#8a8a8a", AmbientIntensity: 0.3},
			PostFX:      scene.PostFX{Effects: []scene.PostEffect{scene.Tonemap{}}},
			Graph: scene.NewGraph(
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: 1, Y: -1},
					CastShadow: true, ShadowSize: 2048, ShadowCascades: 3, ShadowBias: 0.004},
				scene.Mesh{ID: "ground", Position: scene.Vector3{Y: -0.25}, ReceiveShadow: true,
					Geometry: scene.BoxGeometry{Width: 8, Height: 0.5, Depth: 6},
					Material: scene.StandardMaterial{Color: "#d8d2c4", Roughness: 0.8}},
				// Low enough that its shadow begins under its right edge.
				scene.Mesh{ID: "block", Position: scene.Vector3{X: -0.8, Y: 0.8}, Rotation: scene.Euler{Y: 0.2}, CastShadow: true,
					Geometry: scene.BoxGeometry{Width: 2.4, Height: 0.2, Depth: 3},
					Material: scene.StandardMaterial{Color: "#506070", Roughness: 0.9}},
			),
		})
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		_, environment := lazySceneEnvironment(t, m)
		for key, value := range feature {
			environment[key] = value
		}
		return m
	}
	normal := shootWebGPUScene(t, root, "shadowed-edge-normal", edge(nil))
	got := shootWebGPUScene(t, root, "shadowed-edge-visbuffer", edge(map[string]any{"visBuffer": map[string]any{"enabled": true}}), "gosx-visbuffer-cascade-shadow")
	// The block's right edge and the shadow beside it.
	fringe := 0
	for y := 70; y < 170; y++ {
		for x := 140; x < 200; x++ {
			if pixel8(got, x, y)[1] > pixel8(normal, x, y)[1]+20 {
				fringe++
			}
		}
	}
	t.Logf("%d pixels along the edge are lighter than ordinary drawing", fringe)
	if fringe > 4 {
		t.Errorf("%d pixels along the edge are lighter than ordinary drawing", fringe)
	}
}
