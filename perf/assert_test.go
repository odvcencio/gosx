package perf

import (
	"math"
	"testing"
)

func TestParseAssertion(t *testing.T) {
	a, err := ParseAssertion("p95 < 12")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if a.Metric != "p95" {
		t.Fatalf("Metric: got %q, want %q", a.Metric, "p95")
	}
	if a.Op != "<" {
		t.Fatalf("Op: got %q, want %q", a.Op, "<")
	}
	if a.Value != 12 {
		t.Fatalf("Value: got %f, want 12", a.Value)
	}
}

func TestParseAssertionAllOps(t *testing.T) {
	for _, op := range []string{"<", ">", "<=", ">=", "=="} {
		a, err := ParseAssertion("ttfb " + op + " 100")
		if err != nil {
			t.Fatalf("op %q: unexpected error: %v", op, err)
		}
		if a.Op != op {
			t.Fatalf("op: got %q, want %q", a.Op, op)
		}
	}
}

func TestParseAssertionOptionalMetric(t *testing.T) {
	a, err := ParseAssertion("gpu_total_p95? <= 20")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if a.Metric != "gpu_total_p95" || !a.Optional {
		t.Fatalf("unexpected optional assertion: %+v", a)
	}
}

func TestParseAssertionError(t *testing.T) {
	cases := []string{
		"garbage",
		"",
		"p95 < ",
		"p95 < foo",
		"p95 != 10",
	}
	for _, expr := range cases {
		_, err := ParseAssertion(expr)
		if err == nil {
			t.Fatalf("expected error for %q, got nil", expr)
		}
	}
}

func TestEvalAssertions(t *testing.T) {
	r := &Report{
		PageReport: PageReport{
			TTFBMs: 15,
		},
	}

	assertions := []Assertion{
		{Metric: "ttfb", Op: "<", Value: 20},
		{Metric: "ttfb", Op: "<", Value: 10},
	}

	results := EvalAssertions(assertions, r)
	if len(results) != 2 {
		t.Fatalf("expected 2 results, got %d", len(results))
	}
	if !results[0].Passed {
		t.Fatalf("ttfb < 20 should pass (actual=15)")
	}
	if results[0].Actual != 15 {
		t.Fatalf("actual: got %f, want 15", results[0].Actual)
	}
	if results[1].Passed {
		t.Fatalf("ttfb < 10 should fail (actual=15)")
	}
}

func TestEvalAssertionsMissingScene(t *testing.T) {
	r := &Report{
		PageReport: PageReport{
			TTFBMs: 15,
		},
	}

	assertions := []Assertion{
		{Metric: "p95", Op: "<", Value: 20},
	}
	results := EvalAssertions(assertions, r)
	if results[0].Passed {
		t.Fatalf("p95 assertion should fail when Scene is nil")
	}
}

func TestResolveMetricScene(t *testing.T) {
	r := &Report{
		PageReport: PageReport{
			Scene: &SceneMetric{
				FirstFrameMs: 8.5,
				FrameStats: FrameStats{
					Count: 120,
					P50:   5.0,
					P95:   11.3,
					P99:   14.2,
					Max:   18.0,
				},
				DroppedFrames: 3,
				Presentation:  &PresentationMetric{TelemetrySeries: TelemetrySeries{Stats: FrameStats{Count: 120}}},
				FrameCount:    120,
			},
		},
	}

	cases := []struct {
		name string
		want float64
	}{
		{"first_frame", 8.5},
		{"p50", 5.0},
		{"p95", 11.3},
		{"p99", 14.2},
		{"frame_max", 18.0},
		{"dropped_frames", 3},
		{"frame_count", 120},
	}

	for _, tc := range cases {
		val, ok := ResolveMetric(tc.name, r)
		if !ok {
			t.Fatalf("ResolveMetric(%q): expected ok=true", tc.name)
		}
		if math.Abs(val-tc.want) > 0.01 {
			t.Fatalf("ResolveMetric(%q): got %f, want %f", tc.name, val, tc.want)
		}
	}
}

func TestResolveMetricPage(t *testing.T) {
	r := &Report{
		PageReport: PageReport{
			TTFBMs:            42,
			DCLMs:             100,
			IslandHydrationMs: 25,
			JSHeapSizeMB:      8.5,
			Islands:           []IslandMetric{{ID: "a"}, {ID: "b"}},
		},
	}

	cases := []struct {
		name string
		want float64
	}{
		{"ttfb", 42},
		{"dcl", 100},
		{"hydration_total", 25},
		{"heap_mb", 8.5},
		{"island_count", 2},
	}

	for _, tc := range cases {
		val, ok := ResolveMetric(tc.name, r)
		if !ok {
			t.Fatalf("ResolveMetric(%q): expected ok=true", tc.name)
		}
		if math.Abs(val-tc.want) > 0.01 {
			t.Fatalf("ResolveMetric(%q): got %f, want %f", tc.name, val, tc.want)
		}
	}
}

