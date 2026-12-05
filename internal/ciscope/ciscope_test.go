package ciscope

import (
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

const root = "../.."

func read(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(root, rel))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// recipe returns the text of a Makefile target: its lines up to the next blank
// line that is followed by a non-tab line.
func recipe(t *testing.T, target string) string {
	t.Helper()
	lines := strings.Split(read(t, "Makefile"), "\n")
	for i, l := range lines {
		if !strings.HasPrefix(l, target+":") {
			continue
		}
		var out []string
		for _, r := range lines[i+1:] {
			if !strings.HasPrefix(r, "\t") {
				break
			}
			out = append(out, r)
		}
		return strings.Join(out, "\n")
	}
	t.Fatalf("Makefile has no %s target", target)
	return ""
}

type workflow struct {
	On   map[string]yaml.Node `yaml:"on"`
	Jobs map[string]struct {
		Steps []struct {
			Name string `yaml:"name"`
			Run  string `yaml:"run"`
		} `yaml:"steps"`
	} `yaml:"jobs"`
}

func loadWorkflow(t *testing.T, name string) workflow {
	t.Helper()
	var w workflow
	if err := yaml.Unmarshal([]byte(read(t, ".github/workflows/"+name)), &w); err != nil {
		t.Fatal(err)
	}
	return w
}

func (w workflow) runs(job string) []string {
	var out []string
	for _, s := range w.Jobs[job].Steps {
		out = append(out, s.Run)
	}
	return out
}

func anyContains(runs []string, sub string) bool {
	return slices.ContainsFunc(runs, func(r string) bool { return strings.Contains(r, sub) })
}

func TestMarkedPackagesDerivation(t *testing.T) {
	got, err := MarkedPackages(root)
	if err != nil {
		t.Fatal(err)
	}
	// Spot checks: packages the old hand list in the Makefile missed, and the
	// analyzer's own fixtures, which must stay out.
	for _, want := range []string{"./rng", "./render/lit2d", "./game/feel", "./game/navmesh", "./det", "./scene/geom"} {
		if !slices.Contains(got, want) {
			t.Errorf("MarkedPackages missing %s; got %v", want, got)
		}
	}
	for _, p := range got {
		if strings.Contains(p, "testdata") {
			t.Errorf("MarkedPackages returned fixture %s", p)
		}
	}
}

func TestNestedModulesDerivation(t *testing.T) {
	got, err := NestedModules(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"./editor", "./hub/webtransport", "./netplay/webrtc", "./game/teamai/arbiterrules"} {
		if !slices.Contains(got, want) {
			t.Errorf("NestedModules missing %s; got %v", want, got)
		}
	}
}

// The lint target must take its list from the source tree. A hand-kept list
// let seven marked packages go unlinted.
func TestLintTargetUsesDerivedList(t *testing.T) {
	mk := read(t, "Makefile")
	var def string
	for _, l := range strings.Split(mk, "\n") {
		if strings.HasPrefix(l, "DET_LINT_PKGS") {
			def = l
		}
	}
	if !strings.Contains(def, "scripts/ciscope det-packages") {
		t.Errorf("DET_LINT_PKGS must come from `scripts/ciscope det-packages`; got %q", def)
	}
	if r := recipe(t, "lint-deterministic"); !strings.Contains(r, "gosx-detlint $(DET_LINT_PKGS)") {
		t.Errorf("lint-deterministic must lint $(DET_LINT_PKGS); recipe:\n%s", r)
	}
	ci := loadWorkflow(t, "ci.yml")
	if !anyContains(ci.runs("go-tests"), "make lint-deterministic") {
		t.Error("ci.yml go-tests must run `make lint-deterministic`")
	}
	if !ciIncludes(mk, "lint-deterministic") {
		t.Error("the Makefile ci target must include lint-deterministic")
	}
	if !ciIncludes(mk, "test-nested-modules") {
		t.Error("the Makefile ci target must include test-nested-modules")
	}
	arm := loadWorkflow(t, "determinism-arm64.yml")
	runs := arm.runs("arm64-goldens")
	if !anyContains(runs, "make lint-deterministic") {
		t.Error("determinism-arm64.yml must run `make lint-deterministic`")
	}
	if !anyContains(runs, "go test") || !anyContains(runs, "scripts/ciscope det-packages") {
		t.Error("determinism-arm64.yml must run go test over `scripts/ciscope det-packages`")
	}
}

// ciIncludes reports whether the Makefile's ci target lists target.
func ciIncludes(mk, target string) bool {
	_, rest, _ := strings.Cut(mk, "\nci:")
	line, _, _ := strings.Cut(rest, "\n")
	return slices.Contains(strings.Fields(line), target)
}

// The arm64 workflow reads its paths filter before any step runs, so it cannot
// be derived. Every marked package must fall under a listed path.
func TestArm64PathsCoverMarkedPackages(t *testing.T) {
	marked, err := MarkedPackages(root)
	if err != nil {
		t.Fatal(err)
	}
	arm := loadWorkflow(t, "determinism-arm64.yml")
	for _, event := range []string{"pull_request", "push"} {
		node, ok := arm.On[event]
		if !ok {
			t.Fatalf("determinism-arm64.yml has no %s trigger", event)
		}
		var trigger struct {
			Paths []string `yaml:"paths"`
		}
		if err := node.Decode(&trigger); err != nil {
			t.Fatal(err)
		}
		for _, pkg := range marked {
			dir := strings.TrimPrefix(pkg, "./")
			if !pathsCover(trigger.Paths, dir+"/x.go") {
				t.Errorf("determinism-arm64.yml %s paths do not cover marked package %s; add '%s/**'", event, pkg, dir)
			}
		}
	}
}

// pathsCover reports whether a GitHub paths filter matches file. It handles the
// `dir/**` form this workflow uses, which matches anything below dir.
func pathsCover(patterns []string, file string) bool {
	for _, p := range patterns {
		if base, ok := strings.CutSuffix(p, "/**"); ok {
			if file == base || strings.HasPrefix(file, base+"/") {
				return true
			}
			continue
		}
		if ok, _ := path.Match(p, file); ok {
			return true
		}
	}
	return false
}

// Every nested module is tested by one CI job that discovers the modules
// itself. This fails if that job, its step or the discovery goes away.
func TestNestedModulesTestedInCI(t *testing.T) {
	mods, err := NestedModules(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(mods) == 0 {
		t.Fatal("no nested modules found; discovery is broken")
	}
	ci := loadWorkflow(t, "ci.yml")
	if !anyContains(ci.runs("go-nested-modules"), "make test-nested-modules") {
		t.Errorf("ci.yml job go-nested-modules must run `make test-nested-modules`; modules to cover: %v", mods)
	}
	r := recipe(t, "test-nested-modules")
	if !strings.Contains(r, "scripts/ciscope modules") || !strings.Contains(r, "test -count") {
		t.Errorf("test-nested-modules must loop over `scripts/ciscope modules` and run the module's tests; recipe:\n%s", r)
	}
	// A hand-kept module path in the recipe or the job would bypass discovery.
	for _, m := range mods {
		if strings.Contains(r, strings.TrimPrefix(m, "./")) {
			t.Errorf("test-nested-modules names %s; it must discover modules instead", m)
		}
	}
}
