package bench

import (
	"bytes"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func testReport(rows ...Row) *Report {
	rep := &Report{Schema: Schema, Mode: "quick", CreatedAt: "2026-01-01T00:00:00Z", Revision: "abc"}
	rep.Add(rows...)
	return rep
}

func count(name string, samples ...float64) Row {
	return Row{Part: PartServer, Name: name, Metric: "allocs/op", Kind: Count, Samples: samples}
}

func timing(name string, samples ...float64) Row {
	return Row{Part: PartServer, Name: name, Metric: "ns/op", Kind: Timing, Samples: samples,
		Env: &Env{Machine: "m", Browser: "none", GPU: "none", Load: [2]float64{1, 2}}}
}

func TestReportRoundTripsWithSummaries(t *testing.T) {
	path := filepath.Join(t.TempDir(), "report.json")
	if err := Save(path, testReport(count("a", 3, 1, 2), timing("a", 10, 30))); err != nil {
		t.Fatal(err)
	}
	got, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if r := got.Rows[0]; r.Median != 2 || r.Min != 1 || r.Max != 3 || r.Status != OK {
		t.Fatalf("summary = %+v", r)
	}
	if r := got.Rows[1]; r.Median != 20 || r.Env.GPU != "none" {
		t.Fatalf("timing = %+v", r)
	}
	if !IsReportFile(path) {
		t.Fatal("a saved report is not recognised")
	}
}

func TestValidateRejectsBrokenReports(t *testing.T) {
	bare := timing("a", 1)
	bare.Env = nil
	for name, rep := range map[string]*Report{
		"schema":                {Schema: "other", Mode: "quick", CreatedAt: "x"},
		"timing without a host": testReport(bare),
		"missing reason":        testReport(Row{Part: Part3D, Name: "x", Metric: "run", Kind: Count, Status: NotAvailable}),
		"duplicate":             testReport(count("a", 1), count("a", 2)),
		"unknown kind":          testReport(Row{Part: PartServer, Name: "x", Metric: "m", Kind: "guess", Samples: []float64{1}}),
		"no samples":            testReport(count("a")),
	} {
		if rep.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestNoiseRule(t *testing.T) {
	row := func(r Row) Row { r.Summarize(); return r }
	for _, tc := range []struct {
		name          string
		before, after Row
		want          string
	}{
		{"equal", count("a", 5), count("a", 5), Same},
		{"count change without spread is real", count("a", 5), count("a", 6), Up},
		{"inside the spread", timing("a", 90, 100, 110), timing("a", 95, 105, 115), Noise},
		{"the later spread counts too", timing("a", 100, 100), timing("a", 80, 108, 130), Noise},
		{"outside the spread", timing("a", 99, 100, 101), timing("a", 79, 80, 81), Down},
		{"one timing trial cannot be judged", timing("a", 100), timing("a", 150), Unmeasured},
		{"jittering count", count("a", 100, 104), count("a", 101, 105), Noise},
	} {
		if got := Judge(row(tc.before), row(tc.after)); got != tc.want {
			t.Errorf("%s: %s, want %s", tc.name, got, tc.want)
		}
	}
}

func TestMissingFeatureIsReportedAndDoesNotFail(t *testing.T) {
	missing := Row{Part: Part3D, Name: "foliage", Metric: "run", Kind: Count, Status: NotAvailable, Reason: "never ran; waits for willow"}
	draws := Row{Part: Part3D, Name: "foliage", Metric: "frames.draws", Kind: Count, Samples: []float64{12}}
	before, after := testReport(missing), testReport(draws)
	if before.HasFailures() || before.Validate() != nil {
		t.Fatal("a missing feature must not fail a run")
	}
	deltas := Compare(before, after)
	if len(deltas) != 2 || deltas[0].Verdict != NewRow || deltas[1].Verdict != NoValue {
		t.Fatalf("deltas = %+v", deltas)
	}
	if got := CountIncreases(deltas); len(got) != 0 {
		t.Fatalf("a newly working feature is no regression: %+v", got)
	}
	// Losing a measured count is one.
	if got := CountIncreases(Compare(after, before)); len(got) != 1 {
		t.Fatalf("increases = %+v", got)
	}
	var out bytes.Buffer
	WriteComparison(&out, after, before)
	if !strings.Contains(out.String(), "not available: 3d foliage: never ran; waits for willow") {
		t.Fatalf("the reason is missing:\n%s", out.String())
	}

	rows, measured := PageRows(filepath.Join(t.TempDir(), "none.json"))
	if len(rows) != 1 || rows[0].Status != NotAvailable || rows[0].Reason == "" || measured != "" {
		t.Fatalf("page rows without a wire report = %+v", rows)
	}
}

func TestTimingsNeverCountAsIncreases(t *testing.T) {
	deltas := Compare(testReport(timing("a", 1, 1), count("a", 1)), testReport(timing("a", 9, 9), count("a", 2)))
	got := CountIncreases(deltas)
	if len(got) != 1 || got[0].After.Kind != Count {
		t.Fatalf("increases = %+v", got)
	}
}

func TestComparisonTable(t *testing.T) {
	var out bytes.Buffer
	WriteComparison(&out, testReport(count("route Render", 10), timing("route Render", 100, 101)), testReport(count("route Render", 8), timing("route Render", 200, 201)))
	text := out.String()
	counts, timings, ok := strings.Cut(text, "Timings")
	if !ok || !strings.Contains(counts, "Counts") {
		t.Fatalf("counts and timings are not apart:\n%s", text)
	}
	for section, want := range map[string]string{counts: "10      8      -2 (-20.0%)  down", timings: "+100 (+99.5%)  up"} {
		if !strings.Contains(section, want) {
			t.Errorf("want %q in:\n%s", want, section)
		}
	}
}

func TestParseGoBench(t *testing.T) {
	output := []byte(`goos: linux
pkg: m31labs.dev/gosx/route
BenchmarkRender-4   	      50	      1200 ns/op	     640 B/op	       7 allocs/op
BenchmarkRender-4   	      50	      1100 ns/op	     640 B/op	       7 allocs/op
BenchmarkFrame/1k-nodes-4 	      50	        12 ns/node	      3.0 draws/op	  5 MB/s
PASS
`)
	rows := ParseGoBench(PartServer, moduleName, output)
	got := map[string]Row{}
	for _, r := range rows {
		got[r.Name+" "+r.Metric] = r
	}
	if r := got["route Render ns/op"]; r.Kind != Timing || len(r.Samples) != 2 {
		t.Fatalf("ns/op = %+v (rows %+v)", r, rows)
	}
	for metric, kind := range map[string]string{
		"route Render allocs/op": Count, "route Render B/op": Count, "route Frame/1k-nodes ns/node": Timing,
		"route Frame/1k-nodes draws/op": Count, "route Frame/1k-nodes MB/s": Timing,
	} {
		if got[metric].Kind != kind {
			t.Errorf("%s kind = %q, want %q", metric, got[metric].Kind, kind)
		}
	}
}

func TestPageRowsReadTheWireReport(t *testing.T) {
	path := filepath.Join(t.TempDir(), "wire.json")
	data := `{"schema":"gosx.wire-report/v1","measuredAt":"2026-01-01T00:00:00Z","routes":[{"app":"docs","route":"/","requests":4,"totalWireBytes":900,"wireBytes":{"js":500}}]}`
	if err := os.WriteFile(path, []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
	rows, measured := PageRows(path)
	rep := testReport(rows...)
	if err := rep.Validate(); err != nil || measured == "" {
		t.Fatal(err)
	}
	for _, r := range rep.Rows {
		if r.Metric == "wireBytes.js" && r.Median == 500 && r.Name == "docs /" {
			return
		}
	}
	t.Fatalf("rows = %+v", rows)
}

func TestScenes3DCoverTheBrief(t *testing.T) {
	scenes, err := Scenes3D()
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]Scene{}
	for _, s := range scenes {
		seen[s.ID] = s
		if s.Proof != "" && s.Waits == "" {
			t.Errorf("%s: a feature scene must say what it waits for", s.ID)
		}
	}
	for _, id := range []string{"cold-start", "meshes-10k-static", "meshes-10k-one-moving", "meshes-10k-all-moving",
		"meshes-10k-gpu-driven-static", "meshes-10k-gpu-driven-one-moving", "meshes-10k-gpu-driven-all-moving",
		"instances-100k-camera", "foliage", "water-wakes-ocean", "water-wakes-pool", "visibility-buffer",
		"visibility-buffer-sw-raster", "offscreen-worker", "xr-two-views"} {
		if _, ok := seen[id]; !ok {
			t.Errorf("no scene %s", id)
		}
	}
	if _, ok := seen["foliage"].Props["scene"]; !ok {
		t.Fatal("props are not lowered")
	}
}

func TestQuickRunKeepsTheScenesThatCatchTheMost(t *testing.T) {
	scenes, err := Scenes3D()
	if err != nil {
		t.Fatal(err)
	}
	ids := func(list []Scene) (out []string) {
		for _, s := range list {
			out = append(out, s.ID)
		}
		return
	}
	quick := ids(selectScenes(slices.Clone(scenes), nil, false))
	if want := []string{"cold-start", "meshes-10k-all-moving", "instances-100k-camera"}; !slices.Equal(quick, want) {
		t.Fatalf("quick = %v, want %v", quick, want)
	}
	if got := selectScenes(slices.Clone(scenes), nil, true); len(got) != len(scenes) {
		t.Fatalf("full runs %d of %d scenes", len(got), len(scenes))
	}
}

func TestLeftOutRowsAreNotLosses(t *testing.T) {
	scene := func(name string) Row {
		return Row{Part: Part3D, Name: name, Metric: "frames.draws", Kind: Count, Samples: []float64{1}}
	}
	before := testReport(scene("cold-start"), scene("foliage"), count("a", 1))
	after := testReport(scene("cold-start"))
	after.Config = map[string]string{"parts": "3d", "scenes": "cold-start"}
	if got := CountIncreases(Compare(before, after)); len(got) != 0 {
		t.Fatalf("left out rows count as increases: %+v", got)
	}
	var out bytes.Buffer
	WriteComparison(&out, before, after)
	if !strings.Contains(out.String(), "not run in the later report (2 rows): server, foliage") {
		t.Fatalf("table:\n%s", out.String())
	}
}

func TestParseWirePages(t *testing.T) {
	rows := parseWirePages([]byte(`PAGE /plain/ requests=2 bytes=900
  html         600 /plain/
  js           300 /gosx/host.js
  lazy-js       50 /gosx/lazy.js
PAGE /plain/ -> /counter/ requests=1 bytes=400
  html         400 /counter/
--- /counter/ scripts
<script src="/gosx/a.js">
`))
	got := map[string]float64{}
	for _, r := range rows {
		got[r.Name+" "+r.Metric] = r.Samples[0]
	}
	want := map[string]float64{
		"pages /plain/ requests": 2, "pages /plain/ totalWireBytes": 900, "pages /plain/ wireBytes.html": 600,
		"pages /plain/ wireBytes.js": 300, "pages /plain/ lazyWireBytes": 50,
		"pages /plain/ -> /counter/ requests": 1, "pages /plain/ -> /counter/ totalWireBytes": 400,
		"pages /plain/ -> /counter/ wireBytes.html": 400,
	}
	if !maps.Equal(got, want) {
		t.Fatalf("rows = %v, want %v", got, want)
	}
	if err := testReport(rows...).Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestQuickRunDoesNotBuildThePages(t *testing.T) {
	rows, _ := pageRows(Options{Root: t.TempDir()}, false)
	if len(rows) != 1 || rows[0].Status != NotAvailable || !strings.Contains(rows[0].Reason, "BENCH_PART=page") {
		t.Fatalf("rows = %+v", rows)
	}
}

func TestPageWeightNeedsTheCheckoutItMeasures(t *testing.T) {
	rows, _ := pageRows(Options{Root: t.TempDir(), RuntimeRoot: "older"}, true)
	if len(rows) != 1 || rows[0].Status != NotAvailable {
		t.Fatalf("rows = %+v", rows)
	}
}
