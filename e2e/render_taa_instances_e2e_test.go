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
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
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
func taaBallScene(t *testing.T, track bool) json.RawMessage {
	t.Helper()
	no := false
	props := scene.Props{
		Width: taaBallW, Height: taaBallH, Background: "#05060a", AutoRotate: &no, Responsive: &no, DragToRotate: &no, AdaptiveQuality: &no,
		MaxDevicePixelRatio: 1, Controls: "none",
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1, ToneMapping: "linear"},
		Camera:      scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 10), FOV: 40, Near: 0.1, Far: 100},
		PostFX:      scene.PostFX{Effects: []scene.PostEffect{scene.Tonemap{}, scene.TAA{TrackInstances: track}}},
		Graph: scene.NewGraph(
			scene.InstancedMesh{ID: "ball", Count: 1, Geometry: scene.SphereGeometry{Radius: taaBallDiameter / 2 / taaBallPxPerUnit, Segments: 24},
				Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 1}, Positions: []scene.Vector3{taaBallAt(0)}},
		),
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
	attrs := `data-gosx-scene3d-postfx-webgpu-url="/gosx/bootstrap-feature-scene3d-postfx-webgpu.js" data-gosx-scene3d-postfx-webgl-url="/gosx/bootstrap-feature-scene3d-postfx-webgl.js"`
	markup := fmt.Sprintf(smaaPage, taaBallW, taaBallH, attrs, strings.ReplaceAll(string(sceneJSON), "%", "%%"))
	mux := http.NewServeMux()
	mux.Handle("/gosx/", http.StripPrefix("/gosx/", http.FileServer(http.Dir(filepath.Join(e2eRepoRoot(t), "client", "js")))))
	mux.HandleFunc("/", func(rw http.ResponseWriter, r *http.Request) {
		rw.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = rw.Write([]byte(markup))
	})
	server := httptest.NewUnstartedServer(mux)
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
const taaClockInit = `window.__rafQueue = []; window.__manualFrames = false;
const nativeRAF = window.requestAnimationFrame.bind(window);
window.requestAnimationFrame = (cb) => { if (!window.__manualFrames) return nativeRAF(cb); window.__rafQueue.push(cb); return window.__rafQueue.length; };`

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
  const attrs = () => Array.from(mount.attributes).filter((a) => /taa|backend|webgl|error|fallback/i.test(a.name)).map((a) => a.name.replace('data-gosx-scene3d-', '') + '=' + a.value).join(' ');
  const queued = async () => { for (let i = 0; i < 400 && window.__rafQueue.length === 0; i++) await sleep(5); return window.__rafQueue.length > 0; };
  await sleep(300);
  window.__manualFrames = true;
  const out = []; let next = 0, last = readback(), step = 0;
  for (const s of plan) {
    // The renderer draws when something asks it to. A step with a stream frame asks by applying it; a step without one asks with
    // an animation-clock write that changes nothing the scene shows, so the frame it draws has no instance motion in it.
    if (s.apply) await window.handle.applyInstanceStream(bytes(frames[next++]));
    else window.handle.setAnimationClock({ timeSeconds: 0, paused: true });
    if (s.read) { window.__gosx_scene3d_webgpu_taa_readback = true; window.__gosx_scene3d_webgl_taa_readback = true; }
    step++;
    if (!(await queued())) throw new Error("the renderer queued no frame at step " + step);
    const callbacks = window.__rafQueue.splice(0), now = performance.now();
    callbacks.forEach((cb) => cb(now));
    if (!s.read) { await sleep(20); continue; }
    let r = null;
    for (let i = 0; i < 300; i++) { r = readback(); if (r && r !== last) break; await sleep(10); }
    if (!r || r === last) { out.push({ step: step, apply: s.apply, missing: true, attrs: attrs() }); continue; }
    last = r;
    let n = 0, sx = 0, sy = 0, mask = 0;
    for (let i = 0; i < r.data.length; i += 4) { const a = r.data[i + 3]; if (a > 0.5 && a < 1.5) { n++; sx += r.data[i]; sy += r.data[i + 1]; } else if (a > 1.5) mask++; }
    out.push({ step: step, apply: s.apply, frame: r.frame, n: n, vx: n ? sx / n * r.width : 0, vy: n ? sy / n * r.height : 0, mask: mask, read: r.read || "texture copy", jitter: r.jitterPx || [0, 0], attrs: attrs(), format: r.format, rowsTopFirst: r.rowsTopFirst, channels: r.channels });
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
	Step     int        `json:"step"`
	Apply    bool       `json:"apply"`
	Missing  bool       `json:"missing"`
	Frame    int        `json:"frame"`
	N        int        `json:"n"`
	VX       float64    `json:"vx"`
	VY       float64    `json:"vy"`
	Mask     int        `json:"mask"`
	Read     string     `json:"read"`
	Attrs    string     `json:"attrs"`
	Jitter   [2]float64 `json:"jitter"`
	Format   string     `json:"format"`
	Channels struct {
		R string `json:"r"`
		G string `json:"g"`
		A string `json:"a"`
	} `json:"channels"`
}

