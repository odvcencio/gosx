package ciscope

import (
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

type aggregate struct {
	Jobs map[string]struct {
		If    string    `yaml:"if"`
		Needs yaml.Node `yaml:"needs"`
		Steps []struct {
			Env map[string]string `yaml:"env"`
			Run string            `yaml:"run"`
		} `yaml:"steps"`
	} `yaml:"jobs"`
}

func loadAggregate(t *testing.T) aggregate {
	t.Helper()
	var w aggregate
	if err := yaml.Unmarshal([]byte(read(t, ".github/workflows/ci.yml")), &w); err != nil {
		t.Fatal(err)
	}
	return w
}

// runAggregate runs the required `test` job's script as the runner would, with
// every job successful and every path domain changed unless set says otherwise.
// A set key is either a job name (its result) or an environment variable.
func runAggregate(t *testing.T, w aggregate, set map[string]string) (string, error) {
	t.Helper()
	step := w.Jobs["test"].Steps[0]
	env := os.Environ()
	for name, expr := range step.Env {
		value := "true"
		switch {
		case name == "EVENT_NAME":
			value = "pull_request"
		case name == "DRAFT_PULL_REQUEST", name == "WATER_WEBGPU_RUNNER_ENABLED":
			value = "false"
		case name == "REF":
			value = "refs/pull/1/merge"
		}
		if job, ok := strings.CutPrefix(expr, "${{ needs."); ok {
			if job, ok = strings.CutSuffix(job, ".result }}"); ok {
				value = "success"
				if v, ok := set[job]; ok {
					value = v
				}
			}
		}
		if v, ok := set[name]; ok {
			value = v
		}
		env = append(env, name+"="+value)
	}
	cmd := exec.Command("bash", "-c", step.Run)
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	return string(out), err
}

// A job that `test` does not wait for, or does not check, cannot block a merge.
func TestEveryJobCanFailTheRequiredCheck(t *testing.T) {
	w := loadAggregate(t)
	var needs []string
	node := w.Jobs["test"].Needs
	if err := node.Decode(&needs); err != nil {
		t.Fatal(err)
	}
	if out, err := runAggregate(t, w, nil); err != nil {
		t.Fatalf("all jobs green must pass: %v\n%s", err, out)
	}
	for job := range w.Jobs {
		if job == "test" {
			continue
		}
		if !slices.Contains(needs, job) {
			t.Errorf("job test must list %s under needs", job)
		}
		for _, result := range []string{"failure", "cancelled"} {
			if out, err := runAggregate(t, w, map[string]string{job: result}); err == nil {
				t.Errorf("test passes when %s is %s; check its result in the test job\n%s", job, result, out)
			}
		}
	}
}

// gateLines lists, for each job that runs a gate, the whole lines its script
// must hold. A longer line, such as one that ends in "|| true", does not count.
var gateLines = map[string]map[string][]string{
	"ci.yml": {
		"release-gate":    {"make release-gate"},
		"static-analysis": {`make test-static STATIC_BASE="${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}"`},
		"dependencies":    {"make test-deps DEPGATE_BASE='HEAD^1'"},
		"api-gate":        {"make test-api"},
		"counters":        {"make test-counters"},
		"commits-build":   {"make test-pr-gates", `make check-commits-build BASE="origin/$BASE_REF" HEAD="$HEAD_SHA"`},
		"prove-fix":       {`go run ./scripts/provefix -event "$RUNNER_TEMP/pull_request.json" -base "origin/$BASE_REF" -head "$HEAD_SHA"`},
		"go-tests":        {"make fmt-check", "make lint-deterministic", "make verify-danmuji", "make test-ci-partitions", "make test-unit"},
		"go-tests-b":      {"make test-unit"},
		"go-tests-c":      {"make test-unit"},
	},
	"pull-request.yml": {"description": {`go run ./scripts/prtext -event "$GITHUB_EVENT_PATH"`}},
}

var untrustedInRun = regexp.MustCompile(`\$\{\{[^}]*(pull_request\.(title|body)|head\.(ref|label)|head_ref|head_commit|issue\.(title|body))`)

type gateWorkflow struct {
	On   map[string]yaml.Node `yaml:"on"`
	Jobs map[string]struct {
		If       string    `yaml:"if"`
		Needs    yaml.Node `yaml:"needs"`
		Continue yaml.Node `yaml:"continue-on-error"`
		Steps    []struct {
			If       string    `yaml:"if"`
			Run      string    `yaml:"run"`
			Continue yaml.Node `yaml:"continue-on-error"`
		} `yaml:"steps"`
	} `yaml:"jobs"`
}

// wiringProblems reports how the workflows fail to run the gates.
func wiringProblems(files map[string]string) []string {
	var problems []string
	add := func(format string, args ...any) { problems = append(problems, fmt.Sprintf(format, args...)) }
	for _, name := range slices.Sorted(maps.Keys(gateLines)) {
		var w gateWorkflow
		on := func(node yaml.Node) bool { return !node.IsZero() }
		if err := yaml.Unmarshal([]byte(files[name]), &w); err != nil || len(w.Jobs) == 0 {
			add("%s is missing or is not a workflow", name)
			continue
		}
		for _, job := range slices.Sorted(maps.Keys(w.Jobs)) {
			// A failure that is allowed to pass cannot block a merge.
			if on(w.Jobs[job].Continue) {
				add("%s job %s must not use continue-on-error", name, job)
			}
			for i, step := range w.Jobs[job].Steps {
				if on(step.Continue) {
					add("%s job %s step %d must not use continue-on-error", name, job, i+1)
				}
				if untrustedInRun.MatchString(step.Run) {
					add("%s job %s writes text from the pull request into a script; pass it through env", name, job)
				}
			}
		}
		for job, lines := range gateLines[name] {
			for _, want := range lines {
				found := false
				for _, step := range w.Jobs[job].Steps {
					for _, line := range strings.Split(step.Run, "\n") {
						if strings.TrimSpace(line) != want {
							continue
						}
						found = true
						allowed := step.If == "" ||
							step.If == "github.event_name == 'pull_request'" ||
							step.If == "${{ github.event_name == 'pull_request' }}" ||
							(job == "commits-build" && want == "make test-pr-gates" && step.If == "github.event_name == 'pull_request' && needs.changes.outputs.pr_gates == 'true'")
						if !allowed {
							add("%s job %s: the step that runs `%s` must not have the condition %q", name, job, want, step.If)
						}
					}
				}
				if !found {
					add("%s job %s must run exactly `%s`", name, job, want)
				}
			}
		}
		event := w.On["pull_request"]
		var trigger struct {
			Types          []string  `yaml:"types"`
			Paths          yaml.Node `yaml:"paths"`
			PathsIgnore    yaml.Node `yaml:"paths-ignore"`
			Branches       yaml.Node `yaml:"branches"`
			BranchesIgnore yaml.Node `yaml:"branches-ignore"`
		}
		if err := event.Decode(&trigger); err != nil || on(trigger.Paths) || on(trigger.PathsIgnore) || on(trigger.Branches) || on(trigger.BranchesIgnore) {
			add("%s must run on every pull request, without a path or branch filter", name)
		}
		kinds := []string{"opened", "synchronize", "reopened", "ready_for_review"}
		if name == "pull-request.yml" {
			kinds = append(kinds, "edited") // the text is what it judges
			if w.Jobs["description"].If != "" {
				add("%s job description must not have a condition", name)
			}
		}
		for _, kind := range kinds {
			if !slices.Contains(trigger.Types, kind) {
				add("%s must run when a pull request is %s", name, kind)
			}
		}
	}
	return problems
}

func workflowFiles(t *testing.T) map[string]string {
	t.Helper()
	files := map[string]string{}
	for name := range gateLines {
		files[name] = read(t, ".github/workflows/"+name)
	}
	return files
}

func TestPullRequestGatesInCI(t *testing.T) {
	for _, problem := range wiringProblems(workflowFiles(t)) {
		t.Error(problem)
	}
	w := loadAggregate(t)
	// Cheap gates have no condition, so drafts and pushes run them and a skip
	// is never a pass.
	for _, job := range []string{"static-analysis", "dependencies", "api-gate", "counters", "go-tests", "go-tests-b", "go-tests-c"} {
		if got := w.Jobs[job].If; got != "" {
			t.Errorf("job %s must run on every event; it has if: %s", job, got)
		}
		for _, event := range []string{"pull_request", "push"} {
			if out, err := runAggregate(t, w, map[string]string{job: "skipped", "EVENT_NAME": event}); err == nil {
				t.Errorf("test passes when %s is skipped on %s\n%s", job, event, out)
			}
		}
	}
	// Heavy lanes skip on pull requests for fast feedback, but must never skip
	// on pushes to main.
	for _, job := range []string{
		"go-desktop-fuzz",
		"desktop-macos",
		"go-race-tests",
		"go-cli-tests",
		"go-cli-tests-b",
		"go-cli-tests-c",
		"wasm-tests",
		"wire-gates",
		"scene3d-v1-browser-renderer-proof",
		"scene3d-v1-adapter-proof",
		"browser-tests",
		"browser-tests-b",
		"browser-tests-c",
	} {
		const pushOnly = "${{ github.event_name != 'pull_request' }}"
		if got := w.Jobs[job].If; got != pushOnly {
			t.Errorf("job %s if = %q, want %q", job, got, pushOnly)
		}
		if out, err := runAggregate(t, w, map[string]string{job: "skipped", "EVENT_NAME": "pull_request"}); err != nil {
			t.Errorf("test fails when push-only job %s is skipped on pull_request: %v\n%s", job, err, out)
		}
		if out, err := runAggregate(t, w, map[string]string{job: "skipped", "EVENT_NAME": "push"}); err == nil {
			t.Errorf("test passes when push-only job %s is skipped on push\n%s", job, out)
		}
	}
	// The gates that judge a pull request's commits run on every ready pull
	// request, and `test` accepts no skip from them.
	const ready = "${{ github.event_name != 'pull_request' || !github.event.pull_request.draft }}"
	for _, job := range []string{"commits-build", "prove-fix"} {
		if got := w.Jobs[job].If; got != ready {
			t.Errorf("job %s if = %q, want %q", job, got, ready)
		}
		for _, event := range []string{"pull_request", "push"} {
			if out, err := runAggregate(t, w, map[string]string{job: "skipped", "EVENT_NAME": event}); err == nil {
				t.Errorf("test passes when %s is skipped on %s\n%s", job, event, out)
			}
		}
	}
}

// The wiring check must see each way of switching a gate off.
func TestWiringProblemsAreSeen(t *testing.T) {
	clean := workflowFiles(t)
	if got := wiringProblems(clean); len(got) != 0 {
		t.Fatalf("the workflows must be clean first: %q", got)
	}
	const api = "        run: make test-api\n"
	for name, seed := range map[string][3]string{
		"or true":             {"ci.yml", api, "        run: make test-api || true\n"},
		"only printed":        {"ci.yml", api, "        run: echo make test-api\n"},
		"step may fail":       {"ci.yml", api, "        continue-on-error: true\n" + api},
		"step only on push":   {"ci.yml", api, "        if: github.event_name == 'push'\n" + api},
		"job may fail":        {"ci.yml", "  api-gate:\n", "  api-gate:\n    continue-on-error: true\n"},
		"partitions removed":  {"ci.yml", "make test-ci-partitions\n", "true\n"},
		"gate tests removed":  {"ci.yml", "make test-pr-gates\n", "true\n"},
		"base of the ratchet": {"ci.yml", `make test-static STATIC_BASE="${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}"`, "make test-static"},
		"other job may fail":  {"ci.yml", "  go-race-tests:\n", "  go-race-tests:\n    continue-on-error: true\n"},
		"other step may fail": {"ci.yml", "        run: make test-race\n", "        continue-on-error: true\n        run: make test-race\n"},
		"pr-gates on push":    {"ci.yml", "      - if: github.event_name == 'pull_request' && needs.changes.outputs.pr_gates == 'true'\n", "      - if: github.event_name == 'push'\n"},
		"text step may fail":  {"pull-request.yml", "        run: go run ./scripts/prtext", "        continue-on-error: false\n        run: go run ./scripts/prtext"},
		"wrapped push only":   {"ci.yml", api, "        if: ${{ github.event_name == 'push' }}\n" + api},
		"ci paths filter":     {"ci.yml", "  pull_request:\n", "  pull_request:\n    paths: ['docs/**']\n"},
		"ci paths ignored":    {"ci.yml", "  pull_request:\n", "  pull_request:\n    paths-ignore: ['docs/**']\n"},
		"ci branch filter":    {"ci.yml", "  pull_request:\n", "  pull_request:\n    branches: [main]\n"},
		"ci branches ignored": {"ci.yml", "  pull_request:\n", "  pull_request:\n    branches-ignore: [main]\n"},
		"ci no run on open":   {"ci.yml", "[opened, ", "["},
		"ci no run on push":   {"ci.yml", " synchronize,", ""},
		"ci no run on reopen": {"ci.yml", " reopened,", ""},
		"ci no run on ready":  {"ci.yml", ", ready_for_review]", "]"},
		"title in a script":   {"pull-request.yml", `run: go run ./scripts/prtext`, `run: echo "${{ github.event.pull_request.title }}"; go run ./scripts/prtext`},
		"description removed": {"pull-request.yml", "  description:\n", "  renamed:\n"},
		"paths filter":        {"pull-request.yml", "  pull_request:\n", "  pull_request:\n    paths: ['docs/**']\n"},
		"no run on edit":      {"pull-request.yml", ", edited", ""},
	} {
		files := maps.Clone(clean)
		if !strings.Contains(files[seed[0]], seed[1]) {
			t.Errorf("%s: %s no longer holds %q; update the seed", name, seed[0], seed[1])
			continue
		}
		files[seed[0]] = strings.Replace(files[seed[0]], seed[1], seed[2], 1)
		if len(wiringProblems(files)) == 0 {
			t.Errorf("%s: the wiring check sees nothing wrong", name)
		}
	}
	// The wrapped form of the one allowed condition means the same.
	wrapped := maps.Clone(clean)
	wrapped["ci.yml"] = strings.Replace(wrapped["ci.yml"], api, "        if: ${{ github.event_name == 'pull_request' }}\n"+api, 1)
	if got := wiringProblems(wrapped); len(got) != 0 {
		t.Errorf("a harmless condition is refused: %q", got)
	}
	files := maps.Clone(clean)
	delete(files, "pull-request.yml")
	if len(wiringProblems(files)) == 0 {
		t.Error("a deleted pull-request.yml is not seen")
	}
}

// scriptTest matches the names shell and Python tests have.
var scriptTest = regexp.MustCompile(`[^/]*[-_]test\.(sh|py)$|(^|/)test[-_][^/]*\.(sh|py)$`)

// unrunScripts returns the script tests that no line of commands runs, by name
// or by a unittest discover pattern.
func unrunScripts(tracked []string, commands string) []string {
	discover := regexp.MustCompile(`unittest discover -s (\S+) -p '?([^'\s]+)'?`)
	var unrun []string
	for _, file := range tracked {
		if !scriptTest.MatchString(file) || regexp.MustCompile(`(^|[\s/])`+regexp.QuoteMeta(path.Base(file))+`($|[\s;"'])`).MatchString(commands) {
			continue
		}
		found := false
		for _, m := range discover.FindAllStringSubmatch(commands, -1) {
			if ok, _ := path.Match(m[2], path.Base(file)); ok && path.Dir(file) == m[1] {
				found = true
			}
		}
		if !found {
			unrun = append(unrun, file)
		}
	}
	return unrun
}

func TestEveryScriptTestRuns(t *testing.T) {
	commands := read(t, "Makefile")
	workflows, err := filepath.Glob(filepath.Join(root, ".github/workflows/*.yml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range workflows {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		commands += "\n" + string(data)
	}
	// New files count too, so that the check holds before the commit.
	out, err := exec.Command("git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").Output()
	if err != nil {
		t.Skipf("git is needed to list the files: %v", err)
	}
	for _, file := range unrunScripts(strings.Split(string(out), "\x00"), commands) {
		t.Errorf("%s is a test that no Make target or workflow runs; add it to one", file)
	}
	got := unrunScripts([]string{"a/x_test.sh", "a/y-test.sh", "b/test_z.py", "c/w_test.py", "a/x.sh"},
		"sh a/x_test.sh\npython3 -m unittest discover -s c -p '*_test.py'\n")
	if !slices.Equal(got, []string{"a/y-test.sh", "b/test_z.py"}) {
		t.Errorf("unrun = %q", got)
	}
}
