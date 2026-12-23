package bench

import (
	"math"
	"path/filepath"
	"strings"
	"testing"
)

func ledgerOf(entries ...LedgerEntry) Ledger {
	return Ledger{Schema: LedgerSchema, Platform: "linux/amd64", Go: "go1.26.4", Entries: entries}
}

func entry(name string, value float64) LedgerEntry {
	return LedgerEntry{Part: PartServer, Name: name, Metric: "allocs/op", Value: value}
}

func TestCheckLedger(t *testing.T) {
	l := ledgerOf(entry("same", 100), entry("within", 100), entry("worse", 100), entry("better", 100), entry("zero", 0), entry("gone", 1))
	l.LeftOut = []LeftOut{{Key: ledgerKey(PartServer, "jittery", "allocs/op")}}
	failures, notices := CheckLedger(l, testReport(count("same", 100), count("within", 102), count("worse", 103),
		count("better", 90), count("zero", 1), count("new", 5), count("jittery", 7)))
	all := strings.Join(failures, "\n")
	for _, want := range []string{"worse | allocs/op: 103", "zero | allocs/op: 1", "gone | allocs/op: not measured"} {
		if !strings.Contains(all, want) {
			t.Fatalf("failures lack %q:\n%s", want, all)
		}
	}
	if len(failures) != 3 {
		t.Fatalf("failures = %v", failures)
	}
	all = strings.Join(notices, "\n")
	if len(notices) != 2 || !strings.Contains(all, "better | allocs/op improved") || !strings.Contains(all, "new | allocs/op is not in the ledger") {
		t.Fatalf("notices = %v", notices)
	}
}

func TestLedgerResultSaysHowToRecordAWorseCount(t *testing.T) {
	for _, failures := range [][]string{nil, {"a got worse"}} {
		var out strings.Builder
		WriteLedgerResult(&out, 1, failures, nil)
		if got := strings.Contains(out.String(), "-write -reason="); got != (len(failures) > 0) {
			t.Errorf("failures %v: output %q", failures, out.String())
		}
	}
}

func TestLedgerRatchetNeedsANewReason(t *testing.T) {
	old := entry("a", 10)
	old.Reason = "an earlier raise"
	base := ledgerOf(old, entry("b", 1))
	raised := old
	raised.Value = 11
	head := ledgerOf(raised)
	if got := head.Ratchet(base); len(got) != 2 {
		t.Fatalf("an old reason and a silent removal pass: %v", got)
	}
	head.Entries[0].Reason = "the response carries one more header"
	head.Removed = map[string]string{ledgerKey(PartServer, "b", "allocs/op"): "the benchmark was deleted with its code"}
	if got := head.Ratchet(base); len(got) != 0 {
		t.Fatalf("stated reasons still fail: %v", got)
	}
}

func TestLedgerUpdate(t *testing.T) {
	l := ledgerOf(entry("worse", 100), entry("better", 100), entry("within", 100), entry("gone", 1))
	rep := testReport(count("worse", 110), count("better", 50), count("within", 101), count("new", 3))
	if _, err := l.Update(rep, ""); err == nil || !strings.Contains(err.Error(), "-reason") {
		t.Fatalf("a worse count was written without a reason: %v", err)
	}
	got, err := l.Update(rep, "why")
	if err != nil {
		t.Fatal(err)
	}
	values := map[string]float64{}
	for _, e := range got.Entries {
		values[e.Name] = e.Value
	}
	if values["worse"] != 110 || values["better"] != 50 || values["within"] != 100 || values["new"] != 3 || len(values) != 4 {
		t.Fatalf("values = %v", values)
	}
	if bad := got.Ratchet(l); len(bad) != 0 {
		t.Fatalf("the written ledger fails the ratchet: %v", bad)
	}
}

func TestCalibrateLeavesOutWhatDiffers(t *testing.T) {
	on := func(os, arch string, rows ...Row) *Report {
		rep := testReport(rows...)
		rep.Machine = Machine{OS: os, Arch: arch, Go: "go1.26.4"}
		return rep
	}
	got, err := Calibrate("linux/amd64", []*Report{
		on("linux", "amd64", count("stable", 5, 5), count("jitters", 7, 8), count("platform", 1), count("sometimes", 2)),
		on("linux", "amd64", count("stable", 5), count("jitters", 7), count("platform", 1)),
		on("darwin", "arm64", count("stable", 6), count("jitters", 7), count("platform", 2), count("sometimes", 2)),
	})
	if err != nil {
		t.Fatal(err)
	}
	var kept, out []string
	for _, e := range got.Entries {
		kept = append(kept, e.Name)
		if e.Name == "stable" && e.Value != 5 {
			t.Fatalf("the ledger must hold the Linux value, got %g", e.Value)
		}
	}
	for _, o := range got.LeftOut {
		out = append(out, o.Key)
	}
	if len(kept) != 2 || len(out) != 2 {
		t.Fatalf("kept %v, left out %v", kept, out)
	}
	if math.IsInf(drift(0, 0), 0) {
		t.Fatal("no change from zero is not infinite")
	}
}

func TestCommittedLedgerParses(t *testing.T) {
	l, err := ReadLedger(filepath.Join(".", "ledger.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(l.Entries) == 0 || l.Platform != "linux/amd64" {
		t.Fatalf("ledger: %d entries on %q", len(l.Entries), l.Platform)
	}
}
