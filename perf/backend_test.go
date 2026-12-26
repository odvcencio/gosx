package perf

import (
	"bytes"
	"reflect"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/browsertest"
)

func TestNormalizeBackend(t *testing.T) {
	cases := map[string]string{
		"":        BackendAuto,
		"   ":     BackendAuto,
		"webgpu":  BackendWebGPU,
		"WebGPU":  BackendWebGPU,
		" webgl ": BackendWebGL,
		"WEBGL":   BackendWebGL,
	}
	for in, want := range cases {
		got, err := NormalizeBackend(in)
		if err != nil {
			t.Errorf("NormalizeBackend(%q) unexpected error: %v", in, err)
		}
		if got != want {
			t.Errorf("NormalizeBackend(%q) = %q, want %q", in, got, want)
		}
	}
	for _, bad := range []string{"webgl2", "canvas", "metal", "vulkan"} {
		if _, err := NormalizeBackend(bad); err == nil {
			t.Errorf("NormalizeBackend(%q) succeeded, want error", bad)
		}
	}
}

func TestGPUFlagsForBackend(t *testing.T) {
	webgpu := GPUFlagsForBackend(BackendWebGPU)
	if !reflect.DeepEqual(webgpu, browsertest.SwiftShaderWebGPUFlags()) {
		t.Fatalf("webgpu flags = %v, want %v", webgpu, browsertest.SwiftShaderWebGPUFlags())
	}
	if !slices.Contains(webgpu, "--enable-unsafe-webgpu") || !slices.Contains(webgpu, "--use-webgpu-adapter=swiftshader") {
		t.Fatalf("webgpu flags missing WebGPU pins: %v", webgpu)
	}
	webgpu[0] = "mutated"
	if GPUFlagsForBackend(BackendWebGPU)[0] == "mutated" {
		t.Fatal("GPUFlagsForBackend(webgpu) returned aliased slice")
	}

	webgl := GPUFlagsForBackend(BackendWebGL)
	if slices.Contains(webgl, "--enable-unsafe-webgpu") {
		t.Fatalf("webgl flags must not enable WebGPU: %v", webgl)
	}
	for _, flag := range webgl {
		if strings.HasPrefix(flag, "--use-webgpu-adapter") {
			t.Fatalf("webgl flags must not pin a WebGPU adapter: %v", webgl)
		}
	}
	if !slices.Contains(webgl, "--enable-webgl") || !slices.Contains(webgl, "--use-angle=swiftshader") {
		t.Fatalf("webgl flags missing SwiftShader WebGL pins: %v", webgl)
	}
	if !slices.Contains(webgl, "--disable-gpu-compositing") {
		t.Fatalf("webgl flags draw the page itself on the emulated GPU: %v", webgl)
	}
	webgl[0] = "mutated"
	if GPUFlagsForBackend(BackendWebGL)[0] == "mutated" {
		t.Fatal("GPUFlagsForBackend(webgl) returned aliased slice")
	}

	auto := GPUFlagsForBackend(BackendAuto)
	if !reflect.DeepEqual(auto, browsertest.HardwareOrSwiftShaderGPUFlags()) {
		t.Fatalf("auto flags = %v, want %v", auto, browsertest.HardwareOrSwiftShaderGPUFlags())
	}
}

func TestBackendSelectionScript(t *testing.T) {
	if got := BackendSelectionScript(BackendAuto); got != "" {
		t.Fatalf("auto script = %q, want empty", got)
	}
	if got := BackendSelectionScript(BackendWebGL); !strings.Contains(got, "window.__gosx_scene3d_force_webgl = true") {
		t.Fatalf("webgl script = %q, want force_webgl=true", got)
	}
	if got := BackendSelectionScript(BackendWebGPU); !strings.Contains(got, "delete window.__gosx_scene3d_force_webgl") {
		t.Fatalf("webgpu script = %q, want delete force_webgl", got)
	}
}

func TestFilterHeadlessFlagsForHeadedMode(t *testing.T) {
	in := []string{"--headless=new", "--use-gl=angle", "--enable-webgl"}
	got := filterHeadlessFlags(in)
	want := []string{"--use-gl=angle", "--enable-webgl"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("filterHeadlessFlags = %v, want %v", got, want)
	}
}

