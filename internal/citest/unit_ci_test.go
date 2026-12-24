package main

import (
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// unitShardsInCI returns the unit shards that a ci workflow runs on every event.
func unitShardsInCI(t *testing.T, workflow string) []string {
	t.Helper()
	var w struct {
		Jobs map[string]struct {
			If    string
			Steps []struct {
				If, Run string
				Env     map[string]string
			}
		}
	}
	if err := yaml.Unmarshal([]byte(workflow), &w); err != nil {
		t.Fatal(err)
	}
	var shards []string
	for _, job := range w.Jobs {
		for _, step := range job.Steps {
			if job.If == "" && step.If == "" && strings.TrimSpace(step.Run) == "make test-unit" {
				shards = append(shards, step.Env["UNIT_SHARD"])
			}
		}
	}
	slices.Sort(shards)
	return shards
}

// A release skips its undivided `make test-unit` on a commit that ci has tested,
// so ci must run every unit shard.
func TestCIRunsEveryUnitShard(t *testing.T) {
	workflow, err := os.ReadFile(filepath.Join("..", "..", ".github", "workflows", "ci.yml"))
	if err != nil {
		t.Fatal(err)
	}
	var want []string
	for i := range unitLayout.count() {
		want = append(want, strconv.Itoa(i))
	}
	if got := unitShardsInCI(t, string(workflow)); !slices.Equal(got, want) {
		t.Errorf("ci runs unit shards %v, want %v", got, want)
	}
	for name, seed := range map[string][2]string{
		"a shard runs twice": {`UNIT_SHARD: "2"`, `UNIT_SHARD: "1"`},
		"a shard has a condition": {
			"      - name: Non-CLI unit and integration tests (shard 2)\n",
			"      - name: Non-CLI unit and integration tests (shard 2)\n        if: github.event_name == 'pull_request'\n",
		},
	} {
		broken := strings.Replace(string(workflow), seed[0], seed[1], 1)
		if got := unitShardsInCI(t, broken); broken == string(workflow) || slices.Equal(got, want) {
			t.Errorf("%s: not reported", name)
		}
	}
}
