package repohygiene

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

var (
	pinnedAction = regexp.MustCompile(`^[^@]+@[0-9a-f]{40}$`)
	pinnedImage  = regexp.MustCompile(`^.+@sha256:[0-9a-f]{64}$`)
	pinVersion   = regexp.MustCompile(`^# v?\d+(\.\d+)*([-+][0-9A-Za-z.+-]+)?$`)
	taggedImage  = regexp.MustCompile(`:[^/@]+@sha256:`)
	matrixValue  = regexp.MustCompile(`^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$`)
)

// riskyTriggers run with this repository's token on input that anyone can send.
var riskyTriggers = []string{"pull_request_target", "workflow_run", "issue_comment", "issues", "discussion", "discussion_comment"}

// allowedTriggers lists the workflows that may use a trigger in riskyTriggers,
// as "file trigger": reason. A listed file must never run the code of a pull
// request. A new entry needs a maintainer.
var allowedTriggers = map[string]string{}

func TestWorkflowsAreLockedDown(t *testing.T) {
	for _, problem := range repositoryProblems(filepath.Join("..", "..")) {
		t.Error(problem)
	}
}

// repositoryProblems judges every workflow and action of the tree at root, and
// every local action they use, wherever it is. It cannot see into the Dockerfile
// of a local docker action or the images that a `run:` script pulls, and without
// the network it cannot tell whether a pinned commit is the release its comment
// names: the nightly job `action-pins` checks that.
func repositoryProblems(root string) []string {
	var files []string
	for _, pattern := range []string{".github/workflows/*.yml", ".github/workflows/*.yaml", ".github/actions/*/action.yml", ".github/actions/*/action.yaml"} {
		found, err := filepath.Glob(filepath.Join(root, pattern))
		if err != nil {
			return []string{err.Error()}
		}
		files = append(files, found...)
	}
	if len(files) == 0 {
		return []string{"no workflow files found"}
	}
	var problems []string
	seen := map[string]bool{}
	for i := 0; i < len(files); i++ {
		if seen[files[i]] {
			continue
		}
		seen[files[i]] = true
		data, err := os.ReadFile(files[i])
		if err != nil {
			return []string{err.Error()}
		}
		name, err := filepath.Rel(root, files[i])
		if err != nil {
			return []string{err.Error()}
		}
		name = filepath.ToSlash(name)
		found, locals := workflowProblems(name, data)
		problems = append(problems, found...)
		for _, local := range locals {
			// A local reusable workflow must be in .github/workflows, read above.
			if ext := path.Ext(local.folder); path.Dir(local.folder) == ".github/workflows" && (ext == ".yml" || ext == ".yaml") {
				continue
			}
			action := filepath.Join(root, filepath.FromSlash(local.folder), "action.yml")
			if _, err := os.Stat(action); err != nil {
				action = strings.TrimSuffix(action, "yml") + "yaml"
			}
			if _, err := os.Stat(action); err != nil {
				problems = append(problems, fmt.Sprintf("%s:%d: no action.yml or action.yaml in %s; commit the action in this repository, so that its own `uses:` can be checked", name, local.line, local.ref))
				continue
			}
			files = append(files, action)
		}
	}
	return problems
}

// localUse is a `uses:` of an action or workflow in this repository.
type localUse struct {
	line        int
	ref, folder string // as written, and from the repository root
}

// ownCheckouts returns the folders that a file checks this repository out to,
// other than the root. A folder that also receives another repository is left
// out, because an action there is not the one committed here.
func ownCheckouts(top *yaml.Node) map[string]bool {
	own, other := map[string]bool{}, map[string]bool{}
	eachEntry(top, func(key string, value *yaml.Node) {
		if folder := child(value, "path"); key == "with" && folder != nil {
			if child(value, "repository") != nil {
				other[path.Clean(folder.Value)] = true
			} else {
				own[path.Clean(folder.Value)] = true
			}
		}
	})
	for folder := range other {
		delete(own, folder)
	}
	return own
}

