package ciscope

import (
	"errors"
	"go/constant"
	"go/token"
	"go/types"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func loadRelease(t *testing.T) gateWorkflow {
	t.Helper()
	var w gateWorkflow
	if err := yaml.Unmarshal([]byte(read(t, ".github/workflows/release-governed.yml")), &w); err != nil {
		t.Fatal(err)
	}
	return w
}

var needsValue = regexp.MustCompile(`needs\.([\w-]+)\.(result|outputs\.\w+)`)

// evalCondition decides a job condition made of needs values, cancelled(), &&,
// ||, ! and ==. In Go, such an expression is a constant.
func evalCondition(t *testing.T, condition string, values map[string]string) bool {
	t.Helper()
	expr := strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(condition), "${{"), "}}")
	expr = strings.ReplaceAll(strings.ReplaceAll(expr, "'", `"`), "cancelled()", values["cancelled"])
	expr = needsValue.ReplaceAllStringFunc(expr, func(name string) string {
		value, ok := values[name]
		if !ok {
			t.Fatalf("no value for %s", name)
		}
		return strconv.Quote(value)
	})
	got, err := types.Eval(token.NewFileSet(), nil, token.NoPos, strings.ReplaceAll(expr, "\n", " "))
	if err != nil {
		t.Fatalf("%s: %v", expr, err)
	}
	return constant.BoolVal(got.Value)
}

// publish runs only when every job it needs passed. A skip is fine for the two
// test jobs, on a commit that ci has tested.
func TestReleasePublishesOnlyTestedWork(t *testing.T) {
	publish := loadRelease(t).Jobs["publish"]
	var needs []string
	if err := publish.Needs.Decode(&needs); err != nil {
		t.Fatal(err)
	}
	tests := []string{"test-unit", "test-cli"}
	for _, want := range append([]string{"prepare", "validate", "vet", "build", "browser-runtime", "build-runtime-release"}, tests...) {
		if !slices.Contains(needs, want) {
			t.Errorf("publish must need %s", want)
		}
	}
	runs := func(tested string, results ...string) bool {
		values := map[string]string{"cancelled": "false", "needs.prepare.outputs.tested": tested}
		for _, need := range needs {
			values["needs."+need+".result"] = "success"
		}
		for i := 0; i < len(results); i += 2 {
			values[results[i]] = results[i+1]
		}
		return evalCondition(t, publish.If, values)
	}
	const unit, cli = "needs.test-unit.result", "needs.test-cli.result"
	for name, ok := range map[string]bool{
		"every job passed":                     runs("false"),
		"tests skipped on a tested commit":     runs("true", unit, "skipped", cli, "skipped"),
		"receipt checked on a tested commit":   runs("true", cli, "skipped"),
		"tests also ran on a commit ci tested": runs("true"),
	} {
		if !ok {
			t.Errorf("%s: publish does not run", name)
		}
	}
	if runs("false", "cancelled", "true") {
		t.Error("publish runs in a cancelled run")
	}
	for _, need := range needs {
		for _, result := range []string{"failure", "cancelled", "skipped"} {
			for _, tested := range []string{"", "false", "true"} {
				if result == "skipped" && tested == "true" && slices.Contains(tests, need) {
					continue
				}
				if runs(tested, "needs."+need+".result", result) {
					t.Errorf("publish runs with %s %s and tested=%q", need, result, tested)
				}
			}
		}
	}
}

// ciRuns reports whether a job of ci.yml runs this line on every push. A test in
// internal/citest checks that `make test-unit` runs there in every shard.
func ciRuns(ci gateWorkflow, line string) bool {
	for _, job := range ci.Jobs {
		if job.If != "" && job.If != "${{ github.event_name != 'pull_request' }}" {
			continue
		}
		for _, step := range job.Steps {
			if step.If == "" && slices.Contains(commands(step.Run), line) {
				return true
			}
		}
	}
	return false
}

// commands returns the lines of a script, without the shell options.
func commands(script string) []string {
	var lines []string
	for _, line := range strings.Split(script, "\n") {
		if line = strings.TrimSpace(line); line != "" && line != "set -euo pipefail" {
			lines = append(lines, line)
		}
	}
	return lines
}

// releaseSkips are the jobs that a release leaves out on a commit that ci has
// tested, and when.
var releaseSkips = map[string]string{
	"test-unit": "${{ needs.prepare.outputs.tested != 'true' || inputs.require_fresh_receipt }}",
	"test-cli":  "${{ needs.prepare.outputs.tested != 'true' }}",
}

// lostTests lists what nothing would run on a commit that ci has tested.
func lostTests(release, ci gateWorkflow) []string {
	var lost []string
	for name := range releaseSkips {
		for _, step := range release.Jobs[name].Steps {
			if strings.Contains(step.Run, "TINYGO_SHA256") {
				continue // installs TinyGo
			}
			for _, line := range commands(step.Run) {
				needed := []string{line}
				if shard, ok := strings.CutSuffix(line, "=${{ matrix.shard }}"); ok {
					needed = []string{shard + "=0", shard + "=1", shard + "=2"}
				}
				for _, line := range needed {
					// The release job build makes this program for every system.
					if line != "CGO_ENABLED=0 go build ./cmd/gosx" && !ciRuns(ci, line) {
						lost = append(lost, line)
					}
				}
			}
		}
	}
	return lost
}

func TestReleaseSkipsOnlyWhatCIRuns(t *testing.T) {
	release := loadRelease(t)
	for name, job := range release.Jobs {
		if name != "publish" && job.If != releaseSkips[name] {
			t.Errorf("release job %s has if %q, want %q", name, job.If, releaseSkips[name])
		}
	}
	// Signing must not start before the release source is validated.
	var needs []string
	build := release.Jobs["build"]
	if err := build.Needs.Decode(&needs); err != nil || !slices.Contains(needs, "validate") {
		t.Errorf("build needs %v (%v), want validate among them", needs, err)
	}
	files := map[string]string{"ci": read(t, ".github/workflows/ci.yml"), "release": read(t, ".github/workflows/release-governed.yml")}
	lost := func(files map[string]string) []string {
		var release, ci gateWorkflow
		if err := errors.Join(yaml.Unmarshal([]byte(files["release"]), &release), yaml.Unmarshal([]byte(files["ci"]), &ci)); err != nil {
			t.Fatal(err)
		}
		return lostTests(release, ci)
	}
	if got := lost(files); len(got) != 0 {
		t.Errorf("the release skips %q, which no ci job runs on every push", got)
	}
	const cli, unit = "        run: make test-cli CLI_SHARD=2\n", "          make test-unit\n"
	for name, seed := range map[string][3]string{
		"ci drops a CLI shard":          {"ci", cli, "        run: make test-cli CLI_SHARD=1\n"},
		"ci runs a shard conditionally": {"ci", cli, "        if: github.event_name == 'pull_request'\n" + cli},
		"ci lets a shard fail":          {"ci", cli, strings.TrimSuffix(cli, "\n") + " || true\n"},
		"a test only the release has":   {"release", unit, unit + "          go test ./only/in/the/release\n"},
	} {
		broken := maps.Clone(files)
		broken[seed[0]] = strings.Replace(files[seed[0]], seed[1], seed[2], 1)
		if broken[seed[0]] == files[seed[0]] || len(lost(broken)) == 0 {
			t.Errorf("%s: not reported", name)
		}
	}
}
