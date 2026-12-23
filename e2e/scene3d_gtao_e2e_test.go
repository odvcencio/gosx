//go:build e2e

// GTAO on a real GPU (scene.GTAO, client/runtime/scene3d/gtao*.ts). Every scene is lit by an image light alone, so any
// darkening the picture shows is ambient occlusion on indirect light.
//
//   - TestGTAOBoxOnFloor: a box on a floor, GTAO off and on. The contact band (the floor within a few centimetres of the
//     box's base) must be at least 25% darker with GTAO on, and the open floor must not change.
//
// GOSX_GTAO_OUT=<dir> keeps every still as PNG. Run on a GPU runner:
//
//	mac-gpu-run <checkout> env GOSX_SELENA_SURFACE_WEBGPU=1 go test -tags e2e -run TestGTAO -timeout 1200s ./e2e/
package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"

	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/scene"
)

func saveGTAOShot(t *testing.T, name string, img image.Image) {
	t.Helper()
	out := os.Getenv("GOSX_GTAO_OUT")
	if out == "" || img == nil {
		return
	}
	_ = os.MkdirAll(out, 0o755)
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err == nil {
		_ = os.WriteFile(filepath.Join(out, name+".png"), buf.Bytes(), 0o644)
	}
}

// gtaoCamera mirrors the camera the scene declares, to find where a world point lands.
type gtaoCamera struct {
	pos         scene.Vector3
	pitch, fov  float64
	width, high int
}

func (c gtaoCamera) project(x, y, z float64) (float64, float64) {
	dx, dy, dz := x-c.pos.X, y-c.pos.Y, z-c.pos.Z
	// The camera is pitched by pitch about X (negative looks down); the world reaches it through the inverse.
	s, k := math.Sincos(-c.pitch)
	vy := dy*k - dz*s
	vz := dy*s + dz*k
	tan := math.Tan(c.fov * math.Pi / 360)
	aspect := float64(c.width) / float64(c.high)
	return (dx/-vz/(tan*aspect) + 1) / 2 * float64(c.width), (1 - (vy/-vz)/tan) / 2 * float64(c.high)
}

func luma(img image.Image, x, y int) float64 {
	r, g, b, _ := img.At(x, y).RGBA()
	return (0.2126*float64(r) + 0.7152*float64(g) + 0.0722*float64(b)) / 257
}

// meanLuma averages a pixel rectangle.
func meanLuma(img image.Image, x0, y0, x1, y1 int) float64 {
	sum, n := 0.0, 0
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			sum += luma(img, x, y)
			n++
		}
	}
	return sum / float64(n)
}

func gtaoBoxScene(gtao bool) scene.Props {
	effects := []scene.PostEffect(nil)
	if gtao {
		effects = append(effects, scene.GTAO{Radius: 0.5, Quality: "high"})
	}
	floor := scene.StandardMaterial{Color: "#b9b2a4", Roughness: 0.9}
	box := scene.StandardMaterial{Color: "#b9b2a4", Roughness: 0.9}
	return scene.Props{
		Width: 640, Height: 360, Background: "#000000",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 2.2, Z: 3.6}, Rotation: scene.Euler{X: -0.5}, FOV: 45, Near: 0.1, Far: 40},
		Environment: scene.Environment{IBL: e2eGTAOIBL, EnvIntensity: 1, ToneMapping: "linear"},
		PostFX:      scene.PostFX{Effects: effects},
		Graph: scene.NewGraph(
			// PlaneGeometry lies in the XZ plane, so the floor needs no rotation.
			scene.Mesh{ID: "floor", Geometry: scene.PlaneGeometry{Width: 30, Height: 30}, Material: floor},
			scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Position: scene.Vector3{Y: 0.5}, Material: box},
		),
	}
}

// e2eGTAOIBL is the image light the scene under test uses; the test sets it before it builds a scene.
var e2eGTAOIBL scene.EnvironmentIBL