func TestResolveRouteBackends(t *testing.T) {
	budget := &BudgetFile{
		DefaultProfile: "docs",
		Profiles: map[string]BudgetProfile{
			"docs":           {Assertions: []string{"lcp <= 2000"}},
			"water-ci":       {Backend: "webgpu", Assertions: []string{"lcp <= 2000"}},
			"water-ci-webgl": {Backend: "webgl", Assertions: []string{"lcp <= 2000"}},
		},
		Routes: []BudgetRoute{
			{URL: "/docs/getting-started", Profile: "docs"},
			{URL: "/demos/water", Profile: "water-ci"},
		},
	}
	urls := []string{"http://127.0.0.1:3071/docs/getting-started", "http://127.0.0.1:3071/demos/water"}

	resolved, err := ResolveRouteBackends(budget, urls, "", "")
	if err != nil {
		t.Fatalf("ResolveRouteBackends: %v", err)
	}
	if resolved[urls[0]] != "" || resolved[urls[1]] != BackendWebGPU {
		t.Fatalf("resolved = %v", resolved)
	}

	forcedProfile, err := ResolveRouteBackends(budget, urls, "water-ci-webgl", "")
	if err != nil {
		t.Fatalf("ResolveRouteBackends forced profile: %v", err)
	}
	if forcedProfile[urls[0]] != BackendWebGL || forcedProfile[urls[1]] != BackendWebGL {
		t.Fatalf("forcedProfile = %v", forcedProfile)
	}

	explicit, err := ResolveRouteBackends(budget, urls, "", "webgl")
	if err != nil {
		t.Fatalf("ResolveRouteBackends explicit: %v", err)
	}
	if explicit[urls[0]] != BackendWebGL || explicit[urls[1]] != BackendWebGL {
		t.Fatalf("explicit = %v", explicit)
	}

	bad := &BudgetFile{
		DefaultProfile: "bad",
		Profiles:       map[string]BudgetProfile{"bad": {Backend: "directx", Assertions: []string{"lcp <= 2000"}}},
	}
	if _, err := ResolveRouteBackends(bad, urls[:1], "", ""); err == nil {
		t.Fatal("expected error for invalid profile backend")
	}
}

func TestEvaluateBudgetEnforcesPinnedBackendAndReportsIt(t *testing.T) {
	budget := &BudgetFile{
		DefaultProfile: "water-ci",
		Profiles: map[string]BudgetProfile{
			"water-ci": {
				Backend:    "webgpu",
				Assertions: []string{"lcp <= 2000"},
			},
		},
	}

	// Matching backend (including worker variant) passes.
	for _, actual := range []string{"webgpu", "webgpu-worker"} {
		page := webGPUWaterPage(`{}`)
		page.LargestContentfulPaintMs = 900
		page.Scene.Mounts[0].Backend = actual
		res, err := EvaluateBudget(&Report{Pages: []PageReport{page}}, budget, "")
		if err != nil || !res.Passed || res.Pages[0].BackendMismatch || res.Pages[0].ExpectedBackend != BackendWebGPU {
			t.Fatalf("backend %q should pass webgpu profile: err=%v res=%+v", actual, err, res)
		}
		out := FormatBudgetResult(res)
		if !strings.Contains(out, "backend="+actual) || !strings.Contains(out, "expected=webgpu") {
			t.Fatalf("output missing backend/expected:\n%s", out)
		}
	}

	// Mismatched backend without recovery must fail strictly.
	wrong := recoveredWaterPage("")
	wrong.LargestContentfulPaintMs = 900
	res, err := EvaluateBudget(&Report{Pages: []PageReport{wrong}}, budget, "")
	if err != nil || res.Passed || !res.Pages[0].BackendMismatch {
		t.Fatalf("webgl page must fail webgpu-pinned profile: err=%v res=%+v", err, res)
	}
	out := FormatBudgetResult(res)
	if !strings.Contains(out, "backend=webgl") || !strings.Contains(out, "expected=webgpu") || !strings.Contains(out, "does not match pinned profile backend webgpu") {
		t.Fatalf("output missing mismatch explanation:\n%s", out)
	}
}

func TestEvaluateBudgetProfileFailOnInconclusive(t *testing.T) {
	budget := &BudgetFile{
		DefaultProfile: "water-ci",
		Profiles: map[string]BudgetProfile{
			"water-ci": {
				Backend:            "webgpu",
				FailOnInconclusive: true,
				Assertions:         []string{"lcp <= 2000"},
			},
		},
	}
	report := &Report{Pages: []PageReport{recoveredWaterPage("webgpu-device-lost")}}
	res, err := EvaluateBudget(report, budget, "")
	if err != nil {
		t.Fatalf("EvaluateBudget: %v", err)
	}
	if res.Passed || res.Pages[0].Passed || !res.Pages[0].Inconclusive {
		t.Fatalf("profile failOnInconclusive must fail recovered inconclusive page: %+v", res)
	}
}

