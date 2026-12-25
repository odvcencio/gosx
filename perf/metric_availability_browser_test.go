//go:build browser

package perf

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
)

func TestDriverNavigateActivatesProfilingTarget(t *testing.T) {
	d := requireDriver(t, 30*time.Second)
	if err := InjectDriver(d); err != nil {
		t.Fatal(err)
	}
	other, cancel := chromedp.NewContext(d.Context())
	defer cancel()
	if err := chromedp.Run(other, chromedp.Navigate("about:blank"), page.BringToFront()); err != nil {
		t.Fatal(err)
	}
	var hidden bool
	if err := d.Evaluate(`document.visibilityState === "hidden"`, &hidden); err != nil {
		t.Fatal(err)
	}
	if !hidden {
		t.Fatal("fixture did not background the profiling target")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!doctype html><h1>Foreground performance fixture</h1><script>requestAnimationFrame(function tick(){performance.measure('scene3d-render',{start:Math.max(0,performance.now()-1)});requestAnimationFrame(tick)});</script>`)
	}))
	defer srv.Close()
	if err := d.Navigate(srv.URL); err != nil {
		t.Fatal(err)
	}
	if err := chromedp.Run(d.Context(), chromedp.Poll(`document.visibilityState === 'visible' && window.__gosx_perf.availability.lcp && window.__gosx_perf.frameCount >= 2`, nil, chromedp.WithPollingTimeout(5*time.Second))); err != nil {
		t.Fatalf("foreground paint/frame samples: %v", err)
	}
	p, err := CollectPageReport(d, srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"lcp", "scene_p95", "frame_count"} {
		if value, found := ResolvePageMetric(name, p); !found || value <= 0 {
			t.Errorf("%s should have actual samples, got %v,%v", name, value, found)
		}
	}
	if !p.MetricAvailability.LongTasks {
		t.Fatal("long-task observer was not available in the foreground")
	}
}

func TestCollectPageReportUnsupportedObserversAreUnavailable(t *testing.T) {
	d := requireDriver(t, 30*time.Second)
	if err := chromedp.Run(d.Context(), chromedp.ActionFunc(func(ctx context.Context) error {
		_, err := page.AddScriptToEvaluateOnNewDocument(`window.PerformanceObserver = undefined;`).Do(ctx)
		return err
	})); err != nil {
		t.Fatal(err)
	}
	if err := InjectDriver(d); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!doctype html><h1>Unsupported observer fixture</h1>`)
	}))
	defer srv.Close()
	if err := d.Navigate(srv.URL); err != nil {
		t.Fatal(err)
	}
	if err := d.WaitReady(); err != nil {
		t.Fatal(err)
	}
	p, err := CollectPageReport(d, srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"lcp", "cls", "fid", "long_tasks", "tbt"} {
		if _, found := ResolvePageMetric(name, p); found {
			t.Errorf("%s is unavailable without PerformanceObserver", name)
		}
	}
	if _, found := ResolvePageMetric("network_kb", p); !found {
		t.Fatal("resource timing should remain available independently of observers")
	}
}

