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
	if raceEnabled {
		t.Skip("compares two versions of a file, which the plain test run does; race jobs check out without history")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git unavailable; cannot compare layer exceptions with the version before this change")
	}
	root := filepath.Join("..", "..")
	base, err := changeBase(root, os.Getenv("BASE_SHA"))
	if err != nil {
		t.Fatal(err)
	}
	before, err := gitOutput(root, "show", base+":scripts/pkgmap/layer_exceptions.txt")
	if err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile("layer_exceptions.txt")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range unexplainedExceptions(before, string(after)) {
		t.Errorf("new layer exception %q needs a non-empty # reason: comment on the line above", entry)
	}
}

// changeBase returns the commit a change started from. CI names it in BASE_SHA:
// the pull request's base, or the branch head before a push. Without one, or
// when a force push removed it, it is the merge base with origin/main. A push to
// main has already moved origin/main to HEAD, so that case takes HEAD's parent:
// HEAD itself would compare the file with itself and accept anything.
func changeBase(root, named string) (string, error) {
	head, err := gitOutput(root, "rev-parse", "HEAD")
	if err != nil {
		return "", err
	}
	if strings.Trim(named, "0") != "" { // a new branch has no previous head: all zeros
		if base, err := gitOutput(root, "merge-base", "HEAD", named); err == nil && base != head {
			return base, nil
		}
	}
	base, err := gitOutput(root, "merge-base", "HEAD", "origin/main")
	if err != nil {
		return "", err
	}
	if base == head {
		return gitOutput(root, "rev-parse", "HEAD^")
	}
	return base, nil
}

func gitOutput(root string, args ...string) (string, error) {
	out, err := exec.Command("git", append([]string{"-C", root}, args...)...).CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("git %s: %v: %s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out)), nil
}

func TestChangeBase(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git unavailable")
	}
	root := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		out, err := gitOutput(root, append([]string{"-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"}, args...)...)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	commit := func(message string) string {
		git("commit", "--quiet", "--allow-empty", "-m", message)
		return git("rev-parse", "HEAD")
	}
	git("init", "--quiet", "--initial-branch=main")
	first, second, third := commit("first"), commit("second"), commit("third")
	git("update-ref", "refs/remotes/origin/main", third)

	check := func(name, named, want string) {
		t.Helper()
		if got, err := changeBase(root, named); err != nil || got != want {
			t.Errorf("%s: changeBase = %q, %v; want %q", name, got, err, want)
		}
	}
	zeros := strings.Repeat("0", 40)
	check("push of two commits to main", first, first)
	check("main without a named base", "", second)
	check("base removed by a force push", strings.Repeat("a", 40), second)
	git("switch", "--quiet", "--create", "topic")
	commit("fourth")
	check("new branch", zeros, third)
	check("pull request", second, second)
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
