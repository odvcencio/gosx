package budget

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"testing"
)

func gateMemoryReport(t *testing.T) CheckOptions {
	t.Helper()
	opts := gateMemory(t)
	opts.Pair = nil
	info, row := opts.Head.Info, opts.Head.Rows[0]
	opts.Memory = &MemoryReport{
		Schema: "gosx.memory/v1", SHA: info.SHA, ProfileSHA256: info.ProfileSHA256,
		FixtureSHA256: info.FixtureSHA256, ToolchainSHA256: info.ToolchainSHA256,
		ArtifactSHA256: *info.ArtifactSHA256,
		Rows: []MemoryRow{{
			App: row.App, RouteTemplate: row.RouteTemplate, PageType: row.PageType, Scenario: row.Scenario,
			Backend: row.Backend, Samples: slices.Repeat([]Memory{*opts.File.PageTypes[row.PageType].Memory}, 5),
		}},
	}
	return opts
}

func TestCheckMemoryReportEveryObservation(t *testing.T) {
	opts := gateMemoryReport(t)
	samples := opts.Memory.Rows[0].Samples
	if out, err := Check(opts); err != nil || !out.Passed {
		t.Fatalf("at the caps: %v, %v", out, err)
	}
	for _, field := range []*int64{
		&samples[4].JSSettledBytes, &samples[4].JSPeakBytes, &samples[4].WASMPeakBytes,
		&samples[4].GPUInitialBytes, &samples[4].GPUPeakBytes, &samples[4].CombinedPeakBytes,
	} {
		*field++
		out, err := Check(opts)
		if err != nil || out.Passed || out.Rows[0].ReasonCode != "allocation" || CheckExitCode(out, err) != 1 {
			t.Fatalf("one excessive observation: %v, %v", out, err)
		}
		*field--
	}
	// An instantaneous sample can miss a transient peak known to the GPU meter.
	samples[0].CombinedPeakBytes = samples[0].GPUInitialBytes
	opts.Memory.Rows[0].Samples = slices.Repeat(samples, 4)
	if out, err := Check(opts); err != nil || !out.Passed {
		t.Fatalf("20 observations with a transient peak: %v, %v", out, err)
	}
}

func TestCheckMemoryReportDoesNotMaskPairedEvidence(t *testing.T) {
	opts := gateMemoryReport(t)
	opts.Pair = gateMemory(t).Pair
	opts.Pair.Cells = opts.Pair.Cells[:1]
	opts.Pair.FamilySize = 1
	if out, err := Check(opts); err != nil || !out.Passed {
		t.Fatalf("sidecar failed to cover other metrics: %v, %v", out, err)
	}
	opts.Pair.Cells[0].HeadSamples[3]++
	for _, status := range []string{"complete", "partial"} {
		opts.Pair.Status = status
		if out, err := Check(opts); err != nil || out.Passed || !hasGateViolation(out, "allocation") {
			t.Fatalf("paired excess masked in %s report: %v, %v", status, out, err)
		}
	}
	opts.Pair = gateMemory(t).Pair
	opts.Memory.Rows[0].Samples[0].GPUInitialBytes++
	if out, err := Check(opts); err != nil || out.Passed || !hasGateViolation(out, "allocation") {
		t.Fatalf("sidecar excess masked by complete pair: %v, %v", out, err)
	}
	opts.Pair = gatePair(t).Pair
	opts.Memory.Rows[0].Samples[0].GPUInitialBytes--
	if out, err := Check(opts); err != nil || out.Passed || !hasGateViolation(out, "growth-ack") || hasGateViolation(out, "memory-incomplete") {
		t.Fatalf("timing and absolute memory not independent: %v, %v", out, err)
	}
}

func TestCheckMemoryReportExceptionOnlyCoversInitialGPU(t *testing.T) {
	opts := gateMemoryReport(t)
	exception := admissionException()
	exception.Metric, exception.Extra = "gpuInitialBytes", 20
	opts.File.Exceptions = []Exception{exception}
	opts.Approvals = testExceptionProofs(t, opts.File.Exceptions)
	sample := &opts.Memory.Rows[0].Samples[1]
	sample.GPUInitialBytes += 20
	if out, err := Check(opts); err != nil || !out.Passed {
		t.Fatalf("approved initial GPU allowance rejected: %v, %v", out, err)
	}
	sample.GPUPeakBytes++
	if out, err := Check(opts); err != nil || out.Passed || !hasGateViolation(out, "allocation") {
		t.Fatalf("initial GPU allowance covered peak: %v, %v", out, err)
	}
}

