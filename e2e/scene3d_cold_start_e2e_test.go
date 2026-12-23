//go:build e2e

// Cold-start timeline for a Scene3D route on a real GPU. For each backend and
// each of cold (browser cache cleared before every load) and warm (cache
// primed once) the test loads the route N times and records, from the first
// byte to the first complete frame: when the adapter and device resolve, when
// each renderer or feature chunk is fetched and run, how long each pipeline
// takes to create, the first queue submit, the first complete frame, and the
// validation errors. It then logs p50 and p95 and, when a budget is set,
// fails a run that is slower than the budget.
//
//	/home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run --lock-timeout 3600 -- \
//	    env GOSX_COLD_START_RUNS=20 go test -tags e2e -timeout 60m -run TestSceneColdStart ./e2e/
//
// Environment:
//
//	GOSX_COLD_START_PATH           route to load (default /demos/beacon)
//	GOSX_COLD_START_RUNS           loads per backend and mode (default 5)
//	GOSX_COLD_START_OUT            file that receives one JSON line per load
//	GOSX_COLD_START_GPU_P95_MS     fail when the WebGPU cold p95 exceeds this (default none)
//	GOSX_COLD_START_GAP_MS         fail when WebGPU p50 exceeds WebGL2 p50 by more than this (default none)
//	GOSX_E2E_DOCS_DIST             reuse a built docs dist instead of building one
package e2e

import (
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strconv"
	"testing"
	"time"

	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/chromedp"
)

// coldStartRecorder runs before every script of the page. It wraps the GPU
// entry points and records a timestamp (performance.now(), so milliseconds
// since the navigation began) for each step of the mount. It changes no
// behaviour: every wrapper calls through.
const coldStartRecorder = `(() => {
  const R = { marks: [], pipelines: [], shaders: { n: 0, ms: 0 }, glPrograms: { n: 0, ms: 0 }, submits: 0,
    uncaptured: [], validation: 0, longTasks: [], loafs: [], backend: '' };
  window.__cold = R;
  const mark = (name, extra) => { R.marks.push(Object.assign({ name: name, t: performance.now() }, extra || {})); };
  const once = {};
  const first = (name, extra) => { if (!once[name]) { once[name] = true; mark(name, extra); } };
  document.addEventListener('DOMContentLoaded', () => mark('dom.contentLoaded'));
  window.addEventListener('load', () => mark('window.load'));
  document.addEventListener('gosx:ready', () => mark('gosx.ready'));
  const dispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function(e) {
    if (e && e.type === 'gosx:scene3d:first-complete-frame') {
      R.firstCompleteFrame = performance.now();
      R.firstCompleteFrameOwn = e.detail && e.detail.firstCompleteFrameMs;
      R.failedResources = e.detail && e.detail.failedResources;
      mark('scene.firstCompleteFrame');
    }
    return dispatch.call(this, e);
  };
  try {
    new PerformanceObserver(list => { for (const e of list.getEntries()) R.longTasks.push({ t: e.startTime, d: e.duration }); }).observe({ type: 'longtask', buffered: true });
  } catch (_) {}
  try {
    new PerformanceObserver(list => { for (const e of list.getEntries()) {
      R.loafs.push({ t: e.startTime, d: e.duration, blocking: e.blockingDuration,
        scripts: (e.scripts || []).map(s => ({ src: s.sourceURL, invoker: s.invoker, type: s.invokerType, start: s.startTime, exec: s.executionStart, d: s.duration, comp: s.forcedStyleAndLayoutDuration })) });
    } }).observe({ type: 'long-animation-frame', buffered: true });
  } catch (_) {}

  const gpu = navigator.gpu;
  if (gpu && gpu.requestAdapter) {
    const req = gpu.requestAdapter.bind(gpu);
    gpu.requestAdapter = function(opts) {
      mark('gpu.requestAdapter.call');
      const p = req(opts);
      p.then(() => first('gpu.requestAdapter.done'), () => first('gpu.requestAdapter.fail'));
      return p;
    };
  }
  if (window.GPUAdapter) {
    const orig = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = function(desc) {
      mark('gpu.requestDevice.call', { features: desc && desc.requiredFeatures ? desc.requiredFeatures.length : 0 });
      const p = orig.call(this, desc);
      p.then(dev => {
        first('gpu.requestDevice.done');
        try { dev.addEventListener('uncapturederror', ev => { R.validation++; R.uncaptured.push(String(ev.error && ev.error.message || ev.error).slice(0, 300)); }); } catch (_) {}
      }, () => first('gpu.requestDevice.fail'));
      return p;
    };
  }
  if (window.GPUDevice) {
    const D = GPUDevice.prototype;
    const sm = D.createShaderModule;
    D.createShaderModule = function(d) { const s = performance.now(); try { return sm.call(this, d); } finally { R.shaders.n++; R.shaders.ms += performance.now() - s; } };
    for (const kind of ['Render', 'Compute']) {
      const sync = D['create' + kind + 'Pipeline'];
      if (sync) D['create' + kind + 'Pipeline'] = function(d) {
        const s = performance.now();
        try { return sync.call(this, d); } finally { R.pipelines.push({ kind: kind, mode: 'sync', label: (d && d.label) || '', at: s, ms: performance.now() - s }); first('gpu.firstPipeline'); }
      };
      const asyncFn = D['create' + kind + 'PipelineAsync'];
      if (asyncFn) D['create' + kind + 'PipelineAsync'] = function(d) {
        const s = performance.now();
        const p = asyncFn.call(this, d);
        p.then(() => R.pipelines.push({ kind: kind, mode: 'async', label: (d && d.label) || '', at: s, ms: performance.now() - s }), () => {});
        return p;
      };
    }
  }
  if (window.GPUQueue) {
    const submit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function(b) { R.submits++; first('gpu.firstSubmit'); return submit.call(this, b); };
  }
  if (window.GPUCanvasContext) {
    const gct = GPUCanvasContext.prototype.getCurrentTexture;
    GPUCanvasContext.prototype.getCurrentTexture = function() { first('gpu.firstGetCurrentTexture'); return gct.call(this); };
  }
  if (window.WebGL2RenderingContext) {
    const P = WebGL2RenderingContext.prototype;
    const link = P.linkProgram;
    P.linkProgram = function(p) { const s = performance.now(); try { return link.call(this, p); } finally { R.glPrograms.n++; R.glPrograms.ms += performance.now() - s; first('gl.firstLink'); } };
    for (const n of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) {
      const o = P[n];
      P[n] = function() { first('gl.firstDraw'); return o.apply(this, arguments); };
    }
  }
})();`

