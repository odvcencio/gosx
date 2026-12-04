package main

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/perf"
)

//go:embed resolve.ts
var resolveJS string

func recordTiming(browser *perf.Driver, url, out, mode, vendor string, duration int, resolve bool) error {
	const complete = "#bench3d-gallery[data-state=complete]"
	if err := chromedp.Run(browser.Context(), chromedp.WaitReady(complete, chromedp.ByQuery), chromedp.Sleep(300*time.Millisecond)); err != nil {
		return err
	}
	pageReport, err := perf.CollectPageReport(browser, url)
	if err != nil {
		return err
	}
	expr := fmt.Sprintf(`(() => {
  const mount = document.querySelector('[data-gosx-scene3d-mounted]');
  const handle = mount.__gosxScene3DHandle;
  const truth = JSON.parse(mount.dataset.gosxScene3dRenderBackendTruth);
  const stats = handle.getFrameStats(), gpu = mount.__gosxScene3DWebGPUStats;
  const marks = performance.getEntriesByType('mark').filter(x => x.name.startsWith('gosx:gallery:')).map(x => [x.name, x.startTime]);
  const range = Object.fromEntries(marks), start = range['gosx:gallery:start'], end = range['gosx:gallery:complete'];
  const expectedVendor = %q, expectedRenderWidth = %d, expectedRenderHeight = %d, expectResolve = %t;
  const seconds = %d;
  const pan = range['gosx:gallery:pan'];
  const camera = handle.getCamera();
  const gallery = document.querySelector('#bench3d-gallery');
  const finalCamera = window.__gosx_scene3d_api.timeline.sample(JSON.parse(gallery.dataset.timeline), seconds)[0].data;
  const finalPose = Object.entries(finalCamera).every(([k, v]) => Math.abs(camera[k] - v) < 1e-5);
  const resolveTimings = window.__museumResolveTimings?.filter(x => x.at >= start && x.at < end);
  if (truth.backend !== 'webgpu' || truth.deviceLost || truth.shaderDiagnostics.errors ||
      (expectedVendor && truth.adapterInfo.vendor !== expectedVendor) || stats.failedResources ||
      stats.width !== 1920 || stats.height !== 1080 || gpu.taaRenderWidth !== expectedRenderWidth ||
      gpu.taaRenderHeight !== expectedRenderHeight || mount.dataset.gosxScene3dLightCount !== '174' ||
      mount.dataset.gosxScene3dLightClustering !== 'clustered' || gpu.skinnedMeshObjects < 6 ||
      !(handle.__gosxClipFrameStats?.accepted >= 60) || !finalPose ||
      (seconds > 18 && !(pan > start && pan < end)) ||
      !(end - start > seconds * 1000 - 25) || (expectResolve && !(resolveTimings?.length > 20))) {
    throw Error('unexpected museum timing run ' + JSON.stringify({truth, stats, marks, camera, clips: handle.__gosxClipFrameStats, gpu}));
  }
  const perf = window.__gosx_perf;
  perf.flushObservers();
  const during = samples => samples.filter(s => s.startTime >= start && s.startTime < end).map(s => s.duration);
  return {truth, stats, marks, camera, resolveTimings, clipFrames: handle.__gosxClipFrameStats.accepted,
    cpuSubmitMs: during(perf.sceneRenderMeasures), rafMs: during(perf.presentedFrameIntervals)};
})()`, vendor, renderWidth(mode), renderHeight(mode), resolve, duration)
	var view json.RawMessage
	if err := browser.Evaluate(expr, &view); err != nil {
		return err
	}
	return saveJSON(out, map[string]any{"page": pageReport, "view": view})
}

func renderWidth(mode string) int {
	if mode == "upscale" {
		return 1280
	}
	return 1920
}

func renderHeight(mode string) int {
	return renderWidth(mode) * 9 / 16
}
