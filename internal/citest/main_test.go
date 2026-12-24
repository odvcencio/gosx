package main

import (
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestValidateCoverageAcceptsExactDisjointPartition(t *testing.T) {
	all := fakePackages("example/a", "example/b", "example/c")
	err := validateCoverage(all, map[string][]listedPackage{
		"unit": {all[0], all[2]},
		"cli":  {all[1]},
	})
	if err != nil {
		t.Fatalf("validateCoverage() error = %v", err)
	}
}

func TestValidateCoverageRejectsGap(t *testing.T) {
	all := fakePackages("example/a", "example/b")
	err := validateCoverage(all, map[string][]listedPackage{
		"unit": {all[0]},
	})
	if err == nil || !strings.Contains(err.Error(), "gaps") {
		t.Fatalf("validateCoverage() error = %v, want gap", err)
	}
}

func TestValidateCoverageRejectsOverlap(t *testing.T) {
	all := fakePackages("example/a", "example/b")
	err := validateCoverage(all, map[string][]listedPackage{
		"unit": {all[0], all[1]},
		"cli":  {all[1]},
	})
	if err == nil || !strings.Contains(err.Error(), "overlaps") {
		t.Fatalf("validateCoverage() error = %v, want overlap", err)
	}
}

func TestValidateCoverageRejectsUnknownPackage(t *testing.T) {
	all := fakePackages("example/a")
	unknown := listedPackage{ImportPath: "example/unknown"}
	err := validateCoverage(all, map[string][]listedPackage{
		"unit": {all[0], unknown},
	})
	if err == nil || !strings.Contains(err.Error(), "unknown") {
		t.Fatalf("validateCoverage() error = %v, want unknown package", err)
	}
}

func TestInspectConcurrencySourceFindsRaceEvidence(t *testing.T) {
	source := []byte(`package sample

import (
	"sync"
	"sync/atomic"
)

var mu sync.Mutex
var n atomic.Int64

func start() {
	go func() {
		n.Add(1)
	}()
}
`)
	goStatements, syncImports, err := inspectConcurrencySource("sample.go", source)
	if err != nil {
		t.Fatalf("inspectConcurrencySource() error = %v", err)
	}
	if goStatements != 1 || syncImports != 2 {
		t.Fatalf("inspectConcurrencySource() = (%d, %d), want (1, 2)", goStatements, syncImports)
	}
}

func TestInspectConcurrencySourceRejectsInvalidGo(t *testing.T) {
	_, _, err := inspectConcurrencySource("broken.go", []byte("package broken\nfunc"))
	if err == nil {
		t.Fatal("inspectConcurrencySource() accepted invalid Go")
	}
}

func TestResolveExhaustiveRacePackagesValidatesExactOuroborosSkips(t *testing.T) {
	ouroboros := writeOuroborosRaceFixture(t, len(ouroborosRaceSkips))
	all := []listedPackage{
		{ImportPath: "example.dev/gosx/action"},
		ouroboros,
		{ImportPath: "example.dev/gosx/server"},
	}
	fullRace, scoped, err := resolveExhaustiveRacePackages("example.dev/gosx", all)
	if err != nil {
		t.Fatalf("resolveExhaustiveRacePackages() error = %v", err)
	}
	if len(fullRace) != 2 || scoped.ImportPath != ouroboros.ImportPath {
		t.Fatalf("race split = full %#v scoped %#v", fullRace, scoped)
	}
	if scoped.testCount != len(ouroborosRaceSkips)+1 || len(scoped.skips) != len(ouroborosRaceSkips) {
		t.Fatalf("scoped test accounting = tests %d skips %d", scoped.testCount, len(scoped.skips))
	}
	pattern, err := regexp.Compile(raceSkipPattern(scoped.skips))
	if err != nil {
		t.Fatalf("race skip pattern does not compile: %v", err)
	}
	for _, skip := range ouroborosRaceSkips {
		if !pattern.MatchString(skip.testName) {
			t.Fatalf("race skip pattern does not match %s", skip.testName)
		}
		if pattern.MatchString(skip.testName + "Suffix") {
			t.Fatalf("race skip pattern is not exact for %s", skip.testName)
		}
	}
	if pattern.MatchString("TestRetainedRaceCoverage") {
		t.Fatal("race skip pattern matched the retained coverage test")
	}
}

func TestResolveExhaustiveRacePackagesRejectsStaleSkipName(t *testing.T) {
	ouroboros := writeOuroborosRaceFixture(t, len(ouroborosRaceSkips)-1)
	_, _, err := resolveExhaustiveRacePackages("example.dev/gosx", []listedPackage{ouroboros})
	if err == nil || !strings.Contains(err.Error(), "does not name a current test") {
		t.Fatalf("resolveExhaustiveRacePackages() error = %v, want stale skip", err)
	}
}

func writeOuroborosRaceFixture(t *testing.T, skipCount int) listedPackage {
	t.Helper()
	dir := t.TempDir()
	var source strings.Builder
	source.WriteString("package ouroboros\n\nimport \"testing\"\n\n")
	for _, skip := range ouroborosRaceSkips[:skipCount] {
		source.WriteString("func " + skip.testName + "(t *testing.T) {}\n")
	}
	source.WriteString("func TestRetainedRaceCoverage(t *testing.T) {}\n")
	name := "race_test.go"
	if err := os.WriteFile(filepath.Join(dir, name), []byte(source.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	return listedPackage{
		Dir:         dir,
		ImportPath:  "example.dev/gosx/" + ouroborosRaceRelativePath,
		TestGoFiles: []string{name},
	}
}

func fakePackages(importPaths ...string) []listedPackage {
	packages := make([]listedPackage, len(importPaths))
	for i, importPath := range importPaths {
		packages[i] = listedPackage{ImportPath: importPath}
	}
	return packages
}

// splitSyntheticCLITests splits made-up names with the CLI cutoffs but no pins,
// because pins name real tests that a synthetic list does not contain.
func splitSyntheticCLITests(output string) ([][]string, error) {
	return shardLayout{name: "CLI", cutoffs: cliLayout.cutoffs}.split(discoveredTests(output))
}

func TestCLIShardsAreCompleteDisjointAndStable(t *testing.T) {
	var output strings.Builder
	for i := 0; i < 100; i++ {
		fmt.Fprintf(&output, "TestCase%d\n", i)
	}
	output.WriteString("ExampleCLI\nFuzzCLI\nok example.test/cli 0.01s\n")
	shards, err := splitSyntheticCLITests(output.String())
	if err != nil {
		t.Fatal(err)
	}
	seen := make(map[string]int)
	for index, names := range shards {
		for _, name := range names {
			if _, exists := seen[name]; exists {
				t.Fatalf("overlapping test %s", name)
			}
			seen[name] = index
		}
	}
	if len(seen) != 102 {
		t.Fatalf("covered %d names, want 102", len(seen))
	}
	if len(shards) != 3 {
		t.Fatalf("got %d CLI shards, want 3", len(shards))
	}
	extended, err := splitSyntheticCLITests(output.String() + "TestAnotherCase\n")
	if err != nil {
		t.Fatal(err)
	}
	for index, names := range extended {
		for _, name := range names {
			if prior, exists := seen[name]; exists && prior != index {
				t.Fatalf("%s moved shards", name)
			}
		}
	}
	for _, output := range []string{"", "TestCase\nTestCase\n", "Test Bad\n"} {
		if _, err := splitSyntheticCLITests(output); err == nil {
			t.Fatalf("accepted invalid discovery %q", output)
		}
	}
}

func TestShardLayoutSplitIsCompleteDisjointAndStable(t *testing.T) {
	layout := shardLayout{name: "sample", cutoffs: []int{20, 60}}
	var names []string
	for i := 0; i < 300; i++ {
		names = append(names, fmt.Sprintf("TestSample%d", i))
	}
	shards, err := layout.split(names)
	if err != nil {
		t.Fatal(err)
	}
	if len(shards) != 3 {
		t.Fatalf("got %d shards, want 3", len(shards))
	}
	owner := make(map[string]int)
	for index, shard := range shards {
		for _, name := range shard {
			if prior, dup := owner[name]; dup {
				t.Fatalf("%s is in shards %d and %d", name, prior, index)
			}
			owner[name] = index
		}
	}
	if len(owner) != len(names) {
		t.Fatalf("covered %d of %d tests", len(owner), len(names))
	}
	// The cutoffs set the share: 20/40/40 of 300 within a loose tolerance.
	for index, want := range []int{60, 120, 120} {
		if got := len(shards[index]); got < want*7/10 || got > want*13/10 {
			t.Errorf("shard %d has %d tests, want about %d", index, got, want)
		}
	}
	grown, err := layout.split(append(append([]string{}, names...), "TestSampleNew"))
	if err != nil {
		t.Fatal(err)
	}
	for index, shard := range grown {
		for _, name := range shard {
			if prior, ok := owner[name]; ok && prior != index {
				t.Fatalf("%s moved from shard %d to %d after a test was added", name, prior, index)
			}
		}
	}
}

func TestShardLayoutPinsOverrideHash(t *testing.T) {
	layout := shardLayout{name: "sample", cutoffs: []int{50}}
	names := []string{"TestA", "TestB", "TestC", "TestD", "TestE", "TestF"}
	for _, target := range []int{0, 1} {
		layout.pins = map[string]int{"TestA": target}
		shards, err := layout.split(names)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, name := range shards[target] {
			found = found || name == "TestA"
		}
		if !found {
			t.Fatalf("TestA pinned to shard %d is not there: %v", target, shards)
		}
	}
}

func TestShardLayoutRejectsDrift(t *testing.T) {
	names := []string{"TestA", "TestB", "TestC", "TestD", "TestE", "TestF", "TestG", "TestH"}
	tests := []struct {
		name   string
		layout shardLayout
		names  []string
		want   string
	}{
		{"duplicate name", shardLayout{name: "sample", cutoffs: []int{50}}, append(append([]string{}, names...), "TestA"), "duplicate"},
		{"subtest name", shardLayout{name: "sample", cutoffs: []int{50}}, []string{"TestA/sub"}, "invalid"},
		{"stale pin", shardLayout{name: "sample", cutoffs: []int{50}, pins: map[string]int{"TestGone": 0}}, names, "names no current test"},
		{"pin out of range", shardLayout{name: "sample", cutoffs: []int{50}, pins: map[string]int{"TestA": 2}}, names, "targets shard 2"},
		{"unordered cutoffs", shardLayout{name: "sample", cutoffs: []int{60, 20}}, names, "must ascend"},
		{"empty shard", shardLayout{name: "sample", cutoffs: []int{50}, pins: map[string]int{"TestA": 1}}, []string{"TestA"}, "contains no tests"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := test.layout.split(test.names)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("split() error = %v, want %q", err, test.want)
			}
		})
	}
}

func TestBrowserShardsCoverRepositoryE2ETests(t *testing.T) {
	names, err := browserTestNames(filepath.Join("..", "..", browserRelativePath))
	if err != nil {
		t.Fatal(err)
	}
	if len(names) < 20 {
		t.Fatalf("found only %d e2e tests; discovery is broken", len(names))
	}
	shards, night, err := e2eSuite.split(names)
	if err != nil {
		t.Fatal(err)
	}
	if len(shards) != 10 || len(night) != 2 {
		t.Fatalf("got %d pull request and %d nightly browser shards, want 10 and 2", len(shards), len(night))
	}
	seen := make(map[string]int)
	for _, shard := range append(shards, night...) {
		for _, name := range shard {
			seen[name]++
		}
	}
	for _, name := range names {
		if seen[name] != 1 {
			t.Fatalf("%s runs in %d browser shards, want 1", name, seen[name])
		}
	}
}

func TestCLIShardsCoverCurrentTests(t *testing.T) {
	names, err := testNamesInDir(filepath.Join("..", "..", cliRelativePath))
	if err != nil {
		t.Fatal(err)
	}
	current := make(map[string]bool, len(names))
	for _, name := range names {
		current[name] = true
	}
	for _, layout := range []shardLayout{cliLayout, raceCLILayout} {
		shards, err := layout.split(names)
		if err != nil {
			t.Fatal(err)
		}
		runs := make(map[string]int)
		for _, name := range slices.Concat(shards...) {
			runs[name]++
		}
		for _, name := range names {
			if runs[name] != 1 {
				t.Errorf("%s: %s runs in %d shards, want 1", layout.name, name, runs[name])
			}
		}
		without := maps.Clone(current)
		for pinned := range layout.pins {
			delete(without, pinned)
			break
		}
		if err := layout.validatePins(without); err == nil || !strings.Contains(err.Error(), "names no current test") {
			t.Fatalf("%s: validatePins() accepted a deleted pinned test: %v", layout.name, err)
		}
	}
}

func TestPinnedShardsSpreadHeavyTests(t *testing.T) {
	for _, layout := range []shardLayout{unitLayout, raceLayout, cliLayout, raceCLILayout, browserLayout, browserNightlyLayout} {
		used := make(map[int]int)
		for _, shard := range layout.pins {
			used[shard]++
		}
		if len(used) != layout.count() {
			t.Errorf("%s pins use %d of %d shards: %v", layout.name, len(used), layout.count(), used)
		}
	}
}

// The first production build of a process compiles the TinyGo runtime, which takes
// more than a minute in CI, and a browser test builds the production docs. The
// other tests reuse both, but only in the same shard.
func TestProductionBuildTestsShareAShard(t *testing.T) {
	function := regexp.MustCompile(`(?ms)^func (Test\w+)\(.*?^}`)
	for _, suite := range []struct {
		layout shardLayout
		dir    string
		build  *regexp.Regexp
	}{
		{browserLayout, browserRelativePath, regexp.MustCompile(`\b(startProductionDocsApp|productionBuild)\(t\b`)},
		{cliLayout, cliRelativePath, regexp.MustCompile(`\breuseCompiledRuntime\(t\)`)},
	} {
		files, err := filepath.Glob(filepath.Join("..", "..", suite.dir, "*_test.go"))
		if err != nil {
			t.Fatal(err)
		}
		shards := map[int][]string{}
		for _, file := range files {
			source, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			for _, match := range function.FindAllSubmatch(source, -1) {
				if suite.build.Match(match[0]) {
					shard := suite.layout.shardOf(string(match[1]))
					shards[shard] = append(shards[shard], string(match[1]))
				}
			}
		}
		if len(shards) != 1 {
			t.Errorf("%s tests with a production build are in %d shards, want 1 (pin them): %v", suite.layout.name, len(shards), shards)
		}
	}
}

func TestUnitShardsCoverRepositoryUnitPackages(t *testing.T) {
	t.Chdir(filepath.Join("..", ".."))
	plan, err := buildTestPlan("go")
	if err != nil {
		t.Fatal(err)
	}
	shards, err := splitUnitPackages(plan)
	if err != nil {
		t.Fatal(err)
	}
	if len(shards) != 3 {
		t.Fatalf("got %d unit shards, want 3", len(shards))
	}
	seen := make(map[string]int, len(plan.unit))
	for index, shard := range shards {
		if len(shard) == 0 {
			t.Fatalf("unit shard %d is empty", index)
		}
		for _, pkg := range shard {
			if prev, dup := seen[pkg]; dup {
				t.Fatalf("%s appears in unit shards %d and %d", pkg, prev, index)
			}
			seen[pkg] = index
		}
	}
	if len(seen) != len(plan.unit) {
		t.Fatalf("covered %d of %d unit packages", len(seen), len(plan.unit))
	}
	pkgmap := plan.modulePath + "/scripts/pkgmap"
	if got := seen[pkgmap]; got != 0 {
		t.Fatalf("scripts/pkgmap is in shard %d, want 0", got)
	}
	ouroboros := plan.modulePath + "/perf/ouroboros"
	budget := plan.modulePath + "/perf/budget"
	if seen[ouroboros] == seen[budget] {
		t.Fatalf("perf/ouroboros and perf/budget share unit shard %d", seen[ouroboros])
	}
}

func TestRaceShardsCoverFullRaceSuite(t *testing.T) {
	t.Chdir(filepath.Join("..", ".."))
	plan, err := buildTestPlan("go")
	if err != nil {
		t.Fatal(err)
	}
	shards, err := splitRacePackages(plan)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, shard := range shards {
		got = append(got, shard...)
	}
	for i, heavy := range raceHeavy {
		for at, name := range heavy {
			if shards[i][at] != plan.importPath(name) {
				t.Errorf("race shard %d starts %s as package %d, want %s", i, shards[i][at], at, name)
			}
		}
	}
	slices.Sort(got)
	// The shards together run what `test full-race` and `test ouroboros-race`
	// run, each package once. Only cmd/gosx has its own lanes.
	want := []string{plan.ouroborosRace.ImportPath}
	for _, pkg := range plan.all {
		if pkg.ImportPath != plan.cli[0].ImportPath && pkg.ImportPath != plan.ouroborosRace.ImportPath {
			want = append(want, pkg.ImportPath)
		}
	}
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("race shards run %d packages, want %d, each once", len(got), len(want))
	}
	scoped, alone := 0, 0
	for index, shard := range shards {
		runs, err := raceShardArgs(plan, index)
		if err != nil {
			t.Fatal(err)
		}
		var ran []string
		for _, args := range runs {
			if args[0] != "-race" {
				t.Errorf("race shard %d runs without the race detector: %v", index, args)
			}
			if slices.Contains(args, plan.ouroborosRace.ImportPath) {
				scoped++
				if !slices.Equal(args, ouroborosRaceArgs(plan)) {
					t.Errorf("race shard %d runs %s as %v", index, ouroborosRaceRelativePath, args)
				}
			} else if slices.Contains(args, "-skip") || slices.Contains(args, "-run") {
				t.Errorf("race shard %d leaves tests out: %v", index, args)
			}
			var packages []string
			for _, arg := range args {
				if strings.HasPrefix(arg, plan.modulePath) {
					packages = append(packages, arg)
				}
			}
			for _, name := range raceAlone {
				if slices.Equal(packages, []string{plan.importPath(name)}) {
					alone++
				}
			}
			ran = append(ran, packages...)
		}
		slices.Sort(ran)
		if sorted := slices.Sorted(slices.Values(shard)); !slices.Equal(ran, sorted) {
			t.Errorf("race shard %d runs %d packages, want %d", index, len(ran), len(sorted))
		}
	}
	if alone != len(raceAlone) {
		t.Errorf("%d packages run by themselves, want %v", alone, raceAlone)
	}
	if scoped != 1 {
		t.Errorf("%d race shards run %s, want 1", scoped, ouroborosRaceRelativePath)
	}
}

