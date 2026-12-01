package scene3d_bench

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strings"
	"sync"
	"testing"

	"m31labs.dev/gosx/browsertest"
)

func TestCanonicalWorkloadsAndSceneLowering(t *testing.T) {
	workloads := CanonicalWorkloads()
	if len(workloads) != 5 {
		t.Fatalf("len(CanonicalWorkloads()) = %d, want 5", len(workloads))
	}

	wantIDs := []WorkloadID{
		WorkloadUniqueMeshes,
		Workload100KInstances,
		Workload500SkinnedRigs,
		WorkloadPBRPostFXHero,
		WorkloadColdStartFirstFrame,
	}
	for i, want := range wantIDs {
		if workloads[i].ID != want {
			t.Fatalf("workloads[%d].ID = %q, want %q", i, workloads[i].ID, want)
		}
		got, ok := LookupWorkload(want)
		if !ok {
			t.Fatalf("LookupWorkload(%q) returned false", want)
		}
		if err := got.Validate(); err != nil {
			t.Fatalf("Validate(%q): %v", want, err)
		}
		props, err := BuildSceneProps(got)
		if err != nil {
			t.Fatalf("BuildSceneProps(%q): %v", want, err)
		}
		ir := props.SceneIR()
		raw, err := json.Marshal(ir)
		if err != nil {
			t.Fatalf("Marshal SceneIR(%q): %v", want, err)
		}
		if len(raw) == 0 {
			t.Fatalf("empty SceneIR for %q", want)
		}

		switch want {
		case WorkloadUniqueMeshes:
			if len(ir.Objects) != 1000 {
				t.Fatalf("1k-unique-meshes lowered %d objects, want 1000", len(ir.Objects))
			}
		case Workload100KInstances:
			total := 0
			for _, im := range ir.InstancedMeshes {
				total += im.Count
			}
			if total != 100000 {
				t.Fatalf("100k-instances total = %d, want 100000", total)
			}
			if ir.GPUDriven == nil || !ir.GPUDriven.Occlusion {
				t.Fatalf("100k-instances GPUDriven = %#v, want occlusion=true", ir.GPUDriven)
			}
		case Workload500SkinnedRigs:
			if len(props.Environment.Crowds) != 1 {
				t.Fatalf("500-skinned-rigs crowds = %d, want 1", len(props.Environment.Crowds))
			}
			layout, err := props.Environment.Crowds[0].Layout()
			if err != nil {
				t.Fatalf("500-skinned-rigs crowd layout: %v", err)
			}
			if len(layout.Seats) != 500 {
				t.Fatalf("500-skinned-rigs seats = %d, want 500", len(layout.Seats))
			}
		case WorkloadPBRPostFXHero:
			if !props.Environment.ClusteredLighting {
				t.Fatal("pbr-postfx-hero must enable ClusteredLighting")
			}
			if len(props.PostFX.Effects) != 4 {
				t.Fatalf("pbr-postfx-hero PostFX count = %d, want 4", len(props.PostFX.Effects))
			}
		case WorkloadColdStartFirstFrame:
			if got.WarmupFrames != 0 || got.MeasuredFrames != 1 {
				t.Fatalf("cold-start frames = (%d, %d), want (0, 1)", got.WarmupFrames, got.MeasuredFrames)
			}
		}
	}
}

func TestWorkloadValidationRejectsInvalid(t *testing.T) {
	bad := []WorkloadSpec{
		{ID: "", Width: 1280, Height: 720, MeasuredFrames: 1, MeshCount: 1},
		{ID: "x", Width: 0, Height: 720, MeasuredFrames: 1, MeshCount: 1},
		{ID: "x", Width: 1280, Height: 720, WarmupFrames: -1, MeasuredFrames: 1, MeshCount: 1},
		{ID: "x", Width: 1280, Height: 720, MeasuredFrames: 0, MeshCount: 1},
		{ID: "x", Width: 1280, Height: 720, MeasuredFrames: 1},
		{ID: "x", Width: 1280, Height: 720, MeasuredFrames: 1, MeshCount: 1, ShadowCascades: 5},
	}
	for i, w := range bad {
		if err := w.Validate(); err == nil {
			t.Fatalf("case %d: expected validation error, got nil", i)
		}
	}
}

