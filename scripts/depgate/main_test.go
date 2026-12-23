package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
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
	got := strings.Join(dependencyProblems("# comment\nexample.com/listed root parses things\nexample.com/gone root old reason\nexample.com/new nested\n", modules), "\n")
	for _, want := range []string{"example.com/gone, which no module requires", "after example.com/new, name the modules"} {
		if !strings.Contains(got, want) {
			t.Errorf("problems %q lack %q", got, want)
		}
	}
	if strings.Contains(got, "example.com/root") {
		t.Errorf("the repository's own module needs no reason: %q", got)
	}
	got = strings.Join(dependencyProblems("example.com/listed root parses things\n", modules), "\n")
	if !strings.Contains(got, "nested: new direct dependency example.com/new") {
		t.Errorf("unlisted dependency not reported: %q", got)
	}
}

// A reason written for a nested module does not let the root require the same.
func TestDependencyIsListedForItsModules(t *testing.T) {
	const list = "example.com/ice nested ICE networking\n"
	modules := map[string]module{
		".":      testModule("example.com/root", "", "example.com/ice"),
		"nested": testModule("example.com/root/nested", "", "example.com/ice"),
	}
	got := strings.Join(dependencyProblems(list, modules), "\n")
	for _, want := range []string{".: new direct dependency example.com/ice", "maintainer"} {
		if !strings.Contains(got, want) {
			t.Errorf("problems %q lack %q", got, want)
		}
	}
	modules["."] = testModule("example.com/root", "")
	if got := dependencyProblems(list, modules); len(got) != 0 {
		t.Errorf("problems = %q", got)
	}
	got = strings.Join(dependencyProblems("example.com/ice nested,root ICE networking\n", modules), "\n")
	if !strings.Contains(got, "names root for example.com/ice") {
		t.Errorf("a name the module no longer needs: %q", got)
	}
}

