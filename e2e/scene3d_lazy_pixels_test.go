//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

type lazyPixelStats struct {
	Width         int
	Height        int
	NonBlackCount int
	MaxLuma       float64
	MeanLuma      float64
	UniqueColors  int
}

func analyzeLazyPNG(t *testing.T, data []byte) lazyPixelStats {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("decode canvas png: %v", err)
	}
	b := img.Bounds()
	stats := lazyPixelStats{Width: b.Dx(), Height: b.Dy()}
	if stats.Width == 0 || stats.Height == 0 {
		t.Fatalf("empty canvas screenshot %dx%d", stats.Width, stats.Height)
	}
	seen := make(map[uint32]struct{}, 256)
	var sumLuma float64
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, bl, _ := img.At(x, y).RGBA()
			r8, g8, b8 := uint8(r>>8), uint8(g>>8), uint8(bl>>8)
			if r8 >= 12 || g8 >= 12 || b8 >= 12 {
				stats.NonBlackCount++
			}
			l := lumaAt(img, x, y)
			if l > stats.MaxLuma {
				stats.MaxLuma = l
			}
			sumLuma += l
			if len(seen) < 512 {
				key := (uint32(r8>>3) << 10) | (uint32(g8>>3) << 5) | uint32(b8>>3)
				seen[key] = struct{}{}
			}
		}
	}
	stats.MeanLuma = sumLuma / float64(stats.Width*stats.Height)
	stats.UniqueColors = len(seen)
	return stats
}