func TestComputePercentilesAndOnePercentLowFPS(t *testing.T) {
	// 100 samples: 1..100 ms.
	samples := make([]float64, 100)
	for i := 0; i < 100; i++ {
		samples[i] = float64(100 - i) // reverse order to prove sort invariance
	}
	pct, err := ComputePercentiles(samples)
	if err != nil {
		t.Fatalf("ComputePercentiles: %v", err)
	}
	if pct.Count != 100 || pct.Min != 1 || pct.Max != 100 || pct.P50 != 50 || pct.P95 != 95 || pct.P99 != 99 {
		t.Fatalf("unexpected percentiles: %+v", pct)
	}
	if math.Abs(pct.Mean-50.5) > 1e-9 {
		t.Fatalf("Mean = %v, want 50.5", pct.Mean)
	}

	low, err := ComputeOnePercentLowFPS(samples)
	if err != nil {
		t.Fatalf("ComputeOnePercentLowFPS: %v", err)
	}
	// Top 1% slowest of 100 samples is 1 sample = 100 ms -> 10 FPS.
	if math.Abs(low-10.0) > 1e-9 {
		t.Fatalf("OnePercentLowFPS = %v, want 10.0", low)
	}

	// With 200 samples where top 2 slowest are 50ms and 25ms -> avg 37.5ms -> 26.6667 FPS.
	samples200 := make([]float64, 200)
	for i := range samples200 {
		samples200[i] = 10
	}
	samples200[3] = 50
	samples200[17] = 25
	low200, err := ComputeOnePercentLowFPS(samples200)
	if err != nil {
		t.Fatalf("ComputeOnePercentLowFPS(200): %v", err)
	}
	want200 := 1000.0 / 37.5
	if math.Abs(low200-want200) > 1e-9 {
		t.Fatalf("OnePercentLowFPS(200) = %v, want %v", low200, want200)
	}
}

func TestComputePercentilesRejectsInvalidInputs(t *testing.T) {
	if _, err := ComputePercentiles(nil); err == nil {
		t.Fatal("expected error on empty slice")
	}
	if _, err := ComputePercentiles([]float64{1, -0.5}); err == nil {
		t.Fatal("expected error on negative sample")
	}
	if _, err := ComputePercentiles([]float64{1, math.NaN()}); err == nil {
		t.Fatal("expected error on NaN sample")
	}
	if _, err := ComputePercentiles([]float64{1, math.Inf(1)}); err == nil {
		t.Fatal("expected error on Inf sample")
	}
}

func TestAggregateRunAndCompareParity(t *testing.T) {
	gosxIn := RunInput{
		Workload:          Workload100KInstances,
		Engine:            EngineGoSX,
		Backend:           "webgpu",
		ColdStartMS:       42.5,
		BaselineHeapBytes: 10 << 20,
		PeakHeapBytes:     14 << 20,
		EndHeapBytes:      12 << 20,
		Frames: []FrameSample{
			{FrameTimeMS: 8.0, CPUSubmitMS: 1.2, GPUMS: 3.1, HasGPU: true, DrawCalls: 4, UploadCalls: 1, UploadedBytes: 1024, JSHeapUsedBytes: 13 << 20},
			{FrameTimeMS: 10.0, CPUSubmitMS: 1.5, GPUMS: 3.4, HasGPU: true, DrawCalls: 4, UploadCalls: 0, UploadedBytes: 0, JSHeapUsedBytes: 15 << 20},
			{FrameTimeMS: 9.0, CPUSubmitMS: 1.3, GPUMS: 3.2, HasGPU: true, DrawCalls: 4, UploadCalls: 0, UploadedBytes: 0, JSHeapUsedBytes: 12 << 20},
		},
	}
	threeIn := RunInput{
		Workload:          Workload100KInstances,
		Engine:            EngineThreeJS,
		Backend:           "webgl2",
		ColdStartMS:       85.0,
		BaselineHeapBytes: 16 << 20,
		PeakHeapBytes:     24 << 20,
		EndHeapBytes:      22 << 20,
		Frames: []FrameSample{
			{FrameTimeMS: 16.0, CPUSubmitMS: 4.0, DrawCalls: 8, UploadCalls: 2, UploadedBytes: 4096, JSHeapUsedBytes: 24 << 20},
			{FrameTimeMS: 20.0, CPUSubmitMS: 5.0, DrawCalls: 8, UploadCalls: 0, UploadedBytes: 0, JSHeapUsedBytes: 22 << 20},
			{FrameTimeMS: 18.0, CPUSubmitMS: 4.5, DrawCalls: 8, UploadCalls: 0, UploadedBytes: 0, JSHeapUsedBytes: 22 << 20},
		},
	}

	gm, err := AggregateRun(gosxIn)
	if err != nil {
		t.Fatalf("AggregateRun(gosx): %v", err)
	}
	tm, err := AggregateRun(threeIn)
	if err != nil {
		t.Fatalf("AggregateRun(threejs): %v", err)
	}
	if !gm.HasGPUTiming || tm.HasGPUTiming {
		t.Fatalf("HasGPUTiming = (%v, %v), want (true, false)", gm.HasGPUTiming, tm.HasGPUTiming)
	}
	if gm.JSHeapDeltaBytes != 2<<20 {
		t.Fatalf("JSHeapDeltaBytes = %d, want %d", gm.JSHeapDeltaBytes, 2<<20)
	}
	if gm.JSHeapPeakDeltaBytes != 5<<20 {
		t.Fatalf("JSHeapPeakDeltaBytes = %d, want %d", gm.JSHeapPeakDeltaBytes, 5<<20)
	}
	if gm.TotalDrawCalls != 12 || gm.MeanDrawCalls != 4 || gm.TotalUploadCalls != 1 || gm.TotalUploadedBytes != 1024 {
		t.Fatalf("unexpected counters: %+v", gm)
	}

	report, err := CompareParity(gm, tm)
	if err != nil {
		t.Fatalf("CompareParity: %v", err)
	}
	for _, m := range report.Metrics {
		if !m.GoSXAdvantage {
			t.Fatalf("expected GoSXAdvantage for %s, got %+v", m.Name, m)
		}
	}

	jsonBytes, err := FormatReportJSON([]ParityReport{report})
	if err != nil {
		t.Fatalf("FormatReportJSON: %v", err)
	}
	if !strings.Contains(string(jsonBytes), `"workload": "100k-instances"`) {
		t.Fatalf("unexpected JSON output: %s", jsonBytes)
	}
	md := FormatReportMarkdown([]ParityReport{report})
	if !strings.Contains(md, "| 100k-instances | frame_p50_ms (ms) |") {
		t.Fatalf("unexpected Markdown output:\n%s", md)
	}
}

