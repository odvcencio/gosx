//go:build e2e

// Real-GPU checks for scene.TAA.TrackInstances: an instanced sphere moves a
// fixed number of pixels a frame, streamed from Go one frame at a time, over a
// dark background. The first check validates the test-only velocity readback:
// on a static camera the vector it reads for the sphere's pixels must equal the
// sphere's step to 0.25 px, so that the later checks can lean on it.
//
// Run on a GPU runner, for example this host's GPU Chrome:
//
//	GOWORK=off local-heavy /home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run -- env GOSX_WATER_E2E_REQUIRE_WEBGPU=1 go test -tags e2e -run TestTAAInstanced -timeout 20m ./e2e/
package e2e

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/draw"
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

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/browsertest"
	"m31labs.dev/gosx/scene"
)

const (
	taaBallW, taaBallH = 640, 360
	// The camera sits 10 units from the plane the ball moves in, looking down -z with a 40 degree field of view:
	// the plane is 2*10*tan(20 degrees) units tall over 360 px.
	taaBallPxPerUnit = taaBallH / (2 * 10 * 0.36397023426620234)
	// The ball moves taaBallStepX pixels right and taaBallStepUp pixels up the screen each stream frame.
	taaBallStepX, taaBallStepUp = 10.0, 6.0
	taaBallDiameter             = 12.0
	taaBallFrames               = 44
)

// taaBallScene is one bright sphere, 12 px across, on a dark background, with TAA and TrackInstances as asked.
func taaBallScene(t *testing.T, track, compute bool) json.RawMessage {
	t.Helper()
	no := false
	props := scene.Props{
		Width: taaBallW, Height: taaBallH, Background: "#05060a", AutoRotate: &no, Responsive: &no, DragToRotate: &no, AdaptiveQuality: &no,
		MaxDevicePixelRatio: 1, Controls: "none", AdaptivePostFX: &no, MSAASamples: 1,
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1, ToneMapping: "linear"},
		Camera:      scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 10), FOV: 40, Near: 0.1, Far: 100},
		PostFX:      scene.PostFX{Effects: []scene.PostEffect{scene.Tonemap{}, scene.TAA{TrackInstances: track}}},
		Graph: scene.NewGraph(
			scene.InstancedMesh{ID: "ball", Count: 1, Geometry: scene.SphereGeometry{Radius: taaBallDiameter / 2 / taaBallPxPerUnit, Segments: 24},
				Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 1}, Positions: []scene.Vector3{taaBallAt(0)}},
		),
	}
	if compute {
		props.PreferWebGPU = scene.Bool(true)
		props.Environment.TAAU = &scene.TAAUConfig{Enabled: true, RenderScale: 0.75}
	}
	data, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// taaBallAt is the ball's place at stream frame k: left of and below the centre at frame 0, then taaBallStepX px right and taaBallStepUp px up a frame.
func taaBallAt(k int) scene.Vector3 {
	return scene.Vec3((-float64(taaBallFrames)/2+float64(k))*taaBallStepX/taaBallPxPerUnit, (-float64(taaBallFrames)/2+float64(k))*taaBallStepUp/taaBallPxPerUnit, 0)
}

// taaBallFrames64 is every stream frame, encoded, for the page to apply one at a time.
func taaBallFramesBase64(t *testing.T) []string {
	t.Helper()
	out := make([]string, 0, taaBallFrames)
	for k := 0; k < taaBallFrames; k++ {
		var m [16]float32
		scene.PlaceInstance(m[:], taaBallAt(k), scene.Vec3(1, 1, 1), 0, 0)
		raw, err := scene.InstanceStreamFrame{BatchID: "ball", Revision: uint64(k + 1), Kind: scene.InstanceStreamTransform, Count: 1, Data: m[:]}.Encode()
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, base64.StdEncoding.EncodeToString(raw))
	}
	return out
}

