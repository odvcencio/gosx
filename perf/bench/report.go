// Package bench runs GoSX's own benchmarks and compares two runs.
//
// A report holds rows of two kinds. Counts (allocations, bytes, draw calls,
// uploads, passes, pipelines, requests) do not depend on machine load and may
// fail a test. Timings depend on the machine, so each one records where it was
// measured, and nothing fails because of a timing.
package bench

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
)

// Schema names the report format. Compare refuses anything else.
const Schema = "gosx.bench/v1"

// Row kinds.
const (
	Count  = "count"
	Timing = "timing"
)

// Row statuses. NotAvailable is a feature or input that does not work yet and
// never fails a run. Failed is a benchmark that should work and did not.
const (
	OK           = "ok"
	NotAvailable = "not available"
	Failed       = "failed"
)

// Parts of the suite, in report order.
const (
	PartServer   = "server"
	PartRealtime = "realtime"
	PartEditor   = "editor"
	PartPage     = "page"
	Part3D       = "3d"
)

// Parts lists every part in report order.
var Parts = []string{PartServer, PartRealtime, PartEditor, PartPage, Part3D}

// Report is one run of the suite.
type Report struct {
	Schema    string  `json:"schema"`
	Mode      string  `json:"mode"`
	CreatedAt string  `json:"createdAt"`
	Revision  string  `json:"revision"`
	Dirty     bool    `json:"dirty"`
	Machine   Machine `json:"machine"`
	// Config records settings that change the meaning of a count, such as the
	// fixed iteration count. Compare warns when they differ.
	Config map[string]string `json:"config,omitempty"`
	Rows   []Row             `json:"rows"`
}

// Machine identifies the host of a run.
type Machine struct {
	Host string `json:"host"`
	OS   string `json:"os"`
	Arch string `json:"arch"`
	CPU  string `json:"cpu"`
	CPUs int    `json:"cpus"`
	Go   string `json:"go"`
}

func (m Machine) String() string {
	return fmt.Sprintf("%s %s/%s %d x %s", m.Host, m.OS, m.Arch, m.CPUs, m.CPU)
}

// Env records the conditions of a timing.
type Env struct {
	Machine string `json:"machine"`
	// Browser is the browser version, or "none" for a Go benchmark.
	Browser string `json:"browser"`
	// GPU is "software", "hardware" or "none".
	GPU string `json:"gpu"`
	// Load is the one-minute load average before and after the measurement.
	Load [2]float64 `json:"load"`
}

// Row is one measured value, or the reason there is none.
type Row struct {
	Part    string    `json:"part"`
	Name    string    `json:"name"`
	Metric  string    `json:"metric"`
	Unit    string    `json:"unit,omitempty"`
	Kind    string    `json:"kind"`
	Status  string    `json:"status"`
	Reason  string    `json:"reason,omitempty"`
	Samples []float64 `json:"samples,omitempty"`
	Median  float64   `json:"median"`
	Min     float64   `json:"min"`
	Max     float64   `json:"max"`
	Env     *Env      `json:"env,omitempty"`
}

// Key identifies the same measurement in two reports.
func (r Row) Key() string { return r.Part + "\x00" + r.Name + "\x00" + r.Metric }

// Spread is the range of the samples.
func (r Row) Spread() float64 { return r.Max - r.Min }

// Summarize fills the median, minimum and maximum from the samples.
func (r *Row) Summarize() {
	if len(r.Samples) == 0 {
		return
	}
	sorted := slices.Clone(r.Samples)
	slices.Sort(sorted)
	n := len(sorted)
	r.Min, r.Max = sorted[0], sorted[n-1]
	r.Median = sorted[n/2]
	if n%2 == 0 {
		r.Median = (sorted[n/2-1] + sorted[n/2]) / 2
	}
}

// Add appends a row, computing its summary.
func (rep *Report) Add(rows ...Row) {
	for _, row := range rows {
		if row.Status == "" {
			row.Status = OK
		}
		row.Summarize()
		rep.Rows = append(rep.Rows, row)
	}
}

// HasFailures reports whether any benchmark that should work did not.
func (rep *Report) HasFailures() bool {
	return slices.ContainsFunc(rep.Rows, func(r Row) bool { return r.Status == Failed })
}

// Validate checks the report format.
func (rep *Report) Validate() error {
	if rep.Schema != Schema {
		return fmt.Errorf("schema %q, want %q", rep.Schema, Schema)
	}
	if rep.Mode == "" || rep.CreatedAt == "" {
		return errors.New("mode and createdAt are required")
	}
	seen := map[string]bool{}
	for i, r := range rep.Rows {
		at := fmt.Sprintf("row %d (%s %s %s)", i, r.Part, r.Name, r.Metric)
		switch {
		case !slices.Contains(Parts, r.Part) || r.Name == "" || r.Metric == "":
			return fmt.Errorf("%s: part, name and metric are required", at)
		case r.Kind != Count && r.Kind != Timing:
			return fmt.Errorf("%s: kind %q", at, r.Kind)
		case seen[r.Key()]:
			return fmt.Errorf("%s: duplicate row", at)
		}
		seen[r.Key()] = true
		switch r.Status {
		case OK:
			if len(r.Samples) == 0 {
				return fmt.Errorf("%s: no samples", at)
			}
			if r.Kind == Timing && (r.Env == nil || r.Env.Machine == "" || r.Env.Browser == "" || r.Env.GPU == "") {
				return fmt.Errorf("%s: a timing needs machine, browser, GPU and load", at)
			}
		case NotAvailable, Failed:
			if r.Reason == "" {
				return fmt.Errorf("%s: %s needs a reason", at, r.Status)
			}
		default:
			return fmt.Errorf("%s: status %q", at, r.Status)
		}
	}
	return nil
}

// Load reads and validates a report.
func Load(path string) (*Report, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var rep Report
	if err := json.Unmarshal(data, &rep); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if err := rep.Validate(); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return &rep, nil
}

// IsReportFile reports whether path holds a benchmark report of this schema.
func IsReportFile(path string) bool {
	data, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	var head struct {
		Schema string `json:"schema"`
	}
	return json.Unmarshal(data, &head) == nil && head.Schema == Schema
}

// Save validates and writes a report.
func Save(path string, rep *Report) error {
	if err := rep.Validate(); err != nil {
		return err
	}
	data, err := json.MarshalIndent(rep, "", " ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, append(data, '\n'), 0o644)
}
