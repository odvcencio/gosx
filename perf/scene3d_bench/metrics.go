package scene3d_bench

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
)

// EngineKind identifies the engine under test.
type EngineKind string

const (
	EngineGoSX    EngineKind = "gosx"
	EngineThreeJS EngineKind = "threejs"
)

// FrameSample records per-frame timing, memory, and GPU counters for a single
// rendered frame.
type FrameSample struct {
	FrameTimeMS     float64 `json:"frameTimeMs"`
	CPUSubmitMS     float64 `json:"cpuSubmitMs"`
	GPUMS           float64 `json:"gpuMs,omitempty"`
	HasGPU          bool    `json:"hasGpu,omitempty"`
	DrawCalls       int     `json:"drawCalls"`
	UploadCalls     int     `json:"uploadCalls"`
	UploadedBytes   int64   `json:"uploadedBytes"`
	JSHeapUsedBytes int64   `json:"jsHeapUsedBytes,omitempty"`
}

// RunInput holds raw benchmark telemetry collected from a browser run before
// deterministic aggregation.
type RunInput struct {
	Workload          WorkloadID    `json:"workload"`
	Engine            EngineKind    `json:"engine"`
	Backend           string        `json:"backend"`
	ColdStartMS       float64       `json:"coldStartMs"`
	BaselineHeapBytes int64         `json:"baselineHeapBytes"`
	PeakHeapBytes     int64         `json:"peakHeapBytes"`
	EndHeapBytes      int64         `json:"endHeapBytes"`
	Frames            []FrameSample `json:"frames"`
	DeviceLost        bool          `json:"deviceLost,omitempty"`
	DeviceLostReason  string        `json:"deviceLostReason,omitempty"`
}

// Percentiles summarizes a non-empty distribution of non-negative float64
// measurements using nearest-rank percentiles.
type Percentiles struct {
	Count int     `json:"count"`
	Min   float64 `json:"min"`
	Mean  float64 `json:"mean"`
	P50   float64 `json:"p50"`
	P95   float64 `json:"p95"`
	P99   float64 `json:"p99"`
	Max   float64 `json:"max"`
}

// RunMetrics contains aggregated statistics for one engine on one workload.
type RunMetrics struct {
	Workload             WorkloadID  `json:"workload"`
	Engine               EngineKind  `json:"engine"`
	Backend              string      `json:"backend"`
	FrameMS              Percentiles `json:"frameMs"`
	CPUSubmitMS          Percentiles `json:"cpuSubmitMs"`
	GPUMS                Percentiles `json:"gpuMs,omitempty"`
	HasGPUTiming         bool        `json:"hasGpuTiming"`
	MeanFPS              float64     `json:"meanFps"`
	OnePercentLowFPS     float64     `json:"onePercentLowFps"`
	ColdStartMS          float64     `json:"coldStartMs"`
	JSHeapDeltaBytes     int64       `json:"jsHeapDeltaBytes"`
	JSHeapPeakDeltaBytes int64       `json:"jsHeapPeakDeltaBytes"`
	TotalDrawCalls       int64       `json:"totalDrawCalls"`
	MeanDrawCalls        float64     `json:"meanDrawCalls"`
	TotalUploadCalls     int64       `json:"totalUploadCalls"`
	TotalUploadedBytes   int64       `json:"totalUploadedBytes"`
	DeviceLost           bool        `json:"deviceLost,omitempty"`
	DeviceLostReason     string      `json:"deviceLostReason,omitempty"`
}

// ComputePercentiles returns deterministic min, mean, nearest-rank p50/p95/p99,
// and max over values. Returns an error on empty or non-finite/negative input.
func ComputePercentiles(values []float64) (Percentiles, error) {
	if len(values) == 0 {
		return Percentiles{}, fmt.Errorf("cannot compute percentiles over empty sample slice")
	}
	sorted := make([]float64, len(values))
	var sum float64
	for i, v := range values {
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			return Percentiles{}, fmt.Errorf("invalid non-negative finite sample at index %d: %v", i, v)
		}
		sorted[i] = v
		sum += v
	}
	sort.Float64s(sorted)
	n := len(sorted)
	at := func(p float64) float64 {
		idx := int(math.Ceil(p*float64(n))) - 1
		if idx < 0 {
			idx = 0
		}
		if idx >= n {
			idx = n - 1
		}
		return sorted[idx]
	}
	return Percentiles{
		Count: n,
		Min:   sorted[0],
		Mean:  sum / float64(n),
		P50:   at(0.50),
		P95:   at(0.95),
		P99:   at(0.99),
		Max:   sorted[n-1],
	}, nil
}