// taaBallServer serves the scene page with the TAA chunks advertised.
func taaBallServer(t *testing.T, sceneJSON json.RawMessage) (string, func()) {
	t.Helper()
	attrs := renderUpgradeChunkAttrs(t)
	markup := fmt.Sprintf(smaaPage, taaBallW, taaBallH, attrs, strings.ReplaceAll(string(sceneJSON), "%", "%%"))
	mux := http.NewServeMux()
	mux.Handle("/gosx/", http.StripPrefix("/gosx/", http.FileServer(http.Dir(renderUpgradeBundles(t)))))
	mux.HandleFunc("/", func(rw http.ResponseWriter, r *http.Request) {
		rw.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = rw.Write([]byte(markup))
	})
	server := httptest.NewUnstartedServer(withHostCompat(t, e2eRepoRoot(t), mux.ServeHTTP))
	listener, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	server.Listener = listener
	server.Start()
	return fmt.Sprintf("http://localhost:%d", listener.Addr().(*net.TCPAddr).Port), server.Close
}

// taaClockScript is the page's own frame clock. The Scene3D page is not a game-loop page, so GoSX's capture clock (a game/loop host that
// grants frames) cannot step it: there is no host loop to take. Instead the page replaces requestAnimationFrame before the scene mounts with a
// queue, and a step applies at most one stream frame and then runs the queued callbacks once, so exactly one frame is rendered per step.
const taaClockInit = `window.__rafQueue = new Map(); let rafID = 0, frameNow = 1000;
window.__taaConsole = []; for (const key of ['error', 'warn']) { const native = console[key].bind(console); console[key] = (...args) => { window.__taaConsole.push(args.map(String).join(' ')); native(...args); }; }
performance.now = () => frameNow;
window.__taaAdvance = () => (frameNow += 16);
window.requestAnimationFrame = (cb) => { window.__rafQueue.set(++rafID, cb); return rafID; };
window.cancelAnimationFrame = (id) => window.__rafQueue.delete(id);`