// workflowProblems judges one workflow or action file. It also returns the
// local actions and workflows the file uses.
func workflowProblems(name string, data []byte) (problems []string, locals []localUse) {
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil || len(document.Content) == 0 {
		return []string{fmt.Sprintf("%s: cannot read as YAML: %v", name, err)}, nil
	}
	top := document.Content[0]
	report := func(line int, format string, args ...any) {
		problems = append(problems, fmt.Sprintf("%s:%d: ", name, line)+fmt.Sprintf(format, args...))
	}
	// image refuses a container image that its publisher can change.
	image := func(node *yaml.Node) {
		if node != nil && node.Kind == yaml.ScalarNode && !pinnedImage.MatchString(node.Value) {
			report(node.Line, "pin the image %s by digest, as `name:tag@sha256:<digest>` (`docker buildx imagetools inspect name:tag` prints the digest)", node.Value)
		}
	}
	own := ownCheckouts(top)
	eachEntry(top, func(key string, value *yaml.Node) {
		if key != "uses" {
			return
		}
		switch {
		case strings.HasPrefix(value.Value, "./"), strings.HasPrefix(value.Value, "$/"):
			folder := path.Clean(value.Value[2:])
			for checkout := range own {
				if below, ok := strings.CutPrefix(folder+"/", checkout+"/"); ok {
					folder = path.Clean("./" + below)
				}
			}
			locals = append(locals, localUse{value.Line, value.Value, folder})
			return
		case strings.HasPrefix(value.Value, "docker://"):
			if !pinnedImage.MatchString(value.Value) {
				image(value)
				return
			}
			// The tag before the digest already names the version.
			if taggedImage.MatchString(value.Value) {
				return
			}
		case !pinnedAction.MatchString(value.Value):
			report(value.Line, "pin %s to the full 40-digit commit of its release tag (`git ls-remote https://github.com/OWNER/REPO <tag> '<tag>^{}'`; if it prints two lines, use the second) and put the version in a comment", value.Value)
			return
		}
		if !pinVersion.MatchString(value.LineComment) {
			report(value.Line, "name the version of %s in a comment right after it, with nothing else in the comment, such as `# v1.2.3`", value.Value)
		}
	})
	if runs := child(child(top, "runs"), "image"); runs != nil && strings.HasPrefix(runs.Value, "docker://") {
		image(runs)
	}
	if path.Dir(name) != ".github/workflows" {
		return problems, locals
	}

	eachValue(child(top, "jobs"), func(job *yaml.Node) {
		// A container or a service is an image name, or a mapping with one.
		container := func(node *yaml.Node) {
			if node != nil && node.Kind == yaml.MappingNode {
				node = child(node, "image")
			}
			if node == nil {
				return
			}
			match := matrixValue.FindStringSubmatch(node.Value)
			if match == nil {
				image(node)
				return
			}
			values, known := matrixValues(child(child(job, "strategy"), "matrix"), match[1])
			if !known {
				report(node.Line, "the images of %s cannot be checked; list each one in `strategy.matrix` as a literal `name:tag@sha256:<digest>`, not as an expression, or give it its own job", node.Value)
			}
			for _, value := range values {
				image(value)
			}
		}
		container(child(job, "container"))
		eachValue(child(job, "services"), container)
	})

	permissions := child(top, "permissions")
	readOnly := false
	if permissions != nil && permissions.Kind == yaml.MappingNode {
		readOnly = true
		for i := 1; i < len(permissions.Content); i += 2 {
			readOnly = readOnly && resolve(permissions.Content[i]).Value != "write"
		}
	}
	if !readOnly {
		report(1, "set `permissions:` at the top to a map with no write scope, such as `contents: read`; a job that needs more declares its own `permissions:`")
	}
	eachEntry(top, func(key string, value *yaml.Node) {
		if key == "permissions" && value.Value == "write-all" {
			report(value.Line, "replace `write-all` with the scopes the job uses")
		}
	})

	on := child(top, "on")
	for _, trigger := range riskyTriggers {
		if triggeredBy(on, trigger) && allowedTriggers[name+" "+trigger] == "" {
			report(on.Line, "`%s` runs with this repository's token on input that anyone can send; use `on: pull_request` or `push`, or ask a maintainer to add this file and the reason to allowedTriggers in internal/repohygiene/workflows_test.go", trigger)
		}
	}
	return problems, locals
}

// eachEntry calls visit for every mapping entry at any depth. An alias is
// visited as the value it names.
func eachEntry(node *yaml.Node, visit func(key string, value *yaml.Node)) {
	if node == nil {
		return
	}
	if node.Kind == yaml.MappingNode {
		for i := 0; i+1 < len(node.Content); i += 2 {
			visit(node.Content[i].Value, resolve(node.Content[i+1]))
		}
	}
	for _, next := range node.Content {
		eachEntry(next, visit)
	}
}