func TestInstrumentationFlushesPendingSceneMeasures(t *testing.T) {
	d := requireDriver(t, 10*time.Second)
	if err := InjectDriver(d); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!doctype html><h1>Pending observer fixture</h1>`)
	}))
	defer srv.Close()
	if err := d.Navigate(srv.URL); err != nil {
		t.Fatal(err)
	}
	var captured bool
	if err := d.Evaluate(`(function(){var p=window.__gosx_perf;var before=p.frameCount;performance.measure('scene3d-render',{start:Math.max(0,performance.now()-1)});p.flushObservers();return p.frameCount === before + 1;})()`, &captured); err != nil {
		t.Fatal(err)
	}
	if !captured {
		t.Fatal("pending scene measure was lost before the observer callback ran")
	}
	if err := d.Evaluate(`(() => {
		performance.clearMeasures('scene3d-render');
		performance.measure('scene3d-render', {start: performance.now()});
	})()`, nil); err != nil {
		t.Fatal(err)
	}
	p, err := CollectPageReport(d, srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	if p.Scene == nil || p.Scene.CPURenderSubmit == nil || p.Scene.CPURenderSubmit.Stats.Count != 2 {
		t.Fatalf("CPU submit must include both the cleared and the live measure once: %+v", p.Scene)
	}
}

func TestCollectPageReportCapturesFirstCompleteSceneFrame(t *testing.T) {
	d := requireDriver(t, 10*time.Second)
	if err := InjectDriver(d); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!doctype html><div id="scene" data-gosx-scene3d-mounted="true"></div><script>
const mount = document.getElementById('scene');
function announce(firstCompleteFrameMs, failedResources) {
  mount.dispatchEvent(new CustomEvent('gosx:scene3d:first-complete-frame', {
    detail: {firstCompleteFrameMs, failedResources}
  }));
}
performance.measure('scene3d-render', {start: performance.now()});
window.readyEventAt = performance.now();
announce(12.5, 1);
announce(3, 0);
</script>`)
	}))
	defer srv.Close()
	if err := d.Navigate(srv.URL); err != nil {
		t.Fatal(err)
	}
	var eventAt float64
	if err := d.Evaluate(`window.readyEventAt`, &eventAt); err != nil {
		t.Fatal(err)
	}
	p, err := CollectPageReport(d, srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	if p.Scene == nil || len(p.Scene.Mounts) != 1 {
		t.Fatalf("expected one observed scene mount: %+v", p.Scene)
	}
	ready := p.Scene.Mounts[0].FirstCompleteFrame
	if ready == nil || ready.AfterNavigationMs < eventAt || ready.RendererElapsedMs != 12.5 || ready.FailedResources != 1 {
		t.Fatalf("first complete frame was lost or overwritten: %+v (event at %.2f ms)", ready, eventAt)
	}
}

func TestCollectPageReportRecordsLostDevices(t *testing.T) {
	d := requireDriver(t, 10*time.Second)
	if err := InjectDriver(d); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!doctype html>
<div id="lost" data-gosx-scene3d-mounted="true" data-gosx-scene3d-renderer="webgpu"></div>
<div id="kept" data-gosx-scene3d-mounted="true" data-gosx-scene3d-renderer="webgl"></div><script>
function reset(id, phase, backend, reason) {
  document.getElementById(id).dispatchEvent(new CustomEvent('gosx:scene3d:graphics-reset', {
    detail: {phase, backend, reason, count: 1}
  }));
}
performance.measure('scene3d-render', {start: performance.now()});
window.lostAt = performance.now();
for (let i = 0; i < 2; i++) {
  reset('lost', 'lost', 'webgpu', 'webgpu-device-lost');
  reset('lost', 'restored', 'webgpu', 'webgpu-device-lost');
}
reset('kept', 'lost', 'webgl', 'webgl-context-lost');
reset('kept', 'restored', 'webgl', 'webgl-context-restored');
</script>`)
	}))
	defer srv.Close()
	if err := d.Navigate(srv.URL); err != nil {
		t.Fatal(err)
	}
	var lostAt float64
	if err := d.Evaluate(`window.lostAt`, &lostAt); err != nil {
		t.Fatal(err)
	}
	p, err := CollectPageReport(d, srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	if p.Scene == nil || len(p.Scene.Mounts) != 2 {
		t.Fatalf("expected two observed scene mounts: %+v", p.Scene)
	}
	// Read the losses from the JSON, as a reader of the report does. Maps,
	// because a struct would also accept names in another case.
	data, err := json.Marshal(p.Scene.Mounts)
	if err != nil {
		t.Fatal(err)
	}
	var mounts []map[string]any
	if err := json.Unmarshal(data, &mounts); err != nil {
		t.Fatal(err)
	}
	loss, _ := mounts[0]["deviceLoss"].(map[string]any)
	if at, _ := loss["afterNavigationMs"].(float64); loss["count"] != 2.0 || at < lostAt {
		t.Errorf("lost WebGPU device: %v (event at %.2f ms)", mounts[0]["deviceLoss"], lostAt)
	}
	if loss, ok := mounts[1]["deviceLoss"]; ok {
		t.Errorf("a lost WebGL context counts as a lost device: %v", loss)
	}
	if got := RendererRecovery(*p); got != "webgpu-device-lost" {
		t.Errorf("recovery %q", got)
	}
}