// taaRunScript runs a plan of steps ({apply, read}) on the page's own clock. A step applies the next stream frame when apply is set, asks for
// the velocity readback when read is set, renders exactly one frame, and for a read step waits for the readback and summarises it in the page
// (the data is a million floats; only the summary crosses to Go). Before the plan it takes the frame clock over, and between steps it waits
// for the renderer to queue the frame the step asked for, so no step can be skipped or doubled.
func taaRunScript(frames []string, plan []taaStep) string {
	f, _ := json.Marshal(frames)
	p, _ := json.Marshal(plan)
	return fmt.Sprintf(`(async () => {
  const frames = %s, plan = %s, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const bytes = (b64) => { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
  const mount = document.querySelector('[data-gosx-scene3d-mounted]') || document.getElementById('s');
  const readback = () => mount.__gosxScene3DWebGPUTAAReadback || mount.__gosxScene3DWebGLTAAReadback;
  const attrs = () => Array.from(mount.attributes).filter((a) => /taa|antialiasing|render-backend-truth|render-shader-errors/i.test(a.name)).map((a) => a.name.replace('data-gosx-scene3d-', '') + '=' + a.value).join(' ');
  const queued = async () => { for (let i = 0; i < 400 && window.__rafQueue.size === 0; i++) await sleep(5); return window.__rafQueue.size > 0; };
  const pump = () => { const callbacks = Array.from(window.__rafQueue.values()); window.__rafQueue.clear(); const now = window.__taaAdvance(); callbacks.forEach(cb => cb(now)); };
  const computeMode = window.__taaComputePassCalls !== undefined;
  // Drive startup through shader readiness on the same clock as the take.
  // Compute warmup counts accumulation passes. Its legacy velocity target has
  // no TAA frame number, so never let a warmup copy race the measured steps.
  for (let i = 0; i < 240; i++) {
    if (window.handle) {
      window.__gosx_scene3d_webgpu_taa_readback = !computeMode; window.__gosx_scene3d_webgl_taa_readback = true;
      window.handle.setAnimationClock({ timeSeconds: 0, paused: true });
    }
    pump(); await sleep(80);
    if (window.mountError) throw Error(window.mountError);
    const ready = readback();
    if (computeMode && window.mounted && mount.__gosxScene3DWebGLTAAReadback) {
      throw Error("compute upscale fell back to WebGL: " + attrs() + " console=" + window.__taaConsole.join("; "));
    }
    if (window.mounted && (computeMode ? window.__taaComputePassCalls >= 8 : ready && ready.frame >= 8 && ready.frame %% 8 === 0)) break;
    if (i === 239) throw Error("temporal target not ready: " + attrs() + " console=" + window.__taaConsole.join("; "));
  }
  window.__gosx_scene3d_webgpu_taa_readback = false; window.__gosx_scene3d_webgl_taa_readback = false;
  // beginComputePass counts encoded work. Drain the warmup frames before
  // measuring, then give each copy its own readback window on SwiftShader.
  const queue = computeMode && window.__gosx_scene3d_webgpu_probe().device.queue;
  if (queue) await queue.onSubmittedWorkDone();
  else await sleep(100);
  const out = []; let next = 0, last = readback(), step = 0;
  for (const s of plan) {
    // The renderer draws when something asks it to. A step with a stream frame asks by applying it; a step without one asks with
    // an animation-clock write that changes nothing the scene shows, so the frame it draws has no instance motion in it.
    if (s.apply) await window.handle.applyInstanceStream(bytes(frames[next++]));
    else window.handle.setAnimationClock({ timeSeconds: 0, paused: true });
    if (s.read) { window.__gosx_scene3d_webgpu_taa_readback = true; window.__gosx_scene3d_webgl_taa_readback = true; }
    step++;
    if (!(await queued())) throw new Error("the renderer queued no frame at step " + step);
    pump();
    if (!s.read) { await sleep(20); continue; }
    if (queue) await queue.onSubmittedWorkDone();
    let r = null;
    for (let i = 0; i < 300; i++) { r = readback(); if (r && r !== last) break; await sleep(10); }
    if (!r || r === last) {
      out.push({ step, apply: s.apply, missing: true, computePasses: window.__taaComputePassCalls || 0,
        attrs: attrs() + " webgpuReadPending=" + window.__gosx_scene3d_webgpu_taa_readback + " console=" + window.__taaConsole.join("; ") });
      continue;
    }
    last = r;
    const stats = mount.__gosxScene3DWebGPUStats || {};
    const count = (key, attr) => Number(stats[key] ?? mount.getAttribute('data-gosx-scene3d-render-taa-' + attr) ?? 0);
    const velocityDraws = count('taaInstancedVelocityDraws', 'instanced-velocity-draws'), maskDraws = count('taaInstancedMaskDraws', 'instanced-mask-draws'), untracked = count('taaUntrackedMovers', 'untracked-movers');
    let n = 0, sx = 0, sy = 0, mask = 0;
    for (let i = 0; i < r.data.length; i += 4) { const a = r.data[i + 3]; if (a < 0 || (a > 0.5 && a < 1.5)) { n++; sx += r.data[i]; sy += r.data[i + 1]; } else if (a > 1.5) mask++; }
    out.push({ step: step, apply: s.apply, frame: r.frame, velocityDraws, maskDraws, untracked, computePasses: window.__taaComputePassCalls || 0, width: r.width, height: r.height, n: n, vx: n ? sx / n * r.width : 0, vy: n ? sy / n * r.height : 0, mask: mask, read: r.read || "texture copy", jitter: r.jitterPx || [0, 0], attrs: attrs(), format: r.format, rowsTopFirst: r.rowsTopFirst, channels: r.channels });
  }
  return out;
})()`, f, p)
}

type taaStep struct {
	Apply bool `json:"apply"`
	Read  bool `json:"read"`
}

