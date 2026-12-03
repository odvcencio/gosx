//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

const displayWedgeTile = 40

var displayWedgeLevels = []float64{0, .0002, .001, .003, .0031308, .004, .01, .05, .18, .5, 1, 4}
var displayWedgeColors = [][3]float64{{1, 1, 1}, {1, 0, 0}, {0, 1, 0}, {0, 0, 1}, {1, .5, .12}}

// DisplayWedge uses emissive patches to feed known linear radiance through the
// regular PBR pipeline without a light, BRDF, or texture changing the inputs.
func displayWedge(t *testing.T, backend, mode string, post bool) map[string]any {
	t.Helper()
	columns, rows := len(displayWedgeLevels), len(displayWedgeColors)
	left, top := -float64(columns)/2, float64(rows)/2
	nodes := make([]scene.Node, 0, columns*rows)
	for row, color := range displayWedgeColors {
		for col, level := range displayWedgeLevels {
			nodes = append(nodes, scene.Mesh{
				ID:       fmt.Sprintf("patch-%d-%d", row, col),
				Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: .04},
				Position: scene.Vec3(left+float64(col)+.5, top-float64(row)-.5, 0),
				Material: scene.StandardMaterial{Color: "#000000", Roughness: 1, Emissive: level, EmissiveColor: &color},
			})
		}
	}
	props := scene.Props{
		Width: columns * displayWedgeTile, Height: rows * displayWedgeTile, Background: "#000000",
		Responsive: scene.Bool(false), AutoRotate: scene.Bool(false), AdaptivePostFX: scene.Bool(false),
		MaxDevicePixelRatio: 1, MSAASamples: 1,
		OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 4), Left: left, Right: -left, Top: top, Bottom: -top, Near: .1, Far: 10},
		Environment:        scene.Environment{ToneMapping: mode, Exposure: 1},
		Graph:              scene.NewGraph(nodes...),
	}
	if backend == "webgpu" {
		props.PreferWebGPU = scene.Bool(true)
	} else {
		props.ForceWebGL, props.RequireWebGL = scene.Bool(true), scene.Bool(true)
	}
	if post {
		// Give the material path a different curve so a bypassed post pass
		// cannot satisfy the reference for the requested post curve.
		props.Environment.ToneMapping = "filmic"
		if mode == "filmic" {
			props.Environment.ToneMapping = "linear"
		}
		curves := map[string]scene.TonemapMode{
			"linear": scene.TonemapACES, // replaced with the wire's linear mode below
			"aces":   scene.TonemapACES, "reinhard": scene.TonemapReinhard,
			"filmic": scene.TonemapFilmic, "gt": scene.TonemapGT,
		}
		props.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.Tonemap{Mode: curves[mode], Exposure: 1, Contrast: 1}}}
	}
	data, err := props.MarshalJSON()
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(data, &wire); err != nil {
		t.Fatal(err)
	}
	retainedScene := wire["scene"].(map[string]any)
	if !post {
		// Go lowers a legacy environment curve to the HDR chain. Suppress
		// that generated pass here to exercise the direct material shader.
		delete(retainedScene, "postEffects")
		delete(retainedScene, "postFXMaxPixels")
	} else if mode == "linear" {
		retainedScene["postEffects"].([]any)[0].(map[string]any)["mode"] = "linear"
	}
	return wire
}

// A hosted browser can execute WebGPU shaders even when its native swapchain
// is unavailable. Read the actual presentation attachment on that same GPU.
const displayWedgeWebGPUTarget = `(() => {
  const getContext = HTMLCanvasElement.prototype.getContext;
  const targets = new WeakMap();
  HTMLCanvasElement.prototype.getContext = function(kind, ...args) {
    if (kind !== 'webgpu') return getContext.call(this, kind, ...args);
    if (!targets.has(this)) {
      const canvas = this;
      let config, texture;
      targets.set(canvas, {
        canvas,
        configure(next) { config = next; this.unconfigure(); },
        unconfigure() { texture?.destroy(); texture = null; },
        getCurrentTexture() {
          if (!texture || texture.width !== canvas.width || texture.height !== canvas.height) {
            this.unconfigure();
            texture = config.device.createTexture({size: [canvas.width, canvas.height], format: config.format,
              usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC});
          }
          return texture;
        },
        async sample(tile) {
          if (!texture || !['rgba8unorm', 'bgra8unorm'].includes(texture.format)) throw Error('expected an SDR presentation attachment');
          const {device} = config;
          const stride = Math.ceil(texture.width * 4 / 256) * 256;
          const buffer = device.createBuffer({size: stride * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
          try {
            const encoder = device.createCommandEncoder();
            encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow: stride}, [texture.width, texture.height]);
            device.queue.submit([encoder.finish()]);
            await buffer.mapAsync(GPUMapMode.READ);
            const data = new Uint8Array(buffer.getMappedRange());
            const samples = [];
            for (let y = tile / 2; y < texture.height; y += tile) {
              for (let x = tile / 2; x < texture.width; x += tile) {
                const i = y * stride + 4*x;
                samples.push(texture.format === 'bgra8unorm' ? [data[i+2], data[i+1], data[i]] : [data[i], data[i+1], data[i+2]]);
              }
            }
            return samples;
          } finally { buffer.destroy(); }
        },
      });
    }
    return targets.get(this);
  };
  window.sampleDisplayWedge = (tile, selector = '#wedge canvas') => targets.get(document.querySelector(selector)).sample(tile);
})();`

