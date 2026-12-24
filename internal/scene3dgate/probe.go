package scene3dgate

import (
	_ "embed"
	"encoding/json"
	"fmt"
)

// ProbeScript is the page probe. Install it before the page scripts run, then
// call window.__gosxGate.reset() when the scene is warm to start recording
// frame times, and read window.__gosxGate.report() at the end.
//
// The probe wraps GPUAdapter.requestDevice, GPUDevice.popErrorScope, and the
// device's create* methods and queue.submit. The wrappers add validation error
// scopes of their own, so an error they catch does not reach the page's own
// error handling. Use the probe in tests only.
//
//go:embed probe.js
var ProbeScript string

// ReadExpr is the page expression that returns the probe report as JSON.
const ReadExpr = `JSON.stringify(window.__gosxGate ? window.__gosxGate.report() : null)`

// Probe is the decoded probe report.
type Probe struct {
	Devices        int       `json:"devices"`
	TimestampQuery bool      `json:"timestampQuery"`
	Uncaptured     int       `json:"uncaptured"`
	Scoped         int       `json:"scoped"`
	Lost           int       `json:"lost"`
	Errors         []string  `json:"errors"`
	GPUFrameMS     []float64 `json:"gpuFrameMS"`
	GPUPassFrameMS []float64 `json:"gpuPassFrameMS"`
	CPUFrameMS     []float64 `json:"cpuFrameMS"`
	// GPUAttrMS are changes of the mount's data-gosx-scene3d-webgpu-gpu-ms
	// attribute, a second route to the runtime's GPU frame time.
	GPUAttrMS      []float64 `json:"gpuAttrMS"`
	GPUTimingState string    `json:"gpuTimingState"`
}

// DecodeProbe decodes the string that ReadExpr returns.
func DecodeProbe(raw string) (Probe, error) {
	var p Probe
	if raw == "" || raw == "null" {
		return p, fmt.Errorf("scene3dgate: the probe is not installed on the page")
	}
	if err := json.Unmarshal([]byte(raw), &p); err != nil {
		return p, fmt.Errorf("scene3dgate: decode probe report: %w", err)
	}
	return p, nil
}

// ErrorCount is the number of validation errors plus lost devices.
func (p Probe) ErrorCount() int { return p.Uncaptured + p.Scoped + p.Lost }

// Timing returns GPU frame times when the runtime reported any, else the CPU
// frame interval.
func (p Probe) Timing() Timing {
	switch {
	case len(p.GPUFrameMS) > 0:
		return Timing{Source: "gpu-timestamp", SamplesMS: p.GPUFrameMS}
	case len(p.GPUPassFrameMS) > 0:
		return Timing{Source: "gpu-timestamp", SamplesMS: p.GPUPassFrameMS}
	case len(p.GPUAttrMS) > 0:
		return Timing{Source: "gpu-timestamp", SamplesMS: p.GPUAttrMS}
	}
	return Timing{Source: "cpu-frame", SamplesMS: p.CPUFrameMS}
}

// Fill copies the probe's error count, device count and timing into r.
func (p Probe) Fill(r *Report) {
	r.ValidationErrors = p.ErrorCount()
	r.Devices = p.Devices
	r.Timing = p.Timing()
}