// taaReading is the summary of one step's readback.
type taaReading struct {
	ComputePasses int        `json:"computePasses"`
	Width         int        `json:"width"`
	Height        int        `json:"height"`
	VelocityDraws int        `json:"velocityDraws"`
	MaskDraws     int        `json:"maskDraws"`
	Untracked     int        `json:"untracked"`
	Step          int        `json:"step"`
	Apply         bool       `json:"apply"`
	Missing       bool       `json:"missing"`
	Frame         int        `json:"frame"`
	N             int        `json:"n"`
	VX            float64    `json:"vx"`
	VY            float64    `json:"vy"`
	Mask          int        `json:"mask"`
	Read          string     `json:"read"`
	Attrs         string     `json:"attrs"`
	Jitter        [2]float64 `json:"jitter"`
	Format        string     `json:"format"`
	RowsTopFirst  bool       `json:"rowsTopFirst"`
	Channels      struct {
		R string `json:"r"`
		G string `json:"g"`
		A string `json:"a"`
	} `json:"channels"`
}

// taaBallReadings runs the plan on one backend and returns the summarised readbacks.
func taaBallRun(t *testing.T, backend, mode string, plan []taaStep) ([]taaReading, []byte) {
	t.Helper()
	compute := strings.HasPrefix(mode, "compute-")
	var flags []string
	if compute && !waterRequireWebGPU() && !e2eWindowsRelay() {
		// Use the same Vulkan backing for Dawn and the headless compositor.
		flags = append(browsertest.SwiftShaderWebGPUFlags(), "--use-gpu-in-tests", "--enable-features=Vulkan,UseSkiaRenderer", "--use-vulkan=swiftshader")
	}
	ctx, closeBrowser := decalBrowser(t, backend, flags...)
	defer closeBrowser()
	data := taaBallScene(t, mode == "on" || mode == "compute-on", compute)
	if mode == "off" {
		data = bytes.ReplaceAll(data, []byte(`"kind":"taa"`), []byte(`"kind":"taa","trackInstances":false`))
	}
	if mode == "spatial" {
		data = bytes.ReplaceAll(data, []byte(`"historyWeight":0.9`), []byte(`"historyWeight":0`))
	}
	url, stop := taaBallServer(t, data)
	defer stop()
	if err := chromedp.Run(ctx, emulation.SetDeviceMetricsOverride(taaBallW, taaBallH, 1, false), chromedp.ActionFunc(func(ctx context.Context) error {
		if compute {
			_, err := page.AddScriptToEvaluateOnNewDocument(`(() => {
  window.__taaComputePassCalls = 0;
  const begin = GPUCommandEncoder.prototype.beginComputePass;
  GPUCommandEncoder.prototype.beginComputePass = function(desc) {
    const pass = begin.apply(this, arguments);
    if (desc?.label === "gosx-taau-accumulate") window.__taaComputePassCalls++;
    return pass;
  };
})();`).Do(ctx)
			if err != nil {
				return err
			}
		}
		_, err := page.AddScriptToEvaluateOnNewDocument(taaClockInit).Do(ctx)
		return err
	})); err != nil {
		t.Fatal(err)
	}
	err := chromedp.Run(ctx, chromedp.Navigate(url))
	for i := 0; err != nil && strings.Contains(err.Error(), "ERR_CONNECTION_REFUSED") && i < 20; i++ {
		time.Sleep(500 * time.Millisecond)
		err = chromedp.Run(ctx, chromedp.Navigate(url))
	}
	if err != nil {
		t.Fatal(err)
	}
	var reads []taaReading
	if err := chromedp.Run(ctx, chromedp.Evaluate(taaRunScript(taaBallFramesBase64(t), plan), &reads, func(p *runtime.EvaluateParams) *runtime.EvaluateParams { return p.WithAwaitPromise(true) })); err != nil {
		t.Fatalf("the plan did not run: %v", err)
	}
	var shot []byte
	if err := chromedp.Run(ctx, chromedp.Screenshot("canvas", &shot, chromedp.ByQuery)); err != nil {
		t.Fatal(err)
	}
	if out := os.Getenv("GOSX_RENDER_OUT"); out != "" {
		if err := os.MkdirAll(out, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(out, "taa-instances-"+backend+"-"+mode+".png"), shot, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return reads, shot
}

func taaBallReadings(t *testing.T, backend string, track bool, plan []taaStep) []taaReading {
	t.Helper()
	mode := "off"
	if track {
		mode = "on"
	}
	reads, _ := taaBallRun(t, backend, mode, plan)
	return reads
}

// taaExpectedVector is the vector the readback must hold for the ball's step, in pixels, previous frame minus this frame. The ball moves taaBallStepX
// right and taaBallStepUp up the screen, so x is minus taaBallStepX on both renderers. WebGPU's y grows downward: previous minus current is
// plus taaBallStepUp. WebGL's y grows upward, as the texture is addressed: it is minus taaBallStepUp.
func taaExpectedVector(backend string) (x, y float64) {
	if backend == "webgl2" {
		return -taaBallStepX, -taaBallStepUp
	}
	return -taaBallStepX, taaBallStepUp
}

// TestTAAInstancedComputeUpscaleMotion checks the rendered motion texture on
// either the regular Chrome shard or a hardware runner. The expected UV offset
// covers three quarters of the full-resolution step on each axis.
func TestTAAInstancedComputeUpscaleMotion(t *testing.T) {
	plan := []taaStep{{Apply: true}, {Apply: true}, {Apply: true, Read: true}, {Read: true}, {Apply: true, Read: true}}
	for _, mode := range []string{"compute-on", "compute-off"} {
		t.Run(mode, func(t *testing.T) {
			reads, _ := taaBallRun(t, "webgpu", mode, plan)
			if len(reads) != 3 {
				t.Fatalf("got %d readbacks, want 3", len(reads))
			}
			previous := 8
			for _, r := range reads {
				t.Logf("step %d, pass %d, %dx%d, %d moving pixels, vector (%0.3f, %0.3f) px", r.Step, r.ComputePasses, r.Width, r.Height, r.N, r.VX, r.VY)
				if r.Missing || r.Format != "rgba16float" || r.Width != 480 || r.Height != 270 || r.ComputePasses <= previous {
					t.Fatalf("expected a fresh compute frame at 75%% scale, got %+v", r)
				}
				previous = r.ComputePasses
				if mode == "compute-off" || !r.Apply {
					if r.N != 0 || r.Mask != 0 || r.VX != 0 || r.VY != 0 {
						t.Errorf("step %d yielded motion with no tracked change", r.Step)
					}
					continue
				}
				if r.N == 0 || math.Abs(r.VX+7.5) > 0.25 || math.Abs(r.VY-4.5) > 0.25 {
					t.Errorf("step %d expected a moving sphere with vector (-7.5, 4.5) px", r.Step)
				}
			}
		})
	}
}

// With a static camera the readback of a ball that moves one step per rendered frame equals that step to 0.25 px on every reading, and the
// readback says previous minus this frame. A reading taken on a step that applied no stream frame holds no motion at all. Every reading is
// one frame after the last, so exactly one frame was rendered per step.
func TestTAAInstancedReadbackMatchesTheMotionOnTheGPU(t *testing.T) {
	// Warm the history, then read on a spread of steps, with one step in the middle that applies nothing.
	var plan []taaStep
	for k := 0; k < 12; k++ {
		plan = append(plan, taaStep{Apply: true})
	}
	reads := []int{12, 13, 14, 17, 18, 20}
	for k := 12; k < 24; k++ {
		step := taaStep{Apply: true}
		for _, r := range reads {
			if k == r {
				step.Read = true
			}
		}
		if k == 16 {
			step = taaStep{Apply: false, Read: true}
		}
		plan = append(plan, step)
	}
	for _, backend := range decalBackends(t) {
		t.Run(backend, func(t *testing.T) {
			got := taaBallReadings(t, backend, true, plan)
			if len(got) != 7 {
				t.Fatalf("%d readings came back, want 7: %+v", len(got), got)
			}
			wantX, wantY := taaExpectedVector(backend)
			// Both readbacks return top-first rows, but the UV axes follow the backend.
			wantU, wantV := "previous minus current U (right)", "previous minus current V (down)"
			if backend == "webgl2" {
				wantU, wantV = "previous frame minus this frame (x grows rightward)", "previous frame minus this frame (y grows upward, as the texture is addressed)"
			}
			area := math.Pi * math.Pow(taaBallDiameter/2, 2)
			previous := 0
			for _, r := range got {
				t.Logf("%s: step %d apply %v frame %d: %d ball pixels, vector (%.3f, %.3f) px, %d mask pixels, %s %s [%s]", backend, r.Step, r.Apply, r.Frame, r.N, r.VX, r.VY, r.Mask, r.Format, r.Read, r.Attrs)
				if r.Missing {
					t.Fatalf("step %d: no readback came back", r.Step)
				}
				if r.Format != "rgba16float" || !r.RowsTopFirst || !strings.Contains(r.Channels.A, "reactive mask") ||
					!strings.Contains(r.Channels.R, wantU) || !strings.Contains(r.Channels.G, wantV) {
					t.Errorf("step %d: unexpected %s readback format %q, top-first %v, channels %+v", r.Step, backend, r.Format, r.RowsTopFirst, r.Channels)
				}
				if backend == "webgl2" && r.Read != "float read" {
					t.Errorf("step %d: the WebGL read was %q, want a float read", r.Step, r.Read)
				}
				if previous != 0 && r.Frame-previous != r.Step-got[indexOfStep(got, previous)].Step {
					t.Errorf("step %d: frame %d is %d after the last reading, but %d steps passed: not one rendered frame per step", r.Step, r.Frame, r.Frame-previous, r.Step-got[indexOfStep(got, previous)].Step)
				}
				previous = r.Frame
				if !r.Apply {
					if r.N != 0 || r.Mask != 0 || r.VX != 0 || r.VY != 0 || r.VelocityDraws != 0 {
						t.Errorf("step %d applied no stream frame, yet the readback shows motion: %d pixels, vector (%.3f, %.3f), %d mask pixels", r.Step, r.N, r.VX, r.VY, r.Mask)
					}
					continue
				}
				if r.VelocityDraws != 1 {
					t.Errorf("step %d drew %d instance velocity passes, want 1", r.Step, r.VelocityDraws)
				}
				if r.N < int(0.6*area) {
					t.Errorf("step %d: %d ball pixels in the readback, want at least %d", r.Step, r.N, int(0.6*area))
				}
				// The WebGL velocity pass draws with the jittered projections its resolve reprojects with, so its vector is the ball's step
				// plus the previous frame's sub-pixel jitter minus this frame's; the readback reports that difference (jitterPx) and it is
				// added to the expected vector. The WebGPU pass draws unjittered, and its jitter is zero here.
				ex, ey := wantX+r.Jitter[0], wantY+r.Jitter[1]
				if math.Abs(r.VX-ex) > 0.25 || math.Abs(r.VY-ey) > 0.25 {
					t.Errorf("step %d: vector (%.3f, %.3f) px, want (%.3f, %.3f) = step (%.0f, %.0f) + jitter (%.3f, %.3f) to 0.25 px", r.Step, r.VX, r.VY, ex, ey, wantX, wantY, r.Jitter[0], r.Jitter[1])
				}
			}
		})
	}
}

func indexOfStep(readings []taaReading, frame int) int {
	for i, r := range readings {
		if r.Frame == frame {
			return i
		}
	}
	return 0
}

// Measure trailing pixels against a current-only frame. Ignore a two-pixel
// silhouette band, where TAA deliberately reconstructs subpixel coverage.
func taaTrail(t *testing.T, shot, reference []byte) (pixels int, peak uint32) {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(shot))
	if err != nil {
		t.Fatal(err)
	}
	ref, err := png.Decode(bytes.NewReader(reference))
	if err != nil {
		t.Fatal(err)
	}
	var foreground []image.Point
	for y := 0; y < taaBallH; y++ {
		for x := 0; x < taaBallW; x++ {
			r, g, b, _ := ref.At(x, y).RGBA()
			if max(r, g, b) > 80*257 {
				foreground = append(foreground, image.Pt(x, y))
			}
		}
	}
	if len(foreground) < 50 {
		t.Fatal("current-only frame has no sphere")
	}
	for y := 0; y < taaBallH; y++ {
		for x := 0; x < taaBallW; x++ {
			r, g, b, _ := img.At(x, y).RGBA()
			rr, rg, rb, _ := ref.At(x, y).RGBA()
			value, base := max(r, g, b)/257, max(rr, rg, rb)/257
			if value <= base+3 {
				continue
			}
			near := false
			for _, p := range foreground {
				if (p.X-x)*(p.X-x)+(p.Y-y)*(p.Y-y) <= 4 {
					near = true
					break
				}
			}
			if !near {
				pixels++
				peak = max(peak, value-base)
			}
		}
	}
	return
}

func TestTAAInstancedTrailsAndOffIdentityOnGPU(t *testing.T) {
	var plan []taaStep
	for k := 0; k < 24; k++ {
		plan = append(plan, taaStep{Apply: true, Read: k == 23})
	}
	for _, backend := range decalBackends(t) {
		t.Run(backend, func(t *testing.T) {
			baseline, before := taaBallRun(t, backend, "omitted", plan)
			off, disabled := taaBallRun(t, backend, "off", plan)
			on, after := taaBallRun(t, backend, "on", plan)
			_, current := taaBallRun(t, backend, "spatial", plan)
			// Prove the metric detects a known ghost on this actual reference.
			ref, err := png.Decode(bytes.NewReader(current))
			if err != nil {
				t.Fatal(err)
			}
			planted := image.NewNRGBA(ref.Bounds())
			draw.Draw(planted, ref.Bounds(), ref, ref.Bounds().Min, draw.Src)
			planted.SetNRGBA(0, 0, color.NRGBA{255, 255, 255, 255})
			var fault bytes.Buffer
			if err := png.Encode(&fault, planted); err != nil {
				t.Fatal(err)
			}
			if pixels, _ := taaTrail(t, fault.Bytes(), current); pixels != 1 {
				t.Fatalf("trail metric missed a planted pixel: %d", pixels)
			}
			for name, reads := range map[string][]taaReading{"omitted": baseline, "off": off, "on": on} {
				if len(reads) != 1 || reads[0].Missing {
					t.Fatalf("%s missing readback: %+v", name, reads)
				}
				r := reads[0]
				if name != "on" && (r.N != 0 || r.VelocityDraws != 0 || r.Untracked != 1) {
					t.Errorf("%s: got %d velocity pixels, %d draws, %d untracked movers, want 0, 0, 1", name, r.N, r.VelocityDraws, r.Untracked)
				}
				if name == "on" && (r.VelocityDraws != 1 || r.Untracked != 0) {
					t.Errorf("%s: got %d velocity draws and %d untracked movers, want 1 and 0", name, r.VelocityDraws, r.Untracked)
				}
			}
			if on[0].N < 67 {
				t.Fatalf("enabled tracking drew only %d velocity pixels", on[0].N)
			}
			a, err := png.Decode(bytes.NewReader(before))
			if err != nil {
				t.Fatal(err)
			}
			b, err := png.Decode(bytes.NewReader(disabled))
			if err != nil {
				t.Fatal(err)
			}
			changed := 0
			for y := 0; y < taaBallH; y++ {
				for x := 0; x < taaBallW; x++ {
					ar, ag, ab, aa := a.At(x, y).RGBA()
					br, bg, bb, ba := b.At(x, y).RGBA()
					if ar != br || ag != bg || ab != bb || aa != ba {
						changed++
					}
				}
			}
			bp, bv := taaTrail(t, before, current)
			ap, av := taaTrail(t, after, current)
			t.Logf("%s: option-off changed %d pixels; trail before %d pixels/peak %d codes, after %d pixels/peak %d codes; velocity before (%0.3f,%0.3f), after (%0.3f,%0.3f) px", backend, changed, bp, bv, ap, av, baseline[0].VX, baseline[0].VY, on[0].VX, on[0].VY)
			if changed != 0 {
				t.Errorf("explicit false differs from omitted option in %d pixels", changed)
			}
			if ap != 0 {
				t.Errorf("tracked sphere trails in %d pixels (peak %d codes)", ap, av)
			}
		})
	}
}
