package repohygiene

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

var (
	pinnedAction = regexp.MustCompile(`^[^@]+@[0-9a-f]{40}$`)
	pinnedImage  = regexp.MustCompile(`^docker://.+@sha256:[0-9a-f]{64}$`)
	pinVersion   = regexp.MustCompile(`^# v\d+(\.\d+)*$`)
)

func TestWorkflowsAreLockedDown(t *testing.T) {
	root := filepath.Join("..", "..")
	var files []string
	for _, pattern := range []string{".github/workflows/*.yml", ".github/workflows/*.yaml", ".github/actions/*/action.yml", ".github/actions/*/action.yaml"} {
		found, err := filepath.Glob(filepath.Join(root, pattern))
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, found...)
	}
	if len(files) == 0 {
		t.Fatal("no workflow files found")
	}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		name, err := filepath.Rel(root, file)
		if err != nil {
			t.Fatal(err)
		}
		for _, problem := range workflowProblems(filepath.ToSlash(name), data) {
			t.Error(problem)
		}
	}
}

// workflowProblems judges one workflow or composite action file.
func workflowProblems(name string, data []byte) []string {
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil || len(document.Content) == 0 {
		return []string{fmt.Sprintf("%s: cannot read as YAML: %v", name, err)}
	}
	top := document.Content[0]
	var problems []string
	report := func(line int, format string, args ...any) {
		problems = append(problems, fmt.Sprintf("%s:%d: ", name, line)+fmt.Sprintf(format, args...))
	}
	eachEntry(top, func(key string, value *yaml.Node) {
		if key != "uses" || strings.HasPrefix(value.Value, "./") {
			return
		}
		if !pinnedAction.MatchString(value.Value) && !pinnedImage.MatchString(value.Value) {
			report(value.Line, "pin %s to the full 40-digit commit of its release tag (`git ls-remote https://github.com/OWNER/REPO <tag>`) and put the version in a comment", value.Value)
		} else if !pinVersion.MatchString(value.LineComment) {
			report(value.Line, "name the version of %s in a comment, such as `# v1.2.3`", value.Value)
		}
	})
	if !strings.HasPrefix(name, ".github/workflows/") {
		return problems
	}

	permissions := child(top, "permissions")
	readOnly := permissions != nil && permissions.Kind == yaml.MappingNode &&
		child(permissions, "contents") != nil && child(permissions, "contents").Value == "read"
	if readOnly {
		for i := 1; i < len(permissions.Content); i += 2 {
			readOnly = readOnly && permissions.Content[i].Value != "write"
		}
	}
	if !readOnly {
		report(1, "set `permissions:` with `contents: read` and no write scope at the top; a job that needs more declares its own `permissions:`")
	}
	eachEntry(top, func(key string, value *yaml.Node) {
		if key == "permissions" && value.Value == "write-all" {
			report(value.Line, "replace `write-all` with the scopes the job uses")
		}
	})

	if !triggeredBy(child(top, "on"), "pull_request_target") {
		return problems
	}
	// pull_request_target runs with this repository's token and secrets, so it
	// must never fetch the code the pull request proposes.
	eachEntry(top, func(key string, value *yaml.Node) {
		if key != "run" && key != "ref" && key != "repository" {
			return
		}
		for _, proposed := range []string{"github.event.pull_request.head", "github.head_ref", "refs/pull/", "gh pr checkout"} {
			if strings.Contains(value.Value, proposed) {
				report(value.Line, "a pull_request_target workflow must not check out the pull request's code (%s); use `on: pull_request` instead", proposed)
				return
			}
		}
	})
	return problems
}

// eachEntry calls visit for every mapping entry at any depth.
func eachEntry(node *yaml.Node, visit func(key string, value *yaml.Node)) {
	if node.Kind == yaml.MappingNode {
		for i := 0; i+1 < len(node.Content); i += 2 {
			visit(node.Content[i].Value, node.Content[i+1])
		}
	}
	for _, next := range node.Content {
		eachEntry(next, visit)
	}
}

func child(node *yaml.Node, key string) *yaml.Node {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Value == key {
			return node.Content[i+1]
		}
	}
	return nil
}

// triggeredBy reads the three forms of `on:`: a name, a list and a mapping.
func triggeredBy(on *yaml.Node, event string) bool {
	if on == nil {
		return false
	}
	if on.Kind == yaml.MappingNode {
		return child(on, event) != nil
	}
	return on.Value == event || slices.ContainsFunc(on.Content, func(n *yaml.Node) bool { return n.Value == event })
}

func TestWorkflowRulesRejectRegressions(t *testing.T) {
	const pin = "0123456789012345678901234567890123456789"
	const readOnly = "permissions:\n  contents: read\n"
	job := func(step string) string { return "jobs:\n  a:\n    steps:\n      - " + step + "\n" }
	good := job("uses: actions/checkout@" + pin + " # v4.0.0")
	for _, tc := range []struct{ name, body, want string }{
		{name: "pinned", body: "on: push\n" + readOnly + good},
		{name: "local action", body: "on: push\n" + readOnly + job("uses: ./.github/actions/x")},
		{name: "tag", body: "on: push\n" + readOnly + job("uses: actions/checkout@v4"), want: "pin actions/checkout@v4"},
		{name: "short hash", body: "on: push\n" + readOnly + job("uses: actions/checkout@0123456"), want: "40-digit commit"},
		{name: "no version comment", body: "on: push\n" + readOnly + job("uses: actions/checkout@"+pin), want: "name the version"},
		{name: "reusable workflow", body: "on: push\n" + readOnly + "jobs:\n  a:\n    uses: o/r/.github/workflows/w.yml@main\n", want: "40-digit commit"},
		{name: "no permissions", body: "on: push\n" + good, want: "contents: read"},
		{name: "write at the top", body: "on: push\npermissions:\n  contents: read\n  issues: write\n" + good, want: "no write scope"},
		{name: "write-all job", body: "on: push\n" + readOnly + "jobs:\n  a:\n    permissions: write-all\n", want: "write-all"},
		{name: "job asks for more", body: "on: push\n" + readOnly + "jobs:\n  a:\n    permissions:\n      issues: write\n"},
		{name: "target without checkout", body: "on: pull_request_target\n" + readOnly + job("run: echo label")},
		{name: "target checks out the head", body: "on:\n  pull_request_target:\n" + readOnly + job("uses: actions/checkout@"+pin+" # v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}"), want: "must not check out"},
		{name: "target fetches the head", body: "on: [push, pull_request_target]\n" + readOnly + job("run: gh pr checkout 1"), want: "must not check out"},
		{name: "pull_request may check out the head", body: "on: pull_request\n" + readOnly + job("run: git checkout ${{ github.head_ref }}")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := strings.Join(workflowProblems(".github/workflows/x.yml", []byte(tc.body)), "\n")
			if tc.want == "" && got != "" || !strings.Contains(got, tc.want) {
				t.Errorf("problems = %q, want %q", got, tc.want)
			}
		})
	}
}