// matrixProblem says how a CI job fails to run every shard of a layout from
// first on, once each.
func matrixProblem(workflow []byte, job string, layout shardLayout, first int, run string) string {
	var w struct {
		Jobs map[string]struct {
			Strategy struct {
				Matrix struct {
					Shard   []int
					Include yaml.Node
					Exclude yaml.Node
				}
			}
			Steps []struct{ If, Run string }
		}
	}
	if err := yaml.Unmarshal(workflow, &w); err != nil {
		return err.Error()
	}
	matrix := w.Jobs[job].Strategy.Matrix
	var want []int
	for i := first; i < layout.count(); i++ {
		want = append(want, i)
	}
	if !slices.Equal(matrix.Shard, want) || !matrix.Include.IsZero() || !matrix.Exclude.IsZero() {
		return fmt.Sprintf("%s runs shards %v, want %v without include or exclude", job, matrix.Shard, want)
	}
	for _, step := range w.Jobs[job].Steps {
		if strings.TrimSpace(step.Run) == run && step.If == "" {
			return ""
		}
	}
	return fmt.Sprintf("%s must run exactly %q, without a condition", job, run)
}

func TestCIMatricesRunEveryShard(t *testing.T) {
	workflow, err := os.ReadFile(filepath.Join("..", "..", ".github", "workflows", "ci.yml"))
	if err != nil {
		t.Fatal(err)
	}
	const run = "make test-race RACE_SHARD=${{ matrix.shard }}"
	if problem := matrixProblem(workflow, "go-race-tests", raceLayout, 0, run); problem != "" {
		t.Error(problem)
	}
	if problem := matrixProblem(workflow, "go-race-cli", raceCLILayout, 0, "make test-race-cli CLI_SHARD=${{ matrix.shard }}"); problem != "" {
		t.Error(problem)
	}
	// browser-tests runs shard 0; internal/perfbrowserpin holds it to that.
	if problem := matrixProblem(workflow, "browser-tests-b", browserLayout, 1, "make test-e2e E2E_SHARD=${{ matrix.shard }}"); problem != "" {
		t.Error(problem)
	}
	for name, broken := range map[string]string{
		"a shard is missing":  "strategy: {matrix: {shard: [0, 1, 2]}}\n    steps: [{run: '" + run + "'}]",
		"a shard is left out": "strategy: {matrix: {shard: [0, 1, 2, 3], exclude: [{shard: 3}]}}\n    steps: [{run: '" + run + "'}]",
		"a shard skips":       "strategy: {matrix: {shard: [0, 1, 2, 3]}}\n    steps: [{if: matrix.shard != 3, run: '" + run + "'}]",
		"one shard only":      "strategy: {matrix: {shard: [0, 1, 2, 3]}}\n    steps: [{run: make test-race RACE_SHARD=0}]",
		"no matrix":           "steps: [{run: make test-race}]",
	} {
		if matrixProblem([]byte("jobs:\n  go-race-tests:\n    "+broken+"\n"), "go-race-tests", raceLayout, 0, run) == "" {
			t.Errorf("%s: not reported", name)
		}
	}
}

func TestUnitShardsRejectInvalidPin(t *testing.T) {
	layout := shardLayout{name: "unit", cutoffs: []int{24, 62}, pins: map[string]int{"nonexistent/pkg": 0}}
	names := []string{".", "a/b", "c/d", "e/f", "g/h", "i/j", "k/l", "m/n"}
	_, err := layout.splitPackages(names)
	if err == nil || !strings.Contains(err.Error(), "names no current test") {
		t.Fatalf("splitPackages() error = %v, want stale pin error", err)
	}
	// Duplicate and whitespace package names are also rejected.
	clean := shardLayout{name: "unit", cutoffs: []int{50}}
	for _, bad := range [][]string{
		{"a/b", "a/b"},
		{"a b", "c/d"},
		{"", "c/d"},
	} {
		if _, err := clean.splitPackages(bad); err == nil {
			t.Fatalf("splitPackages(%v) accepted invalid package list", bad)
		}
	}
}