func assertCanvasPixelsRendered(t *testing.T, browser *browserPage, backend, label string) lazyPixelStats {
	t.Helper()
	deadline := time.Now().Add(45 * time.Second)
	var shot []byte
	var active string
	for time.Now().Before(deadline) {
		_ = browser.tryEval(`document.querySelector('[data-gosx-scene3d-mounted]')?.getAttribute('data-gosx-scene3d-backend')||''`, &active)
		if active == backend {
			var settled bool
			_ = browser.tryEval(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))`, &settled)
			if err := chromedp.Run(browser.ctx, chromedp.Screenshot("canvas", &shot, chromedp.ByQuery)); err == nil && len(shot) > 0 {
				stats := analyzeLazyPNG(t, shot)
				minNonBlack := (stats.Width * stats.Height) / 25
				if stats.NonBlackCount >= minNonBlack && stats.MaxLuma > 35 && stats.UniqueColors >= 6 {
					t.Logf("%s [%s]: %dx%d nonBlack=%d/%d maxLuma=%.1f meanLuma=%.1f colors=%d",
						label, backend, stats.Width, stats.Height, stats.NonBlackCount, stats.Width*stats.Height, stats.MaxLuma, stats.MeanLuma, stats.UniqueColors)
					return stats
				}
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	var lastStats lazyPixelStats
	if len(shot) > 0 {
		lastStats = analyzeLazyPNG(t, shot)
	}
	t.Fatalf("%s [%s]: timed out waiting for non-black pixels (activeBackend=%q stats=%+v pageErrors=%v console=%s)",
		label, backend, active, lastStats, browser.PageErrors(), browser.Console())
	return lastStats
}

func remountScene3DCycle(t *testing.T, browser *browserPage, mountID string, props map[string]any, cycle int) {
	t.Helper()
	rawProps, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	script := fmt.Sprintf(`(async () => {
		const el = document.getElementById(%q);
		if (!el) return "missing-mount";
		if (el.__gosxScene3DHandle && typeof el.__gosxScene3DHandle.dispose === "function") {
			el.__gosxScene3DHandle.dispose();
		}
		el.removeAttribute("data-gosx-scene3d-mounted");
		el.removeAttribute("data-gosx-scene3d-backend");
		const factory = window.__gosx_engine_factories && window.__gosx_engine_factories.GoSXScene3D;
		if (typeof factory !== "function") return "missing-factory";
		await factory({ mount: el, props: %s, emit: () => {}, signal: () => undefined });
		return "ok";
	})()`, mountID, string(rawProps))
	var status string
	browser.eval(t, script, &status)
	if status != "ok" {
		t.Fatalf("remount cycle %d failed: %s (pageErrors=%v console=%s)", cycle, status, browser.PageErrors(), browser.Console())
	}
}

func baseLazySceneProps(t *testing.T, backend string, extraNodes ...scene.Node) map[string]any {
	t.Helper()
	yes := true
	half := 0.5
	nodes := []scene.Node{
		scene.DirectionalLight{
			ID:         "sun",
			Color:      "#fff5e0",
			Intensity:  2.2,
			Direction:  scene.Vector3{X: -0.4, Y: -0.8, Z: -0.5},
			CastShadow: true,
		},
		scene.Mesh{
			ID:       "opaque-hero",
			Geometry: scene.SphereGeometry{Radius: 0.9, Segments: 24},
			Position: scene.Vector3{X: -0.75, Y: 0.25, Z: 0},
			Material: scene.StandardMaterial{Color: "#e6855c", Roughness: 0.35, Metalness: 0.05},
		},
		scene.Mesh{
			ID:       "glass-panel",
			Geometry: scene.BoxGeometry{Width: 1.4, Height: 1.4, Depth: 0.2},
			Position: scene.Vector3{X: 0.65, Y: 0.2, Z: 0.8},
			Material: scene.StandardMaterial{Color: "#48d1ff", Roughness: 0.18, Opacity: &half, BlendMode: scene.BlendAlpha},
		},
	}
	nodes = append(nodes, extraNodes...)
	props := scene.Props{
		Camera: scene.PerspectiveCamera{
			Position: scene.Vector3{X: 0, Y: 0.7, Z: 5.5},
			FOV:      55,
			Near:     0.1,
			Far:      100,
		},
		Environment: scene.Environment{
			AmbientColor:     "#3b4d70",
			AmbientIntensity: 0.45,
			SkyColor:         "#7cb4ff",
			SkyIntensity:     0.55,
			Exposure:         1.15,
		},
		Graph: scene.NewGraph(nodes...),
	}
	if backend == "webgl" {
		props.ForceWebGL, props.RequireWebGL = &yes, &yes
	} else {
		props.PreferWebGPU = &yes
		props.ElioVFX = &scene.ElioVFXConfig{Enabled: true, MaxParticles: 512}
		props.HairSSS = &scene.HairSSSConfig{Enabled: true, Subsurface: true, LTCAreaLights: true, ScatterRadius: 0.75}
		props.AreaLights = []scene.AreaLight{{
			ID:        "area-key",
			Position:  scene.Vector3{X: 1.2, Y: 1.8, Z: 2.5},
			Color:     "#ffd9b3",
			Intensity: 2.5,
			Width:     1.4,
			Height:    1.4,
		}}
		props.Environment.VolumetricFog = &scene.VolumetricFogConfig{
			Enabled:     true,
			BaseDensity: 0.04,
			Anisotropy:  0.35,
		}
		props.Environment.ElioVFX = props.ElioVFX
		props.Environment.HairSSS = props.HairSSS
		props.Environment.AreaLights = props.AreaLights
	}
	raw, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

// lazySceneEnvironment returns the environment inside marshaled props, where the
// engine reads it.
func lazySceneEnvironment(t *testing.T, props map[string]any) (sceneIR, environment map[string]any) {
	t.Helper()
	sceneIR, _ = props["scene"].(map[string]any)
	environment, ok := sceneIR["environment"].(map[string]any)
	if !ok {
		t.Fatalf("the props hold no scene environment: %v", props)
	}
	return sceneIR, environment
}

// recordPassLabels collects the labels of all encoded WebGPU passes, so that a
// test can tell a feature that drew from one that never ran.
const recordPassLabels = `
	window.__passLabels = new Set();
	if (typeof GPUCommandEncoder !== "undefined") for (const name of ["beginRenderPass", "beginComputePass"]) {
		const begin = GPUCommandEncoder.prototype[name];
		GPUCommandEncoder.prototype[name] = function(desc) {
			if (desc && desc.label) window.__passLabels.add(desc.label);
			return begin.apply(this, arguments);
		};
	}
`

// requirePass waits until the page has encoded the pass and then drawn 30 frames.
func requirePass(t *testing.T, browser *browserPage, label string) {
	t.Helper()
	var seen []string
	browser.eval(t, fmt.Sprintf(`(async () => {
		const until = performance.now() + 60000;
		while (!window.__passLabels.has(%q) && performance.now() < until) await new Promise((r) => setTimeout(r, 50));
		for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(r));
		return Array.from(window.__passLabels);
	})()`, label), &seen)
	if !slices.Contains(seen, label) {
		t.Fatalf("no %s pass was encoded; passes=%v pageErrors=%v console=%s", label, seen, browser.PageErrors(), browser.Console())
	}
}

func TestScene3DLazyPixels(t *testing.T) {
	root := e2eRepoRoot(t)

	t.Run("webgpu_volumetrics_vfx_wboit_hairsss_remount_3x", func(t *testing.T) {
		props := baseLazySceneProps(t, "webgpu")
		sceneIR, environment := lazySceneEnvironment(t, props)
		sceneIR["postEffects"] = []map[string]any{
			{"kind": "wboit"},
			{"kind": "volumetrics", "density": 0.04, "absorption": 0.01, "anisotropy": 0.35},
		}
		environment["elioVFX"].(map[string]any)["emitCount"] = 96

		initScript := recordPassLabels + `
			window.__gosx_scene3d_render_truth = true;
			window.__wgpuErrors = [];
			if (typeof GPUDevice !== "undefined" && GPUDevice.prototype && GPUDevice.prototype.createShaderModule) {
				const origSM = GPUDevice.prototype.createShaderModule;
				GPUDevice.prototype.createShaderModule = function(desc) {
					const mod = origSM.call(this, desc);
					if (mod && typeof mod.getCompilationInfo === "function") {
						mod.getCompilationInfo().then((info) => {
							for (const m of (info && info.messages) || []) {
								if (m && m.type === "error") {
									const text = "[wgsl " + (desc && desc.label) + ":" + m.lineNum + ":" + m.linePos + "] " + m.message;
									window.__wgpuErrors.push(text);
									console.error(text);
								}
							}
						}).catch(() => {});
					}
					return mod;
				};
			}
			if (typeof GPUCommandEncoder !== "undefined" && GPUCommandEncoder.prototype && GPUCommandEncoder.prototype.beginRenderPass) {
				const origBRP = GPUCommandEncoder.prototype.beginRenderPass;
				GPUCommandEncoder.prototype.beginRenderPass = function(desc) {
					const st = (new Error("open-pass:" + (desc && desc.label || "unlabeled"))).stack;
					const rp = origBRP.call(this, desc);
					window.__openPasses = window.__openPasses || new Set();
					window.__openPasses.add(st);
					const origEnd = rp.end.bind(rp);
					rp.end = function(...a) { window.__openPasses.delete(st); return origEnd(...a); };
					return rp;
				};
				const origFinish = GPUCommandEncoder.prototype.finish;
				GPUCommandEncoder.prototype.finish = function(...a) {
					if (window.__openPasses && window.__openPasses.size) {
						console.error("[open-passes-at-finish]", Array.from(window.__openPasses).join("\n---\n"));
					}
					return origFinish.apply(this, a);
				};
			}
			if (typeof GPUAdapter !== "undefined" && GPUAdapter.prototype && GPUAdapter.prototype.requestDevice) {
				const orig = GPUAdapter.prototype.requestDevice;
				GPUAdapter.prototype.requestDevice = async function(...args) {
					const dev = await orig.apply(this, args);
					if (dev && dev.addEventListener) {
						dev.addEventListener("uncapturederror", (ev) => {
							window.__wgpuErrors.push(String(ev && ev.error ? (ev.error.message || ev.error) : "uncapturederror"));
						});
					}
					return dev;
				};
			}
		`
		const mountID = "lazy-wgpu"
		url := renderUpgradeServer(t, root, renderUpgradePage(t, mountID, 320, 240, props))
		browser := renderUpgradeBrowser(t, "webgpu", 320, 240, initScript)
		browser.navigate(t, url+"/")

		for _, pass := range []string{"gosx-wboit-resolve", "gosx-volumetrics-composite", "gosx-elio-vfx-render-pass", "gosx-hair-sss-ltc-area-lights"} {
			requirePass(t, browser, pass)
		}
		assertCanvasPixelsRendered(t, browser, "webgpu", "initial")
		for cycle := 1; cycle <= 3; cycle++ {
			remountScene3DCycle(t, browser, mountID, props, cycle)
			assertCanvasPixelsRendered(t, browser, "webgpu", fmt.Sprintf("remount-%d", cycle))
		}

		var wgpuErrs []string
		browser.eval(t, `window.__wgpuErrors || []`, &wgpuErrs)
		if len(wgpuErrs) > 0 {
			t.Fatalf("unexpected WebGPU validation errors: %v", wgpuErrs)
		}
		if errs := browser.PageErrors(); len(errs) > 0 {
			t.Fatalf("unexpected page errors: %v", errs)
		}
		if con := browser.Console(); strings.Contains(con, "WGSL") && strings.Contains(strings.ToLower(con), "error") {
			t.Fatalf("unexpected WebGPU shader error in console: %s", con)
		}
	})

	t.Run("webgl2_ubo_selena_v3_remount_3x", func(t *testing.T) {
		selenaMat := scene.CustomMaterial{
			StandardMaterial: scene.StandardMaterial{Color: "#ffb86c", Roughness: 0.28, Metalness: 0.15},
			ShaderBackend:    "selena",
			ShaderLayout: map[string]any{
				"kind":          "surface",
				"schemaVersion": "selena.descriptor.v1",
				"surface": map[string]any{
					"abi":      "selena.surface.v3",
					"function": "selenaSurface",
					"outputs":  []string{},
					"overrides": []map[string]any{{
						"name":    "SELENA_V3_COLOR_GAIN",
						"stage":   "fragment",
						"default": 1.0,
					}},
				},
				"uniformBlock": map[string]any{"fields": []any{}, "size": 0},
			},
			FragmentGLSL: `
struct SelenaSurfaceGeo {
  vec3 worldPos;
  vec3 worldNormal;
  vec2 uv;
  vec3 tangent;
  vec3 bitangent;
  vec3 viewDir;
  vec4 color;
};
struct SelenaSurface {
  vec3 baseColor;
  float alpha;
  vec3 normal;
  float roughness;
  float metallic;
  float occlusion;
  vec3 emissive;
  float clearcoat;
  float clearcoatRoughness;
  float sheen;
  float transmission;
};
SelenaSurface selenaSurface(SelenaSurfaceGeo selenaGeo) {
  SelenaSurface s;
  s.baseColor = clamp(vec3(0.42, 0.24, 0.08) * float(SELENA_V3_COLOR_GAIN), vec3(0.0), vec3(1.0));
  s.alpha = 1.0;
  s.normal = normalize(selenaGeo.worldNormal);
  s.roughness = 0.28;
  s.metallic = 0.15;
  s.occlusion = 1.0;
  s.emissive = vec3(0.18, 0.08, 0.02);
  s.clearcoat = 0.2;
  s.clearcoatRoughness = 0.15;
  s.sheen = 0.0;
  s.transmission = 0.0;
  return s;
}
`,
		}
		props := baseLazySceneProps(t, "webgl", scene.Mesh{
			ID:       "selena-v3-orb",
			Geometry: scene.SphereGeometry{Radius: 0.75, Segments: 20},
			Position: scene.Vector3{X: 0, Y: 1.15, Z: 0.2},
			Material: selenaMat,
		})
		if mats, ok := props["materials"].([]any); ok {
			for _, rawMat := range mats {
				if m, ok := rawMat.(map[string]any); ok && m["shaderBackend"] == "selena" {
					m["overrideConstants"] = map[string]any{"SELENA_V3_COLOR_GAIN": 1.55}
				}
			}
		}

		const mountID = "lazy-webgl"
		url := renderUpgradeServer(t, root, renderUpgradePage(t, mountID, 320, 240, props))
		browser := renderUpgradeBrowser(t, "webgl", 320, 240, `window.__gosx_scene3d_render_truth = true;`)
		browser.navigate(t, url+"/")

		assertCanvasPixelsRendered(t, browser, "webgl", "initial")
		for cycle := 1; cycle <= 3; cycle++ {
			remountScene3DCycle(t, browser, mountID, props, cycle)
			assertCanvasPixelsRendered(t, browser, "webgl", fmt.Sprintf("remount-%d", cycle))
		}

		if errs := browser.PageErrors(); len(errs) > 0 {
			t.Fatalf("unexpected WebGL2 page errors: %v", errs)
		}
		con := browser.Console()
		for _, bad := range []string{"compile fail", "link fail", "Selena surface"} {
			if strings.Contains(con, bad) && strings.Contains(strings.ToLower(con), "fail") {
				t.Fatalf("unexpected WebGL2 shader compile/link failure (%q): %s", bad, con)
			}
		}
	})
}

// TestScene3DLazyFeaturesOnWebGPU runs each optional feature on its own. A fault
// in one makes the renderer fall back to WebGL2, and another feature in the same
// scene can hide it. Each must also change the picture: a pass that runs can
// still draw nothing. The visibility buffer is the exception: it replaces how
// surfaces are drawn and must look like forward drawing.
func TestScene3DLazyFeaturesOnWebGPU(t *testing.T) {
	root := e2eRepoRoot(t)
	// ready says when the picture is worth comparing: particles need some frames
	// to spread, and a slow machine draws few. The last picture counts.
	shootUntil := func(t *testing.T, ready func(image.Image) bool, key, pass string, config any, init ...string) image.Image {
		props := baseLazySceneProps(t, "webgpu")
		sceneIR, environment := lazySceneEnvironment(t, props)
		for _, other := range []string{"volumetricFog", "elioVFX", "hairSSS", "areaLights"} {
			delete(environment, other)
		}
		// The visibility buffer leaves a subsurface material to the forward pass.
		if key != "visBuffer" && key != "forwardOnly" {
			sceneIR["objects"].([]any)[0].(map[string]any)["subsurface"] = 1
		}
		// Dim the other lights, so an area light shows.
		environment["ambientIntensity"], environment["skyIntensity"] = 0.1, 0.1
		if key != "" {
			environment[key] = config
		}
		browser := renderUpgradeBrowser(t, "webgpu", 320, 240, recordPassLabels+strings.Join(init, ""))
		browser.navigate(t, renderUpgradeServer(t, root, renderUpgradePage(t, "lazy-feature", 320, 240, props))+"/")
		if pass != "" {
			requirePass(t, browser, pass)
		}
		assertCanvasPixelsRendered(t, browser, "webgpu", "feature "+key)
		for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(250 * time.Millisecond) {
			img, err := png.Decode(bytes.NewReader(browser.screenshotElement(t, "canvas")))
			if err != nil {
				t.Fatal(err)
			}
			if ready(img) || time.Now().After(deadline) {
				return img
			}
		}
	}
	shoot := func(t *testing.T, key, pass string, config any, init ...string) image.Image {
		return shootUntil(t, func(image.Image) bool { return true }, key, pass, config, init...)
	}
	plain := shoot(t, "", "", nil)
	// The comparisons below need two loads of one scene to give the same picture.
	if changed := differingPixels(plain, shoot(t, "", "", nil), 1); changed != 0 {
		t.Fatalf("%d pixels differ between two loads of the same scene", changed)
	}

	enabled := map[string]any{"enabled": true}
	areaLight := func(direction scene.Vector3) []scene.AreaLight {
		return []scene.AreaLight{{ID: "key", Position: scene.Vector3{X: -1.5, Y: 1.8, Z: 2.5}, Direction: direction, Color: "#ffd9b3", Intensity: 6, Width: 1.4, Height: 1.4}}
	}
	for _, feature := range []struct {
		name, key, pass string
		config          any
		same            bool
	}{
		{"gi", "gi", "gosx-gi-gi-composite-hdr", enabled, false},
		{"path-tracer", "pathTracer", "gosx-pt-pt-accumulate", enabled, false},
		{"subsurface", "hairSSS", "gosx-hair-sss-sss-vert", map[string]any{"enabled": true, "subsurface": true, "scatterRadius": 40}, false},
		{"area-light", "areaLights", "gosx-hair-sss-ltc-area-lights", areaLight(scene.Vector3{X: 0.75, Y: -1.55, Z: -2.5}), false},
		{"area-light-facing-away", "areaLights", "gosx-hair-sss-ltc-area-lights", areaLight(scene.Vector3{X: -0.75, Y: 1.55, Z: 2.5}), true},
		{"particles", "elioVFX", "gosx-elio-vfx-render-pass", map[string]any{"enabled": true, "maxParticles": 512, "emitCount": 48}, false},
		{"temporal-upscaling", "taau", "gosx-taau-rcas", map[string]any{"enabled": true, "renderScale": 0.67}, false},
		// Nothing in this scene receives a cast shadow, so only the pass is checked.
		{"virtual-shadow-maps", "vsm", "gosx-vsm-dirty-pages-raster", enabled, true},
	} {
		t.Run(feature.name, func(t *testing.T) {
			changes := func(img image.Image) bool { return feature.same || differingPixels(plain, img, 1) >= 10 }
			changed := differingPixels(plain, shootUntil(t, changes, feature.key, feature.pass, feature.config), 1)
			t.Logf("%d pixels changed", changed)
			// Two loads match exactly, so a few pixels already are a real change.
			if visible := changed >= 10; visible == feature.same {
				t.Errorf("%d pixels differ from the scene without the feature; want same=%v", changed, feature.same)
			}
		})
	}
	// Matching the forward image proves nothing by itself: forward drawing
	// left on screen matches too. So paint the visibility buffer's shading
	// output magenta and require the picture to show it.
	t.Run("visibility-buffer", func(t *testing.T) {
		const pass = "gosx-visbuffer-deferred-pbr"
		total := plain.Bounds().Dx() * plain.Bounds().Dy()
		plain := shoot(t, "forwardOnly", "", nil)
		differs := differingPixels(plain, shoot(t, "visBuffer", pass, enabled), 14)
		painted := differingPixels(plain, shoot(t, "visBuffer", pass, enabled, paintVisBufferShading), 14)
		t.Logf("%d pixels differ; %d come from the visibility buffer", differs, painted)
		if differs > total/100 {
			t.Errorf("%d of %d pixels differ from forward drawing", differs, total)
		}
		// The only opaque mesh is a sphere with a radius near 30 pixels, about
		// 2800 pixels; the glass panel and the background stay forward.
		if painted < 2300 || painted > 3400 {
			t.Errorf("the visibility buffer draws %d of %d pixels, want the opaque sphere", painted, total)
		}
	})
}

const paintVisBufferShading = `
	{
		const create = GPUDevice.prototype.createShaderModule;
		GPUDevice.prototype.createShaderModule = function(descriptor) {
			if (descriptor.code.includes("fn vbShade(")) {
				descriptor = Object.assign({}, descriptor, { code: descriptor.code.replace("vec4f(min(hdr, vec3f(65000.0)), 1.0)", "vec4f(1.0, 0.0, 1.0, 1.0)") });
			}
			return create.call(this, descriptor);
		};
	}
`