// ComputeOnePercentLowFPS returns 1000 / mean(slowest k frame times) where
// k = max(1, ceil(0.01 * len(frameTimesMS))). Returns 0 if the mean of the
// slowest 1% frame times is zero.
func ComputeOnePercentLowFPS(frameTimesMS []float64) (float64, error) {
	if len(frameTimesMS) == 0 {
		return 0, fmt.Errorf("cannot compute 1%%-low FPS over empty sample slice")
	}
	sorted := make([]float64, len(frameTimesMS))
	for i, v := range frameTimesMS {
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			return 0, fmt.Errorf("invalid frame time at index %d: %v", i, v)
		}
		sorted[i] = v
	}
	sort.Float64s(sorted)
	n := len(sorted)
	k := int(math.Ceil(0.01 * float64(n)))
	if k < 1 {
		k = 1
	}
	var slowSum float64
	for i := n - k; i < n; i++ {
		slowSum += sorted[i]
	}
	slowMean := slowSum / float64(k)
	if slowMean <= 0 {
		return 0, nil
	}
	return 1000.0 / slowMean, nil
}

// AggregateRun computes RunMetrics from raw RunInput frames and counters.
func AggregateRun(in RunInput) (RunMetrics, error) {
	if in.Workload == "" {
		return RunMetrics{}, fmt.Errorf("workload id must not be empty")
	}
	if in.Engine != EngineGoSX && in.Engine != EngineThreeJS {
		return RunMetrics{}, fmt.Errorf("unknown engine %q", in.Engine)
	}
	if math.IsNaN(in.ColdStartMS) || math.IsInf(in.ColdStartMS, 0) || in.ColdStartMS < 0 {
		return RunMetrics{}, fmt.Errorf("invalid coldStartMs: %v", in.ColdStartMS)
	}
	if len(in.Frames) == 0 {
		return RunMetrics{}, fmt.Errorf("run %s/%s has no frame samples", in.Workload, in.Engine)
	}

	n := len(in.Frames)
	frameTimes := make([]float64, n)
	cpuTimes := make([]float64, n)
	var gpuTimes []float64
	var totalDraws, totalUploads, totalBytes int64
	maxObservedHeap := in.PeakHeapBytes

	for i, f := range in.Frames {
		if f.DrawCalls < 0 || f.UploadCalls < 0 || f.UploadedBytes < 0 {
			return RunMetrics{}, fmt.Errorf("frame %d has negative counter", i)
		}
		frameTimes[i] = f.FrameTimeMS
		cpuTimes[i] = f.CPUSubmitMS
		if f.HasGPU {
			gpuTimes = append(gpuTimes, f.GPUMS)
		}
		totalDraws += int64(f.DrawCalls)
		totalUploads += int64(f.UploadCalls)
		totalBytes += f.UploadedBytes
		if f.JSHeapUsedBytes > maxObservedHeap {
			maxObservedHeap = f.JSHeapUsedBytes
		}
	}

	framePct, err := ComputePercentiles(frameTimes)
	if err != nil {
		return RunMetrics{}, fmt.Errorf("frameTimeMs: %w", err)
	}
	cpuPct, err := ComputePercentiles(cpuTimes)
	if err != nil {
		return RunMetrics{}, fmt.Errorf("cpuSubmitMs: %w", err)
	}
	lowFPS, err := ComputeOnePercentLowFPS(frameTimes)
	if err != nil {
		return RunMetrics{}, err
	}

	var gpuPct Percentiles
	if len(gpuTimes) > 0 {
		gpuPct, err = ComputePercentiles(gpuTimes)
		if err != nil {
			return RunMetrics{}, fmt.Errorf("gpuMs: %w", err)
		}
	}

	var meanFPS float64
	if framePct.Mean > 0 {
		meanFPS = 1000.0 / framePct.Mean
	}

	return RunMetrics{
		Workload:             in.Workload,
		Engine:               in.Engine,
		Backend:              in.Backend,
		FrameMS:              framePct,
		CPUSubmitMS:          cpuPct,
		GPUMS:                gpuPct,
		HasGPUTiming:         len(gpuTimes) > 0,
		MeanFPS:              meanFPS,
		OnePercentLowFPS:     lowFPS,
		ColdStartMS:          in.ColdStartMS,
		JSHeapDeltaBytes:     in.EndHeapBytes - in.BaselineHeapBytes,
		JSHeapPeakDeltaBytes: maxObservedHeap - in.BaselineHeapBytes,
		TotalDrawCalls:       totalDraws,
		MeanDrawCalls:        float64(totalDraws) / float64(n),
		TotalUploadCalls:     totalUploads,
		TotalUploadedBytes:   totalBytes,
		DeviceLost:           in.DeviceLost,
		DeviceLostReason:     in.DeviceLostReason,
	}, nil
}

