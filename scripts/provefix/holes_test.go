package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func commit(t *testing.T, repo string) string {
	t.Helper()
	for _, args := range [][]string{{"add", "-A"}, {"commit", "-qm", "step", "--allow-empty"}, {"rev-parse", "HEAD"}} {
		out, err := exec.Command("git", append([]string{"-C", repo}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		if args[0] == "rev-parse" {
			return strings.TrimSpace(string(out))
		}
	}
	return ""
}

func judge(repo, base, head string, timeout time.Duration) (int, string) {
	var out strings.Builder
	code, err := run(options{repo: repo, base: base, head: head, timeout: timeout}, "", &out)
	if err != nil {
		return code, out.String() + "\n" + err.Error()
	}
	return code, out.String()
}

func expect(t *testing.T, repo string, wantCode int, want ...string) string {
	t.Helper()
	code, out := judge(repo, "HEAD", "", 2*time.Minute)
	if code != wantCode {
		t.Fatalf("exit %d, want %d\n%s", code, wantCode, out)
	}
	for _, w := range want {
		if !strings.Contains(out, w) {
			t.Errorf("output lacks %q:\n%s", w, out)
		}
	}
	return out
}

// A test that starts the go command must see the old code on the base, also when
// the temporary folder is reached through a symlink.
func TestBaseIsARealCheckout(t *testing.T) {
	repo, write := fixture(t)
	write(map[string]string{"cmd/add/main.go": "package main\n\nimport (\n\t\"fmt\"\n\n\t\"example.test/m/sum\"\n)\n\nfunc main() { fmt.Print(sum.Add(2, 3)) }\n"})
	commit(t, repo)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/run_test.go": `package sum

import (
	"os/exec"
	"testing"
)

func TestCommand(t *testing.T) {
	out, err := exec.Command("go", "run", "../cmd/add").CombinedOutput()
	if err != nil || string(out) != "5" {
		t.Fatal(string(out), err)
	}
}
`})
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(t.TempDir(), link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMPDIR", link)
	expect(t, repo, 0, "| `sum.TestCommand` | fail | pass |")
}

// Tests that ask git about their own checkout work on both sides.
func TestCheckoutsHaveHistory(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/note.txt": "x\n", "sum/git_test.go": `package sum

import (
	"os/exec"
	"testing"
)

func TestAdd(t *testing.T) {
	for _, ref := range []string{"HEAD", "origin/main"} {
		if out, err := exec.Command("git", "rev-parse", ref).CombinedOutput(); err != nil {
			t.Skip("no history: " + string(out))
		}
	}
	if Add(2, 3) != 5 {
		t.Fatal(Add(2, 3))
	}
}
`})
	expect(t, repo, 0, "| `sum.TestAdd` | fail | pass |")
	base := "HEAD"
	head := commit(t, repo)
	if code, out := judge(repo, base+"~1", head, time.Minute); code != 0 {
		t.Fatalf("committed head: exit %d\n%s", code, out)
	}
}

func TestNoProductCodeNeedsNoProof(t *testing.T) {
	t.Parallel()
	for name, files := range map[string]map[string]string{
		"documentation": {"README.md": "typo\n", "docs/guide.md": "x\n"},
		"CI":            {".github/workflows/ci.yml": "on: push\n", "Makefile": "a:\n", "scripts/tool/main.go": "package main\n\nfunc main() {}\n"},
		"tests":         {"sum/more_test.go": "package sum\n\nimport \"testing\"\n\nfunc TestMore(t *testing.T) {}\n", "e2e/x_test.go": "package e2e\n"},
		"modules":       {"go.mod": "module example.test/m\n\ngo 1.24\n\n// bumped\n"},
	} {
		repo, write := fixture(t)
		write(files)
		if code, out := judge(repo, "HEAD", "", time.Minute); code != 0 || !strings.Contains(out, "nothing to prove") && !strings.Contains(out, "dependencies") {
			t.Errorf("%s: exit %d\n%s", name, code, out)
		}
	}
}

func TestExistingRedTestProvesTheFix(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/add_test.go": addTest})
	commit(t, repo)
	write(map[string]string{"sum/sum.go": fixedSum})
	expect(t, repo, 0, "| `sum.TestAdd` | fail | pass |", "PROVEN")
}

func TestCompileFailureIsNoProof(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/double.go": "package sum\n\nfunc Double(a int) int { return 2 * a }\n",
		"sum/double_test.go": newSymbolTest})
	expect(t, repo, 1, "does not build", `"No regression test: <reason>"`, "no-regression-test", "exists on the base")
}

func TestRemovedAndSkippedTestsAreNamed(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": addTest, "sum/old_test.go": "package sum\n"})
	out := expect(t, repo, 0, "removes `sum.TestName`")
	if strings.Index(out, "sum.TestName") > strings.Index(out, "| Test |") {
		t.Errorf("removed tests belong at the top:\n%s", out)
	}

	red := strings.Replace(addTest, "TestAdd", "TestRed", 1)
	for name, change := range map[string]string{
		"removed": "package sum\n",
		"skipped": strings.Replace(red, "{\n", "{\n\tt.Skip(\"later\")\n", 1),
	} {
		repo, write := fixture(t)
		write(map[string]string{"sum/red_test.go": red})
		commit(t, repo)
		write(map[string]string{"sum/sum.go": fixedSum, "sum/red_test.go": change,
			"sum/new_test.go": strings.Replace(addTest, "TestAdd", "TestNew", 1)})
		if code, out := judge(repo, "HEAD", "", time.Minute); code != 1 || !strings.Contains(out, "fails on the base") || !strings.Contains(out, "sum.TestRed") {
			t.Errorf("%s red test: exit %d\n%s", name, code, out)
		}
	}
}

func TestModuleThatDoesNotLoadOnTheBase(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"nested/go.mod": "module example.test/n\n\nnot a directive\n", "nested/n.go": "package n\n"})
	commit(t, repo)
	write(map[string]string{"nested/go.mod": "module example.test/n\n\ngo 1.24\n",
		"nested/n_test.go": "package n\n\nimport \"testing\"\n\nfunc TestLoads(t *testing.T) {}\n",
		"sum/sum.go":       fixedSum, "sum/add_test.go": addTest})
	expect(t, repo, 0, "| `sum.TestAdd` | fail | pass |", "| `nested.TestLoads` | does not build | pass |")
}

func TestJSWasmTestsRun(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"web/web_js.go": "package web\n\nfunc Name() string { return \"old\" }\n", "web/doc.go": "package web\n"})
	commit(t, repo)
	write(map[string]string{"web/web_js.go": "package web\n\nfunc Name() string { return \"new\" }\n",
		"web/web_js_test.go": "package web\n\nimport \"testing\"\n\nfunc TestWebName(t *testing.T) {\n\tif Name() != \"new\" {\n\t\tt.Fatal(Name())\n\t}\n}\n"})
	expect(t, repo, 0, "TestWebName", "| fail | pass |")
}

func TestFlakyTestIsNoProof(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	counter := filepath.Join(t.TempDir(), "runs")
	write(map[string]string{"sum/sum.go": "package sum\n\n// Add adds.\nfunc Add(a, b int) int { return a - b }\n",
		"sum/flaky_test.go": `package sum

import (
	"os"
	"testing"
)

func TestSometimes(t *testing.T) {
	data, _ := os.ReadFile(` + "`" + counter + "`" + `)
	data = append(data, '.')
	if err := os.WriteFile(` + "`" + counter + "`" + `, data, 0o644); err != nil || len(data) == 2 {
		t.Fatal("unlucky")
	}
}
`})
	expect(t, repo, 1, "flaky")
}

func TestReportShowsWhyATestFailed(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": strings.Replace(addTest, "t.Fatal(Add(2, 3))", `t.Fatal("wanted six")`, 1),
		"sum/bad_test.go": "package sum\n\nimport \"testing\"\n\nfunc TestBad(t *testing.T) { t.Fatal(\"the sum is ::error::##[odd]\") }\n"})
	out := expect(t, repo, 1, "do not pass with the change", "the sum is")
	if strings.Contains(out, "::") || strings.Contains(out, "##[") {
		t.Errorf("a test can give the runner a command:\n%s", out)
	}
}

func TestTestsWithoutATurnAreListedApart(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/slow_test.go": `package sum

import (
	"testing"
	"time"
)

func TestSlow(t *testing.T) { time.Sleep(time.Minute) }

func TestWaiting(t *testing.T) {}
`})
	code, out := judge(repo, "HEAD", "", 3*time.Second)
	if code != 1 || !strings.Contains(out, "had no turn") || !strings.Contains(out, "3s") {
		t.Fatalf("exit %d\n%s", code, out)
	}
}

func TestRaceFixIsProven(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	racy := "package sum\n\nimport \"sync\"\n\nvar mu sync.Mutex\nvar n int\n\nfunc Count() {\n\tvar wg sync.WaitGroup\n\tfor range 8 {\n\t\twg.Add(1)\n\t\tgo func() {\n\t\t\tdefer wg.Done()\n\t\t\tn++\n\t\t}()\n\t}\n\twg.Wait()\n}\n"
	write(map[string]string{"sum/count.go": racy})
	commit(t, repo)
	write(map[string]string{"sum/count.go": strings.Replace(racy, "n++", "mu.Lock()\n\t\t\tn++\n\t\t\tmu.Unlock()", 1),
		"sum/count_test.go": "package sum\n\nimport \"testing\"\n\nfunc TestCount(t *testing.T) { Count() }\n"})
	expect(t, repo, 0, "| `sum.TestCount` (with -race) | fail | pass |")
}

func TestOtherKindsOfRegressionTest(t *testing.T) {
	t.Parallel()
	t.Run("example", func(t *testing.T) {
		t.Parallel()
		repo, write := fixture(t)
		write(map[string]string{"sum/sum.go": fixedSum,
			"sum/ex_test.go": "package sum\n\nimport \"fmt\"\n\nfunc ExampleAdd() {\n\tfmt.Println(Add(2, 3))\n\t// Output: 5\n}\n"})
		expect(t, repo, 0, "| `sum.ExampleAdd` | fail | pass |")
	})
	t.Run("table in another file", func(t *testing.T) {
		t.Parallel()
		repo, write := fixture(t)
		write(map[string]string{"sum/table_test.go": "package sum\n\nvar cases = [][3]int{{0, 0, 0}}\n",
			"sum/use_test.go": "package sum\n\nimport \"testing\"\n\nfunc TestTable(t *testing.T) {\n\tfor _, c := range cases {\n\t\tif Add(c[0], c[1]) != c[2] {\n\t\t\tt.Fatal(c)\n\t\t}\n\t}\n}\n"})
		commit(t, repo)
		write(map[string]string{"sum/sum.go": fixedSum, "sum/table_test.go": "package sum\n\nvar cases = [][3]int{{0, 0, 0}, {2, 3, 5}}\n"})
		expect(t, repo, 0, "| `sum.TestTable` | fail | pass |")
	})
	t.Run("helper with a new type beside the test", func(t *testing.T) {
		t.Parallel()
		repo, write := fixture(t)
		write(map[string]string{"sum/sum.go": fixedSum + "\ntype Pair struct{ A, B int }\n",
			"sum/add_test.go": addTest + "\nfunc sumPair(p Pair) int { return Add(p.A, p.B) }\n\nfunc TestPair(t *testing.T) { sumPair(Pair{}) }\n"})
		expect(t, repo, 0, "| `sum.TestAdd` | fail | pass |", "| `sum.TestPair` | does not build | pass |")
	})
	t.Run("import of a folder with a version suffix", func(t *testing.T) {
		t.Parallel()
		repo, write := fixture(t)
		write(map[string]string{"yaml.v3/y.go": "package yaml\n\nconst Five = 5\n"})
		commit(t, repo)
		write(map[string]string{"sum/sum.go": fixedSum + "\nfunc Double(a int) int { return 2 * a }\n",
			"sum/add_test.go": "package sum\n\nimport (\n\t\"testing\"\n\n\t\"example.test/m/yaml.v3\"\n)\n\nfunc TestAdd(t *testing.T) {\n\tif Add(2, 3) != yaml.Five {\n\t\tt.Fatal(Add(2, 3))\n\t}\n}\n\nfunc TestDouble(t *testing.T) { Double(1) }\n"})
		expect(t, repo, 0, "| `sum.TestAdd` | fail | pass |")
	})
	for _, p := range []string{"dev/a.test.mts", "dev/studio_ui/a.test.mts", "perf/memory/a.test.mts"} {
		if !nodeRunnable(p) {
			t.Errorf("%s is run by CI", p)
		}
	}
}

func nodeFixture(t *testing.T) (string, func(map[string]string)) {
	t.Helper()
	repo, write := fixture(t)
	write(map[string]string{
		"client/runtime/node_modules/.keep": "",
		".gitignore":                        "node_modules\n",
		"runtimetest/cmd/root/main.go":      "package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Println(\".\") }\n",
		"client/js/src/five.mjs":            "export const five = () => 4;\n",
	})
	commit(t, repo)
	return repo, write
}

func nodeTest(name, body string) string {
	return "import test from \"node:test\";\nimport assert from \"node:assert\";\nimport { five } from \"./src/five.mjs\";\n\ntest(\"" + name + "\", () => { " + body + " });\n"
}

func TestNodeFilesAreJudgedTogether(t *testing.T) {
	t.Parallel()
	repo, write := nodeFixture(t)
	write(map[string]string{"client/js/src/five.mjs": "export const five = () => 5;\n",
		"client/js/a.test.mjs": nodeTest("is five", "assert.equal(five(), 5);"),
		"client/js/b.test.mjs": nodeTest("is a number", "assert.equal(typeof five(), \"number\");")})
	expect(t, repo, 0, "| `client/js/a.test.mjs: is five` | fail | pass |", "| `client/js/b.test.mjs: is a number` | pass | pass |")
}

func TestNodeFilesWithoutARowAreCounted(t *testing.T) {
	t.Parallel()
	repo, write := nodeFixture(t)
	write(map[string]string{"client/js/a.test.mjs": nodeTest("same", "assert.ok(five());")})
	commit(t, repo)
	write(map[string]string{"client/js/src/five.mjs": "export const five = () => 5;\n",
		"client/js/a.test.mjs": "// note\n" + nodeTest("same", "assert.ok(five());")})
	expect(t, repo, 1, "1 test file(s) ran and no result changed")
}

// Not parallel: other work could use up the short limit of the Node process.
func TestNodeHangOnTheBaseIsAFailure(t *testing.T) {
	repo, write := nodeFixture(t)
	write(map[string]string{"client/js/src/five.mjs": "export const five = () => 5;\n",
		"client/js/a.test.mjs": nodeTest("ends", "while (five() !== 5) {}")})
	code, out := judge(repo, "HEAD", "", 10*time.Second)
	if code != 0 || !strings.Contains(out, "| fail | pass |") {
		t.Fatalf("exit %d\n%s", code, out)
	}
}

const browserTest = "//go:build e2e\n\npackage e2e\n\nimport (\n\t\"testing\"\n\n\t\"example.test/m/sum\"\n)\n\nfunc TestPage(t *testing.T) {\n\tif sum.Add(2, 3) != 5 {\n\t\tt.Fatal(\"blank page\")\n\t}\n}\n"

func TestBrowserTestsAreTheLastResort(t *testing.T) {
	t.Setenv("GOSX_E2E_CHROME", "/bin/true")
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "e2e/page_test.go": browserTest, "sum/add_test.go": addTest})
	if out := expect(t, repo, 0, "| `sum.TestAdd` | fail | pass |"); strings.Contains(out, "e2e.TestPage` |") {
		t.Errorf("a browser test ran although another test proves the fix:\n%s", out)
	}
	if err := os.Remove(filepath.Join(repo, "sum/add_test.go")); err != nil {
		t.Fatal(err)
	}
	expect(t, repo, 0, "| `e2e.TestPage` | fail | pass |")
}

func TestBrowserTestsWithoutChrome(t *testing.T) {
	bin := t.TempDir()
	for _, name := range []string{"go", "git"} {
		path, err := exec.LookPath(name)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(path, filepath.Join(bin, name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, env := range []string{"GOSX_E2E_CHROME", "PLAYWRIGHT_CHROMIUM_EXECUTABLE", "CHROME_PATH"} {
		t.Setenv(env, "")
	}
	t.Setenv("PATH", bin)
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "e2e/page_test.go": browserTest})
	expect(t, repo, 1, "Not run", "go test -tags e2e ./e2e -run '^(TestPage)$' -count=1")
}

func TestFixTitles(t *testing.T) {
	ask := func(title string) bool {
		var ev event
		ev.PullRequest.Title = title
		done, _, _ := gate(ev)
		return !done
	}
	for _, title := range []string{"Fixes #12: Add subtracts", "Fixed Add", "Bug fix: x", "bugfix(sum): x", "hotfix: x", "[fix] Add", "fix(a)!: b", "(bug-fix) b",
		"fix(route): x", "Fixed crash in x", "fix: x", "bugfix: x", "Fix",
		"fix: stop fixed timestep drift"} {
		if !ask(title) {
			t.Errorf("%q names a fix", title)
		}
	}
	for _, title := range []string{"add: fixtures", "fixture: refresh", "prefix routes", "update(deps): x",
		"Fixed timestep loop for physics", "Fixed time step for rooms", "Fixed-point maths for netplay", "fix-ups for route"} {
		if ask(title) {
			t.Errorf("%q does not name a fix", title)
		}
	}
}

func TestWaiverReasonCannotCommandTheRunner(t *testing.T) {
	path := filepath.Join(t.TempDir(), "event.json")
	body := `{"pull_request":{"title":"fix: y","body":"No regression test: needs a host\r::error::##[add-mask]x","labels":[{"name":"no-regression-test"}]}}`
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	code, err := run(options{}, path, &out)
	got := out.String()
	if code != 0 || err != nil || strings.ContainsAny(got, "\r") || strings.Contains(got, "::") || strings.Contains(got, "##[") {
		t.Fatalf("%d %v %q", code, err, got)
	}
}

// A shallow clone must share its objects too: git clone would copy them all.
// Tags are there as well.
func TestCheckoutsOfAShallowClone(t *testing.T) {
	t.Parallel()
	origin, write := fixture(t)
	write(map[string]string{"sum/note.txt": "second commit\n"})
	commit(t, origin)
	repo := filepath.Join(t.TempDir(), "shallow")
	for _, args := range [][]string{{"clone", "--quiet", "--depth=1", "file://" + origin, repo}, {"-C", repo, "tag", "v0.1.0"}} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	if err := writeFile(filepath.Join(repo, "sum/sum.go"), []byte(fixedSum), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := writeFile(filepath.Join(repo, "sum/add_test.go"), []byte(`package sum

import (
	"os"
	"os/exec"
	"testing"
)

func TestAdd(t *testing.T) {
	if _, err := os.Stat("../.git/objects/info/alternates"); err != nil {
		t.Skip("the objects were copied")
	}
	if out, err := exec.Command("git", "rev-parse", "v0.1.0").CombinedOutput(); err != nil {
		t.Skip(string(out))
	}
	if Add(2, 3) != 5 {
		t.Fatal(Add(2, 3))
	}
}
`), 0o644); err != nil {
		t.Fatal(err)
	}
	expect(t, repo, 0, "| `sum.TestAdd` | fail | pass |")
}

func TestDeletedRedNodeTestIsNamed(t *testing.T) {
	t.Parallel()
	repo, write := nodeFixture(t)
	write(map[string]string{"client/js/a.test.mjs": nodeTest("is five", "assert.equal(five(), 5);")})
	commit(t, repo)
	if err := os.Remove(filepath.Join(repo, "client/js/a.test.mjs")); err != nil {
		t.Fatal(err)
	}
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": addTest})
	expect(t, repo, 1, "removes `client/js/a.test.mjs: is five`, which fails on the base")
}

func TestReportStaysReadable(t *testing.T) {
	r := report{}
	for i := range 40 {
		r.rows = append(r.rows, row{test: fmt.Sprint("sum.Test", i), base: failed, change: passed, baseOutput: "why"})
	}
	if got := strings.Count(r.markdown(), "~~~text"); got != 10 {
		t.Errorf("%d blocks of output, want 10", got)
	}
	if got := (&goPackage{rel: "."}).label("TestRoot"); got != "TestRoot" {
		t.Errorf("a test of the root package reads %q", got)
	}
}

// The reports these tests make do not belong in the summary of the CI job that
// runs them.
func TestMain(m *testing.M) {
	os.Unsetenv("GITHUB_STEP_SUMMARY")
	os.Exit(m.Run())
}
