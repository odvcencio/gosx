package budget

import (
	"bytes"
	"encoding/json"
	"reflect"
	"slices"
	"sort"
	"strconv"
)

// Pair evidence can require an acknowledgment; it never increases an allocation.
// Analysis remains separate. Inconclusive or unsupported cells provide no
// conclusive timing evidence, including when a point estimate is positive.
func requiredPairTiming(file File, head, base *Report, pair *PairReport) ([]GrowthRequirement, error) {
	out := []GrowthRequirement{}
	if pair == nil {
		return out, nil
	}
	fail := func(pointer string) error {
		return &InputError{Code: "wrong-fixture", Reference: "pair", Pointer: pointer}
	}
	data, err := json.Marshal(pair)
	if err != nil {
		return nil, fail("")
	}
	record, err := DecodeRecord(bytes.NewReader(data))
	if err != nil {
		return nil, inputReference(err, "pair", "")
	}
	checked, ok := record.(*PairReport)
	if !ok {
		return nil, fail("/schema")
	}
	i, h, b := checked.Info, head.Info, base.Info
	if checked.Status == "complete" && int64(len(checked.Cells)) != checked.FamilySize {
		return nil, fail("/cells")
	}
	// Section 13 predeclares the 40-pair schedule or its 80-pair extension.
	if !reflect.DeepEqual(checked.Looks, []int64{10, 20, 30, 40}) && !reflect.DeepEqual(checked.Looks, []int64{10, 20, 30, 40, 60, 80}) {
		return nil, fail("/looks")
	}
	if !i.Canonical || !i.Headless || !i.Muted || i.SHA != h.SHA || i.BaseSHA != b.SHA || i.ProfileSHA256 != h.ProfileSHA256 || i.CoefficientSHA256 != h.CoefficientSHA256 || i.ToolchainSHA256 != h.ToolchainSHA256 || i.FixtureSHA256 != h.FixtureSHA256 || !reflect.DeepEqual(i.EpochSHA256, h.EpochSHA256) || i.Transport != h.Transport || !reflect.DeepEqual(i.ArtifactSHA256, h.ArtifactSHA256) || i.BaseArtifactSHA256 != h.BaseArtifactSHA256 {
		return nil, fail("/info")
	}
	registered := expectedCheckRows(file, h.Backend)
	seen := map[string]bool{}
	for index, row := range checked.Cells {
		pointer := "/cells/" + strconv.Itoa(index)
		key := pairRowKey(row.Cell)
		scope := key + "|" + row.Cell.Metric
		if !registered[key] || seen[scope] {
			return nil, fail(pointer + "/cell")
		}
		seen[scope] = true
		if row.Decision != "regression" {
			continue
		}
		if !slices.Contains(checked.Looks, row.StoppingLook) {
			return nil, fail(pointer + "/stoppingLook")
		}
		// Looks count accepted pairs. Invalid attempts cannot fill a sample gap.
		if row.Pairs != row.StoppingLook {
			return nil, fail(pointer + "/pairs")
		}
		if checked.Status != "complete" || row.Pairs == 0 || row.HL == nil || *row.HL <= row.Threshold || !row.AdjustedInterval.Bounded || row.AdjustedInterval.Lower == nil || row.AdjustedInterval.Upper == nil || *row.AdjustedInterval.Lower <= row.Threshold || row.PNumerator == nil || row.PDenominator == nil {
			return nil, fail(pointer)
		}
		// Perf-Timing uses milliseconds. Memory/count/ratio evidence is retained
		// by the pair report and cannot be relabeled as a duration acknowledgment.
		if row.Cell.Unit != "ms" {
			continue
		}
		growth, err := TimingGrowth(row.Cell, *row.HL)
		if err != nil {
			return nil, inputReference(err, "pair", pointer)
		}
		out = append(out, growth)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Scope < out[j].Scope })
	return out, nil
}

func pairRowKey(cell Cell) string {
	return growthRowKey(Row{App: cell.App, RouteTemplate: cell.RouteTemplate, PageType: cell.PageType, Scenario: cell.Scenario, Backend: cell.Backend})
}

// A configured memory budget caps each observed head value, even when the
// base was larger. requiredPairTiming has already checked provenance, units,
// sample domains and uniqueness. A zero cap still requires a measured zero.
func checkMemory(pair *PairReport, samples []Memory, key string, limits Memory, gpuInitialExtra int64, fail func(string)) {
	limits.GPUInitialBytes += gpuInitialExtra
	if slices.ContainsFunc(samples, func(sample Memory) bool { return sample.exceeds(limits) }) {
		fail("allocation")
	}
	if pair == nil {
		if len(samples) == 0 {
			fail("memory-incomplete")
		}
		return
	}
	remaining := map[string]int64{
		"js_heap_settled":       limits.JSSettledBytes,
		"js_heap_peak":          limits.JSPeakBytes,
		"wasm_memory_peak":      limits.WASMPeakBytes,
		"gpu_estimated_initial": limits.GPUInitialBytes,
		"gpu_tracked_peak":      limits.GPUPeakBytes,
		// The components can peak at different times. Require a direct sample.
		"combined_tracked_peak": limits.CombinedPeakBytes,
	}
	for _, row := range pair.Cells {
		limit, tracked := remaining[row.Cell.Metric]
		if !tracked || pairRowKey(row.Cell) != key {
			continue
		}
		// A sidecar can supply missing coverage, but cannot mask a high
		// observation from the paired run, even if that run was incomplete.
		if len(row.HeadSamples) != 0 && int64(slices.Max(row.HeadSamples)) > limit {
			fail("allocation")
		}
		if pair.Status == "complete" && row.Decision != "inconclusive-environment" && len(row.HeadSamples) != 0 &&
			row.Pairs == row.StoppingLook && slices.Contains(pair.Looks, row.StoppingLook) {
			delete(remaining, row.Cell.Metric)
		}
	}
	if len(samples) == 0 && len(remaining) != 0 {
		fail("memory-incomplete")
	}
}
