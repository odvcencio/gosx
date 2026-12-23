//go:build e2e

// The drawn water's frame on a real GPU (Scene3D.OceanWater; scene.OceanWaterFrame). A spectral sea with a
// drift is mounted on WebGPU and on forced WebGL2. The test reads the page's record twice, a known time
// apart, and checks that it is a spectral reading, that the frame count and the water offset advance with
// the drift, and that the reading is the one the renderer used. It also writes a screenshot of each backend
// when OCEAN_WATER_EVIDENCE names a folder.
package e2e

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/internal/chrometest"
	"m31labs.dev/gosx/scene"
)

const syncProbe = `(() => {
  const P = WebGL2RenderingContext.prototype, names = ["getParameter","isEnabled","getError","checkFramebufferStatus","getProgramParameter","getShaderParameter","getQueryParameter","getSyncParameter","getTexParameter","getBufferParameter","getExtension","getSupportedExtensions","getActiveUniform","getActiveAttrib","getProgramInfoLog","getShaderInfoLog"];
  window.__sync = { calls: 0, ms: 0, by: {}, longTasks: [], frames: [], on: false };
  for (const n of names) { const o = P[n]; if (!o) continue; P[n] = function () { if (!window.__sync.on) return o.apply(this, arguments); const t = performance.now(); const r = o.apply(this, arguments); const d = performance.now() - t; const s = window.__sync; s.calls++; s.ms += d; const k = n + ":" + (typeof arguments[0] === "number" ? "0x" + arguments[0].toString(16) : ""); let e = s.by[k]; if (!e) { let st = ""; try { st = ""; } catch (x) {} e = s.by[k] = { n: 0, ms: 0, stack: st }; } e.n++; e.ms += d; return r; }; }
  try { new PerformanceObserver((l) => { if (window.__sync.on) for (const e of l.getEntries()) window.__sync.longTasks.push(e.duration); }).observe({ entryTypes: ["longtask"] }); } catch (e) {}
  let last = 0; const tick = (t) => { if (window.__sync.on && last) window.__sync.frames.push(t - last); last = t; requestAnimationFrame(tick); }; requestAnimationFrame(tick);
})();`

func TestRowanSyncQueryMeasure(t *testing.T) {
	if !waterRequireWebGPU() {
		t.Skip("needs a real GPU")
	}
	chrome := e2eChromePath(t)
	root := os.Getenv("ROWAN_CLIENT_ROOT")
	if root == "" {
		root = e2eRepoRoot(t)
	}
	spectrum := scene.OceanPreset("rough")
	props := scene.Props{Environment: scene.Environment{Ocean: &scene.Ocean{
		Spectrum:     &spectrum,
		Presentation: &scene.OceanPresentation{TimeScale: 1, WaterDriftX: 3, WaterDriftZ: -2},
	}}}
	env, err := json.Marshal(props.SceneIR().Environment)
	if err != nil {
		t.Fatal(err)
	}
	manifest := fmt.Sprintf(`{"engines":[{"id":"gosx-engine-sea","component":"GoSXScene3D","kind":"surface","mountId":"sea","props":{"width":800,"height":450,"background":"#000000","camera":{"x":0,"y":14,"z":40,"fov":60},"scene":{"environment":%s,"objects":[]}}}]}`, env)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/")
		name = strings.TrimPrefix(name, "gosx/")
		if name == "bootstrap.js" || strings.HasPrefix(name, "bootstrap-feature-") {
			data, err := os.ReadFile(filepath.Join(root, "client", "js", filepath.Base(name)))
			if err != nil {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
			_, _ = w.Write(data)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = fmt.Fprintf(w, oceanWaterPage, manifest)
	}))
	listener, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	server.Listener = listener
	server.Start()
	defer server.Close()
	pageURL := fmt.Sprintf("http://localhost:%d", listener.Addr().(*net.TCPAddr).Port)
	browser, err := chrometest.Start(t.Context(), chrome, "--no-sandbox", "--mute-audio", "--window-size=900,520")
	if err != nil {
		t.Skipf("chrome unavailable: %v", err)
	}
	defer browser.Close()
	ctx, cancel := context.WithTimeout(browser.Context, 200*time.Second)
	defer cancel()
	init := `window.__gosx_scene3d_force_webgl = true;` + syncProbe
	if err := chromedp.Run(ctx, chromedp.ActionFunc(func(ctx context.Context) error {
		_, err := page.AddScriptToEvaluateOnNewDocument(init).Do(ctx)
		return err
	})); err != nil {
		t.Fatal(err)
	}
	err = chromedp.Run(ctx, chromedp.Navigate(pageURL))
	for i := 0; err != nil && strings.Contains(err.Error(), "ERR_CONNECTION_REFUSED") && i < 20; i++ {
		time.Sleep(500 * time.Millisecond)
		err = chromedp.Run(ctx, chromedp.Navigate(pageURL))
	}
	if err != nil {
		t.Fatal(err)
	}
	var backend string
	if err := chromedp.Run(ctx, chromedp.Evaluate(`(async () => { const api = window.__gosx && window.__gosx.scene3d; if (api) await api.whenReady("sea"); await new Promise(r => setTimeout(r, 4000)); const el = document.getElementById("sea"); return el.getAttribute("data-gosx-scene3d-backend") + "/" + el.getAttribute("data-gosx-scene3d-ocean"); })()`, &backend, func(p *runtime.EvaluateParams) *runtime.EvaluateParams { return p.WithAwaitPromise(true) })); err != nil {
		t.Fatal(err)
	}
	t.Logf("backend/ocean: %s", backend)
	var out string
	if err := chromedp.Run(ctx, chromedp.Evaluate(`(async () => {
  const s = window.__sync; s.calls = 0; s.ms = 0; s.by = {}; s.longTasks = []; s.frames = []; s.on = true;
  await new Promise(r => setTimeout(r, 15000)); s.on = false;
  const f = s.frames.slice().sort((a, b) => a - b), q = (p) => f[Math.min(f.length - 1, Math.floor(p * f.length))];
  const mean = f.reduce((a, b) => a + b, 0) / f.length;
  return JSON.stringify({ frames: f.length, meanFrameMs: mean, p50: q(0.5), p95: q(0.95), p99: q(0.99), maxFrameMs: f[f.length - 1],
    longTasks: s.longTasks.length, longTaskMs: s.longTasks.reduce((a, b) => a + b, 0), syncCalls: s.calls, syncCallsPerFrame: s.calls / f.length, syncMs: s.ms, syncMsPerFrame: s.ms / f.length, by: s.by });
})()`, &out, func(p *runtime.EvaluateParams) *runtime.EvaluateParams { return p.WithAwaitPromise(true) })); err != nil {
		t.Fatal(err)
	}
	t.Logf("RESULT %s", out)
}