type coldRun struct {
	Backend  string  `json:"backend"`
	Mode     string  `json:"mode"`
	Index    int     `json:"index"`
	Complete float64 `json:"completeMs"`
	Marks    []struct {
		Name string  `json:"name"`
		T    float64 `json:"t"`
	} `json:"marks"`
	Pipelines []struct {
		Kind  string  `json:"kind"`
		Mode  string  `json:"mode"`
		Label string  `json:"label"`
		At    float64 `json:"at"`
		Ms    float64 `json:"ms"`
	} `json:"pipelines"`
	Shaders struct {
		N  int     `json:"n"`
		Ms float64 `json:"ms"`
	} `json:"shaders"`
	GLPrograms struct {
		N  int     `json:"n"`
		Ms float64 `json:"ms"`
	} `json:"glPrograms"`
	Validation int      `json:"validation"`
	Uncaptured []string `json:"uncaptured"`
	LongTasks  []struct {
		T float64 `json:"t"`
		D float64 `json:"d"`
	} `json:"longTasks"`
	Loafs []struct {
		T       float64 `json:"t"`
		D       float64 `json:"d"`
		Scripts []struct {
			Src  string  `json:"src"`
			Exec float64 `json:"exec"`
			D    float64 `json:"d"`
		} `json:"scripts"`
	} `json:"loafs"`
	Resources []struct {
		Name     string  `json:"name"`
		Type     string  `json:"type"`
		Start    float64 `json:"start"`
		End      float64 `json:"end"`
		Transfer float64 `json:"transfer"`
	} `json:"resources"`
	Nav struct {
		ResponseEnd     float64 `json:"responseEnd"`
		DomInteractive  float64 `json:"domInteractive"`
		DomContentEnd   float64 `json:"domContentEnd"`
		Load            float64 `json:"load"`
		FirstPaint      float64 `json:"firstPaint"`
		FirstContentful float64 `json:"firstContentful"`
	} `json:"nav"`
	RendererBackend string `json:"rendererBackend"`
}

func (r *coldRun) mark(name string) float64 {
	for _, m := range r.Marks {
		if m.Name == name {
			return m.T
		}
	}
	return -1
}

const coldCollect = `(() => {
  const R = window.__cold;
  const nav = performance.getEntriesByType('navigation')[0] || {};
  const paints = {}; for (const p of performance.getEntriesByType('paint')) paints[p.name] = p.startTime;
  const mount = document.querySelector('[data-gosx-scene3d-mounted]');
  return JSON.parse(JSON.stringify({
    completeMs: R.firstCompleteFrame || 0, marks: R.marks, pipelines: R.pipelines, shaders: R.shaders, glPrograms: R.glPrograms,
    validation: R.validation, uncaptured: R.uncaptured, longTasks: R.longTasks, loafs: R.loafs,
    resources: performance.getEntriesByType('resource').map(e => ({ name: e.name, type: e.initiatorType, start: e.startTime, end: e.responseEnd, transfer: e.transferSize })),
    nav: { responseEnd: nav.responseEnd, domInteractive: nav.domInteractive, domContentEnd: nav.domContentLoadedEventEnd, load: nav.loadEventEnd,
           firstPaint: paints['first-paint'] || 0, firstContentful: paints['first-contentful-paint'] || 0 },
    rendererBackend: mount ? (mount.getAttribute('data-gosx-scene3d-backend') || '') : ''
  }));
})()`

