package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Existing exceptions can be removed freely. New edges need a reason immediately
// above the entry so a relaxed boundary has an explanation in the reviewed diff.
func TestLayerExceptionsOnlyShrinkWithoutReason(t *testing.T) {
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git unavailable; cannot compare layer exceptions with origin/main's merge base")
	}
	root := filepath.Join("..", "..")
	base, err := exec.Command(git, "-C", root, "merge-base", "HEAD", "origin/main").CombinedOutput()
	if err != nil {
		t.Fatalf("git merge-base HEAD origin/main: %v: %s", err, base)
	}
	before, err := exec.Command(git, "-C", root, "show", strings.TrimSpace(string(base))+":scripts/pkgmap/layer_exceptions.txt").CombinedOutput()
	if err != nil {
		t.Fatalf("git show merge-base layer exceptions: %v: %s", err, before)
	}
	after, err := os.ReadFile("layer_exceptions.txt")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range unexplainedExceptions(string(before), string(after)) {
		t.Errorf("new layer exception %q needs a non-empty # reason: comment on the line above", entry)
	}
}

func unexplainedExceptions(before, after string) []string {
	old := map[string]bool{}
	for _, line := range strings.Split(before, "\n") {
		old[strings.TrimSpace(line)] = true
	}
	var missing []string
	previous := ""
	for _, line := range strings.Split(after, "\n") {
		line = strings.TrimSpace(line)
		if line != "" && !strings.HasPrefix(line, "#") && !old[line] {
			if !strings.HasPrefix(previous, "# reason:") || strings.TrimSpace(strings.TrimPrefix(previous, "# reason:")) == "" {
				missing = append(missing, line)
			}
		}
		previous = line
	}
	return missing
}

func TestUnexplainedExceptions(t *testing.T) {
	for _, tc := range []struct {
		name, after string
		want        int
	}{
		{"unchanged", "a -> b\n", 0},
		{"removed", "", 0},
		{"added", "a -> b\nc -> d\n", 1},
		{"explained", "# reason: temporary adapter boundary\nc -> d\n", 0},
		{"empty reason", "# reason: \nc -> d\n", 1},
		{"separated reason", "# reason: adapter\n\nc -> d\n", 1},
		{"reason applies once", "# reason: adapter\nc -> d\ne -> f\n", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := unexplainedExceptions("a -> b\n", tc.after); len(got) != tc.want {
				t.Fatalf("unexplained = %v, want %d entries", got, tc.want)
			}
		})
	}
}
