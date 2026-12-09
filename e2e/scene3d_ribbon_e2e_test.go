//go:build e2e

// Scene3D ribbons on a real GPU. A ball moves across the screen. Each frame the page applies one
// CommandSetRibbonPoints command built in Go (scene.RibbonTrail) and one transform command for the ball.
// The test captures a 1280 x 720 still after the last command and reads the pixels: the trail must be at
// least 40 px long, sit behind the ball, taper in width and fade in brightness from head to tail. It also
// reads the ribbon chunk's counters to prove that 120 frames of point replacement made no new GPU buffer,
// and reports the cost of the command per frame.
//
// Run with a GPU runner and GOSX_WATER_E2E_REQUIRE_WEBGPU=1 (the same gate as the water tests):
//
//	GOSX_WATER_E2E_REQUIRE_WEBGPU=1 /home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run --lock-timeout 3600 -- go test -tags e2e -run TestRibbon -timeout 600s ./e2e/
package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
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
	"m31labs.dev/gosx/runtimetest"
	"m31labs.dev/gosx/scene"
)

const (
	ribbonShotW = 1280
	ribbonShotH = 720
)

const ribbonPage = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#000;overflow:hidden}#s{width:%dpx;height:%dpx}</style></head><body>
<div id="s"></div>
<script src="/gosx/host-compat.js"></script>
<script src="/gosx/bootstrap-runtime.js"></script>
<script data-gosx-script="feature-scene3d"
 data-gosx-scene3d-webgl-url="/gosx/bootstrap-feature-scene3d-webgl.js"
 data-gosx-scene3d-webgpu-url="/gosx/bootstrap-feature-scene3d-webgpu.js"
 data-gosx-scene3d-command-url="/gosx/bootstrap-feature-scene3d-command.js"
 data-gosx-scene3d-ribbon-url="/gosx/bootstrap-feature-scene3d-ribbon.js"
 data-gosx-scene3d-hierarchy-url="/gosx/bootstrap-feature-scene3d-hierarchy.js"
 src="/gosx/bootstrap-feature-scene3d.js"></script>
