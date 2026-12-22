package main

import (
	"bytes"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func at(file, message string, line int) finding {
	return finding{entry: entry{path.Dir(file), "U1000", message}, file: file, line: line}
}

func TestCompareIgnoresLinesAndCountsDuplicates(t *testing.T) {
	known := []entry{{"a", "U1000", "x is unused"}, {"a", "U1000", "gone is unused"}}
	found := []finding{at("a/a.go", "x is unused", 40), at("a/b.go", "x is unused", 90), at("b/b.go", "x is unused", 1)}
	added, stale, kept := compare(found, known)
	if len(added) != 2 || added[0].file != "a/b.go" || added[1].file != "b/b.go" {
		t.Errorf("added = %v, want the second finding in a and the one in b", added)
	}
	if !slices.Equal(stale, known[1:]) || !slices.Equal(kept, known[:1]) {
		t.Errorf("stale = %v, kept = %v", stale, kept)
	}
}

func TestBaselineRoundTripKeepsNotes(t *testing.T) {
	data := []byte("# staticcheck v1.2.3\nb.go\tSA1019\told\tbusy\na.go\tU1000\tx is unused\n")
	b, err := parseBaseline(data)
	if err != nil {
		t.Fatal(err)
	}
	if b.version != "v1.2.3" {
		t.Errorf("version = %q", b.version)
	}
	got := string(formatBaseline(b.entries, b.notes))
	if !strings.HasSuffix(got, "a.go\tU1000\tx is unused\nb.go\tSA1019\told\tbusy\n") {
		t.Errorf("formatted:\n%s", got)
	}
	if _, err := parseBaseline([]byte("a.go U1000\n")); err == nil {
		t.Error("a line without tabs was accepted")
	}
}

func TestGrewFollowsMovedFolders(t *testing.T) {
	before := []entry{{"old", "U1000", "x is unused"}}
	current := []entry{{"new", "U1000", "x is unused"}, {"new", "U1000", "y is unused"}}
	moves := folderMoves(renames([]byte("M\x00other.go\x00R087\x00old/a.go\x00new/a.go\x00A\x00z.go\x00")))
	got := grew(current, before, moves)
	if !slices.Equal(got, current[1:]) {
		t.Errorf("grew = %v", got)
	}
}

// The list and the markers in this repository must agree.
func TestGeneratedListMatchesTheRepository(t *testing.T) {
	t.Chdir("../..")
	root, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := checkSources(root); err != nil {
		t.Error(err)
	}
}

func TestParseFindings(t *testing.T) {
	for _, file := range []string{"/r/mod/p/a.go", "p/a.go"} {
		found, err := parseFindings("/r", "/r/mod", []byte(`{"code":"SA1019","location":{"file":"`+file+`","line":3,"column":2},"message":"deprecated:\nuse y"}`))
		if err != nil {
			t.Fatal(err)
		}
		want := finding{entry{"mod/p", "SA1019", "deprecated: use y"}, "mod/p/a.go", 3, 2}
		if len(found) != 1 || found[0] != want {
			t.Errorf("%s: found = %v", file, found)
		}
	}
}

func TestUncoveredSelectsPackagesWithOtherFiles(t *testing.T) {
	covered := map[string]bool{"a.go": true, "b.go": true}
	got := uncovered(map[string][]string{"same": {"a.go"}, "more": {"b.go", "c.go"}}, covered)
	if !slices.Equal(got, []string{"more"}) {
		t.Errorf("uncovered = %v", got)
	}
}

func TestReportSaysWhatToDo(t *testing.T) {
	var out bytes.Buffer
	report(&out, []finding{at("a.go", "x is unused", 7)}, []entry{{"b", "S1000", "m"}}, []entry{{"c", "S1000", "m"}})
	for _, want := range []string{"a.go:7:", "//lint:ignore", "make test-static-update", "may only remove"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("report does not say %q:\n%s", want, out.String())
		}
	}
}

func TestGrowthComparesWithTheBaseCommit(t *testing.T) {
	t.Chdir(t.TempDir())
	git := func(args ...string) {
		t.Helper()
		args = append([]string{"-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"}, args...)
		if _, err := output("git", args...); err != nil {
			t.Fatal(err)
		}
	}
	write := func(entries ...entry) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(baselinePath), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(baselinePath, formatBaseline(entries, nil), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	old, added := entry{"a.go", "U1000", "x is unused"}, entry{"a.go", "U1000", "y is unused"}

	git("init", "-q")
	git("commit", "-q", "--allow-empty", "-m", "before the gate")
	write(old)
	if got, err := growth(io.Discard, "HEAD", []entry{old}, nil, nil); err != nil || got != nil {
		t.Errorf("base without a baseline: got %v, %v", got, err)
	}
	git("add", ".")
	git("commit", "-q", "-m", "gate")
	got, err := growth(io.Discard, "HEAD", []entry{old, added}, nil, nil)
	if err != nil || !slices.Equal(got, []entry{added}) {
		t.Errorf("got %v, %v, want the added entry", got, err)
	}
	if _, err := growth(io.Discard, "0000000000000000000000000000000000000000", nil, nil, nil); err == nil {
		t.Error("an unknown base commit was accepted")
	}
}
