package perf

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func recoveredWaterPage(fallback string) PageReport {
	return PageReport{
		URL:                      "http://127.0.0.1/demos/water",
		LargestContentfulPaintMs: 9648,
		TotalBytesTransferred:    1,
		WebGL:                    &WebGLInfo{Renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)"},
		Scene: &SceneMetric{Mounts: []SceneMountMetric{{
			Index: 0, Backend: "webgl", Renderer: "webgl", Fallback: fallback,
		}}},
	}
}

func waterBudget() *BudgetFile {
	return &BudgetFile{
		DefaultProfile: "water-ci",
		Profiles:       map[string]BudgetProfile{"water-ci": {Assertions: []string{"lcp <= 2000"}}},
	}
}

func TestRendererRecoveryIgnoresInitialFallback(t *testing.T) {
	for fallback, want := range map[string]string{
		"webgpu-device-lost":                     "webgpu-device-lost",
		"webgpu-render-stall":                    "webgpu-render-stall",
		"webgpu-persistent-frame-error-fallback": "webgpu-persistent-frame-error-fallback",
		"webgpu-unavailable":                     "",
		"webgpu-feature-gap":                     "",
		"":                                       "",
	} {
		if got := RendererRecovery(recoveredWaterPage(fallback)); got != want {
			t.Errorf("fallback %q: recovery %q, want %q", fallback, got, want)
		}
	}
	page := recoveredWaterPage("")
	page.Scene.Counters = map[string]float64{"render-watchdog-fallbacks": 1}
	if got := RendererRecovery(page); got != "render-watchdog-fallback" {
		t.Errorf("watchdog counter: recovery %q", got)
	}
	if got := RendererRecovery(PageReport{URL: "http://127.0.0.1/docs"}); got != "" {
		t.Errorf("page without a scene: recovery %q", got)
	}
}

// webGPUWaterPage is a page that WebGPU draws. Its mount has these fields as
// well, written as in a report.
func webGPUWaterPage(fields string) PageReport {
	page := recoveredWaterPage("")
	page.WebGL = nil
	mount := &page.Scene.Mounts[0]
	mount.Backend, mount.Renderer = "webgpu", "webgpu"
	if err := json.Unmarshal([]byte(fields), mount); err != nil {
		panic(err)
	}
	return page
}

// recoveredWebGPUWaterPage is a page that lost its WebGPU device and got
// another one: the mount names no fallback.
func recoveredWebGPUWaterPage() PageReport {
	return webGPUWaterPage(`{"deviceLoss": {"count": 2, "afterNavigationMs": 8290}}`)
}

func TestRendererRecoverySeesALostDeviceThatWebGPUReplaced(t *testing.T) {
	if got := RendererRecovery(recoveredWebGPUWaterPage()); got != "webgpu-device-lost" {
		t.Errorf("lost device: recovery %q", got)
	}

	worker := webGPUWaterPage(`{}`)
	worker.Scene.Mounts[0].Attributes = map[string]string{
		"data-gosx-scene3d-offscreen-fallback": "offscreen-worker-error: webgpu-device-lost",
	}
	if got := RendererRecovery(worker); got != "webgpu-device-lost" {
		t.Errorf("device lost in an offscreen worker: recovery %q", got)
	}
	worker.Scene.Mounts[0].Attributes["data-gosx-scene3d-offscreen-fallback"] = "offscreen-worker-error: offscreen worker ready timed out"
	if got := RendererRecovery(worker); got != "" {
		t.Errorf("worker that never drew: recovery %q", got)
	}

	// The slow page itself causes this recovery, so it stays a measurement.
	stalled := webGPUWaterPage(`{}`)
	stalled.Scene.Mounts[0].Attributes = map[string]string{
		"data-gosx-scene3d-render-watchdog":            "recovering",
		"data-gosx-scene3d-render-watchdog-reason":     "webgpu-render-not-started",
		"data-gosx-scene3d-render-watchdog-recoveries": "1",
	}
	if got := RendererRecovery(stalled); got != "" {
		t.Errorf("stalled first frame: recovery %q", got)
	}
	result, err := EvaluateBudget(&Report{Pages: []PageReport{stalled}}, waterBudget(), "")
	if err != nil {
		t.Fatal(err)
	}
	if result.Passed || result.Pages[0].Inconclusive {
		t.Errorf("a slow first frame must fail: %+v", result)
	}
}

