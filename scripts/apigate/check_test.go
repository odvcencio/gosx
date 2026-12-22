package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	removedStable = "- ./scene.(*Graph).Add: removed"
	changedExp    = "- ./physics.Step: changed from func() to func(int)"
)

func baseInput(lines ...string) input {
	return input{
		Module: "example.com/m",
		Tag:    "v0.2.0",
		Lines:  lines,
		Rules: []tierRule{
			{prefix: ".", tier: "stable"},
			{prefix: "scene", tree: true, tier: "stable"},
			{prefix: "physics", tree: true, tier: "experimental"},
			{prefix: "client", tree: true, tier: "internal-use"},
		},
		Old:       map[string]*sourcePkg{".": {}, "scene": {}, "physics": {}, "client": {}, "cmd/tool": {ignored: true}},
		New:       map[string]*sourcePkg{".": {}, "scene": {}, "physics": {}, "client": {}, "cmd/tool": {ignored: true}},
		Accepted:  []byte("# Baseline: v0.2.0\n"),
		Changelog: []byte("# Changelog\n\n## Unreleased\n\n## v0.2.0\n\n- `Graph.Add` is old news.\n"),
	}
}

func wantFailures(t *testing.T, r result, want ...string) {
	t.Helper()
	got := strings.Join(r.Failures, "\n")
	if len(r.Failures) != len(want) {
		t.Fatalf("got %d failures, want %d:\n%s", len(r.Failures), len(want), got)
	}
	for i, w := range want {
		if !strings.Contains(r.Failures[i], w) {
			t.Errorf("failure %d does not contain %q:\n%s", i, w, r.Failures[i])
		}
	}
}

func TestStableBreakNeedsEntryAndChangelog(t *testing.T) {
	in := baseInput(removedStable)
	wantFailures(t, evaluate(in), "add this line", "does not mention `(*Graph).Add`")

	in.Accepted = []byte("# Baseline: v0.2.0\n" + removedStable + "\tpending\tUse Put.\n")
	in.Changelog = []byte("## Unreleased\n\n### Breaking\n\n- Removed `Graph.Add`; use `Graph.Put`.\n\n## v0.2.0\n")
	wantFailures(t, evaluate(in))
}

func TestTiers(t *testing.T) {
	r := evaluate(baseInput(changedExp, "- ./client.Gone: removed", "- ./cmd/tool.Run: removed"))
	wantFailures(t, r)
	if len(r.Experimental) != 1 || !strings.Contains(r.String(), "- `./physics.Step: changed from func() to func(int)`") {
		t.Fatalf("experimental report:\n%s", r)
	}
}

func TestUnknownPackageIsStable(t *testing.T) {
	wantFailures(t, evaluate(baseInput("- package example.com/m/gone: removed")), "add this line", "`gone`")
}

func TestAcceptedFile(t *testing.T) {
	for name, tc := range map[string]struct{ file, want string }{
		"stale":    {"# Baseline: v0.2.0\n- ./scene.X: removed\tpending\tUse Y.\n", "stale entry"},
		"no note":  {"# Baseline: v0.2.0\n" + changedExp + "\tpending\t \n", "upgrade note is empty"},
		"two tabs": {"# Baseline: v0.2.0\n" + changedExp + "\tpending\n", "three fields"},
		"bad pr":   {"# Baseline: v0.2.0\n" + changedExp + "\tsoon\tUse Y.\n", "`#<number>` or `pending`"},
		"twice":    {"# Baseline: v0.2.0\n" + changedExp + "\t#1\ta\n" + changedExp + "\t#1\ta\n", "already listed"},
		"no base":  {"", "add a `# Baseline:"},
		"ahead":    {"# Baseline: v0.3.0\n", "Fetch tags"},
	} {
		t.Run(name, func(t *testing.T) {
			in := baseInput(changedExp)
			in.Accepted = []byte(tc.file)
			wantFailures(t, evaluate(in), tc.want)
		})
	}
}

// A new tag must not turn the gate red for pull requests that did nothing.
func TestOutdatedBaselineOnlyNotes(t *testing.T) {
	in := baseInput()
	in.Accepted = []byte("# Baseline: v0.1.0\n" + removedStable + "\t#3\tUse Put.\n")
	r := evaluate(in)
	wantFailures(t, r)
	if len(r.Notes) != 1 || !strings.Contains(r.Notes[0], "`# Baseline: v0.2.0`") || !strings.Contains(r.Notes[0], "calls stale") {
		t.Fatalf("notes: %q", r.Notes)
	}
}