// eachValue calls visit for every value of one mapping.
func eachValue(node *yaml.Node, visit func(value *yaml.Node)) {
	for i := 1; node != nil && node.Kind == yaml.MappingNode && i < len(node.Content); i += 2 {
		visit(resolve(node.Content[i]))
	}
}

// matrixValues returns what `matrix.name` can be. It is known only when the
// file spells out every value.
func matrixValues(matrix *yaml.Node, name string) (values []*yaml.Node, known bool) {
	known = true
	add := func(node *yaml.Node) {
		if node = resolve(node); node.Kind != yaml.ScalarNode || strings.Contains(node.Value, "${{") {
			known = false
		} else {
			values = append(values, node)
		}
	}
	if list := child(matrix, name); list != nil {
		if list.Kind != yaml.SequenceNode {
			return nil, false
		}
		for _, value := range list.Content {
			add(value)
		}
	}
	if include := child(matrix, "include"); include != nil {
		if include.Kind != yaml.SequenceNode {
			return nil, false
		}
		for _, entry := range include.Content {
			if entry = resolve(entry); entry.Kind != yaml.MappingNode {
				return nil, false
			}
			if value := child(entry, name); value != nil {
				add(value)
			}
		}
	}
	return values, known && len(values) > 0
}

// resolve follows a YAML alias to its anchor.
func resolve(node *yaml.Node) *yaml.Node {
	if node.Kind == yaml.AliasNode {
		return node.Alias
	}
	return node
}