func TestGTAOBoxOnFloor(t *testing.T) {
	files, env := e2eSceneFiles(t, func(d ibl.Vec3) (float64, float64, float64) { return 0.7, 0.7, 0.7 })
	e2eGTAOIBL = env
	e2eScene3DExtraAttrs = `data-gosx-scene3d-gtao-url="/gosx/bootstrap-feature-scene3d-gtao.js"`
	if os.Getenv("GOSX_GTAO_DEBUG_DEPTH") != "" {
		e2eScene3DInitScript = "\nwindow.__gosx_gtao_debug_depth = " + os.Getenv("GOSX_GTAO_DEBUG_DEPTH") + ";"
		if os.Getenv("GOSX_GTAO_DEBUG_NOMODEL") != "" {
			e2eScene3DInitScript += "window.__gosx_gtao_debug_nomodel = true;"
		}
		if os.Getenv("GOSX_GTAO_DEBUG_OBJECTS") != "" {
			e2eScene3DInitScript += "window.__gosx_gtao_debug_objects = true;"
		}
		if os.Getenv("GOSX_GTAO_DEBUG_READBACK") != "" {
			e2eScene3DInitScript += "window.__gosx_gtao_debug_readback = true;"
		}
		if os.Getenv("GOSX_GTAO_DEBUG_RAW") != "" {
			e2eScene3DInitScript += "window.__gosx_gtao_debug_raw = true;"
		}
		defer func() { e2eScene3DInitScript = "" }()
	}
	e2eScene3DSettleTolerance = 0.5
	defer func() { e2eScene3DExtraAttrs, e2eScene3DSettleTolerance = "", 0 }()
	cam := gtaoCamera{pos: scene.Vector3{Y: 2.2, Z: 3.6}, pitch: -0.5, fov: 45, width: 640, high: 360}
	ready := func(image.Image) bool { return true }
	for _, backend := range e2eSceneBackends() {
		t.Logf("%s: drawing the scene with GTAO off", backend)
		off := renderScene3DStable(t, backend, gtaoBoxScene(false), files, ready)
		t.Logf("%s: drawing the scene with GTAO on", backend)
		on := renderScene3DStable(t, backend, gtaoBoxScene(true), files, ready)
		t.Logf("%s: stage says %q", backend, e2eScene3DGTAOState)
		saveGTAOShot(t, backend+"-off", off)
		saveGTAOShot(t, backend+"-on", on)
		// The contact band: the floor 3 to 12 cm in front of the box's front face; the open floor: a metre and a half out.
		band := func(img image.Image) float64 {
			xa, ya := cam.project(-0.4, 0, 0.5+0.12)
			xb, yb := cam.project(0.4, 0, 0.5+0.03)
			return meanLuma(img, int(math.Min(xa, xb)), int(math.Min(ya, yb)), int(math.Max(xa, xb)), int(math.Max(ya, yb)))
		}
		open := func(img image.Image) float64 {
			xa, ya := cam.project(-2.4, 0, 0.7)
			xb, yb := cam.project(-1.8, 0, 1.0)
			return meanLuma(img, int(math.Min(xa, xb)), int(math.Min(ya, yb)), int(math.Max(xa, xb)), int(math.Max(ya, yb)))
		}
		bOff, bOn, oOff, oOn := band(off), band(on), open(off), open(on)
		t.Logf("%s: contact band %.1f off, %.1f on (%.0f%% darker); open floor %.1f off, %.1f on", backend, bOff, bOn, 100*(1-bOn/bOff), oOff, oOn)
		if bOn > bOff*0.75 {
			t.Errorf("%s: the contact band is only %.0f%% darker with GTAO on, want at least 25%%", backend, 100*(1-bOn/bOff))
		}
		if math.Abs(oOn-oOff) > 1.5 {
			t.Errorf("%s: open floor changed from %.1f to %.1f with GTAO on", backend, oOff, oOn)
		}
	}
}