// taaBallReadings runs the plan on one backend and returns the summarised readbacks.
func taaBallReadings(t *testing.T, backend string, track bool, plan []taaStep) []taaReading {
	t.Helper()
	ctx, closeBrowser := decalBrowser(t, backend)
	defer closeBrowser()
	url, stop := taaBallServer(t, taaBallScene(t, track))
	defer stop()
	if err := chromedp.Run(ctx, emulation.SetDeviceMetricsOverride(taaBallW, taaBallH, 1, false), chromedp.ActionFunc(func(ctx context.Context) error {
		_, err := page.AddScriptToEvaluateOnNewDocument(taaClockInit).Do(ctx)
		return err
	})); err != nil {
		t.Fatal(err)
	}
	decalNavigate(t, ctx, url, backend)
	var reads []taaReading
	if err := chromedp.Run(ctx, chromedp.Evaluate(taaRunScript(taaBallFramesBase64(t), plan), &reads, func(p *runtime.EvaluateParams) *runtime.EvaluateParams { return p.WithAwaitPromise(true) })); err != nil {
		t.Fatalf("the plan did not run: %v", err)
	}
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
			area := math.Pi * math.Pow(taaBallDiameter/2, 2)
			previous := 0
			for _, r := range got {
				t.Logf("%s: step %d apply %v frame %d: %d ball pixels, vector (%.3f, %.3f) px, %d mask pixels, %s %s [%s]", backend, r.Step, r.Apply, r.Frame, r.N, r.VX, r.VY, r.Mask, r.Format, r.Read, r.Attrs)
				if r.Missing {
					t.Fatalf("step %d: no readback came back", r.Step)
				}
				if r.Format != "rgba16float" || !strings.Contains(r.Channels.A, "reactive mask") || !strings.Contains(r.Channels.R, "previous frame minus this frame") {
					t.Errorf("step %d: the readback does not say what it is: format %q, r %q, a %q", r.Step, r.Format, r.Channels.R, r.Channels.A)
				}
				if backend == "webgl2" && r.Read != "float read" {
					t.Errorf("step %d: the WebGL read was %q, want a float read", r.Step, r.Read)
				}
				if previous != 0 && r.Frame-previous != r.Step-got[indexOfStep(got, previous)].Step {
					t.Errorf("step %d: frame %d is %d after the last reading, but %d steps passed: not one rendered frame per step", r.Step, r.Frame, r.Frame-previous, r.Step-got[indexOfStep(got, previous)].Step)
				}
				previous = r.Frame
				if !r.Apply {
					if r.N != 0 || r.Mask != 0 || r.VX != 0 || r.VY != 0 {
						t.Errorf("step %d applied no stream frame, yet the readback shows motion: %d pixels, vector (%.3f, %.3f), %d mask pixels", r.Step, r.N, r.VX, r.VY, r.Mask)
					}
					continue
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