func child(node *yaml.Node, key string) *yaml.Node {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Value == key {
			return resolve(node.Content[i+1])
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
	return on.Value == event || slices.ContainsFunc(on.Content, func(n *yaml.Node) bool { return resolve(n).Value == event })
}

func TestWorkflowRulesRejectRegressions(t *testing.T) {
	const pin = "0123456789012345678901234567890123456789"
	const readOnly = "permissions:\n  contents: read\n"
	digest := strings.Repeat("a", 64)
	job := func(step string) string { return "jobs:\n  a:\n    steps:\n      - " + step + "\n" }
	with := func(keys string) string { return "on: push\n" + readOnly + "jobs:\n  a:\n" + keys }
	matrix := func(values string) string {
		return with("    strategy:\n      matrix:\n" + values + "    container: ${{ matrix.image }}\n")
	}
	pinned := "node:22@sha256:" + digest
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
		{name: "pull_request may check out the head", body: "on: pull_request\n" + readOnly + job("run: git checkout ${{ github.head_ref }}")},

		{name: "target trigger", body: "on: pull_request_target\n" + readOnly + job("run: echo label"), want: "pull_request_target"},
		{name: "head commit through env", body: "on:\n  pull_request_target:\n" + readOnly + job("run: git checkout \"$SHA\"\n        env:\n          SHA: ${{ github.event.pull_request.head.sha }}"), want: "pull_request_target"},
		{name: "target checks out the head", body: "on:\n  pull_request_target:\n" + readOnly + job("uses: actions/checkout@"+pin+" # v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}"), want: "pull_request_target"},
		{name: "target fetches the head", body: "on: [push, pull_request_target]\n" + readOnly + job("run: gh pr checkout 1"), want: "pull_request_target"},
		{name: "workflow_run", body: "on:\n  workflow_run:\n    workflows: [ci]\n" + readOnly + good, want: "workflow_run"},
		{name: "issue_comment", body: "on: [push, issue_comment]\n" + readOnly + good, want: "issue_comment"},
		{name: "trigger by alias", body: "x: &t issue_comment\non: [*t]\n" + readOnly + good, want: "issue_comment"},

		{name: "empty permissions", body: "on: push\npermissions: {}\n" + good},
		{name: "version without v", body: "on: push\n" + readOnly + job("uses: actions/checkout@"+pin+" # 2.0.0")},
		{name: "release candidate", body: "on: push\n" + readOnly + job("uses: actions/checkout@"+pin+" # v2.0.0-rc.1")},
		{name: "comment without a version", body: "on: push\n" + readOnly + job("uses: actions/checkout@"+pin+" # main"), want: "name the version"},
		{name: "action by alias", body: "on: push\n" + readOnly + job("uses: &co actions/checkout@"+pin+" # v4\n      - uses: *co")},
		{name: "tag by alias", body: "on: push\nx: &co actions/checkout@v4\n" + readOnly + job("uses: *co"), want: "pin actions/checkout@v4"},
		{name: "permissions by alias", body: "on: push\nx: &p\n  contents: read\npermissions: *p\n" + good},
		{name: "docker tag", body: "on: push\n" + readOnly + job("uses: docker://alpine:3.20"), want: "@sha256:"},
		{name: "docker digest", body: "on: push\n" + readOnly + job("uses: docker://alpine@sha256:"+digest+" # 3.20")},
		{name: "container", body: "on: push\n" + readOnly + "jobs:\n  a:\n    container: node:latest\n", want: "node:latest"},
		{name: "container image", body: "on: push\n" + readOnly + "jobs:\n  a:\n    container:\n      image: node:22\n", want: "node:22"},
		{name: "service image", body: "on: push\n" + readOnly + "jobs:\n  a:\n    services:\n      db:\n        image: redis:latest\n", want: "redis:latest"},
		{name: "images by digest", body: "on: push\n" + readOnly + "jobs:\n  a:\n    container: node@sha256:" + digest + "\n    services:\n      db:\n        image: redis:7@sha256:" + digest + "\n"},

		{name: "short service", body: with("    services: {redis: redis:latest}\n"), want: "redis:latest"},
		{name: "service from the matrix", body: with("    services:\n      db: ${{ matrix.db }}\n"), want: "matrix.db"},
		{name: "service by alias", body: "x: &db postgres:17\n" + with("    services:\n      db: *db\n"), want: "postgres:17"},
		{name: "input called container", body: "on: push\n" + readOnly + job("uses: actions/checkout@"+pin+" # v4\n        with: {container: assets}")},
		{name: "matrix of pinned images", body: matrix("        image: [\"" + pinned + "\"]\n        include:\n          - image: " + pinned + "\n          - shard: 1\n")},
		{name: "matrix with a tag", body: matrix("        image: [\"" + pinned + "\", \"node:latest\"]\n"), want: "node:latest"},
		{name: "matrix include with a tag", body: matrix("        include:\n          - image: node:latest\n"), want: "node:latest"},
		{name: "matrix without the name", body: matrix("        shard: [1]\n"), want: "literal"},
		{name: "matrix list from an expression", body: matrix("        image: ${{ fromJSON(needs.x.outputs.images) }}\n"), want: "literal"},
		{name: "matrix include from an expression", body: matrix("        image: [\"" + pinned + "\"]\n        include: ${{ fromJSON(needs.x.outputs.more) }}\n"), want: "literal"},
		{name: "whole matrix from an expression", body: with("    strategy:\n      matrix: ${{ fromJSON(needs.x.outputs.m) }}\n    container: ${{ matrix.image }}\n"), want: "literal"},
		{name: "issues", body: "on: issues\n" + readOnly + good, want: "`issues`"},
		{name: "discussion", body: "on: [discussion]\n" + readOnly + good, want: "`discussion`"},
		{name: "discussion_comment", body: "on:\n  discussion_comment:\n" + readOnly + good, want: "`discussion_comment`"},
		{name: "annotated tag advice", body: "on: push\n" + readOnly + job("uses: actions/checkout@v4"), want: "'<tag>^{}'"},
		{name: "docker tag and digest", body: "on: push\n" + readOnly + job("uses: docker://alpine:3.20@sha256:"+digest)},
		{name: "docker port is not a tag", body: "on: push\n" + readOnly + job("uses: docker://host:5000/alpine@sha256:"+digest), want: "version"},
		{name: "words after the version", body: "on: push\n" + readOnly + job("uses: actions/checkout@"+pin+" # v4.4.0, keep in step"), want: "nothing else"},
		{name: "read scopes without contents", body: "on: push\npermissions: {pull-requests: read}\n" + good},
	} {
		t.Run(tc.name, func(t *testing.T) {
			problems, _ := workflowProblems(".github/workflows/x.yml", []byte(tc.body))
			got := strings.Join(problems, "\n")
			if tc.want == "" && got != "" || !strings.Contains(got, tc.want) {
				t.Errorf("problems = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestAllowedTriggerPasses(t *testing.T) {
	const name = ".github/workflows/x.yml"
	allowedTriggers[name+" pull_request_target"] = "posts a status only"
	t.Cleanup(func() { delete(allowedTriggers, name+" pull_request_target") })
	body := []byte("on: pull_request_target\npermissions: {}\njobs:\n  a:\n    steps:\n      - run: gh api statuses -f sha=${{ github.event.pull_request.head.sha }}\n")
	if got, _ := workflowProblems(name, body); len(got) != 0 {
		t.Errorf("problems = %q, want none", got)
	}
}

func TestWorkflowRulesFollowLocalActions(t *testing.T) {
	const head = "on: push\npermissions: {}\njobs:\n  a:\n    steps:\n"
	uses := func(ref string) string { return "      - uses: " + ref + "\n" }
	checkout := func(with string) string {
		return uses("actions/checkout@0123456789012345678901234567890123456789 # v4\n        with: {" + with + "}")
	}
	composite := func(ref string) string { return "runs:\n  using: composite\n  steps:\n    - uses: " + ref + "\n" }
	for _, tc := range []struct {
		name  string
		files map[string]string
		want  string
	}{
		{name: "outside .github", files: map[string]string{
			".github/workflows/x.yml": head + uses("./tools/x"),
			"tools/x/action.yml":      composite("actions/cache@v4"),
		}, want: "tools/x/action.yml:4: pin actions/cache@v4"},
		{name: "nested folder", files: map[string]string{
			".github/workflows/x.yml":             head + uses("./.github/actions/group/x"),
			".github/actions/group/x/action.yaml": composite("actions/cache@v4"),
		}, want: "pin actions/cache@v4"},
		{name: "action that uses an action", files: map[string]string{
			".github/workflows/x.yml": head + uses("./a"),
			"a/action.yml":            composite("./b"),
			"b/action.yml":            composite("actions/cache@v4"),
		}, want: "b/action.yml:4: pin actions/cache@v4"},
		{name: "actions that use each other", files: map[string]string{
			".github/workflows/x.yml": head + uses("./a"),
			"a/action.yml":            composite("./b"),
			"b/action.yml":            composite("./a"),
		}},
		{name: "docker action image", files: map[string]string{
			".github/workflows/x.yml": head + uses("./d"),
			"d/action.yml":            "runs:\n  using: docker\n  image: docker://alpine:3.20\n",
		}, want: "alpine:3.20"},
		{name: "action that is not there", files: map[string]string{
			".github/workflows/x.yml": head + uses("./gone"),
		}, want: ".github/workflows/x.yml:6: no action.yml"},
		{name: "folder named like a workflow", files: map[string]string{
			".github/workflows/x.yml":   head + uses("./tools/lint.yml"),
			"tools/lint.yml/action.yml": composite("actions/cache@v4"),
		}, want: "tools/lint.yml/action.yml:4: pin actions/cache@v4"},
		{name: "this repository in a folder", files: map[string]string{
			".github/workflows/x.yml": head + checkout("path: source") + uses("./source/a"),
			"a/action.yml":            composite("actions/cache@v4"),
		}, want: "a/action.yml:4: pin actions/cache@v4"},
		{name: "another repository in a folder", files: map[string]string{
			".github/workflows/x.yml": head + checkout("path: vendor, repository: o/r") + uses("./vendor/a"),
			"a/action.yml":            composite("./a"),
		}, want: "no action.yml or action.yaml in ./vendor/a"},
		{name: "same repository form", files: map[string]string{
			".github/workflows/x.yml": head + uses("$/a"),
			"a/action.yml":            composite("actions/cache@v4"),
		}, want: "a/action.yml:4: pin actions/cache@v4"},
		{name: "local reusable workflow", files: map[string]string{
			".github/workflows/x.yml": "on: push\npermissions: {}\njobs:\n  a:\n    uses: ./.github/workflows/y.yml\n",
			".github/workflows/y.yml": "on: workflow_call\npermissions: {}\n",
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			for name, body := range tc.files {
				file := filepath.Join(root, filepath.FromSlash(name))
				if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(file, []byte(body), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			got := strings.Join(repositoryProblems(root), "\n")
			if tc.want == "" && got != "" || !strings.Contains(got, tc.want) {
				t.Errorf("problems = %q, want %q", got, tc.want)
			}
		})
	}
}