func percentile(values []float64, p float64) float64 {
	if len(values) == 0 {
		return 0
	}
	sorted := append([]float64(nil), values...)
	sort.Float64s(sorted)
	idx := int(float64(len(sorted)) * p)
	if idx >= len(sorted) {
		idx = len(sorted) - 1
	}
	return sorted[idx]
}

func TestSceneColdStart(t *testing.T) {
	requireRenderGPU(t)
	chrome := e2eChromePath(t)
	route := os.Getenv("GOSX_COLD_START_PATH")
	if route == "" {
		route = "/demos/beacon"
	}
	runs := 5
	if v := os.Getenv("GOSX_COLD_START_RUNS"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			t.Fatalf("GOSX_COLD_START_RUNS=%q", v)
		}
		runs = n
	}
	var out *os.File
	if path := os.Getenv("GOSX_COLD_START_OUT"); path != "" {
		f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		out = f
	}
	app := startProductionDocsApp(t)

	p50 := map[string]float64{}
	for _, backend := range []string{"webgpu", "webgl"} {
		for _, mode := range []string{"cold", "warm"} {
			backend, mode := backend, mode
			init := coldStartRecorder
			if backend == "webgl" {
				init = "window.__gosx_scene3d_force_webgl = true;" + init
			}
			page := newBrowserPage(t, chrome, nil, 1440, 900, init, 5*time.Minute)
			load := func(i int) coldRun {
				if err := chromedp.Run(page.ctx, chromedp.Navigate("about:blank")); err != nil {
					t.Fatal(err)
				}
				if mode == "cold" {
					if err := chromedp.Run(page.ctx, network.ClearBrowserCache(), network.SetCacheDisabled(true)); err != nil {
						t.Fatal(err)
					}
				} else if err := chromedp.Run(page.ctx, network.SetCacheDisabled(false)); err != nil {
					t.Fatal(err)
				}
				page.navigate(t, app.baseURL+route)
				page.waitFor(t, `!!(window.__cold && window.__cold.firstCompleteFrame)`, 60*time.Second, fmt.Sprintf("%s %s first complete frame (run %d)", backend, mode, i))
				time.Sleep(400 * time.Millisecond) // let the load event and trailing observers land
				var run coldRun
				page.eval(t, coldCollect, &run)
				run.Backend, run.Mode, run.Index = backend, mode, i
				if out != nil {
					line, _ := json.Marshal(run)
					fmt.Fprintf(out, "%s\n", line)
				}
				return run
			}
			if mode == "warm" {
				load(-1) // prime the cache
			}
			var completes []float64
			bad := 0
			for i := 0; i < runs; i++ {
				run := load(i)
				if run.Validation != 0 {
					bad += run.Validation
					t.Errorf("%s %s run %d: %d validation errors: %v", backend, mode, i, run.Validation, run.Uncaptured)
				}
				completes = append(completes, run.Complete)
			}
			if errs := page.PageErrors(); len(errs) != 0 {
				t.Errorf("%s %s page errors: %v", backend, mode, errs)
			}
			p50[backend+"/"+mode] = percentile(completes, 0.5)
			t.Logf("COLDSTART route=%s backend=%s mode=%s n=%d firstCompleteFrame p50=%.0f p95=%.0f min=%.0f max=%.0f validation=%d",
				route, backend, mode, len(completes), percentile(completes, 0.5), percentile(completes, 0.95), percentile(completes, 0), percentile(completes, 1), bad)
			if backend == "webgpu" && mode == "cold" {
				if v := os.Getenv("GOSX_COLD_START_GPU_P95_MS"); v != "" {
					limit, _ := strconv.ParseFloat(v, 64)
					if got := percentile(completes, 0.95); got > limit {
						t.Errorf("WebGPU cold first complete frame p95 %.0f ms exceeds %.0f ms", got, limit)
					}
				}
			}
		}
	}
	if v := os.Getenv("GOSX_COLD_START_GAP_MS"); v != "" {
		limit, _ := strconv.ParseFloat(v, 64)
		for _, mode := range []string{"cold", "warm"} {
			if gap := p50["webgpu/"+mode] - p50["webgl/"+mode]; gap > limit {
				t.Errorf("WebGPU %s p50 is %.0f ms behind WebGL2, limit %.0f ms", mode, gap, limit)
			}
		}
	}
}
