package scene3d_bench

import (
	"context"
	"encoding/json"
	"fmt"
	"html/template"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"time"

	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/browsertest"
)

// BrowserConfig configures how Chrome is launched for live head-to-head runs.
type BrowserConfig struct {
	ChromePath     string
	Headless       bool
	UseSwiftShader bool
	NoSandbox      bool
	Timeout        time.Duration
	ExtraFlags     []string
}

// ChromeLaunchFlags returns the ordered Chromium flags using browsertest GPU
// helpers. HardwareOrSwiftShaderGPUFlags is used by default; SwiftShaderWebGPUFlags
// is used when UseSwiftShader is true.
func ChromeLaunchFlags(cfg BrowserConfig) []string {
	var flags []string
	if cfg.UseSwiftShader {
		flags = append(flags, browsertest.SwiftShaderWebGPUFlags()...)
	} else {
		flags = append(flags, browsertest.HardwareOrSwiftShaderGPUFlags()...)
	}
	if cfg.NoSandbox || browsertest.NoSandboxRequested() {
		flags = append(flags, "--no-sandbox")
	}
	flags = append(flags, cfg.ExtraFlags...)
	return flags
}

// LaunchBrowser resolves Chrome via cfg.ChromePath or browsertest.FindChrome and
// starts an isolated browser session via browsertest.Start.
func LaunchBrowser(ctx context.Context, cfg BrowserConfig) (*browsertest.Browser, error) {
	chrome := strings.TrimSpace(cfg.ChromePath)
	if chrome == "" {
		found, err := browsertest.FindChrome()
		if err != nil {
			return nil, fmt.Errorf("scene3d_bench: find chrome: %w", err)
		}
		chrome = found
	}
	flags := ChromeLaunchFlags(cfg)
	return browsertest.Start(ctx, chrome, flags...)
}

// ReferenceHarnessConfig configures the Three.js reference HTML page.
// Either ThreeJSScriptBody (inline offline bundle) or ThreeJSScriptPath (served
// from local disk) or ThreeJSScriptURL (explicit local/server URL) may be set.
type ReferenceHarnessConfig struct {
	ThreeJSScriptBody string
	ThreeJSScriptPath string
	ThreeJSScriptURL  string
}

type referenceTemplateData struct {
	SpecJSON          template.JS
	ScriptTag         template.HTML
	InlineThreeScript template.JS
}