func TestAggregateRunNegativeHeapDeltaAndConcurrentRace(t *testing.T) {
	in := RunInput{
		Workload:          WorkloadUniqueMeshes,
		Engine:            EngineGoSX,
		Backend:           "webgpu",
		ColdStartMS:       12,
		BaselineHeapBytes: 20 << 20,
		PeakHeapBytes:     20 << 20,
		EndHeapBytes:      18 << 20, // GC reclaimed memory during run
		Frames: []FrameSample{
			{FrameTimeMS: 10, CPUSubmitMS: 2, DrawCalls: 1000},
			{FrameTimeMS: 12, CPUSubmitMS: 3, DrawCalls: 1000},
		},
	}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			m, err := AggregateRun(in)
			if err != nil {
				t.Errorf("AggregateRun: %v", err)
				return
			}
			if m.JSHeapDeltaBytes != -2<<20 {
				t.Errorf("JSHeapDeltaBytes = %d, want %d", m.JSHeapDeltaBytes, -2<<20)
			}
		}()
	}
	wg.Wait()
}

func TestOfflineHarnessGeneratorsAndChromeFlags(t *testing.T) {
	flags := ChromeLaunchFlags(BrowserConfig{})
	for _, want := range browsertest.HardwareOrSwiftShaderGPUFlags() {
		if !slices.Contains(flags, want) {
			t.Fatalf("ChromeLaunchFlags missing %q in %v", want, flags)
		}
	}
	swiftFlags := ChromeLaunchFlags(BrowserConfig{UseSwiftShader: true, NoSandbox: true})
	if !slices.Contains(swiftFlags, "--use-webgpu-adapter=swiftshader") || !slices.Contains(swiftFlags, "--no-sandbox") {
		t.Fatalf("unexpected SwiftShader/NoSandbox flags: %v", swiftFlags)
	}

	spec, ok := LookupWorkload(WorkloadPBRPostFXHero)
	if !ok {
		t.Fatal("missing pbr-postfx-hero")
	}
	html, err := RenderReferenceHTML(spec, ReferenceHarnessConfig{
		ThreeJSScriptBody: "window.THREE = {};",
	})
	if err != nil {
		t.Fatalf("RenderReferenceHTML: %v", err)
	}
	if strings.Contains(html, "https://") || strings.Contains(html, "http://") {
		t.Fatalf("offline reference HTML must not embed external URLs:\n%s", html)
	}
	if !strings.Contains(html, `"id":"pbr-postfx-hero"`) {
		t.Fatal("reference HTML missing serialized workload spec")
	}

	collector, err := RenderGoSXCollectorJS(spec)
	if err != nil {
		t.Fatalf("RenderGoSXCollectorJS: %v", err)
	}
	if !strings.Contains(collector, "window.__benchResult") || !strings.Contains(collector, "scene3d-render") {
		t.Fatal("GoSX collector JS missing expected instrumentation")
	}

	runner := BrowserRunner{}
	if _, err := runner.Run(context.Background(), spec); err == nil {
		t.Fatal("expected error when GoSXURLForSpec is nil")
	}
}