func TestResolveMetricUnknown(t *testing.T) {
	r := &Report{}
	_, ok := ResolveMetric("nonexistent", r)
	if ok {
		t.Fatalf("expected ok=false for unknown metric")
	}
}

func TestResolveMetricNewSceneTelemetry(t *testing.T) {
	r := &Report{PageReport: PageReport{Scene: &SceneMetric{
		CPURenderSubmit: &TelemetrySeries{Stats: FrameStats{P95: 3, Count: 2}},
		Presentation: &PresentationMetric{
			TelemetrySeries:       TelemetrySeries{Stats: FrameStats{P95: 17, Count: 4}},
			EstimatedMissedVsyncs: 2,
		},
		GPU: &SceneGPUTelemetry{
			Total: &TelemetrySeries{Stats: FrameStats{P95: 8, Count: 2}},
			Passes: map[string]TelemetrySeries{
				"shadow": {Stats: FrameStats{P95: 1.5, Count: 2}},
			},
		},
	}}}

	for metric, want := range map[string]float64{
		"cpu_submit_p95":      3,
		"presented_p95":       17,
		"missed_vsyncs":       2,
		"gpu_total_p95":       8,
		"gpu_pass_shadow_p95": 1.5,
	} {
		got, ok := ResolveMetric(metric, r)
		if !ok || math.Abs(got-want) > 0.01 {
			t.Fatalf("%s: got %.2f, %v; want %.2f, true", metric, got, ok, want)
		}
	}
}

func TestSceneReadinessBudgetRequiresEveryObservedMount(t *testing.T) {
	snapshot := SceneTelemetrySnapshot{Mounts: []SceneMountSnapshot{
		{Index: 0, FirstCompleteFrame: &SceneFirstCompleteFrame{AfterNavigationMs: 45, RendererElapsedMs: 20}},
		{Index: 1},
	}}
	metrics := []string{"scene_first_complete_frame_ms < 100", "scene_failed_resources == 0"}
	page := PageReport{Scene: BuildSceneMetric(nil, snapshot, 0)}
	result := evalBudgetPage(page, "test", metrics)
	for _, assertion := range result.Assertions {
		if assertion.Found || assertion.Passed {
			t.Fatalf("partially observed mounts passed a required metric: %+v", assertion)
		}
	}
	snapshot.Mounts[1].FirstCompleteFrame = &SceneFirstCompleteFrame{AfterNavigationMs: 80, RendererElapsedMs: 50, FailedResources: 1}
	page.Scene = BuildSceneMetric(nil, snapshot, 0)
	result = evalBudgetPage(page, "test", metrics)
	if timing, failures := result.Assertions[0], result.Assertions[1]; !timing.Passed || timing.Actual != 80 || !failures.Found || failures.Passed || failures.Actual != 1 {
		t.Fatalf("want slowest first complete frame and one failure, got %+v", result.Assertions)
	}
	snapshot.Mounts[1].FirstCompleteFrame.FailedResources = 0
	page.Scene = BuildSceneMetric(nil, snapshot, 0)
	if result = evalBudgetPage(page, "test", metrics); !result.Passed {
		t.Fatalf("two complete mounts with zero failures should pass: %+v", result.Assertions)
	}
}

func TestEvalAssertionsMultiPageEvaluatesEachPage(t *testing.T) {
	page := func(url string, ttfb float64) PageReport {
		return PageReport{
			URL:                url,
			TTFBMs:             ttfb,
			MetricAvailability: &MetricAvailability{Navigation: true},
		}
	}
	assertions := []Assertion{{Metric: "ttfb", Op: "<", Value: 1000}}

	passing := &Report{Pages: []PageReport{
		page("http://127.0.0.1/first", 100),
		page("http://127.0.0.1/second", 900),
	}}
	results := EvalAssertions(assertions, passing)
	if len(results) != 2 {
		t.Fatalf("results = %d, want one per page", len(results))
	}
	for _, r := range results {
		if !r.Passed {
			t.Fatalf("ttfb assertion on %s should pass (actual %.0f)", r.URL, r.Actual)
		}
	}

	failing := &Report{Pages: []PageReport{
		page("http://127.0.0.1/first", 100),
		page("http://127.0.0.1/second", 2000),
	}}
	results = EvalAssertions(assertions, failing)
	if len(results) != 2 || !results[0].Passed || results[1].Passed {
		t.Fatalf("expected only the second page to fail, got %+v", results)
	}
	if results[1].URL != "http://127.0.0.1/second" {
		t.Fatalf("failing result URL = %q, want the second page URL", results[1].URL)
	}

	optional := &Report{Pages: []PageReport{
		page("http://127.0.0.1/first", 100),
		{URL: "http://127.0.0.1/second", MetricAvailability: &MetricAvailability{}},
	}}
	results = EvalAssertions([]Assertion{{Metric: "ttfb", Op: "<", Value: 1000, Optional: true}}, optional)
	for _, r := range results {
		if !r.Passed {
			t.Fatalf("optional ttfb assertion on %s should skip/pass, actual %.0f", r.URL, r.Actual)
		}
	}
}
