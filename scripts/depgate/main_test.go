package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func ids(findings []finding) string {
	var out []string
	for _, f := range findings {
		out = append(out, f.ID)
	}
	return strings.Join(out, " ")
}

func TestJudge(t *testing.T) {
	old := finding{Dir: ".", ID: "OLD", Module: "example.com/a", Fixed: "v2"}
	added := finding{Dir: ".", ID: "ADDED", Module: "example.com/b", Fixed: "v2"}
	unfixed := finding{Dir: ".", ID: "UNFIXED", Module: "example.com/c"}
	std := finding{Dir: ".", ID: "STD", Module: "stdlib", Fixed: "v1.26.12"}
	for _, tc := range []struct {
		name       string
		head, base []finding
		scheduled  bool
		fail       string
	}{
		// The advisory reaches base and head alike, so publishing it blocks nobody.
		{name: "newly published", head: []finding{old}, base: []finding{old}},
		{name: "added by the change", head: []finding{old, added}, base: []finding{old}, fail: "ADDED"},
		{name: "added without a fix", head: []finding{unfixed}, fail: "UNFIXED"},
		{name: "same id in another module folder", head: []finding{{Dir: "editor", ID: "OLD", Module: "example.com/a"}}, base: []finding{old}, fail: "OLD"},
		{name: "standard library on a pull request", head: []finding{std}},
		{name: "scheduled", head: []finding{old, unfixed, std}, scheduled: true, fail: "OLD STD"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fail, note := judge(tc.head, tc.base, tc.scheduled)
			if got := ids(fail); got != tc.fail {
				t.Errorf("fail = %q, want %q", got, tc.fail)
			}
			if len(fail)+len(note) != len(tc.head) {
				t.Errorf("fail %q and note %q lose a finding", ids(fail), ids(note))
			}
		})
	}
}

func TestParseScan(t *testing.T) {
	const output = `{"config":{"scanner_version":"v1"}}
{"osv":{"id":"GO-1","summary":"bad parse"}}
{"finding":{"osv":"GO-1","fixed_version":"v0.2.0","trace":[{"module":"example.com/a","version":"v0.1.0"}]}}
{"finding":{"osv":"GO-1","fixed_version":"v0.2.0","trace":[{"module":"example.com/a","version":"v0.1.0","package":"example.com/a/p","function":"Parse"},{"module":"example.com/m","function":"main","position":{"filename":"main.go","line":7}}]}}
{"finding":{"osv":"GO-2","trace":[{"module":"example.com/b","version":"v1.0.0","package":"example.com/b"}]}}`
	found, err := parseScan(".", strings.NewReader(output))
	if err != nil {
		t.Fatal(err)
	}
	if len(found) != 1 {
		t.Fatalf("findings = %+v, want the one that names a called function", found)
	}
	got := describe(found[0])
	for _, want := range []string{"GO-1", "bad parse", "main.go:7 reaches example.com/a/p.Parse", "go get example.com/a@v0.2.0"} {
		if !strings.Contains(got, want) {
			t.Errorf("description %q lacks %q", got, want)
		}
	}
	if _, err := parseScan(".", strings.NewReader("")); err == nil {
		t.Error("empty output must be an error, not a clean result")
	}
}

func testModule(path, toolchain string, direct ...string) module {
	var m module
	m.Module.Path, m.Toolchain = path, toolchain
	for _, name := range direct {
		m.Require = append(m.Require, struct {
			Path     string
			Indirect bool
		}{Path: name})
	}
	return m
}

func TestDependencyProblems(t *testing.T) {
	modules := map[string]module{
		".":      testModule("example.com/root", "go1.0.1", "example.com/listed"),
		"nested": testModule("example.com/root/nested", "go1.0.1", "example.com/root", "example.com/new"),
	}
	got := strings.Join(dependencyProblems("# comment\nexample.com/listed parses things\nexample.com/gone old reason\nexample.com/new\n", modules), "\n")
	for _, want := range []string{"example.com/gone, which no module requires", "say why example.com/new is needed"} {
		if !strings.Contains(got, want) {
			t.Errorf("problems %q lack %q", got, want)
		}
	}
	if strings.Contains(got, "example.com/root") {
		t.Errorf("the repository's own module needs no reason: %q", got)
	}
	got = strings.Join(dependencyProblems("example.com/listed parses things\n", modules), "\n")
	if !strings.Contains(got, "nested: new direct dependency example.com/new") {
		t.Errorf("unlisted dependency not reported: %q", got)
	}
}

func TestToolchainProblems(t *testing.T) {
	same := map[string]module{".": testModule("a", "go1.0.1"), "n": testModule("b", "go1.0.1")}
	if got := toolchainProblems(same); len(got) != 0 {
		t.Errorf("problems = %q", got)
	}
	same["n"] = testModule("b", "")
	if got := toolchainProblems(same); len(got) != 1 {
		t.Errorf("a module without the toolchain line: %q", got)
	}
	same["."] = testModule("a", "")
	if got := toolchainProblems(same); len(got) != 1 {
		t.Errorf("a root without the toolchain line: %q", got)
	}
}

func TestExportCommit(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	write := func(body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, "go.mod"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	git("init", "--quiet")
	write("committed")
	git("add", "go.mod")
	git("commit", "--quiet", "-m", "one")
	write("edited")
	if err := exportCommit(root, "HEAD", dir); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(dir, "go.mod")); err != nil || string(got) != "committed" {
		t.Errorf("base go.mod = %q, %v", got, err)
	}
	if err := exportCommit(root, "no-such-ref", dir); err == nil || !strings.Contains(err.Error(), "no-such-ref") {
		t.Errorf("missing base: %v", err)
	}
}