// CI run 51724204229: every load of the page lost its device, and the retry
// was read after WebGPU had taken over, just before the swap to WebGL.
func TestRetryThatWebGPUReplacedIsInconclusive(t *testing.T) {
	report := &Report{Pages: []PageReport{recoveredWaterPage("webgpu-device-lost")}}
	s := &Scenario{URLs: []string{report.Pages[0].URL}, diagnostics: &bytes.Buffer{}}
	run := func(*Scenario) (*Report, error) {
		page := recoveredWebGPUWaterPage()
		page.LargestContentfulPaintMs = 9960
		return &Report{Pages: []PageReport{page}}, nil
	}
	retryRecoveredPages(s, report, run)
	sampleTimings(s, report, 3, func(*Scenario) (*Report, error) {
		t.Error("sampled a page whose renderer recovered")
		return nil, nil
	})
	result, err := EvaluateBudget(report, waterBudget(), "")
	if err != nil {
		t.Fatal(err)
	}
	if page := result.Pages[0]; !result.Passed || !page.Inconclusive || page.Recovery != "webgpu-device-lost" {
		t.Fatalf("retry on a replaced WebGPU device: %+v", result)
	}

	clean := &Report{Pages: []PageReport{recoveredWebGPUWaterPage()}}
	retryRecoveredPages(s, clean, func(*Scenario) (*Report, error) {
		slow := recoveredWaterPage("")
		slow.LargestContentfulPaintMs = 2400
		return &Report{Pages: []PageReport{slow}}, nil
	})
	if result, err = EvaluateBudget(clean, waterBudget(), ""); err != nil || result.Passed {
		t.Fatalf("a retry that is slow without a recovery must fail: %v %+v", err, result)
	}
}

func TestBudgetFailureDuringRecoveryIsInconclusive(t *testing.T) {
	report := &Report{Pages: []PageReport{recoveredWaterPage("webgpu-device-lost")}}
	result, err := EvaluateBudget(report, waterBudget(), "")
	if err != nil {
		t.Fatal(err)
	}
	page := result.Pages[0]
	if !result.Passed || !page.Inconclusive || page.Recovery != "webgpu-device-lost" || page.Assertions[0].Passed {
		t.Fatalf("recovered page: %+v", result)
	}
	out := FormatBudgetResult(result)
	for _, want := range []string{"inconclusive", "SwiftShader", "backend=webgl", "recovery=webgpu-device-lost", "inc  lcp <= 2000"} {
		if !strings.Contains(out, want) {
			t.Errorf("formatted result lacks %q:\n%s", want, out)
		}
	}
}

func TestBudgetFailureWithoutRecoveryStillFails(t *testing.T) {
	for _, fallback := range []string{"", "webgpu-unavailable"} {
		report := &Report{Pages: []PageReport{recoveredWaterPage(fallback)}}
		result, err := EvaluateBudget(report, waterBudget(), "")
		if err != nil {
			t.Fatal(err)
		}
		if result.Passed || result.Pages[0].Inconclusive {
			t.Fatalf("fallback %q: a real LCP regression must fail: %+v", fallback, result)
		}
	}
}

func TestPassingRecoveredPageIsNotInconclusive(t *testing.T) {
	page := recoveredWaterPage("webgpu-device-lost")
	page.LargestContentfulPaintMs = 1200
	result, err := EvaluateBudget(&Report{Pages: []PageReport{page}}, waterBudget(), "")
	if err != nil {
		t.Fatal(err)
	}
	if !result.Passed || result.Pages[0].Inconclusive {
		t.Fatalf("passing page: %+v", result)
	}
}

