package perf

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func passFixture(t *testing.T, name string) PassReport {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "gpupass", name))
	if err != nil {
		t.Fatal(err)
	}
	events, err := ParsePassEvents(data)
	if err != nil {
		t.Fatal(err)
	}
	return BuildPassReport(events)
}

// A timing that is absent is named and never read as 0 ms: in every report, a
// pass without a status of complete has no milliseconds, a pass that has
// milliseconds has more than 0, and a report with anything missing is not
// complete.
func TestGPUPassReportNeverReadsMissingAsZero(t *testing.T) {
	for _, c := range []struct {
		file    string
		status  string
		missing []string
	}{
		{"complete.json", PassComplete, nil},
		{"two-submits.json", PassPartial, []string{"submit-2"}},
		{"no-post-chain.json", PassPartial, []string{"frame-end"}},
		{"missing-query.json", PassPartial, []string{"main"}},
		{"unstamped-second-shadow.json", PassPartial, []string{"shadow-2"}},
		{"more-than-32-passes.json", PassPartial, []string{"passes 33-40"}},
		{"zero-stamps.json", PassNA, []string{"frame-end", "main", "shadow", "skin"}},
	} {
		t.Run(c.file, func(t *testing.T) {
			r := passFixture(t, c.file)
			if r.Status != c.status {
				t.Errorf("status %q, want %q", r.Status, c.status)
			}
			if !reflect.DeepEqual(r.Missing, c.missing) {
				t.Errorf("missing %v, want %v", r.Missing, c.missing)
			}
			for _, p := range r.Passes {
				switch {
				case p.Status == PassComplete && (p.MS == nil || *p.MS <= 0):
					t.Errorf("pass %s is complete with %v ms", p.Name, p.MS)
				case p.Status != PassComplete && p.MS != nil:
					t.Errorf("pass %s has no timing and still reports %v ms", p.Name, *p.MS)
				}
			}
		})
	}
}

// A complete trace reports the numbers the renderer emitted.
func TestGPUPassReportKeepsTheMeasuredNumbers(t *testing.T) {
	r := passFixture(t, "complete.json")
	want := map[string]float64{"shadow": 1.2, "main": 3.4, "skin": 0.8, "frame-end": 6.1}
	for _, p := range r.Passes {
		if w, ok := want[p.Name]; ok {
			if p.MS == nil || *p.MS != w {
				t.Errorf("pass %s = %v, want %v", p.Name, p.MS, w)
			}
			delete(want, p.Name)
		}
	}
	if len(want) != 0 || r.Submits != 1 || r.FrameSeq != 41 {
		t.Errorf("report %+v, unread %v", r, want)
	}
}

func TestGPUPassReportWithNoEventsIsNotAvailable(t *testing.T) {
	r := BuildPassReport(nil)
	if r.Status != PassNA || len(r.Missing) != 1 {
		t.Errorf("report %+v", r)
	}
}
