package budget

import "strconv"

// MemoryReport carries private measurements bound to a single head build.
// It is separate from the public records and the paired timing experiment.
type MemoryReport struct {
	Schema          string      `json:"schema"`
	SHA             string      `json:"sha"`
	ProfileSHA256   string      `json:"profileSHA256"`
	FixtureSHA256   string      `json:"fixtureSHA256"`
	ToolchainSHA256 string      `json:"toolchainSHA256"`
	ArtifactSHA256  string      `json:"artifactSHA256"`
	Rows            []MemoryRow `json:"rows"`
}

// MemoryRow contains the absolute byte observations for one route variant.
type MemoryRow struct {
	App           string   `json:"app"`
	RouteTemplate string   `json:"routeTemplate"`
	PageType      string   `json:"pageType"`
	Scenario      string   `json:"scenario"`
	Backend       string   `json:"backend"`
	Samples       []Memory `json:"samples"`
}

// DecodeMemoryReport rejects unrecognized, duplicate and missing fields,
// including omitted zero measurements. Check verifies build and route identity.
func DecodeMemoryReport(data []byte) (*MemoryReport, error) {
	var report MemoryReport
	if err := decodeInput(data, "MemoryReport", &report); err != nil {
		return nil, err
	}
	if _, err := report.index(); err != nil {
		return nil, err
	}
	return &report, nil
}

func (report *MemoryReport) index() (map[string][]Memory, error) {
	rows := make(map[string][]Memory, len(report.Rows))
	for i, row := range report.Rows {
		pointer := "/rows/" + strconv.Itoa(i)
		key := growthRowKey(Row{App: row.App, RouteTemplate: row.RouteTemplate, PageType: row.PageType, Scenario: row.Scenario, Backend: row.Backend})
		if _, duplicate := rows[key]; duplicate {
			return nil, checkInput("invalid-input", "memory", pointer)
		}
		for j, sample := range row.Samples {
			// Combined counts simultaneous live bytes. Allocation meters can
			// retain transient WASM and GPU peaks between observations.
			if sample.JSSettledBytes > sample.JSPeakBytes || sample.GPUInitialBytes > sample.GPUPeakBytes ||
				sample.CombinedPeakBytes < max(sample.JSPeakBytes, sample.GPUInitialBytes) ||
				sample.CombinedPeakBytes > sample.JSPeakBytes+sample.WASMPeakBytes+sample.GPUPeakBytes {
				return nil, checkInput("invalid-input", "memory", pointer+"/samples/"+strconv.Itoa(j))
			}
		}
		rows[key] = row.Samples
	}
	return rows, nil
}

func memorySamples(report *MemoryReport, head PublicInfo, expected map[string]bool) (map[string][]Memory, error) {
	if report == nil {
		return nil, nil
	}
	// Also validate callers that construct a typed report directly.
	if err := validateTyped("MemoryReport", report); err != nil {
		return nil, inputReference(err, "memory", "")
	}
	if report.SHA != head.SHA || report.ProfileSHA256 != head.ProfileSHA256 ||
		report.FixtureSHA256 != head.FixtureSHA256 || report.ToolchainSHA256 != head.ToolchainSHA256 ||
		head.ArtifactSHA256 == nil || report.ArtifactSHA256 != *head.ArtifactSHA256 {
		return nil, checkInput("wrong-fixture", "memory", "")
	}
	rows, err := report.index()
	if err != nil {
		return nil, err
	}
	if len(rows) != len(expected) {
		return nil, checkInput("wrong-fixture", "memory", "/rows")
	}
	for key := range rows {
		if !expected[key] {
			return nil, checkInput("wrong-fixture", "memory", "/rows")
		}
	}
	return rows, nil
}

func (m Memory) exceeds(limit Memory) bool {
	return m.JSSettledBytes > limit.JSSettledBytes || m.JSPeakBytes > limit.JSPeakBytes ||
		m.WASMPeakBytes > limit.WASMPeakBytes || m.GPUInitialBytes > limit.GPUInitialBytes ||
		m.GPUPeakBytes > limit.GPUPeakBytes || m.CombinedPeakBytes > limit.CombinedPeakBytes
}