// `go get -tool` marks its requirement indirect.
func TestToolNeedsAReason(t *testing.T) {
	var m module
	const text = `{"Module":{"Path":"example.com/root"},
		"Require":[{"Path":"rsc.io/2fa","Indirect":true},{"Path":"example.com/dep","Indirect":true}],
		"Tool":[{"Path":"rsc.io/2fa/cmd/x"},{"Path":"example.com/root/cmd/own"}]}`
	if err := json.Unmarshal([]byte(text), &m); err != nil {
		t.Fatal(err)
	}
	got := dependencyProblems("", map[string]module{".": m})
	if len(got) != 1 || !strings.Contains(got[0], "rsc.io/2fa") {
		t.Errorf("problems = %q, want the tool's module", got)
	}
	if got := dependencyProblems("rsc.io/2fa root two-factor codes\n", map[string]module{".": m}); len(got) != 0 {
		t.Errorf("listed tool: %q", got)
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
	// `go mod tidy` drops a toolchain line that only repeats the go line.
	n := testModule("b", "")
	n.Go = "1.0.1"
	same["n"] = n
	if got := toolchainProblems(same); len(got) != 0 {
		t.Errorf("a go line that names the root's release: %q", got)
	}
	root := testModule("a", "")
	root.Go = "1.0.1"
	same["."] = root
	if got := toolchainProblems(same); len(got) != 0 {
		t.Errorf("a root go line that names a patch release: %q", got)
	}
	same["."] = testModule("a", "")
	if got := toolchainProblems(same); len(got) != 1 {
		t.Errorf("a root without the toolchain line: %q", got)
	}
}

func TestCommandTellsWhoIsAtFault(t *testing.T) {
	defer func(d time.Duration) { retryPause = d }(retryPause)
	retryPause = 0
	for _, tc := range []struct {
		name, script string
		tries        int
		host, ok     bool
	}{
		{name: "outage", script: `echo 'Get "https://proxy.invalid": dial tcp: connection refused' >&2; exit 1`, tries: 4, host: true},
		{name: "full disk", script: `echo 'mkdir /x: no space left on device' >&2; exit 1`, tries: 1, host: true},
		{name: "out of memory", script: `kill -9 $$`, tries: 1, host: true},
		{name: "outage that ends", script: `[ $(wc -l <tries) -ge 2 ] || { echo '502 Bad Gateway' >&2; exit 1; }`, tries: 2, ok: true},
		{name: "stream reset", script: `echo 'stream error: stream ID 1; INTERNAL_ERROR; received from peer' >&2; exit 1`, tries: 4, host: true},
		{name: "connection closed", script: `echo 'go: x@v1: Get "https://proxy.invalid/x": EOF' >&2; exit 1`, tries: 4, host: true},
		{name: "answer cut off", script: `echo 'go: x@v1: read "https://proxy.invalid/x": unexpected EOF' >&2; exit 1`, tries: 4, host: true},
		{name: "connect timeout", script: `echo 'connect: connection timed out' >&2; exit 1`, tries: 4, host: true},
		{name: "http2", script: `echo 'http2: client connection lost' >&2; exit 1`, tries: 4, host: true},
		{name: "a mistyped import", script: `echo 'unrecognized import path "golang.orgg/x/net": dial tcp: lookup golang.orgg: no such host' >&2; exit 1`, tries: 1},
		{name: "an import host that is down", script: `echo 'unrecognized import path "example.invalid/x": https fetch: Get "https://example.invalid/x": dial tcp: connect: connection refused' >&2; exit 1`, tries: 4, host: true},
		{name: "a fault in the change", script: `echo 'syntax error: unexpected EOF' >&2; exit 1`, tries: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			_, err := command(dir, nil, "sh", "-c", "echo >>tries; "+tc.script)
			if (err == nil) != tc.ok || errors.As(err, new(hostError)) != tc.host {
				t.Errorf("err = %v", err)
			}
			if tc.host && !strings.Contains(err.Error(), "not at fault") {
				t.Errorf("err %q does not say who is at fault", err)
			}
			tries, _ := os.ReadFile(filepath.Join(dir, "tries"))
			if len(tries) != tc.tries {
				t.Errorf("tries = %d, want %d", len(tries), tc.tries)
			}
		})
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

func TestNestedModulesNeedAReason(t *testing.T) {
	got := dependencyProblems("", map[string]module{
		".":      testModule("example.com/root", "", "example.com/root/nested"),
		"nested": testModule("example.com/root/nested", "", "example.com/root"),
	})
	if len(got) != 1 || !strings.Contains(got[0], "new direct dependency example.com/root/nested") {
		t.Errorf("only the root's own path needs no reason: %q", got)
	}
}

func TestListSlips(t *testing.T) {
	modules := map[string]module{".": testModule("example.com/root", "", "example.com/a")}
	if got := strings.Join(dependencyProblems("example.com/a root TODO\n", modules), "\n"); !strings.Contains(got, "say why") {
		t.Errorf("a one-word reason: %q", got)
	}
	got := strings.Join(dependencyProblems("example.com/a root, nested parses input\n", modules), "\n")
	if !strings.Contains(got, "commas and no spaces") || strings.Contains(got, "names  for") {
		t.Errorf("a space after a comma: %q", got)
	}
}

func TestOneUpgradeForEachModule(t *testing.T) {
	findings := []finding{
		{Dir: ".", ID: "A", Module: "example.com/a", Fixed: "v1.6.6"},
		{Dir: ".", ID: "B", Module: "example.com/a", Fixed: "v1.9.3"},
		{Dir: ".", ID: "C", Module: "example.com/a", Fixed: "v1.6.5"},
		{Dir: "n", ID: "A", Module: "example.com/a", Fixed: "v1.6.6"},
	}
	highestFix(findings)
	var got []string
	for _, f := range findings {
		got = append(got, f.Fixed)
	}
	if want := "v1.9.3 v1.9.3 v1.9.3 v1.6.6"; strings.Join(got, " ") != want {
		t.Errorf("fixed = %q, want %q", got, want)
	}
}

// The scanner must be built with the root's release to read its standard library.
func TestScannerUsesTheRootsRelease(t *testing.T) {
	bin, log := t.TempDir(), filepath.Join(t.TempDir(), "log")
	fake := "#!/bin/sh\nif [ \"$1\" = env ]; then echo go1.99.9; else echo \"$GOTOOLCHAIN\" >\"" + log + "\"; fi\n"
	if err := os.WriteFile(filepath.Join(bin, "go"), []byte(fake), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	_, remove, err := installScanner(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	remove()
	if got, _ := os.ReadFile(log); strings.TrimSpace(string(got)) != "go1.99.9" {
		t.Errorf("GOTOOLCHAIN of the install = %q", got)
	}
}