func TestRetryRecoveredPagesRetriesMultipleTimesWithPinnedBackend(t *testing.T) {
	first := recoveredWaterPage("webgpu-device-lost")
	first.LargestContentfulPaintMs = 10500
	second := recoveredWebGPUWaterPage()
	second.LargestContentfulPaintMs = 9800
	clean := webGPUWaterPage(`{}`)
	clean.LargestContentfulPaintMs = 850

	var log bytes.Buffer
	report := &Report{Pages: []PageReport{first}}
	s := &Scenario{
		URLs:          []string{first.URL},
		RouteBackends: map[string]string{first.URL: BackendWebGPU},
		diagnostics:   &log,
	}

	var gotBackends []string
	attempt := 0
	retryRecoveredPages(s, report, func(r *Scenario) (*Report, error) {
		attempt++
		gotBackends = append(gotBackends, r.Backend)
		if attempt == 1 {
			return &Report{Pages: []PageReport{second}}, nil
		}
		return &Report{Pages: []PageReport{clean}}, nil
	})

	if attempt != 2 {
		t.Fatalf("expected 2 retries to recover clean webgpu run, got %d", attempt)
	}
	if !reflect.DeepEqual(gotBackends, []string{BackendWebGPU, BackendWebGPU}) {
		t.Fatalf("retry backends = %v, want [webgpu webgpu]", gotBackends)
	}
	got := report.Pages[0]
	if got.LargestContentfulPaintMs != 850 {
		t.Fatalf("expected clean retry LCP 850, got %v", got.LargestContentfulPaintMs)
	}
	if got.InitialAttempt == nil || got.InitialAttempt.LargestContentfulPaintMs != 10500 || got.RecoveryReason != "webgpu-device-lost" {
		t.Fatalf("expected very first attempt preserved, got %+v", got)
	}
	if !strings.Contains(log.String(), "backend=webgpu") || !strings.Contains(log.String(), "backend=webgl") {
		t.Fatalf("retry diagnostics must report measured backends:\n%s", log.String())
	}
}

func TestSampleTimingsPropagatesPinnedRouteBackend(t *testing.T) {
	page := webGPUWaterPage(`{}`)
	page.LargestContentfulPaintMs = 900
	page.MetricAvailability = &MetricAvailability{Navigation: true, LCP: true, LongTasks: true, Network: true}
	report := &Report{Pages: []PageReport{page}}
	var gotBackends []string
	s := &Scenario{
		URLs:          []string{page.URL},
		RouteBackends: map[string]string{page.URL: BackendWebGPU},
		diagnostics:   &bytes.Buffer{},
	}
	sampleTimings(s, report, 3, func(r *Scenario) (*Report, error) {
		gotBackends = append(gotBackends, r.Backend)
		next := page
		next.LargestContentfulPaintMs = 880
		return &Report{Pages: []PageReport{next}}, nil
	})
	if !reflect.DeepEqual(gotBackends, []string{BackendWebGPU, BackendWebGPU}) {
		t.Fatalf("timing sample backends = %v, want [webgpu webgpu]", gotBackends)
	}
}

func TestDefaultBudgetFileWaterProfilesPinned(t *testing.T) {
	budget, err := LoadBudgetFile("budgets/default.json")
	if err != nil {
		t.Fatalf("LoadBudgetFile: %v", err)
	}
	water, ok := budget.Profiles["water-ci"]
	if !ok {
		t.Fatal("default.json missing water-ci profile")
	}
	if water.Backend != BackendWebGL {
		t.Fatalf("water-ci backend = %q, want %q", water.Backend, BackendWebGL)
	}
	if !water.FailOnInconclusive {
		t.Fatal("water-ci must set failOnInconclusive=true")
	}

	waterWebGPU, ok := budget.Profiles["water-ci-webgpu"]
	if !ok {
		t.Fatal("default.json missing water-ci-webgpu profile")
	}
	if waterWebGPU.Backend != BackendWebGPU {
		t.Fatalf("water-ci-webgpu backend = %q, want %q", waterWebGPU.Backend, BackendWebGPU)
	}
	if !waterWebGPU.FailOnInconclusive {
		t.Fatal("water-ci-webgpu must set failOnInconclusive=true")
	}

	// Ensure /demos/water route stays mapped to water-ci.
	foundRoute := false
	for _, r := range budget.Routes {
		if r.URL == "/demos/water" {
			foundRoute = true
			if r.Profile != "water-ci" {
				t.Fatalf("/demos/water profile = %q, want water-ci", r.Profile)
			}
		}
	}
	if !foundRoute {
		t.Fatal("default.json missing /demos/water route")
	}

	// Verify no limit exceeds the existing water-ci ceilings.
	parseLimits := func(assertions []string) map[string]float64 {
		out := map[string]float64{}
		for _, expr := range assertions {
			a, err := ParseAssertion(expr)
			if err != nil {
				t.Fatalf("ParseAssertion(%q): %v", expr, err)
			}
			out[a.Metric] = a.Value
		}
		return out
	}
	glLimits := parseLimits(water.Assertions)
	gpuLimits := parseLimits(waterWebGPU.Assertions)
	ceilings := map[string]float64{"network_kb": 2179, "lcp": 2000, "tbt": 18000}
	for metric, maxVal := range ceilings {
		if got, ok := glLimits[metric]; !ok || got > maxVal {
			t.Errorf("water-ci %s = %v (present=%v), must be <= %v", metric, got, ok, maxVal)
		}
		if got, ok := gpuLimits[metric]; !ok || got > maxVal {
			t.Errorf("water-ci-webgpu %s = %v (present=%v), must be <= %v", metric, got, ok, maxVal)
		}
	}
}
