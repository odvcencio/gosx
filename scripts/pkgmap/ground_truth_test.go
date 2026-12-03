package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestConsumersDoNotLinkInternalUsePackages(t *testing.T) {
	rules, _, err := readRules("layers.txt")
	if err != nil {
		t.Fatal(err)
	}
	exceptions, err := os.ReadFile("internal_use_exceptions.txt")
	if err != nil {
		t.Fatal(err)
	}
	allowed := map[string]string{}
	for i, line := range strings.Split(string(exceptions), "\n") {
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, "\t")
		if len(fields) != 2 || strings.TrimSpace(fields[1]) == "" || allowed[fields[0]] != "" {
			t.Fatalf("internal_use_exceptions.txt:%d: expected unique package<TAB>reason", i+1)
		}
		allowed[fields[0]] = fields[1]
	}
	data, err := os.ReadFile(filepath.Join("..", "corpus", "consumed.tsv"))
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for i, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		if i == 0 {
			if line != "package\tconsumers\tgosx_commit" {
				t.Fatal("consumed.tsv must start with package, consumers, gosx_commit columns")
			}
			continue
		}
		fields := strings.Split(line, "\t")
		if len(fields) != 3 || fields[1] == "" || fields[2] == "" || seen[fields[0]] {
			t.Fatalf("consumed.tsv:%d: expected unique package, consumers and GoSX commit", i+1)
		}
		seen[fields[0]] = true
		if err := consumerTierError(rules, fields[0], allowed); err != nil {
			t.Errorf("%s (consumers: %s)", err, fields[1])
		}
	}
	for pkg := range allowed {
		if !seen[pkg] {
			t.Errorf("remove unused internal-use exception for %s", pkg)
		}
	}
}

func consumerTierError(rules []rule, pkg string, exceptions map[string]string) error {
	rel := strings.TrimPrefix(pkg, "m31labs.dev/gosx/")
	if pkg == "m31labs.dev/gosx" {
		rel = "."
	} else if rel == pkg {
		return fmt.Errorf("%s is not a GoSX package", pkg)
	}
	if skip(rel) {
		return nil
	}
	r, ok := match(rules, rel)
	if !ok {
		return fmt.Errorf("consumed package %s has no layer rule", pkg)
	}
	if r.tier == "internal-use" && strings.TrimSpace(exceptions[pkg]) == "" {
		return fmt.Errorf("consumer links internal-use package %s; expose its API in layers.txt or document an internal_use_exceptions.txt reason", pkg)
	}
	return nil
}

func TestConsumerTierGuard(t *testing.T) {
	rules := []rule{
		{prefix: "client", tree: true, tier: "internal-use"},
		{prefix: "client/browser", tier: "experimental"},
	}
	for _, tc := range []struct {
		name, pkg, reason string
		wantError         bool
	}{
		{"internal dependency", "client/vm", "", true},
		{"empty exception", "client/vm", " ", true},
		{"explained exception", "client/vm", "linked by generated islands", false},
		{"public browser API", "client/browser", "", false},
		{"unknown package", "unknown", "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pkg := "m31labs.dev/gosx/" + tc.pkg
			err := consumerTierError(rules, pkg, map[string]string{pkg: tc.reason})
			if (err != nil) != tc.wantError {
				t.Fatalf("consumerTierError = %v, want error %v", err, tc.wantError)
			}
		})
	}
}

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