func displayWedgeReference(radiance float64, mode string) int {
	color := radiance
	switch mode {
	case "aces":
		color = (color * (2.51*color + .03)) / (color*(2.43*color+.59) + .14)
	case "reinhard":
		color /= 1 + color
	case "gt":
		// The fixture uses GT at contrast 1. The pixel dither can move the
		// rounded result by one code, which the assertion already allows.
		const middle, shoulderStart = .22, .22 + .78*.4
		if color >= shoulderStart {
			color = 1 - (1-shoulderStart)*math.Exp(-(color-shoulderStart)/(1-shoulderStart))
		} else {
			t := min(1, color/middle)
			toe := middle * math.Pow(color/middle, 1.33)
			linearWeight := t * t * (3 - 2*t)
			color = toe*(1-linearWeight) + color*linearWeight
		}
	case "filmic":
		x := max(0, color-.004)
		color = x * (6.2*x + .5) / (x*(6.2*x+1.7) + .06)
		return int(math.Round(min(1, color) * 255))
	}
	color = min(1, color)
	if color <= .0031308 {
		color *= 12.92
	} else {
		color = 1.055*math.Pow(color, 1/2.4) - .055
	}
	return int(math.Round(color * 255))
}

func TestScene3DDisplayWedge(t *testing.T) {
	root := e2eRepoRoot(t)
	columns, rows := len(displayWedgeLevels), len(displayWedgeColors)
	width, height := columns*displayWedgeTile, rows*displayWedgeTile
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			flags := map[string]any{"use-gl": "angle", "use-angle": "swiftshader", "enable-unsafe-swiftshader": true}
			init := `window.__gosx_scene3d_render_truth = true;`
			if backend == "webgpu" {
				flags["enable-unsafe-webgpu"] = true
				flags["use-webgpu-adapter"] = "swiftshader"
				init += displayWedgeWebGPUTarget
			}
			browser := newBrowserPage(t, e2eChromePath(t), flags, width+80, height+80, init, 2*time.Minute)
			for _, mode := range []string{"linear", "reinhard", "aces", "filmic", "gt"} {
				for _, path := range []string{"direct", "post"} {
					if mode == "gt" && path == "direct" {
						continue
					}
					t.Run(mode+"/"+path, func(t *testing.T) {
						props := displayWedge(t, backend, mode, path == "post")
						url := renderUpgradeServer(t, root, renderUpgradePage(t, "wedge", width, height, props))
						browser.navigate(t, url+"/")
						browser.waitFor(t, fmt.Sprintf(`(() => {
  const mount = document.getElementById('wedge');
  const stats = mount.__gosxScene3DHandle?.getFrameStats();
  return mount.dataset.gosxScene3dBackend === %q && stats?.completeFrames > 0 && stats.failedResources === 0;
})()`, backend), 10*time.Second, "complete "+backend+" "+path+" frame")
						var dispatch struct {
							Count int
							Chain string
						}
						browser.eval(t, `(() => {
  const state = document.getElementById('wedge').dataset;
  return {Count: Number(state.gosxScene3dRenderPostDispatched || 0), Chain: state.gosxScene3dRenderPostChain || ''};
})()`, &dispatch)
						wantDispatch := 0
						if path == "post" {
							wantDispatch = 1
						}
						if dispatch.Count != wantDispatch {
							t.Fatalf("%s path dispatched %d post effects: %s", path, dispatch.Count, dispatch.Chain)
						}
						var samples [][3]int
						if backend == "webgpu" {
							browser.eval(t, fmt.Sprintf("window.sampleDisplayWedge(%d)", displayWedgeTile), &samples)
						} else {
							img, err := png.Decode(bytes.NewReader(browser.screenshotElement(t, "#wedge canvas")))
							if err != nil {
								t.Fatal(err)
							}
							if img.Bounds().Dx() != width || img.Bounds().Dy() != height {
								t.Fatalf("unexpected wedge size %v, want %dx%d", img.Bounds(), width, height)
							}
							for y := displayWedgeTile / 2; y < height; y += displayWedgeTile {
								for x := displayWedgeTile / 2; x < width; x += displayWedgeTile {
									r, g, b, _ := img.At(x, y).RGBA()
									samples = append(samples, [3]int{int(r >> 8), int(g >> 8), int(b >> 8)})
								}
							}
						}
						if len(samples) != columns*rows {
							t.Fatalf("sampled %d patches, want %d", len(samples), columns*rows)
						}
						retainPostPixels(t, backend+"-"+mode+"-"+path, samples)
						for row, color := range displayWedgeColors {
							for col, level := range displayWedgeLevels {
								for channel, factor := range color {
									radiance := factor * level
									got := samples[row*columns+col][channel]
									want := displayWedgeReference(radiance, mode)
									if got < want-1 || got > want+1 {
										t.Fatalf("patch (%d,%d) channel %d at %.7f linear: code %d, want %d ±1", row, col, channel, radiance, got, want)
									}
								}
							}
						}
					})
				}
			}
		})
	}
}