var referencePageTmpl = template.Must(template.New("threejs-bench").Parse(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Three.js Scene3D Parity Reference</title>
  <style>html,body{margin:0;padding:0;background:#070b12;overflow:hidden;}</style>
</head>
<body>
  <canvas id="bench-canvas"></canvas>
  {{.ScriptTag}}
  <script>
  (function() {
    "use strict";
    const SPEC = {{.SpecJSON}};
    const startParseMS = performance.now();
    {{.InlineThreeScript}}

    function heapBytes() {
      const m = performance && performance.memory;
      return m && typeof m.usedJSHeapSize === "number" ? m.usedJSHeapSize : 0;
    }

    function runHarness() {
      const THREE = window.THREE;
      if (!THREE) {
        window.__benchError = "THREE global is not loaded";
        window.__benchDone = true;
        return;
      }
      const canvas = document.getElementById("bench-canvas");
      canvas.width = SPEC.width;
      canvas.height = SPEC.height;
      const baselineHeapBytes = heapBytes();
      let peakHeapBytes = baselineHeapBytes;

      const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
      renderer.setPixelRatio(1);
      renderer.setSize(SPEC.width, SPEC.height, false);
      renderer.shadowMap.enabled = SPEC.shadowCascades > 0;

      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x070b12);
      const camera = new THREE.PerspectiveCamera(55, SPEC.width / SPEC.height, 0.2, 400);
      camera.position.set(0, 14, 24);
      camera.lookAt(0, 0, -10);

      const ambient = new THREE.AmbientLight(0xffffff, 0.35);
      scene.add(ambient);
      const sun = new THREE.DirectionalLight(0xfff4e0, 1.5);
      sun.position.set(12, 24, 14);
      sun.castShadow = SPEC.shadowCascades > 0;
      scene.add(sun);

      const boxGeo = new THREE.BoxGeometry(0.7, 0.7, 0.7);
      const sphereGeo = new THREE.SphereGeometry(0.4, 16, 12);

      if (SPEC.instanceCount > 0 && THREE.InstancedMesh) {
        const mat = new THREE.MeshStandardMaterial({ color: 0xf2a65a, roughness: 0.6, metalness: 0.1 });
        const inst = new THREE.InstancedMesh(boxGeo, mat, SPEC.instanceCount);
        const dummy = new THREE.Object3D();
        for (let i = 0; i < SPEC.instanceCount; i++) {
          dummy.position.set((i % 320) - 160, 0.3, -Math.floor(i / 320) * 1.2);
          dummy.updateMatrix();
          inst.setMatrixAt(i, dummy.matrix);
        }
        inst.instanceMatrix.needsUpdate = true;
        scene.add(inst);
      }

      const uniqueCount = SPEC.meshCount > 0 ? SPEC.meshCount : (SPEC.rigCount > 0 ? SPEC.rigCount : 0);
      const animatedMeshes = [];
      for (let i = 0; i < uniqueCount; i++) {
        const mat = new THREE.MeshStandardMaterial({
          color: 0xd4af37,
          roughness: 0.15 + 0.08 * (i % 10),
          metalness: 0.1 * (Math.floor(i / 10) % 10),
        });
        const m = new THREE.Mesh(i % 2 === 0 ? boxGeo : sphereGeo, mat);
        m.position.set((i % 32 - 16) * 1.4, 0.4, -Math.floor(i / 32) * 1.4);
        scene.add(m);
        if (SPEC.rigCount > 0) animatedMeshes.push(m);
      }

      const frames = [];
      let coldStartMS = 0;
      let frameIndex = 0;
      let lastRAF = 0;
      const totalFrames = SPEC.warmupFrames + SPEC.measuredFrames;

      function step(now) {
        if (frameIndex === 0) {
          renderer.render(scene, camera);
          coldStartMS = Math.max(0, performance.now() - startParseMS);
          lastRAF = now;
          if (SPEC.warmupFrames === 0 && SPEC.measuredFrames === 1) {
            const h = heapBytes();
            if (h > peakHeapBytes) peakHeapBytes = h;
            frames.push({
              frameTimeMs: coldStartMS,
              cpuSubmitMs: coldStartMS,
              drawCalls: renderer.info && renderer.info.render ? renderer.info.render.calls : 0,
              uploadCalls: renderer.info && renderer.info.memory ? renderer.info.memory.geometries + renderer.info.memory.textures : 0,
              uploadedBytes: 0,
              jsHeapUsedBytes: h,
            });
            window.__benchResult = {
              workload: SPEC.id,
              engine: "threejs",
              backend: "webgl2",
              coldStartMs: coldStartMS,
              baselineHeapBytes,
              peakHeapBytes,
              endHeapBytes: h,
              frames,
            };
            window.__benchDone = true;
            return;
          }
          frameIndex++;
          requestAnimationFrame(step);
          return;
        }

        const dt = Math.max(0, now - lastRAF);
        lastRAF = now;
        for (let i = 0; i < animatedMeshes.length; i++) {
          animatedMeshes[i].rotation.y += 0.02;
        }
        const t0 = performance.now();
        renderer.render(scene, camera);
        const cpuSubmitMs = Math.max(0, performance.now() - t0);
        const h = heapBytes();
        if (h > peakHeapBytes) peakHeapBytes = h;

        if (frameIndex > SPEC.warmupFrames) {
          frames.push({
            frameTimeMs: dt,
            cpuSubmitMs,
            drawCalls: renderer.info && renderer.info.render ? renderer.info.render.calls : 0,
            uploadCalls: 0,
            uploadedBytes: 0,
            jsHeapUsedBytes: h,
          });
        }
        frameIndex++;
        if (frameIndex <= totalFrames) {
          requestAnimationFrame(step);
        } else {
          window.__benchResult = {
            workload: SPEC.id,
            engine: "threejs",
            backend: "webgl2",
            coldStartMs: coldStartMS,
            baselineHeapBytes,
            peakHeapBytes,
            endHeapBytes: heapBytes(),
            frames,
          };
          window.__benchDone = true;
        }
      }
      requestAnimationFrame(step);
    }

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", runHarness, { once: true });
    } else {
      runHarness();
    }
  })();
  </script>
</body>
</html>`))

// RenderReferenceHTML builds a self-contained Three.js benchmark HTML document
// for spec without performing any network access.
func RenderReferenceHTML(spec WorkloadSpec, cfg ReferenceHarnessConfig) (string, error) {
	// The reference harness implements only plain mesh rendering. The
	// skinned-rig and PBR post-processing workloads need skeletal updates
	// and an effect chain the reference does not have, so refuse them
	// instead of publishing frame times under the same workload ID.
	if spec.ID == Workload500SkinnedRigs || spec.ID == WorkloadPBRPostFXHero {
		return "", fmt.Errorf("scene3d_bench: three.js reference does not implement workload %s", spec.ID)
	}
	specJSON, err := spec.ReferenceConfigJSON()
	if err != nil {
		return "", err
	}
	var scriptTag string
	if strings.TrimSpace(cfg.ThreeJSScriptURL) != "" {
		scriptTag = fmt.Sprintf(`<script src="%s"></script>`, template.HTMLEscapeString(cfg.ThreeJSScriptURL))
	}
	var inlineScript string
	if strings.TrimSpace(cfg.ThreeJSScriptBody) != "" {
		inlineScript = cfg.ThreeJSScriptBody
	}
	var buf strings.Builder
	err = referencePageTmpl.Execute(&buf, referenceTemplateData{
		SpecJSON:          template.JS(specJSON),
		ScriptTag:         template.HTML(scriptTag),
		InlineThreeScript: template.JS(inlineScript),
	})
	if err != nil {
		return "", err
	}
	return buf.String(), nil
}

// RenderGoSXCollectorJS returns a standalone browser JS snippet that records
// GoSX Scene3D frame timings, heap usage, cold-start latency, and GPU/CPU
// draw/upload counters into window.__benchResult matching RunInput.
func RenderGoSXCollectorJS(spec WorkloadSpec) (string, error) {
	specJSON, err := spec.ReferenceConfigJSON()
	if err != nil {
		return "", err
	}
	return fmt.Sprintf(`(function() {
  "use strict";
  const SPEC = %s;
  window.__gosx_scene3d_perf = true;
  const parseStartMS = performance.now();
  const frames = [];
  let cpuSubmitLatest = 0;
  let coldStartMS = 0;
  let lastRAF = 0;
  let frameCount = 0;
  const baselineHeap = (performance && performance.memory && performance.memory.usedJSHeapSize) || 0;
  let peakHeap = baselineHeap;

  if (typeof PerformanceObserver === "function") {
    try {
      new PerformanceObserver(function(list) {
        const entries = list.getEntries();
        for (let i = 0; i < entries.length; i++) {
          if (entries[i].name === "scene3d-render") {
            cpuSubmitLatest = entries[i].duration;
          }
        }
      }).observe({ entryTypes: ["measure"] });
    } catch (_err) {}
  }

  function findMount() {
    return document.querySelector("[data-gosx-scene3d-mounted]") || document.querySelector("[data-gosx-scene3d-renderer]");
  }

  function sampleFrame(now) {
    const mount = findMount();
    const mounted = mount && mount.getAttribute("data-gosx-scene3d-mounted") === "true";
    if (!mounted) {
      requestAnimationFrame(sampleFrame);
      return;
    }
    if (coldStartMS === 0) {
      coldStartMS = Math.max(0, performance.now() - parseStartMS);
      lastRAF = now;
      if (SPEC.warmupFrames === 0 && SPEC.measuredFrames === 1) {
        recordSample(mount, coldStartMS);
        finish(mount);
        return;
      }
      requestAnimationFrame(sampleFrame);
      return;
    }
    const dt = Math.max(0, now - lastRAF);
    lastRAF = now;
    frameCount++;
    if (frameCount > SPEC.warmupFrames) {
      recordSample(mount, dt);
    }
    if (frameCount < SPEC.warmupFrames + SPEC.measuredFrames) {
      requestAnimationFrame(sampleFrame);
    } else {
      finish(mount);
    }
  }

  function recordSample(mount, dt) {
    const stats = (mount && mount.__gosxScene3DWebGPUStats) || {};
    const h = (performance && performance.memory && performance.memory.usedJSHeapSize) || 0;
    if (h > peakHeap) peakHeap = h;
    const drawCalls = (stats.meshDrawCalls || 0) + (stats.gpuDrivenDraws || 0) + (stats.crowdDraws || 0);
    const uploadCalls = (stats.gpuDrivenUploads || 0) + (stats.crowdUploads || 0);
    const uploadedBytes = (stats.gpuDrivenUploadedBytes || 0) + (stats.crowdUploadedBytes || 0);
    const gpuMs = typeof stats.gpuMS === "number" && isFinite(stats.gpuMS) ? stats.gpuMS : 0;
    frames.push({
      frameTimeMs: dt,
      cpuSubmitMs: cpuSubmitLatest,
      gpuMs: gpuMs,
      hasGpu: typeof stats.gpuMS === "number" && isFinite(stats.gpuMS),
      drawCalls,
      uploadCalls,
      uploadedBytes,
      jsHeapUsedBytes: h,
    });
  }

  function finish(mount) {
    const backend = (mount && mount.getAttribute("data-gosx-scene3d-renderer")) || "unknown";
    const fallback = (mount && mount.getAttribute("data-gosx-scene3d-renderer-fallback")) || "";
    const endHeap = (performance && performance.memory && performance.memory.usedJSHeapSize) || 0;
    window.__benchResult = {
      workload: SPEC.id,
      engine: "gosx",
      backend,
      coldStartMs: coldStartMS,
      baselineHeapBytes: baselineHeap,
      peakHeapBytes: peakHeap,
      endHeapBytes: endHeap,
      frames,
      deviceLost: /device-lost|insufficient memory/i.test(fallback),
      deviceLostReason: fallback,
    };
    window.__benchDone = true;
  }

  requestAnimationFrame(sampleFrame);
})();`, string(specJSON)), nil
}

// Runner executes a single benchmark workload head-to-head.
type Runner interface {
	Run(ctx context.Context, spec WorkloadSpec) (ParityReport, error)
}

// BrowserRunner executes GoSX and Three.js benchmarks inside headless Chrome
// using browsertest.Start.
type BrowserRunner struct {
	Browser        BrowserConfig
	Reference      ReferenceHarnessConfig
	GoSXURLForSpec func(spec WorkloadSpec) (string, error)
}

// Run executes both GoSX Scene3D and the Three.js reference harness in Chrome
// and returns their aggregated ParityReport.
func (r *BrowserRunner) Run(ctx context.Context, spec WorkloadSpec) (ParityReport, error) {
	if err := spec.Validate(); err != nil {
		return ParityReport{}, err
	}
	if r.GoSXURLForSpec == nil {
		return ParityReport{}, fmt.Errorf("scene3d_bench: GoSXURLForSpec callback is required")
	}
	gosxURL, err := r.GoSXURLForSpec(spec)
	if err != nil {
		return ParityReport{}, fmt.Errorf("resolve GoSX URL for %s: %w", spec.ID, err)
	}

	refServer, refURL, err := r.startReferenceServer(spec)
	if err != nil {
		return ParityReport{}, err
	}
	defer refServer.Close()

	timeout := r.Browser.Timeout
	if timeout <= 0 {
		timeout = 90 * time.Second
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	browser, err := LaunchBrowser(runCtx, r.Browser)
	if err != nil {
		return ParityReport{}, err
	}
	defer browser.Close()

	collectorJS, err := RenderGoSXCollectorJS(spec)
	if err != nil {
		return ParityReport{}, err
	}

	gosxInput, err := collectRunFromURL(browser.Context, gosxURL, collectorJS)
	if err != nil {
		return ParityReport{}, fmt.Errorf("gosx run %s: %w", spec.ID, err)
	}
	threeInput, err := collectRunFromURL(browser.Context, refURL, "")
	if err != nil {
		return ParityReport{}, fmt.Errorf("threejs run %s: %w", spec.ID, err)
	}

	gosxMetrics, err := AggregateRun(gosxInput)
	if err != nil {
		return ParityReport{}, fmt.Errorf("aggregate gosx %s: %w", spec.ID, err)
	}
	threeMetrics, err := AggregateRun(threeInput)
	if err != nil {
		return ParityReport{}, fmt.Errorf("aggregate threejs %s: %w", spec.ID, err)
	}
	return CompareParity(gosxMetrics, threeMetrics)
}

func (r *BrowserRunner) startReferenceServer(spec WorkloadSpec) (*httptest.Server, string, error) {
	cfg := r.Reference
	var threeBody []byte
	if strings.TrimSpace(cfg.ThreeJSScriptPath) != "" {
		raw, err := os.ReadFile(cfg.ThreeJSScriptPath)
		if err != nil {
			return nil, "", fmt.Errorf("read Three.js script %s: %w", cfg.ThreeJSScriptPath, err)
		}
		threeBody = raw
		cfg.ThreeJSScriptURL = "/three.min.js"
	}
	htmlDoc, err := RenderReferenceHTML(spec, cfg)
	if err != nil {
		return nil, "", err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(htmlDoc))
	})
	if len(threeBody) > 0 {
		mux.HandleFunc("/three.min.js", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
			_, _ = w.Write(threeBody)
		})
	}
	srv := httptest.NewServer(mux)
	return srv, srv.URL + "/", nil
}

func collectRunFromURL(ctx context.Context, targetURL, preEvalJS string) (RunInput, error) {
	var raw string
	var scriptID page.ScriptIdentifier
	actions := []chromedp.Action{}
	if preEvalJS != "" {
		// Install the collector on every new document BEFORE navigating,
		// so its start timestamp is the navigation start and startup work
		// done during load counts toward cold start. Remove it afterwards
		// so it cannot leak into the next run in this browser.
		actions = append(actions, chromedp.ActionFunc(func(ctx context.Context) error {
			id, err := page.AddScriptToEvaluateOnNewDocument(preEvalJS).Do(ctx)
			scriptID = id
			return err
		}))
		defer func() {
			if scriptID != "" {
				_ = chromedp.Run(ctx, page.RemoveScriptToEvaluateOnNewDocument(scriptID))
			}
		}()
	}
	actions = append(actions, chromedp.Navigate(targetURL))
	actions = append(actions,
		chromedp.WaitReady("body", chromedp.ByQuery),
		chromedp.Poll(`window.__benchDone === true`, nil, chromedp.WithPollingInterval(50*time.Millisecond)),
		chromedp.Evaluate(`JSON.stringify({ result: window.__benchResult || null, error: window.__benchError || "" })`, &raw),
	)
	if err := chromedp.Run(ctx, actions...); err != nil {
		return RunInput{}, err
	}
	var envelope struct {
		Result *RunInput `json:"result"`
		Error  string    `json:"error"`
	}
	if err := json.Unmarshal([]byte(raw), &envelope); err != nil {
		return RunInput{}, fmt.Errorf("decode browser harness result: %w", err)
	}
	if envelope.Error != "" {
		return RunInput{}, fmt.Errorf("browser harness error: %s", envelope.Error)
	}
	if envelope.Result == nil {
		return RunInput{}, fmt.Errorf("browser harness returned null result")
	}
	return *envelope.Result, nil
}