<script>
window.ready = (async () => {
 window.handle = await window.__gosx_engine_factories.GoSXScene3D({
  mount: document.getElementById('s'), emit() {},
  props: %s
 });
 window.mounted = true;
})().catch(error => { window.mountError = String(error && error.stack || error); });
// prime applies one batch of two points and waits until the ribbon has been drawn at least once: the renderer
// may hold its first real draw back while shaders compile, and the frames in play() must each be drawn.
window.prime = async function() {
 const two = new Float32Array([0, 0, 0, 0.25, 0, 0]);
 let bin = ''; for (const b of new Uint8Array(two.buffer)) bin += String.fromCharCode(b);
 await window.handle.applyCommands([{ kind: 18, objectId: 'trail', data: { count: 2, points: btoa(bin) } }]);
 const deadline = performance.now() + 30000;
 while (window.__gosx_scene3d_ribbon_api.stats.draws < 1 && performance.now() < deadline) await new Promise(resolve => requestAnimationFrame(resolve));
 return window.__gosx_scene3d_ribbon_api.stats.draws;
};
// play applies one command batch per animation frame and records what each batch cost.
window.play = async function(frames) {
 const costs = [], intervals = [], drawn = []; let last = performance.now();
 for (const commands of frames) {
  const t0 = performance.now();
  await window.handle.applyCommands(commands);
  costs.push(performance.now() - t0);
  await new Promise(resolve => requestAnimationFrame(now => { intervals.push(now - last); last = now; resolve(); }));
  drawn.push(window.__gosx_scene3d_ribbon_api.stats.draws);
 }
 const sorted = costs.slice().sort((a, b) => a - b);
 return JSON.stringify({ frames: frames.length, medianCostMs: sorted[sorted.length >> 1], maxCostMs: sorted[sorted.length - 1], meanIntervalMs: intervals.reduce((a, b) => a + b, 0) / intervals.length, drawsEvery10: drawn.filter((_, i) => i %% 10 == 9) });
};
</script></body></html>`

// ribbonBallPath is the ball's world position at frame i: left to right at 0.25 units a frame, wrapping
// every 32 frames. Frames 112 to 119, the last eight, do not wrap, so the final trail is one straight line
// of 1.75 units, about 136 px at this camera distance and resolution.
func ribbonBallPath(i int) scene.Vector3 {
	return scene.Vec3(-4+0.25*float64(i%32), 0, 0)
}

func ribbonSceneJSON(t *testing.T) string {
	t.Helper()
	props := scene.Props{
		Camera: scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 8), FOV: 60, Near: 0.1, Far: 100},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.18, Segments: 16}, Material: scene.FlatMaterial{Color: "#ff8800"}, Position: ribbonBallPath(0)},
			scene.Ribbon{ID: "trail", Capacity: 8, HeadWidth: 12, TailWidth: 2, WidthMode: scene.RibbonWidthScreen, HeadAlpha: 1, TailAlpha: 0.1, Color: "#00ffcc", Blend: "additive"},
		),
	}
	data, err := json.Marshal(props.SceneIR())
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// ribbonFrames builds the command batches the way a game server would: a RibbonTrail pushes the ball's
// position and returns its one command, next to the ball's transform patch.
func ribbonFrames(t *testing.T, count int) string {
	t.Helper()
	trail := scene.NewRibbonTrail("trail", 8)
	var frames [][]scene.Command
	for i := 0; i < count; i++ {
		p := ribbonBallPath(i)
		trail.Push(p)
		frames = append(frames, []scene.Command{
			{Kind: scene.CommandSetTransform, ObjectID: "ball", Data: map[string]any{"x": p.X, "y": p.Y, "z": p.Z}},
			trail.Command(),
		})
	}
	data, err := json.Marshal(frames)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func ribbonServer(t *testing.T) (string, func()) {
	t.Helper()
	root := e2eRepoRoot(t)
	markup := fmt.Sprintf(ribbonPage, ribbonShotW, ribbonShotH, mustJSON(t, map[string]any{
		"width": ribbonShotW, "height": ribbonShotH, "responsive": false, "maxDevicePixelRatio": 1, "controls": "none",
		"shaded": true, "background": "#101820", "scene": json.RawMessage(ribbonSceneJSON(t)),
	}))
	mux := http.NewServeMux()
	mux.Handle("/gosx/", http.StripPrefix("/gosx/", http.FileServer(http.Dir(filepath.Join(runtimetest.Root(t), "static", "gosx")))))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(markup))
	})
	server := httptest.NewUnstartedServer(withHostCompat(t, root, mux.ServeHTTP))
	listener, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	server.Listener = listener
	server.Start()
	return fmt.Sprintf("http://localhost:%d", listener.Addr().(*net.TCPAddr).Port), server.Close
}

func ribbonBrowser(t *testing.T, backend string) (context.Context, func()) {
	t.Helper()
	browser, err := browsertest.Start(t.Context(), e2eChromePath(t), "--no-sandbox", "--mute-audio", "--window-size=1400,900")
	if err != nil {
		t.Skipf("chrome unavailable: %v", err)
	}
	ctx, cancel := context.WithTimeout(browser.Context, 240*time.Second)
	init := `window.__gosx_scene3d_render_truth = true;`
	if backend == "webgl2" {
		init += `window.__gosx_scene3d_force_webgl = true;`
	}
	if err := chromedp.Run(ctx, emulation.SetDeviceMetricsOverride(ribbonShotW, ribbonShotH, 1, false), chromedp.ActionFunc(func(ctx context.Context) error {
		_, err := page.AddScriptToEvaluateOnNewDocument(init).Do(ctx)
		return err
	})); err != nil {
		t.Fatal(err)
	}
	return ctx, func() { cancel(); browser.Close() }
}

func ribbonNavigate(t *testing.T, ctx context.Context, url, backend string) {
	t.Helper()
	err := chromedp.Run(ctx, chromedp.Navigate(url))
	for i := 0; err != nil && strings.Contains(err.Error(), "ERR_CONNECTION_REFUSED") && i < 20; i++ {
		time.Sleep(500 * time.Millisecond)
		err = chromedp.Run(ctx, chromedp.Navigate(url))
	}
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"webgpu": "webgpu", "webgl2": "webgl"}[backend]
	deadline := time.Now().Add(90 * time.Second)
	for time.Now().Before(deadline) {
		var state string
		_ = chromedp.Run(ctx, chromedp.Evaluate(`window.mountError ? 'error:' + window.mountError : (window.mounted ? (document.getElementById('s').getAttribute('data-gosx-scene3d-backend') || 'none') : '')`, &state))
		if strings.HasPrefix(state, "error:") {
			t.Fatalf("mount failed: %s", state)
		}
		if state == want {
			return
		}
		if state != "" && state != "none" {
			t.Fatalf("backend %q, want %q", state, want)
		}
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatal("scene did not mount")
}

type ribbonStats struct {
	BufferCreates, Uploads, UploadBytes, Draws int
	Loaded                                     bool
}

func TestRibbonTrailOnTheGPU(t *testing.T) {
	if !waterRequireWebGPU() {
		t.Skip("needs a real GPU: set GOSX_WATER_E2E_REQUIRE_WEBGPU=1 on a GPU runner (go test -tags e2e -run TestRibbon ./e2e)")
	}
	const frames = 120
	for _, backend := range []string{"webgpu", "webgl2"} {
		t.Run(backend, func(t *testing.T) {
			ctx, closeBrowser := ribbonBrowser(t, backend)
			defer closeBrowser()
			url, stop := ribbonServer(t)
			defer stop()
			ribbonNavigate(t, ctx, url, backend)
			// The chunk loads on its own because the scene declares a ribbon.
			if err := chromedp.Run(ctx, chromedp.Poll(`!!window.__gosx_scene3d_ribbon_api`, nil, chromedp.WithPollingTimeout(20*time.Second))); err != nil {
				t.Fatalf("the ribbon chunk did not load: %v", err)
			}
			// Start after the first frame, so the 120 frames below are drawn one by one and not folded into the first draw
			// (a cold shader compile can hold the first draw back for longer than the 120 frames last).
			if err := chromedp.Run(ctx, chromedp.Poll(`(() => { const el = document.getElementById('s'); return !!el.getAttribute('data-gosx-scene3d-first-frame') && el.getAttribute('data-gosx-scene3d-render-loop') === 'stopped'; })()`, nil, chromedp.WithPollingTimeout(30*time.Second))); err != nil {
				t.Fatalf("the scene did not draw its first frame: %v", err)
			}
			var primed int
			if err := chromedp.Run(ctx, chromedp.Evaluate(`window.prime()`, &primed, func(p *runtime.EvaluateParams) *runtime.EvaluateParams { return p.WithAwaitPromise(true) })); err != nil || primed < 1 {
				t.Fatalf("the renderer never drew the ribbon (draws=%d): %v", primed, err)
			}
			var raw string
			if err := chromedp.Run(ctx, chromedp.Evaluate(`window.play(`+ribbonFrames(t, frames)+`)`, &raw, func(p *runtime.EvaluateParams) *runtime.EvaluateParams { return p.WithAwaitPromise(true) })); err != nil {
				t.Fatal(err)
			}
			t.Logf("%s: per-frame command batch (ball transform + ribbon points): %s", backend, raw)
			time.Sleep(600 * time.Millisecond)
			var attrs string
			_ = chromedp.Run(ctx, chromedp.Evaluate(`(() => { const el = document.getElementById('s'); const out = {}; for (const a of el.attributes) if (/error|fallback|frame|render|backend|pipeline/.test(a.name)) out[a.name] = a.value; return JSON.stringify(out); })()`, &attrs))
			t.Logf("%s: mount attributes: %s", backend, attrs)
			var statsJSON string
			if err := chromedp.Run(ctx, chromedp.Evaluate(`JSON.stringify(window.__gosx_scene3d_ribbon_api.stats)`, &statsJSON)); err != nil {
				t.Fatal(err)
			}
			var stats struct{ BufferCreates, Uploads, UploadBytes, Draws int }
			if err := json.Unmarshal([]byte(statsJSON), &stats); err != nil {
				t.Fatal(err)
			}
			t.Logf("%s: ribbon counters after %d frames: %s", backend, frames, statsJSON)
			// One ribbon: WebGL makes a vertex and an index buffer, WebGPU adds a uniform buffer. No growth afterwards.
			if stats.Draws < frames/2 {
				t.Errorf("only %d ribbon draws for %d frames", stats.Draws, frames)
			}
			if stats.BufferCreates > 3 || stats.BufferCreates < 2 {
				t.Errorf("buffer creations = %d after %d point replacements, want 2 (WebGL) or 3 (WebGPU), made once", stats.BufferCreates, frames)
			}
			if stats.Uploads < frames/2 {
				t.Errorf("only %d uploads for %d frames", stats.Uploads, frames)
			}

			var shot []byte
			if err := chromedp.Run(ctx, chromedp.CaptureScreenshot(&shot)); err != nil {
				t.Fatal(err)
			}
			decoded, err := png.Decode(bytes.NewReader(shot))
			if err != nil {
				t.Fatal(err)
			}
			if dir := os.Getenv("GOSX_RIBBON_EVIDENCE"); dir != "" {
				_ = os.MkdirAll(dir, 0o755)
				_ = os.WriteFile(filepath.Join(dir, backend+"-ribbon.png"), shot, 0o644)
			}
			m := measureRibbonShot(decoded)
			t.Logf("%s: trail pixels=%d span=%d px (x %d..%d), head-end column height=%d px, tail-end column height=%d px, head brightness=%d, tail brightness=%d, ball center x=%d",
				backend, m.pixels, m.length, m.minX, m.maxX, m.headHeight, m.tailHeight, m.headBright, m.tailBright, m.ballX)
			if m.length < 40 {
				t.Errorf("trail is %d px long, want at least 40 px at %dx%d", m.length, ribbonShotW, ribbonShotH)
			}
			if m.ballX == 0 || m.maxX > m.ballX+14 {
				t.Errorf("trail reaches x=%d but the ball is at x=%d: the trail must stay behind the ball", m.maxX, m.ballX)
			}
			if m.headHeight <= m.tailHeight {
				t.Errorf("trail does not taper: %d px tall at the head, %d px at the tail", m.headHeight, m.tailHeight)
			}
			if m.headBright <= m.tailBright {
				t.Errorf("trail does not fade: brightness %d at the head, %d at the tail", m.headBright, m.tailBright)
			}
		})
	}
}

type ribbonMeasure struct {
	pixels, length, minX, maxX, headHeight, tailHeight, headBright, tailBright, ballX int
}

// measureRibbonShot finds the trail by its cyan-green color (the background is dark blue-gray and the ball
// is orange) and reads its extent, its height at each end and its brightness at each end.
func measureRibbonShot(img image.Image) ribbonMeasure {
	b := img.Bounds()
	m := ribbonMeasure{minX: 1 << 30, maxX: -1}
	heights := map[int]int{}
	bright := map[int]int{}
	var ballSum, ballCount int
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, bl, _ := img.At(x, y).RGBA()
			r, g, bl = r>>8, g>>8, bl>>8
			if g > 60 && bl > 40 && g > r+40 && bl > r+25 {
				m.pixels++
				heights[x]++
				if int(g) > bright[x] {
					bright[x] = int(g)
				}
				m.minX, m.maxX = min(m.minX, x), max(m.maxX, x)
			}
			if r > 200 && g > 90 && g < 190 && bl < 80 {
				ballSum += x
				ballCount++
			}
		}
	}
	if m.pixels == 0 {
		return m
	}
	m.length = m.maxX - m.minX + 1
	if ballCount > 0 {
		m.ballX = ballSum / ballCount
	}
	// Compare the first and last fifth of the trail's length.
	fifth := max(1, m.length/5)
	avg := func(from, to int, values map[int]int) int {
		sum, n := 0, 0
		for x := from; x < to; x++ {
			if values[x] > 0 {
				sum += values[x]
				n++
			}
		}
		if n == 0 {
			return 0
		}
		return sum / n
	}
	m.tailHeight, m.tailBright = avg(m.minX, m.minX+fifth, heights), avg(m.minX, m.minX+fifth, bright)
	m.headHeight, m.headBright = avg(m.maxX-fifth+1, m.maxX+1, heights), avg(m.maxX-fifth+1, m.maxX+1, bright)
	return m
}
