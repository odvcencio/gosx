package ciscope

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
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
			If   string `yaml:"if"`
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

// runsExactly reports whether a step of job runs this command and nothing else,
// under no condition that could skip it.
func (w workflow) runsExactly(job, command string) bool {
	for _, s := range w.Jobs[job].Steps {
		if strings.TrimSpace(s.Run) == command && (s.If == "" || s.If == "${{ !cancelled() }}") {
			return true
		}
	}
	return false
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

func TestNestedModulesDistinguishesOutputFromSource(t *testing.T) {
	root := t.TempDir()
	for dir, contents := range map[string]string{
		"demo/dist":        "// Generated output boundary; this is not an application module.\nmodule gosx.invalid/build-output\n\ngo 1.26\n",
		"demo/dist/copied": "module example.com/copied\n",
		"source/dist":      "module example.com/dist\n",
		"broken":           "malformed module must still reach go list\n",
	} {
		path := filepath.Join(root, dir)
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(path, "go.mod"), []byte(contents), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := NestedModules(root)
	if err != nil || !slices.Equal(got, []string{"./broken", "./source/dist"}) {
		t.Fatalf("nested source modules = %v, err = %v", got, err)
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

// jobBlock returns the raw YAML block for a top-level job (two-space indent).
func jobBlock(t *testing.T, raw, job string) string {
	t.Helper()
	lines := strings.Split(raw, "\n")
	start := -1
	for i, l := range lines {
		if l == "  "+job+":" {
			start = i
			break
		}
	}
	if start < 0 {
		t.Fatalf("job %s not found", job)
	}
	end := len(lines)
	for i := start + 1; i < len(lines); i++ {
		l := lines[i]
		if len(l) > 2 && l[:2] == "  " && l[2] != ' ' && strings.HasSuffix(l, ":") {
			end = i
			break
		}
	}
	return strings.Join(lines[start:end], "\n")
}

func stepRun(t *testing.T, w workflow, job, name string) string {
	t.Helper()
	for _, s := range w.Jobs[job].Steps {
		if s.Name == name {
			return s.Run
		}
	}
	t.Fatalf("job %s has no step %q", job, name)
	return ""
}

// F1: the self-hosted GPU job must not run PR code; only trusted branches.
func TestWaterWebGPUCertificationTrustedRefsOnly(t *testing.T) {
	block := jobBlock(t, read(t, ".github/workflows/ci.yml"), "water-webgpu-certification")
	if strings.Contains(block, "pull_request") {
		t.Errorf("water-webgpu-certification must not be eligible on pull_request events:\n%s", block)
	}
	for _, want := range []string{"refs/heads/main", "refs/heads/master", "vars.WATER_WEBGPU_RUNNER"} {
		if !strings.Contains(block, want) {
			t.Errorf("water-webgpu-certification if must contain %q:\n%s", want, block)
		}
	}
}

// F6: hardware water certification must fail, not skip, without Chrome.
func TestWaterWebGPUCertificationRequiresChrome(t *testing.T) {
	block := jobBlock(t, read(t, ".github/workflows/ci.yml"), "water-webgpu-certification")
	if !strings.Contains(block, `GOSX_REQUIRE_CHROME: "1"`) {
		t.Errorf("water-webgpu-certification must set GOSX_REQUIRE_CHROME=1:\n%s", block)
	}
}

// F8: the required aggregate must observe the hardware certification.
func TestAggregateRequiresWaterCertification(t *testing.T) {
	block := jobBlock(t, read(t, ".github/workflows/ci.yml"), "test")
	if !strings.Contains(block, "- water-webgpu-certification") {
		t.Errorf("test aggregate needs must include water-webgpu-certification:\n%s", block)
	}
	for _, want := range []string{"WATER_WEBGPU_CERTIFICATION_RESULT", "water-webgpu-certification"} {
		if !strings.Contains(block, want) {
			t.Errorf("test aggregate must check %q:\n%s", want, block)
		}
	}
	// A skip is allowed only when the runner is disabled or the event/ref
	// is ineligible for the trusted-only job.
	if !strings.Contains(block, "WATER_WEBGPU_RUNNER_ENABLED") {
		t.Errorf("test aggregate must gate the certification skip on the runner being enabled:\n%s", block)
	}
}

// emitFlagTokens returns the path tokens of one emit_flag invocation in the
// changed-domains step.
func emitFlagTokens(t *testing.T, script, domain string) []string {
	t.Helper()
	joined := strings.ReplaceAll(script, "\\\n", " ")
	marker := "emit_flag " + domain + " "
	i := strings.Index(joined, marker)
	if i < 0 {
		t.Fatalf("changed-domains step has no emit_flag %s", domain)
	}
	rest := joined[i+len(marker):]
	if j := strings.Index(rest, "emit_flag "); j >= 0 {
		rest = rest[:j]
	}
	var out []string
	for _, tok := range strings.Fields(rest) {
		out = append(out, strings.Trim(tok, "'\""))
	}
	return out
}

func domainCovers(tokens []string, file string) bool {
	for _, tok := range tokens {
		if pat, ok := strings.CutPrefix(tok, ":(glob)"); ok {
			if ok, _ := path.Match(pat, file); ok {
				return true
			}
			if base, ok := strings.CutPrefix(pat, "**/"); ok {
				if ok, _ := path.Match(base, file); ok {
					return true
				}
			}
			continue
		}
		if strings.HasSuffix(tok, "/") && strings.HasPrefix(file, tok) {
			return true
		}
		if file == tok {
			return true
		}
	}
	return false
}

// F3: each changed-domain flag must cover the inputs of the jobs it gates.
func TestChangedDomainFlagsCoverOwningJobs(t *testing.T) {
	ci := loadWorkflow(t, "ci.yml")
	script := stepRun(t, ci, "changes", "Detect changed domains")
	cases := []struct {
		file, domain string
	}{
		{"hub/webtransport/transport_test.go", "nested_mods"},
		{"client/js/scene3d-readiness.test.ts", "scene3d"},
		{"dev/studio_ui/bridge.mts", "scene3d"},
		{"client/runtime/scene3d/foliage-wgpu.mts", "scene3d"},
		{"render/bundle/lit.wgsl", "scene3d"},
		{"internal/runtimebundle/wgsl_naga_cert_test.go", "scene3d"},
		{"client/runtime/host/events.ts", "js_client"},
		{"dev/a.test.mts", "js_client"},
		{"cmd/gosx/edge_worker.ts", "js_client"},
		{"scripts/provefix/prove.go", "pr_gates"},
		{"scripts/prtext/main.go", "pr_gates"},
		{"scripts/check-commits-build.sh", "pr_gates"},
		{"scripts/check-commits-build-test.sh", "pr_gates"},
		{".github/scripts/helper.sh", "pr_gates"},
	}
	mods, err := NestedModules(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range mods {
		cases = append(cases, struct{ file, domain string }{strings.TrimPrefix(m, "./") + "/any/file.go", "nested_mods"})
	}
	for _, c := range cases {
		if !domainCovers(emitFlagTokens(t, script, c.domain), c.file) {
			t.Errorf("emit_flag %s does not cover %s", c.domain, c.file)
		}
	}
	for _, domain := range []string{"nested_mods", "scene3d", "js_client", "pr_gates"} {
		if domainCovers(emitFlagTokens(t, script, domain), "docs/unrelated.md") {
			t.Errorf("emit_flag %s unexpectedly covers docs/unrelated.md", domain)
		}
	}
	raw := read(t, ".github/workflows/ci.yml")
	if !strings.Contains(jobBlock(t, raw, "commits-build"), "needs.changes.outputs.pr_gates") {
		t.Error("commits-build must gate make test-pr-gates on needs.changes.outputs.pr_gates")
	}
}

// F4: the hosted corpus job must opt into complete-rows enforcement.
func TestCorpusWorkflowRequiresCompleteRows(t *testing.T) {
	raw := read(t, ".github/workflows/corpus.yml")
	if !strings.Contains(raw, "CORPUS_REQUIRE_COMPLETE") {
		t.Error("corpus.yml public-consumers must set CORPUS_REQUIRE_COMPLETE so SKIP rows fail")
	}
}

// F5: a failing `go list ./...` in the release vet step must fail the step,
// not silently vet zero packages.
func TestReleaseVetFailsWhenPackageDiscoveryFails(t *testing.T) {
	rel := loadWorkflow(t, "release-governed.yml")
	script := stepRun(t, rel, "vet", "Vet production files")
	dir := t.TempDir()
	stub := "#!/bin/sh\nif [ \"$1\" = list ] && [ \"$2\" = ./... ]; then echo 'stub discovery failure' >&2; exit 1; fi\nexit 1\n"
	if err := os.WriteFile(filepath.Join(dir, "go"), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("bash", "-c", script)
	cmd.Env = append(os.Environ(), "PATH="+dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Errorf("vet step succeeded despite go list failure; output:\n%s\nscript:\n%s", out, script)
	}
}

// A new tag needs passing CI, checked before any other release job starts.
func TestReleaseRequiresPassingCI(t *testing.T) {
	raw := read(t, ".github/workflows/release-governed.yml")
	prepare := jobBlock(t, raw, "prepare")
	for _, want := range []string{
		"scripts/check-release-ci.sh",
		"if: steps.prepare.outputs.mode == 'create'",
		`--commit "${{ steps.prepare.outputs.commit }}"`,
		"actions: read",
	} {
		if !strings.Contains(prepare, want) {
			t.Errorf("the release prepare job must contain %q:\n%s", want, prepare)
		}
	}
	if !strings.Contains(jobBlock(t, raw, "publish"), "needs: [prepare,") {
		t.Error("the publish job must wait for prepare")
	}
}

// F2: the governed release workflow must take the historical-layout path
// (committed bundles, no --emit) for old tags.
func TestReleaseBrowserRuntimeHistoricalLayout(t *testing.T) {
	rel := loadWorkflow(t, "release-governed.yml")
	joined := strings.Join(rel.runs("browser-runtime"), "\n")
	for _, want := range []string{"bootstrap.js", "client/js"} {
		if !strings.Contains(joined, want) {
			t.Errorf("browser-runtime must detect the committed-bundle layout (%q missing):\n%s", want, joined)
		}
	}
}

// F9: marking a draft PR ready must start the arm64 golden tests.
func TestArm64WorkflowReadyForReview(t *testing.T) {
	arm := loadWorkflow(t, "determinism-arm64.yml")
	node, ok := arm.On["pull_request"]
	if !ok {
		t.Fatal("determinism-arm64.yml has no pull_request trigger")
	}
	var trigger struct {
		Types []string `yaml:"types"`
	}
	if err := node.Decode(&trigger); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(trigger.Types, "ready_for_review") {
		t.Errorf("determinism-arm64.yml pull_request types must include ready_for_review; got %v", trigger.Types)
	}
}

// F10: for PRs the whitespace check compares the base with the checked-out
// merge commit, not the PR head tree.
func TestWhitespaceCheckUsesMergeCommitForPR(t *testing.T) {
	ci := loadWorkflow(t, "ci.yml")
	script := stepRun(t, ci, "release-gate", "Patch whitespace check")
	if !strings.Contains(script, "git rev-parse HEAD") || !strings.Contains(script, "pull_request") {
		t.Errorf("whitespace check must diff PRs against the merge commit (git rev-parse HEAD):\n%s", script)
	}
}

func TestHeavyLanesRunOnPushAndKeepChromeShards(t *testing.T) {
	raw := read(t, ".github/workflows/ci.yml")
	w := loadWorkflow(t, "ci.yml")
	for job, shard := range map[string]string{"browser-tests": "0", "browser-tests-b": "${{ matrix.shard }}"} {
		block := jobBlock(t, raw, job)
		if !strings.Contains(block, "if: ${{ github.event_name != 'pull_request' }}") {
			t.Errorf("%s must run on pushes and manual dispatches", job)
		}
		if !w.runsExactly(job, "make test-e2e E2E_SHARD="+shard) || !strings.Contains(block, `GOSX_REQUIRE_CHROME: "1"`) {
			t.Errorf("%s must require Chrome and run shard %s", job, shard)
		}
	}
	for run, job := range map[string]string{
		"make test-water-prod":  "wasm-tests",
		"make wasm-size-budget": "wasm-size-gates",
		"make wasm-heap-gate":   "wasm-size-gates",
	} {
		if !w.runsExactly(job, run) {
			t.Errorf("%s must run exactly %q, under no condition that could skip it", job, run)
		}
	}
	test := jobBlock(t, raw, "test")
	for _, job := range []string{
		"go-desktop-fuzz",
		"desktop-macos",
		"go-race-tests",
		"go-race-cli",
		"go-cli-tests",
		"go-cli-tests-b",
		"go-cli-tests-c",
		"go-runtime-without-bundles",
		"wasm-tests",
		"wasm-size-gates",
		"wire-gates",
		"scene3d-v1-browser-renderer-proof",
		"scene3d-v1-adapter-proof",
		"browser-tests",
		"browser-tests-b",
	} {
		if !strings.Contains(test, "- "+job) {
			t.Errorf("test aggregate needs must retain push-only job %s", job)
		}
	}
}

// bundleParts returns the parts that the bundle matrix starts, and what keeps
// one of them from running.
func bundleParts(text string) ([]string, string) {
	const job, run = "go-runtime-without-bundles", "make test-without-bundles BUNDLE_PART=${{ matrix.part }}"
	var steps workflow
	var w struct {
		Jobs map[string]struct {
			Strategy struct {
				Matrix struct {
					Part    []string
					Include yaml.Node
					Exclude yaml.Node
				}
			}
		}
	}
	if err := errors.Join(yaml.Unmarshal([]byte(text), &steps), yaml.Unmarshal([]byte(text), &w)); err != nil {
		return nil, err.Error()
	}
	matrix := w.Jobs[job].Strategy.Matrix
	if !matrix.Include.IsZero() || !matrix.Exclude.IsZero() {
		return nil, job + " must list its parts without include or exclude"
	}
	if !steps.runsExactly(job, run) {
		return nil, fmt.Sprintf("%s must run exactly %q, under no condition", job, run)
	}
	return matrix.Part, ""
}

// The jobs of the bundle matrix run every package of the undivided target once.
func TestBundlePartsCoverEveryPackage(t *testing.T) {
	if _, err := exec.LookPath("make"); err != nil {
		t.Skip("make unavailable")
	}
	packages := func(args ...string) ([]string, error) {
		cmd := exec.Command("make", append([]string{"-n", "--no-print-directory", "test-without-bundles"}, args...)...)
		cmd.Dir = root
		cmd.Env = append(os.Environ(), "MAKEFLAGS=")
		out, err := cmd.Output()
		_, list, _ := strings.Cut(string(out), "test-without-bundles.go")
		return strings.Fields(list), err
	}
	raw := read(t, ".github/workflows/ci.yml")
	parts, problem := bundleParts(raw)
	if problem != "" {
		t.Fatal(problem)
	}
	const list, run = "        part: [cli, other]\n", "        run: make test-without-bundles BUNDLE_PART=${{ matrix.part }}\n"
	for name, seed := range map[string][2]string{
		"a part is left out":  {list, list + "        exclude: [{part: cli}]\n"},
		"a part skips a step": {run, "        if: ${{ matrix.part != 'other' }}\n" + run},
		"a failure passes":    {run, strings.TrimSuffix(run, "\n") + " || true\n"},
	} {
		broken := strings.Replace(raw, seed[0], seed[1], 1)
		if _, problem := bundleParts(broken); broken == raw || problem == "" {
			t.Errorf("%s: not reported", name)
		}
	}
	var got []string
	for _, part := range parts {
		list, err := packages("BUNDLE_PART=" + part)
		if err != nil || len(list) == 0 {
			t.Fatalf("part %s runs %v: %v", part, list, err)
		}
		got = append(got, list...)
	}
	want, err := packages()
	if err != nil || len(want) == 0 {
		t.Fatalf("the undivided target runs %v: %v", want, err)
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Errorf("the parts run %v, want %v", got, want)
	}
	if list, err := packages("BUNDLE_PART=typo"); err == nil {
		t.Errorf("an unknown part runs %v", list)
	}
}

func TestNestedModuleDiscoveryErrors(t *testing.T) {
	if _, err := exec.LookPath("make"); err != nil {
		t.Skip("make unavailable")
	}
	dir := t.TempDir()
	shim := filepath.Join(dir, "go-fixture")
	script := `#!/bin/sh
case "$1" in
    run) [ "$FAULT" != discovery ] || exit 17; echo . ;;
    list) [ "$FAULT" != list ] || exit 18; [ "$FAULT" = empty ] || echo example/editor ;;
    vet) echo reached-vet ;;
    test) echo reached-tests; [ "$FAULT" != test ] || exit 19 ;;
    *) exit 20 ;;
esac
`
	if err := os.WriteFile(shim, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		fault          string
		success, tests bool
	}{
		{"none", true, true}, {"discovery", false, false}, {"list", false, false}, {"empty", true, false}, {"test", false, true},
	} {
		t.Run(tc.fault, func(t *testing.T) {
			cmd := exec.Command("make", "GO="+shim, "test-nested-modules")
			cmd.Dir = root
			cmd.Env = append(os.Environ(), "FAULT="+tc.fault, "MAKEFLAGS=")
			out, err := cmd.CombinedOutput()
			if (err == nil) != tc.success || strings.Contains(string(out), "reached-tests") != tc.tests {
				t.Fatalf("make returned %v and printed %s", err, out)
			}
		})
	}
}