// TestGTAOSettles draws the box scene on WebGPU alternately without and with GTAO, five times each, and logs how long each
// takes to settle. A scene that mounts and never draws fails with the stage's frame counters.
func TestGTAOSettles(t *testing.T) {
	if os.Getenv("GOSX_SELENA_SURFACE_WEBGPU") != "1" {
		t.Skip("needs WebGPU")
	}
	files, env := e2eSceneFiles(t, func(d ibl.Vec3) (float64, float64, float64) { return 0.7, 0.7, 0.7 })
	e2eGTAOIBL = env
	e2eScene3DExtraAttrs = `data-gosx-scene3d-gtao-url="/gosx/bootstrap-feature-scene3d-gtao.js"`
	defer func() { e2eScene3DExtraAttrs = "" }()
	for i := 0; i < 5; i++ {
		for _, gtao := range []bool{false, true} {
			start := time.Now()
			renderScene3DStable(t, "webgpu", gtaoBoxScene(gtao), files, func(image.Image) bool { return true })
			t.Logf("round %d gtao=%v settled in %s", i, gtao, time.Since(start).Round(time.Millisecond))
		}
	}
}

// gtaoShaderPage runs the GTAO fragment shader on a depth map it is handed, with no renderer around it: the depth goes in
// through a fullscreen pass that writes each texel as the fragment depth, the shader pass writes occlusion and depth, and
// the result is read back. It also runs the CPU reference on the same depth with the same per-pixel noise.
const gtaoShaderPage = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script src="/gosx/bootstrap-feature-scene3d-gtao.js"></script>
<script>
const half = (u) => { const s = (u & 0x8000) ? -1 : 1, e = (u >> 10) & 31, f = u & 1023; if (e === 0) return s * Math.pow(2, -14) * (f / 1024); if (e === 31) return f ? NaN : s * Infinity; return s * Math.pow(2, e - 15) * (1 + f / 1024); };
window.runGTAO = async (job) => {
  const api = window.__gosx_scene3d_gtao_api;
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter.requestDevice();
  const { width: W, height: H } = job;
  const [p0, p5, p10, p14] = job.proj;
  // Linear depth to the hardware depth the renderer would have stored: ndc = P14 / d - P10.
  const ndc = new Float32Array(W * H);
  for (let i = 0; i < ndc.length; i++) ndc[i] = Math.min(1, Math.max(0, p14 / job.depth[i] - p10));
  const src = device.createTexture({ size: [W, H], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: src }, ndc, { bytesPerRow: W * 4 }, [W, H]);
  const depth = device.createTexture({ size: [W, H], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
  const fill = device.createRenderPipeline({ layout: 'auto',
    vertex: { module: device.createShaderModule({ code: '@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return vec4f(q * 2.0 - 1.0, 0.0, 1.0); }' }), entryPoint: 'vs' },
    fragment: { module: device.createShaderModule({ code: '@group(0) @binding(0) var src: texture_2d<f32>; @fragment fn fs(@builtin(position) p: vec4f) -> @builtin(frag_depth) f32 { return textureLoad(src, vec2i(p.xy), 0).r; }' }), entryPoint: 'fs', targets: [] },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'always' } });
  const out = device.createTexture({ size: [W, H], format: 'rg16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const gtao = device.createRenderPipeline({ layout: 'auto', vertex: { module: device.createShaderModule({ code: api.webgpu.wgsl.gtao }), entryPoint: 'vs' }, fragment: { module: device.createShaderModule({ code: api.webgpu.wgsl.gtao }), entryPoint: 'fs', targets: [{ format: 'rg16float' }] } });
  const uniform = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const data = new ArrayBuffer(64), f = new Float32Array(data), u = new Uint32Array(data);
  f.set([p0, p5, p10, p14, W, H, 1 / W, 1 / H, job.radius, job.intensity, job.far * 0.999, 0]); u[12] = job.slices; u[13] = job.steps; u[14] = job.frame; u[15] = 0;
  device.queue.writeBuffer(uniform, 0, data);
  const row = Math.ceil(W * 4 / 256) * 256;
  const readback = device.createBuffer({ size: row * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  let pass = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'store' } });
  pass.setPipeline(fill); pass.setBindGroup(0, device.createBindGroup({ layout: fill.getBindGroupLayout(0), entries: [{ binding: 0, resource: src.createView() }] })); pass.draw(3); pass.end();
  pass = encoder.beginRenderPass({ colorAttachments: [{ view: out.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 7, g: 7, b: 0, a: 0 } }] });
  pass.setPipeline(gtao); pass.setBindGroup(0, device.createBindGroup({ layout: gtao.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: depth.createView() }] })); pass.draw(3); pass.end();
  encoder.copyTextureToBuffer({ texture: out }, { buffer: readback, bytesPerRow: row }, [W, H]);
  device.queue.submit([encoder.finish()]);
  await readback.mapAsync(GPUMapMode.READ);
  const raw = new Uint16Array(readback.getMappedRange());
  const view = { depth: Float32Array.from(job.depth), width: W, height: H, fovY: job.fovY };
  const rows = [];
  for (const [x, y] of job.pixels) {
    const base = y * (row / 2) + x * 2;
    const ign = ((v) => v - Math.floor(v))(52.9829189 * (((v) => v - Math.floor(v))((x + 0.5) * 0.06711056 + (y + 0.5) * 0.00583715)));
    const noise = (ign + 0.7548776662 * (job.frame % 8)) % 1;
    const ref = api.referenceVisibility(view, x, y, { radius: job.radius, slices: job.slices, steps: job.steps, phase: noise, jitter: (noise * 5.83) % 1, hardRadius: false });
    rows.push({ x, y, gpu: half(raw[base]), gpuDepth: half(raw[base + 1]), ref });
  }
  return JSON.stringify(rows);
};
window.ready = true;
</script></body></html>`

// gtaoBoxDepth ray casts the box-on-floor scene into a linear depth map (distance along the view axis), the way
// the depth pass stores it before linearising.
func gtaoBoxDepth(w, h int, cam gtaoCamera) []float32 {
	tan := math.Tan(cam.fov * math.Pi / 360)
	aspect := float64(w) / float64(h)
	s, c := math.Sincos(cam.pitch)
	depth := make([]float32, w*h)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			dc := [3]float64{((float64(x)+0.5)/float64(w)*2 - 1) * tan * aspect, (1 - (float64(y)+0.5)/float64(h)*2) * tan, -1}
			d := [3]float64{dc[0], dc[1]*c - dc[2]*s, dc[1]*s + dc[2]*c}
			o := [3]float64{cam.pos.X, cam.pos.Y, cam.pos.Z}
			best := math.Inf(1)
			if d[1] < 0 {
				if t := -o[1] / d[1]; t > 0 {
					best = t
				}
			}
			lo, hi := [3]float64{-0.5, 0, -0.5}, [3]float64{0.5, 1, 0.5}
			t0, t1, hit := 0.0, 1e9, true
			for i := 0; i < 3 && hit; i++ {
				if math.Abs(d[i]) < 1e-9 {
					hit = o[i] >= lo[i] && o[i] <= hi[i]
					continue
				}
				a, b := (lo[i]-o[i])/d[i], (hi[i]-o[i])/d[i]
				if a > b {
					a, b = b, a
				}
				t0, t1 = math.Max(t0, a), math.Min(t1, b)
				hit = t0 <= t1
			}
			if hit {
				best = math.Min(best, t0)
			}
			if math.IsInf(best, 1) {
				best = 1e6
			}
			depth[y*w+x] = float32(best)
		}
	}
	return depth
}

// TestGTAOShaderMatchesReference runs the shader on the box scene's depth and compares it, pixel by pixel, with the CPU
// reference the same noise drives. The two are the same algorithm; a difference is a fault in the shader or in how it is
// fed.
func TestGTAOShaderMatchesReference(t *testing.T) {
	if os.Getenv("GOSX_SELENA_SURFACE_WEBGPU") != "1" {
		t.Skip("needs WebGPU")
	}
	const w, h = 320, 180
	cam := gtaoCamera{pos: scene.Vector3{Y: 2.2, Z: 3.6}, pitch: -0.5, fov: 45, width: w, high: h}
	depth := gtaoBoxDepth(w, h, cam)
	tan := math.Tan(cam.fov * math.Pi / 360)
	near, far := 0.1, 40.0
	proj := []float64{1 / (tan * float64(w) / float64(h)), 1 / tan, -far / (far - near), -far * near / (far - near)}
	var pixels [][2]int
	for _, wp := range [][3]float64{{0, 0, 0.55}, {0, 0, 0.62}, {0, 0, 0.9}, {-0.55, 0, 0.2}, {0.55, 0, 0.2}, {0, 1, -0.45}, {0, 1, 0}, {0, 0.5, 0.5}, {0, 0, -1.5}, {-2.1, 0, 0.8}, {1.5, 0, 0.5}, {0, 0, 1.5}} {
		x, y := cam.project(wp[0], wp[1], wp[2])
		pixels = append(pixels, [2]int{int(math.Round(x)), int(math.Round(y))})
	}
	job := map[string]any{"width": w, "height": h, "depth": depth, "proj": proj, "radius": 0.5, "intensity": 1, "far": far, "slices": 4, "steps": 4, "frame": 3, "fovY": cam.fov * math.Pi / 180, "pixels": pixels}
	mux := http.NewServeMux()
	mux.Handle("/gosx/", http.StripPrefix("/gosx/", http.FileServer(http.Dir(filepath.Join(e2eRepoRoot(t), "client", "js")))))
	mux.HandleFunc("/", func(rw http.ResponseWriter, r *http.Request) {
		rw.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = rw.Write([]byte(gtaoShaderPage))
	})
	server := httptest.NewUnstartedServer(mux)
	listener, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	server.Listener = listener
	server.Start()
	defer server.Close()
	ctx, closeBrowser := decalBrowser(t, "webgpu")
	defer closeBrowser()
	decalNavigateRaw(t, ctx, fmt.Sprintf("http://localhost:%d/", listener.Addr().(*net.TCPAddr).Port))
	data, err := json.Marshal(job)
	if err != nil {
		t.Fatal(err)
	}
	var out string
	if err := chromedp.Run(ctx, chromedp.Evaluate(fmt.Sprintf(`window.runGTAO(%s)`, data), &out, func(p *runtime.EvaluateParams) *runtime.EvaluateParams { return p.WithAwaitPromise(true) })); err != nil {
		t.Fatal(err)
	}
	var rows []struct {
		X, Y     int
		GPU, Ref float64
		GPUDepth float64
	}
	if err := json.Unmarshal([]byte(out), &rows); err != nil {
		t.Fatal(err)
	}
	worst := 0.0
	for _, r := range rows {
		t.Logf("pixel %3d,%3d: shader %.3f (depth %.3f)  reference %.3f", r.X, r.Y, r.GPU, r.GPUDepth, r.Ref)
		worst = math.Max(worst, math.Abs(r.GPU-r.Ref))
	}
	if worst > 0.03 {
		t.Errorf("the shader differs from the reference by up to %.3f (allowed 0.03)", worst)
	}
}

func decalNavigateRaw(t *testing.T, ctx context.Context, url string) {
	t.Helper()
	err := chromedp.Run(ctx, chromedp.Navigate(url))
	for i := 0; err != nil && strings.Contains(err.Error(), "ERR_CONNECTION_REFUSED") && i < 20; i++ {
		time.Sleep(500 * time.Millisecond)
		err = chromedp.Run(ctx, chromedp.Navigate(url))
	}
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 100; i++ {
		var ready bool
		if chromedp.Run(ctx, chromedp.Evaluate(`window.ready === true`, &ready)) == nil && ready {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("the shader page never became ready")
}