func TestReleaseVersionBumpIsNotABreak(t *testing.T) {
	wantFailures(t, evaluate(baseInput(`- Version: value changed from "0.2.0" to "0.2.1"`)))
}

func TestMentions(t *testing.T) {
	for _, tc := range []struct {
		text, symbol string
		want         bool
	}{
		{"`Graph.Add`", "(*Graph).Add", true},
		{"`(*Graph).Add` is gone", "(*Graph).Add", true},
		{"`scene.NewThing(x)`", "NewThing", true},
		{"`Set.Add`", "(*Set[T]).Add", true},
		{"`scene/foo`", "scene/foo", true},
		{"Graph.Add without backticks", "(*Graph).Add", false},
		{"`NewThingy`", "NewThing", false},
		{"`Add`", "(*Graph).Add", false},
	} {
		if got := mentions(tc.text, tc.symbol); got != tc.want {
			t.Errorf("mentions(%q, %q) = %v", tc.text, tc.symbol, got)
		}
	}
}

func TestSplitChange(t *testing.T) {
	trees := map[string]*sourcePkg{"scene": {}, "scene/inspect": {}}
	for line, want := range map[string][2]string{
		"- ./scene/inspect.Graph.Nodes: removed":                {"scene/inspect", "Graph.Nodes"},
		"- ./scene.(*Graph).Add: removed":                       {"scene", "(*Graph).Add"},
		"- ./scene.T, method set of *T: changed":                {"scene", "T"},
		"- Node: changed from example.com/m.A to example.com/B": {".", "Node"},
		"- package example.com/m/scene/inspect: removed":        {"scene/inspect", ""},
	} {
		pkg, symbol := splitChange(line, "example.com/m", trees)
		if pkg != want[0] || symbol != want[1] {
			t.Errorf("splitChange(%q) = %q, %q; want %q", line, pkg, symbol, want)
		}
	}
}

func TestNewStableSymbolsNeedDocs(t *testing.T) {
	root := t.TempDir()
	write := func(name, body string) {
		t.Helper()
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("scene/a.go", `package scene

// Kinds.
const (
	KindA = 1
	KindB = 2
)

const Loose = 3 // Loose has a line comment.

type T struct{}

// Done has a comment.
func (T) Done() {}

//go:noinline
func (t *T) Bare() {}

type hidden struct{}

func (hidden) Exported() {}

func Old() {}
`)
	write("scene/a_js.go", "//go:build js\n\npackage scene\n\nfunc OnlyWasm() {}\n")
	write("physics/p.go", "package physics\n\nfunc Undocumented() {}\n")
	write("scene/a_test.go", "package scene\n\nfunc Helper() {}\n")
	write("scene/internal/i.go", "package internal\n\nfunc Secret() {}\n")
	write("scene/nested/go.mod", "module nested\n")
	write("scene/nested/n.go", "package nested\n\nfunc Elsewhere() {}\n")

	in := baseInput()
	var err error
	if in.New, err = scan(root); err != nil {
		t.Fatal(err)
	}
	in.Old = map[string]*sourcePkg{"scene": {symbols: map[string]symbol{"Old": {}}}}
	wantFailures(t, evaluate(in),
		"scene/a.go:11: new exported symbol T ",
		"scene/a.go:17: new exported symbol T.Bare ",
		"scene/a_js.go:5: new exported symbol OnlyWasm ")
}

func TestTierFileParses(t *testing.T) {
	rules, err := readTiers("../pkgmap/layers.txt")
	if err != nil {
		t.Fatal(err)
	}
	for pkg, want := range map[string]string{
		".": "stable", "scene/inspect": "stable", "physics/verlet": "experimental",
		"client/bridge": "internal-use", "client/browser": "experimental",
		"cmd/gosx": "stable", "auth/redis": "stable", "no/such/row": "stable",
	} {
		if got := tierOf(rules, pkg); got != want {
			t.Errorf("tierOf(%s) = %s, want %s", pkg, got, want)
		}
	}
}

func TestNewestTag(t *testing.T) {
	got := newestTag([]string{"v0.9.0", "v0.10.0", "v0.11.0-rc.1", "editor/v1.0.0", "v0.10.0-x"})
	if got != "v0.10.0" {
		t.Fatalf("newestTag = %q", got)
	}
}
