package ciscope

import (
	"os"
	"os/exec"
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

func TestPullRequestGatesInCI(t *testing.T) {
	w := loadAggregate(t)
	ci := loadWorkflow(t, "ci.yml")
	for job, command := range map[string]string{
		"static-analysis": "make test-static",
		"dependencies":    "make test-deps",
		"api-gate":        "make test-api",
		"commits-build":   "make check-commits-build",
		"prove-fix":       "go run ./scripts/provefix",
	} {
		if !anyContains(ci.runs(job), command) {
			t.Errorf("ci.yml job %s must run `%s`", job, command)
		}
	}
	// Cheap gates have no condition, so drafts and pushes run them and a skip
	// is never a pass.
	for _, job := range []string{"static-analysis", "dependencies", "api-gate"} {
		if got := w.Jobs[job].If; got != "" {
			t.Errorf("job %s must run on every event; it has if: %s", job, got)
		}
		for _, event := range []string{"pull_request", "push"} {
			if out, err := runAggregate(t, w, map[string]string{job: "skipped", "EVENT_NAME": event}); err == nil {
				t.Errorf("test passes when %s is skipped on %s\n%s", job, event, out)
			}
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