// GOSX_RENDER_OUT retains real presentation samples. Baseline comparison is
// exact unless GOSX_POSTFX_BASELINE_TOLERANCE=1 explicitly permits one 8-bit
// rounding step; the log still reports every changed channel and maximum delta.
func retainPostPixels(t *testing.T, name string, samples [][3]int) {
	t.Helper()
	data, err := json.Marshal(samples)
	if err != nil {
		t.Fatal(err)
	}
	// Retain failed comparisons too, so the evidence survives an assertion.
	if out := os.Getenv("GOSX_RENDER_OUT"); out != "" {
		if err := os.MkdirAll(out, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(out, name+".json"), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if baseline := os.Getenv("GOSX_POSTFX_BASELINE"); baseline != "" {
		before, err := os.ReadFile(filepath.Join(baseline, name+".json"))
		if err != nil {
			t.Fatal(err)
		}
		var previous [][3]int
		if err := json.Unmarshal(before, &previous); err != nil {
			t.Fatal(err)
		}
		if len(previous) != len(samples) {
			t.Fatalf("%s: baseline has %d samples, got %d", name, len(previous), len(samples))
		}
		tolerance := 0
		switch os.Getenv("GOSX_POSTFX_BASELINE_TOLERANCE") {
		case "", "0":
		case "1":
			tolerance = 1
		default:
			t.Fatal("GOSX_POSTFX_BASELINE_TOLERANCE must be 0 or 1")
		}
		changed, maximum := 0, 0
		for i, pixel := range samples {
			for channel, value := range pixel {
				delta := value - previous[i][channel]
				if delta < 0 {
					delta = -delta
				}
				if delta != 0 {
					changed++
				}
				maximum = max(maximum, delta)
			}
		}
		t.Logf("%s: %d RGB channels compared, %d differences, maximum delta %d/255 (tolerance %d)", name, len(samples)*3, changed, maximum, tolerance)
		if maximum > tolerance {
			t.Fatalf("presentation samples differ from baseline for %s: before %s, after %s", name, before, data)
		}
	}
}

// Run the renderer's bloom bright/blur/compose chain on known HDR patches.
// Samples are retained alongside the tone-map wedge for before/after checks.
func TestScene3DBloomPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	width, height := len(displayWedgeLevels)*displayWedgeTile, len(displayWedgeColors)*displayWedgeTile
	browser := newBrowserPage(t, e2eChromePath(t), map[string]any{
		"enable-unsafe-webgpu": true, "enable-unsafe-swiftshader": true, "use-webgpu-adapter": "swiftshader",
	}, width+80, height+80,
		`window.__gosx_scene3d_render_truth = true;`+displayWedgeWebGPUTarget, 2*time.Minute)
	var baseline [][3]int
	for _, intensity := range []float64{0, .5, 1} {
		t.Run(fmt.Sprintf("intensity=%g", intensity), func(t *testing.T) {
			props := displayWedge(t, "webgpu", "aces", true)
			retained := props["scene"].(map[string]any)
			effects := retained["postEffects"].([]any)
			retained["postEffects"] = append([]any{map[string]any{
				"kind": "bloom", "threshold": .8, "intensity": intensity, "radius": 5, "scale": .5,
			}}, effects...)
			url := renderUpgradeServer(t, root, renderUpgradePage(t, "wedge", width, height, props))
			browser.navigate(t, url+"/")
			browser.waitFor(t, `(() => {
  const mount = document.getElementById('wedge');
  const stats = mount.__gosxScene3DHandle?.getFrameStats();
  return mount.dataset.gosxScene3dBackend === 'webgpu' && stats?.completeFrames > 0 && stats.failedResources === 0
    && Number(mount.dataset.gosxScene3dRenderPostDispatched || 0) === 2;
})()`, 20*time.Second, "complete bloom and tone-map frame")
			var samples [][3]int
			browser.eval(t, fmt.Sprintf("window.sampleDisplayWedge(%d)", displayWedgeTile), &samples)
			if len(samples) != len(displayWedgeLevels)*len(displayWedgeColors) {
				t.Fatalf("sampled %d patches", len(samples))
			}
			retainPostPixels(t, fmt.Sprintf("webgpu-bloom-%g", intensity), samples)
			if intensity == 0 {
				baseline = samples
			} else {
				changed := 0
				for i := range samples {
					if samples[i] != baseline[i] {
						changed++
					}
				}
				if changed == 0 {
					t.Fatal("bloom changed no presentation patches")
				}
				t.Logf("bloom intensity %g changed %d of %d presentation patches", intensity, changed, len(samples))
			}
		})
	}
}