// MetricComparison captures one metric side-by-side between GoSX and Three.js.
type MetricComparison struct {
	Name          string  `json:"name"`
	Unit          string  `json:"unit"`
	GoSX          float64 `json:"gosx"`
	ThreeJS       float64 `json:"threejs"`
	Ratio         float64 `json:"ratio"`         // gosx / threejs (0 when threejs == 0)
	DeltaPct      float64 `json:"deltaPct"`      // ((gosx - threejs) / threejs) * 100
	HigherBetter  bool    `json:"higherBetter"`  // true for FPS, false for ms/bytes/draws
	GoSXAdvantage bool    `json:"gosxAdvantage"` // true when GoSX beats or ties Three.js
}

// ParityReport summarizes one head-to-head workload run between GoSX Scene3D
// and Three.js.
type ParityReport struct {
	Workload WorkloadID         `json:"workload"`
	GoSX     RunMetrics         `json:"gosx"`
	ThreeJS  RunMetrics         `json:"threejs"`
	Metrics  []MetricComparison `json:"metrics"`
}

func compareMetric(name, unit string, gosxVal, threeVal float64, higherBetter bool) MetricComparison {
	var ratio, deltaPct float64
	if threeVal != 0 {
		ratio = gosxVal / threeVal
		deltaPct = ((gosxVal - threeVal) / math.Abs(threeVal)) * 100.0
	}
	advantage := gosxVal <= threeVal
	if higherBetter {
		advantage = gosxVal >= threeVal
	}
	return MetricComparison{
		Name:          name,
		Unit:          unit,
		GoSX:          gosxVal,
		ThreeJS:       threeVal,
		Ratio:         ratio,
		DeltaPct:      deltaPct,
		HigherBetter:  higherBetter,
		GoSXAdvantage: advantage,
	}
}

// CompareParity builds a side-by-side comparison for matching workloads.
func CompareParity(gosx, threejs RunMetrics) (ParityReport, error) {
	if gosx.Workload != threejs.Workload {
		return ParityReport{}, fmt.Errorf("workload mismatch: gosx=%q vs threejs=%q", gosx.Workload, threejs.Workload)
	}
	if gosx.Engine != EngineGoSX || threejs.Engine != EngineThreeJS {
		return ParityReport{}, fmt.Errorf("engine mismatch: got (%q, %q), want (%q, %q)", gosx.Engine, threejs.Engine, EngineGoSX, EngineThreeJS)
	}
	metrics := []MetricComparison{
		compareMetric("frame_p50_ms", "ms", gosx.FrameMS.P50, threejs.FrameMS.P50, false),
		compareMetric("frame_p95_ms", "ms", gosx.FrameMS.P95, threejs.FrameMS.P95, false),
		compareMetric("frame_p99_ms", "ms", gosx.FrameMS.P99, threejs.FrameMS.P99, false),
		compareMetric("one_percent_low_fps", "fps", gosx.OnePercentLowFPS, threejs.OnePercentLowFPS, true),
		compareMetric("cold_start_ms", "ms", gosx.ColdStartMS, threejs.ColdStartMS, false),
		compareMetric("js_heap_delta_bytes", "B", float64(gosx.JSHeapDeltaBytes), float64(threejs.JSHeapDeltaBytes), false),
		compareMetric("mean_draw_calls", "draws", gosx.MeanDrawCalls, threejs.MeanDrawCalls, false),
		compareMetric("uploaded_bytes", "B", float64(gosx.TotalUploadedBytes), float64(threejs.TotalUploadedBytes), false),
	}
	return ParityReport{
		Workload: gosx.Workload,
		GoSX:     gosx,
		ThreeJS:  threejs,
		Metrics:  metrics,
	}, nil
}

// FormatReportJSON encodes a slice of ParityReports with deterministic indentation.
func FormatReportJSON(reports []ParityReport) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetIndent("", "  ")
	if err := enc.Encode(reports); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// FormatReportMarkdown formats parity reports as a compact Markdown table.
func FormatReportMarkdown(reports []ParityReport) string {
	var b strings.Builder
	b.WriteString("| Workload | Metric | GoSX | Three.js | Ratio | Delta % |\n")
	b.WriteString("|---|---|---:|---:|---:|---:|\n")
	for _, r := range reports {
		for _, m := range r.Metrics {
			fmt.Fprintf(&b, "| %s | %s (%s) | %.2f | %.2f | %.2fx | %+.1f%% |\n",
				r.Workload, m.Name, m.Unit, m.GoSX, m.ThreeJS, m.Ratio, m.DeltaPct)
		}
	}
	return b.String()
}