func TestRetryRecoveredPagesRemeasuresOnlyRecoveredPages(t *testing.T) {
	clean := PageReport{URL: "http://127.0.0.1/docs/getting-started", LargestContentfulPaintMs: 400}
	report := &Report{Pages: []PageReport{clean, recoveredWaterPage("webgpu-device-lost")}}
	var log bytes.Buffer
	s := &Scenario{
		URLs:         []string{clean.URL, "http://127.0.0.1/demos/water"},
		Coverage:     true,
		Interactions: []Interaction{{Kind: "click", Selector: "#x"}},
		diagnostics:  &log,
	}
	var runs []Scenario
	retryRecoveredPages(s, report, func(r *Scenario) (*Report, error) {
		runs = append(runs, *r)
		page := recoveredWaterPage("")
		page.LargestContentfulPaintMs = 1100
		return &Report{Pages: []PageReport{page}}, nil
	})
	if len(runs) != 1 || len(runs[0].URLs) != 1 || runs[0].URLs[0] != "http://127.0.0.1/demos/water" {
		t.Fatalf("retries: %+v", runs)
	}
	if runs[0].Coverage {
		t.Fatal("retry of the second route captured coverage; the first attempt did not")
	}
	if len(runs[0].Interactions) != 1 {
		t.Fatal("retry of the last route dropped its interactions")
	}
	if report.Pages[0].LargestContentfulPaintMs != 400 || report.Pages[1].LargestContentfulPaintMs != 1100 {
		t.Fatalf("pages after retry: %+v", report.Pages)
	}
	result, err := EvaluateBudget(report, waterBudget(), "")
	if err != nil {
		t.Fatal(err)
	}
	if !result.Passed || result.Pages[1].Inconclusive {
		t.Fatalf("clean retry should be judged normally: %+v", result)
	}
	if !strings.Contains(log.String(), "renderer-recovery=webgpu-device-lost") || !strings.Contains(log.String(), "retry measured without a renderer recovery") {
		t.Fatalf("diagnostics:\n%s", log.String())
	}
}

func TestRetryThatRecoversAgainStaysInconclusive(t *testing.T) {
	report := &Report{Pages: []PageReport{recoveredWaterPage("webgpu-device-lost")}}
	var log bytes.Buffer
	s := &Scenario{URLs: []string{"http://127.0.0.1/demos/water"}, diagnostics: &log}
	retryRecoveredPages(s, report, func(*Scenario) (*Report, error) {
		return &Report{Pages: []PageReport{recoveredWaterPage("webgpu-device-lost")}}, nil
	})
	result, err := EvaluateBudget(report, waterBudget(), "")
	if err != nil {
		t.Fatal(err)
	}
	if !result.Passed || !result.Pages[0].Inconclusive {
		t.Fatalf("second recovery: %+v", result)
	}
	if !strings.Contains(log.String(), "retry recovered again") {
		t.Fatalf("diagnostics:\n%s", log.String())
	}
}

func TestRecoveryKeepsBudgetAndEvidenceErrorsAuthoritative(t *testing.T) {
	for name, assertions := range map[string][]string{
		"malformed expression":    {"lcp <= 2000", "lcp <=="},
		"missing required metric": {"lcp <= 2000", "no_such_metric <= 1"},
	} {
		budget := &BudgetFile{
			DefaultProfile: "p",
			Profiles:       map[string]BudgetProfile{"p": {Assertions: assertions}},
		}
		result, err := EvaluateBudget(&Report{Pages: []PageReport{recoveredWaterPage("webgpu-device-lost")}}, budget, "")
		if err != nil {
			t.Fatal(err)
		}
		page := result.Pages[0]
		if result.Passed || page.Passed {
			t.Fatalf("%s: recovery hid a budget error: %+v", name, result)
		}
		if !page.Assertions[0].Inconclusive || page.Assertions[1].Inconclusive {
			t.Fatalf("%s: only the measured lcp failure is inconclusive: %+v", name, page.Assertions)
		}
		out := FormatBudgetResult(result)
		if !strings.Contains(out, "inc  lcp <= 2000") || !strings.Contains(out, "fail") {
			t.Fatalf("%s: formatted result:\n%s", name, out)
		}
	}
}

func TestRetryPreservesInitialAttempt(t *testing.T) {
	first := recoveredWaterPage("webgpu-device-lost")
	first.LargestContentfulPaintMs = 10120
	clean := first
	clean.LargestContentfulPaintMs = 532
	clean.Scene = &SceneMetric{}
	report := &Report{Pages: []PageReport{first}}
	s := &Scenario{URLs: []string{first.URL}}
	retryRecoveredPages(s, report, func(_ *Scenario) (*Report, error) {
		return &Report{Pages: []PageReport{clean}}, nil
	})
	got := report.Pages[0]
	if got.LargestContentfulPaintMs != 532 {
		t.Fatalf("expected clean retry LCP 532, got %v", got.LargestContentfulPaintMs)
	}
	if got.InitialAttempt == nil || got.InitialAttempt.LargestContentfulPaintMs != 10120 || got.RecoveryReason != "webgpu-device-lost" {
		t.Fatalf("expected InitialAttempt (10120ms) and RecoveryReason preserved, got %+v", got)
	}
}