func TestCheckMemoryReportRouteCoverageBeyondPairFamily(t *testing.T) {
	opts := gateMemoryReport(t)
	// Twelve routes need 72 memory metrics, beyond the 64-cell paired family.
	for i := 1; i < 12; i++ {
		route := opts.File.Routes[0]
		route.RouteTemplate = "/counter-" + strconv.Itoa(i) + "/"
		opts.File.Routes = append(opts.File.Routes, route)
		for _, report := range []*Report{opts.Head, opts.Base} {
			row := report.Rows[0]
			row.RouteTemplate = route.RouteTemplate
			report.Rows = append(report.Rows, row)
			report.Coverage.RoutesMeasured++
			report.Coverage.RoutesExpected++
		}
		row := opts.Memory.Rows[0]
		row.RouteTemplate = route.RouteTemplate
		opts.Memory.Rows = append(opts.Memory.Rows, row)
	}
	slices.Reverse(opts.Memory.Rows)
	if out, err := Check(opts); err != nil || !out.Passed {
		t.Fatalf("complete route measurements: %v, %v", out, err)
	}
	opts.Memory.Rows = opts.Memory.Rows[1:]
	if out, err := Check(opts); err == nil || out != nil || CheckExitCode(out, err) != 2 {
		t.Fatal("missing route accepted", err)
	}
}

func TestCheckMemoryReportStrictlyBoundToHead(t *testing.T) {
	for name, change := range map[string]func(*MemoryReport){
		"sha":       func(r *MemoryReport) { r.SHA = strings.Repeat("b", 40) },
		"profile":   func(r *MemoryReport) { r.ProfileSHA256 = strings.Repeat("e", 64) },
		"fixture":   func(r *MemoryReport) { r.FixtureSHA256 = strings.Repeat("e", 64) },
		"toolchain": func(r *MemoryReport) { r.ToolchainSHA256 = strings.Repeat("e", 64) },
		"artifact":  func(r *MemoryReport) { r.ArtifactSHA256 = strings.Repeat("e", 64) },
		"app":       func(r *MemoryReport) { r.Rows[0].App = "other" },
		"route":     func(r *MemoryReport) { r.Rows[0].RouteTemplate = "/other/" },
		"type":      func(r *MemoryReport) { r.Rows[0].PageType = "static" },
		"scenario":  func(r *MemoryReport) { r.Rows[0].Scenario = "soft" },
		"backend":   func(r *MemoryReport) { r.Rows[0].Backend = "webgl2" },
		"duplicate": func(r *MemoryReport) { r.Rows = append(r.Rows, r.Rows[0]) },
		"short":     func(r *MemoryReport) { r.Rows[0].Samples = r.Rows[0].Samples[:4] },
		"long":      func(r *MemoryReport) { r.Rows[0].Samples = slices.Repeat(r.Rows[0].Samples, 5) },
		"settled":   func(r *MemoryReport) { r.Rows[0].Samples[0].JSPeakBytes = 999 },
		"initial":   func(r *MemoryReport) { r.Rows[0].Samples[0].GPUPeakBytes = 2999 },
		"low":       func(r *MemoryReport) { r.Rows[0].Samples[0].CombinedPeakBytes = 2999 },
		"high":      func(r *MemoryReport) { r.Rows[0].Samples[0].CombinedPeakBytes = 6001 },
	} {
		t.Run(name, func(t *testing.T) {
			opts := gateMemoryReport(t)
			opts.ReportOnly = true
			change(opts.Memory)
			out, err := Check(opts)
			var input *InputError
			if out != nil || !errors.As(err, &input) || input.Reference != "memory" || CheckExitCode(out, err) != 2 {
				t.Fatalf("invalid sidecar yielded a budget result: %v, %v", out, err)
			}
		})
	}
}

func TestCheckMemoryReportDecodingRequiresExplicitBytes(t *testing.T) {
	data, err := json.Marshal(gateMemoryReport(t).Memory)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := DecodeMemoryReport(data); err != nil {
		t.Fatal(err)
	}
	if _, err := DecodeRecord(bytes.NewReader(data)); err == nil {
		t.Fatal("native measurements became a public record")
	}
	for _, replacement := range []string{
		"", `"wasmPeakBytes":null,`, `"wasmPeakBytes":0,"wasmPeakBytes":0,`,
		`"wasmPeakBytes":0,"private-name":"private-value",`, `"WASMPEAKBYTES":0,`,
		`"wasmPeakBytes":-1,`, `"wasmPeakBytes":1.5,`, `"wasmPeakBytes":9007199254740992,`,
	} {
		bad := bytes.Replace(data, []byte(`"wasmPeakBytes":0,`), []byte(replacement), 1)
		if report, err := DecodeMemoryReport(bad); report != nil || err == nil || strings.Contains(err.Error(), "private-") {
			t.Fatalf("bad sample accepted or echoed: %v", err)
		}
	}
}
