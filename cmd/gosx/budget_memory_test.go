package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/perf/budget"
)

func TestBudgetCheckMemoryReportUsesLocalObservations(t *testing.T) {
	args, base := budgetCheckCommandFixture(t)
	inputs, err := budget.LoadInputs(args[1], budget.LoadOptions{RootDir: args[3]})
	if err != nil {
		t.Fatal(err)
	}
	limits := budget.Memory{JSSettledBytes: 12345, JSPeakBytes: 23456, CombinedPeakBytes: 23456}
	page := inputs.File.PageTypes["island"]
	page.Memory = &limits
	inputs.File.PageTypes["island"] = page
	file, err := budget.Derive(inputs.File, inputs.Profile, inputs.Coefficients)
	if err != nil {
		t.Fatal(err)
	}
	write := func(path string, value any) {
		t.Helper()
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(args[1], file)
	base.Rows[0].Policies = append(base.Rows[0].Policies,
		budget.PolicyResult{Name: "html-compressed", Passed: true},
		budget.PolicyResult{Name: "inline-app-executable", Passed: true})
	info, row := base.Info, base.Rows[0]
	memory := budget.MemoryReport{
		Schema: "gosx.memory/v1", SHA: info.SHA, ProfileSHA256: info.ProfileSHA256,
		FixtureSHA256: info.FixtureSHA256, ToolchainSHA256: info.ToolchainSHA256,
		ArtifactSHA256: *info.ArtifactSHA256,
		Rows: []budget.MemoryRow{{
			App: row.App, RouteTemplate: row.RouteTemplate, PageType: row.PageType, Scenario: row.Scenario,
			Backend: row.Backend, Samples: slices.Repeat([]budget.Memory{limits}, 5),
		}},
	}
	path := filepath.Join(t.TempDir(), "private-memory.json")
	verify := func(want int, reason string, extra ...string) {
		t.Helper()
		var stdout, stderr bytes.Buffer
		flags := append(slices.Clone(args), extra...)
		code := runBudgetCheckWith(flags, &stdout, &stderr, budgetCheckFakeCollector(base))
		if code != want || strings.Contains(stderr.String(), "private-") || strings.Contains(stdout.String(), "jsSettledBytes") {
			t.Fatalf("status %d, want %d: %s %s", code, want, stderr.String(), stdout.String())
		}
		if want == 2 {
			if stdout.Len() != 0 || stderr.Len() == 0 {
				t.Fatal("invalid measurements produced output or no diagnostic")
			}
			return
		}
		record, err := budget.DecodeRecord(bytes.NewReader(stdout.Bytes()))
		if err != nil {
			t.Fatal(err)
		}
		report := record.(*budget.Report)
		if report.Passed != (reason == "ok") || report.Rows[0].ReasonCode != reason {
			t.Fatalf("want %q, got %s", reason, stdout.String())
		}
	}
	verify(1, "memory-incomplete")
	write(path, memory)
	verify(0, "ok", "--memory-report", path)
	verify(2, "", "--memory-report", path, "--chunks-only")
	memory.Rows[0].Samples[3].WASMPeakBytes++
	write(path, memory)
	verify(1, "allocation", "--memory-report", path)
	verify(0, "allocation", "--memory-report", path, "--report-only")
	memory.ArtifactSHA256 = strings.Repeat("8", 64)
	write(path, memory)
	verify(2, "", "--memory-report", path, "--report-only")
	write(path, map[string]string{"private-key": "private-value"})
	verify(2, "", "--memory-report", path)
}
