package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Each case here is a good change the gate once refused, or a change that proves
// nothing and once passed.

const fiveFixed = "export const five = () => 5;\n"

func TestNegatedBuildTagStillRuns(t *testing.T) {
	t.Parallel()
	for _, tags := range []string{"!tinygo", "!tinygo && !js"} {
		repo, write := fixture(t)
		write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": "//go:build " + tags + "\n\n" + addTest})
		expect(t, repo, 0, "| `sum.TestAdd` | fail | pass |")
	}
}

func TestFailedAssertOnAnObjectWithFunctions(t *testing.T) {
	t.Parallel()
	repo, write := nodeFixture(t)
	write(map[string]string{"client/js/src/five.mjs": fiveFixed,
		"client/js/a.test.mjs": nodeTest("same page", "const page = { open() {} }; assert.equal(five() === 5 ? page : { open() {} }, page);") +
			"test(\"after it\", () => { assert.equal(five(), 5); });\n"})
	expect(t, repo, 0, "| `client/js/a.test.mjs: same page` | fail | pass |", "| `client/js/a.test.mjs: after it` | fail | pass |")
}

func TestNodeModulesStayInsideTheCheckout(t *testing.T) {
	t.Parallel()
	repo, write := nodeFixture(t)
	write(map[string]string{"client/runtime/node_modules/pkg/x.txt": "x\n", "client/js/src/five.mjs": fiveFixed,
		"client/js/a.test.mjs": "import fs from \"node:fs\";\n" + nodeTest("local packages",
			"assert.equal(five(), 5); assert.ok(fs.realpathSync(\"client/runtime/node_modules/pkg/x.txt\").startsWith(fs.realpathSync(\".\")));")})
	expect(t, repo, 0, "| `client/js/a.test.mjs: local packages` | fail | pass |")
}

// A git hook or `git rebase --exec` sets GIT_DIR, and it wins over git -C.
func TestGitVariablesOfAHookAreIgnored(t *testing.T) {
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": addTest})
	state := func() string {
		var all string
		for _, args := range [][]string{{"rev-parse", "HEAD"}, {"symbolic-ref", "HEAD"}, {"status", "--porcelain"}} {
			cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
			cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME")}
			out, err := cmd.Output()
			if err != nil {
				t.Fatal(err)
			}
			all += string(out)
		}
		return all
	}
	before := state()
	t.Setenv("GIT_DIR", filepath.Join(repo, ".git"))
	t.Setenv("GIT_INDEX_FILE", filepath.Join(repo, ".git", "index"))
	code, out := judge(repo, "HEAD", "", time.Minute)
	if after := state(); after != before {
		t.Fatalf("the repository changed:\n%s\nwas:\n%s\n%s", after, before, out)
	}
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out)
	}
}

func TestAuthorGitSettingsDoNotStopTheGate(t *testing.T) {
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": addTest})
	hooks := t.TempDir()
	if err := writeFile(filepath.Join(hooks, "reference-transaction"), []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(t.TempDir(), "gitconfig")
	if err := writeFile(config, []byte("[core]\n\thooksPath = "+hooks+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", config)
	t.Setenv("GIT_DEFAULT_HASH", "sha256")
	expect(t, repo, 0, "PROVEN")
}

// The base lacks what init needs, so the gate takes init out. A test that then
// fails only for that reason shows nothing.
func TestCodeRemovedFromTheBaseIsNoProof(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/round.go": "package sum\n\nfunc Round(a int) int { return a }\n",
		"sum/init_test.go": `package sum

import "testing"

var ready bool

func init() { ready = Round(1) == 1 }

func TestReady(t *testing.T) {
	if !ready {
		t.Fatal("not set up")
	}
}
`})
	expect(t, repo, 1, "does not build", "NO PROOF")
}

func TestRedTestSwitchedOffIsNamed(t *testing.T) {
	t.Parallel()
	red := strings.Replace(addTest, "TestAdd", "TestRed", 1)
	for name, files := range map[string]map[string]string{
		"ignore tag":   {"sum/red_test.go": "//go:build ignore\n\n" + red},
		"other system": {"sum/red_test.go": "package sum\n", "sum/red_windows_test.go": red},
	} {
		repo, write := fixture(t)
		write(map[string]string{"sum/red_test.go": red})
		commit(t, repo)
		write(files)
		write(map[string]string{"sum/sum.go": fixedSum, "sum/new_test.go": strings.Replace(addTest, "TestAdd", "TestNew", 1)})
		if code, out := judge(repo, "HEAD", "", time.Minute); code != 1 || !strings.Contains(out, "removes or skips a test that fails on the base") {
			t.Errorf("%s: exit %d\n%s", name, code, out)
		}
	}
}

// A second hang says nothing new, and each one costs the whole limit.
func TestHangOnTheBaseRunsOnce(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	counter := filepath.Join(t.TempDir(), "runs")
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": `package sum

import (
	"os"
	"testing"
	"time"
)

func TestAdd(t *testing.T) {
	if Add(2, 3) != 5 {
		f, _ := os.OpenFile(` + strconv.Quote(counter) + `, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		f.WriteString(".")
		time.Sleep(time.Hour)
	}
}
`})
	code, out := judge(repo, "HEAD", "", 15*time.Second)
	runs, _ := os.ReadFile(counter)
	if code != 0 || len(runs) != 1 {
		t.Fatalf("exit %d, %d runs on the base\n%s", code, len(runs), out)
	}
}

func TestKilledGoCommandSaysSo(t *testing.T) {
	real, err := exec.LookPath("go")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	script := "#!/bin/sh\n[ \"$1\" = test ] && kill -9 $$\nexec " + real + " \"$@\"\n"
	if err := writeFile(filepath.Join(bin, "go"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": addTest})
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	if code, out := judge(repo, "HEAD", "", time.Minute); code != 2 || !strings.Contains(out, "signal: killed") {
		t.Fatalf("exit %d\n%s", code, out)
	}
}

func TestSlowBrowserTestKeepsItsFirstResult(t *testing.T) {
	old := browserBudget
	browserBudget = 14 * time.Second
	t.Cleanup(func() { browserBudget = old })
	t.Setenv("GOSX_E2E_CHROME", "/bin/true")
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum,
		"e2e/page_test.go": strings.Replace(strings.Replace(browserTest, "\"testing\"", "\"testing\"\n\t\"time\"", 1),
			"{\n\tif", "{\n\ttime.Sleep(5 * time.Second)\n\tif", 1)})
	expect(t, repo, 0, "| `e2e.TestPage` | fail | pass |", "not repeated")
}

// A test that fails now and then, and that the change did not edit, must not
// block the change.
func TestOldFlakyTestDoesNotBlock(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	counter := filepath.Join(t.TempDir(), "runs")
	flaky := `package sum

import (
	"os"
	"testing"
)

func TestOld(t *testing.T) {
	data, _ := os.ReadFile(` + strconv.Quote(counter) + `)
	data = append(data, '.')
	if err := os.WriteFile(` + strconv.Quote(counter) + `, data, 0o644); err != nil || len(data) == 1 {
		t.Fatal("unlucky")
	}
}
`
	write(map[string]string{"sum/flaky_test.go": flaky})
	commit(t, repo)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": addTest, "sum/flaky_test.go": "// note\n" + flaky})
	expect(t, repo, 0, "PROVEN", "`sum.TestOld` is flaky")
}

func TestRepairsOutsideProductBehaviour(t *testing.T) {
	t.Parallel()
	for name, files := range map[string]map[string]string{
		"package.json":    {"client/runtime/package.json": "{}\n", "client/runtime/package-lock.json": "{}\n"},
		"type settings":   {"client/runtime/tsconfig.json": "{}\n"},
		"budgets":         {"perf/budgets/wire.json": "{}\n"},
		"documentation":   {"examples/gosx-docs/app/docs/routing/page.gsx": "package routing\n"},
		"Go doc comments": {"sum/data.go": "// Package sum adds.\npackage sum\n\n// Name is the name.\nconst Name = \"sum\"\n"},
	} {
		repo, write := fixture(t)
		write(files)
		if code, out := judge(repo, "HEAD", "", time.Minute); code != 0 || !strings.Contains(out, "nothing to prove") && !strings.Contains(out, "dependencies") {
			t.Errorf("%s: exit %d\n%s", name, code, out)
		}
	}
	repo, write := fixture(t)
	write(map[string]string{"sum/data.go": "//go:build !tinygo\n\npackage sum\n\nconst Name = \"sum\"\n"})
	expect(t, repo, 1, "If this is not a bug fix")
}

func TestManyTestsOfNewCodeDoNotHideTheProof(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	tests := addTest
	for i := range 130 {
		tests += "\nfunc TestMore" + strconv.Itoa(i) + "(t *testing.T) {\n\tif Double(1) != 2 {\n\t\tt.Fatal()\n\t}\n}\n"
	}
	write(map[string]string{"sum/sum.go": fixedSum, "sum/double.go": "package sum\n\nfunc Double(a int) int { return 2 * a }\n",
		"sum/add_test.go": tests})
	expect(t, repo, 0, "| `sum.TestAdd` | fail | pass |", "PROVEN. 1 test(s)")
}

func TestMovedNodeTestIsNotRemoved(t *testing.T) {
	t.Parallel()
	repo, write := nodeFixture(t)
	other := nodeTest("is a number", "assert.equal(typeof five(), \"number\");")
	write(map[string]string{"client/js/a.test.mjs": other})
	commit(t, repo)
	write(map[string]string{"client/js/src/five.mjs": fiveFixed, "client/js/a.test.mjs": nodeTest("is five", "assert.equal(five(), 5);"),
		"client/js/b.test.mjs": other})
	if out := expect(t, repo, 0, "PROVEN"); strings.Contains(out, "removes") {
		t.Errorf("a moved test is not removed:\n%s", out)
	}
}

// A red test that now passes is the proof, also when the change edits other tests.
func TestRepairedRedTestBesideAnEditedTest(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/add_test.go": addTest})
	commit(t, repo)
	write(map[string]string{"sum/sum.go": fixedSum,
		"sum/other_test.go": "package sum\n\nimport \"testing\"\n\nfunc TestOther(t *testing.T) {}\n"})
	expect(t, repo, 0, "| `sum.TestAdd` | fail | pass |", "PROVEN")
}

func TestRedTestMadeHarmlessIsNamed(t *testing.T) {
	t.Parallel()
	red := strings.Replace(addTest, "TestAdd", "TestRed", 1)
	repo, write := fixture(t)
	write(map[string]string{"sum/red_test.go": red})
	commit(t, repo)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/red_test.go": strings.Replace(red, "{\n", "{\n\tif Add(1, 1) != 0 {\n\t\treturn\n\t}\n", 1),
		"sum/new_test.go": strings.Replace(addTest, "TestAdd", "TestNew", 1)})
	expect(t, repo, 0, "`sum.TestRed`, which fails on the base before this change edits it")
}

func TestPathTurnsFromFileToFolder(t *testing.T) {
	t.Parallel()
	for _, order := range [][2]string{{"sum/testdata/bill", "sum/testdata/bill/eur"}, {"sum/testdata/bill/eur", "sum/testdata/bill"}} {
		repo, write := fixture(t)
		write(map[string]string{order[0]: "1\n"})
		commit(t, repo)
		if err := os.RemoveAll(filepath.Join(repo, "sum/testdata/bill")); err != nil {
			t.Fatal(err)
		}
		write(map[string]string{order[1]: "2\n", "sum/sum.go": fixedSum, "sum/add_test.go": addTest})
		expect(t, repo, 0, "PROVEN")
	}
}

func TestPartialCloneSaysWhatToDo(t *testing.T) {
	t.Parallel()
	origin, write := fixture(t)
	for _, args := range [][]string{{"config", "uploadpack.allowFilter", "true"}, {"checkout", "-qb", "work"}} {
		if out, err := exec.Command("git", append([]string{"-C", origin}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	base := commit(t, origin)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/data.go": "package sum\n\nconst Name = \"sum\" // new\n", "sum/add_test.go": addTest})
	commit(t, origin)
	write(map[string]string{"sum/old_test.go": "package sum\n"})
	commit(t, origin)
	write(map[string]string{"sum/sum.go": fixedSum + "\n// later\n", "sum/data.go": "package sum\n\nconst Name = \"sum\"\n"})
	head := commit(t, origin)
	repo := filepath.Join(t.TempDir(), "partial")
	if out, err := exec.Command("git", "clone", "--quiet", "--filter=blob:none", "file://"+origin, repo).CombinedOutput(); err != nil {
		t.Fatalf("clone: %v: %s", err, out)
	}
	if code, out := judge(repo, base, head, time.Minute); code != 2 || !strings.Contains(out, "full clone") {
		t.Fatalf("exit %d\n%s", code, out)
	}
}

func TestMoreTitlesNameAFix(t *testing.T) {
	for _, title := range []string{"Fixing the total", "Bug fixes: totals", "bugfixes for totals", "Hotfixes for totals", "WIP: fix total", "[WIP] Fixes x"} {
		var ev event
		ev.PullRequest.Title = title
		if done, _, _ := gate(ev); done {
			t.Errorf("%q names a fix", title)
		}
	}
	var ev event
	ev.PullRequest.Title = "price: fix Total"
	if _, _, message := gate(ev); !strings.Contains(message, `does not start with "fix:"`) {
		t.Errorf("message = %q", message)
	}
}

// The gate has only the standard compiler, so it cannot run a TinyGo test.
func TestTinyGoOnlyTestIsNotRun(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	only := "//go:build tinygo\n\npackage sum\n\nimport \"testing\"\n\nfunc TestTiny(t *testing.T) { t.Fatal(\"needs TinyGo\") }\n"
	write(map[string]string{"sum/tiny_test.go": only})
	commit(t, repo)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": addTest, "sum/tiny_test.go": strings.Replace(only, "needs TinyGo", "needs TinyGo here", 1)})
	expect(t, repo, 0, "Not judged: `sum.TestTiny` needs TinyGo", "PROVEN")
}

// Only an edit by the author is worth a second look.
func TestUntouchedRedTestIsNotCalledEdited(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/red_test.go": "package sum\n\nimport \"testing\"\n\nfunc TestRed(t *testing.T) { t.Fatal(\"red\") }\n"})
	commit(t, repo)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": addTest})
	if out := expect(t, repo, 0, "PROVEN"); strings.Contains(out, "TestRed") {
		t.Errorf("a test the change does not edit is named:\n%s", out)
	}
}

// With the standard compiler a TinyGo test can still show the fix, and a test
// that the change breaks stays broken behind the tinygo tag.
func TestTinyGoTestStillJudgesTheChange(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": "//go:build tinygo\n\n" + addTest})
	expect(t, repo, 0, "| `sum.TestAdd` | fail | pass |", "PROVEN")
	old, err := os.ReadFile(filepath.Join(repo, "sum/old_test.go"))
	if err != nil {
		t.Fatal(err)
	}
	write(map[string]string{"sum/data.go": "package sum\n\nconst Name = \"broken\"\n", "sum/old_test.go": "//go:build tinygo\n\n" + string(old)})
	expect(t, repo, 1, "do not pass with the change: `sum.TestName`")
}

// A golden file or a helper can turn a red test green as well as an edit of the test.
func TestEditOfSharedTestDataIsNamed(t *testing.T) {
	t.Parallel()
	red := "package sum\n\nimport \"testing\"\n\nfunc TestRed(t *testing.T) {\n\tif Add(0, 0) != want {\n\t\tt.Fatal(\"red\")\n\t}\n}\n"
	repo, write := fixture(t)
	write(map[string]string{"sum/want_test.go": "package sum\n\nconst want = 99\n", "sum/red_test.go": red})
	commit(t, repo)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": addTest, "sum/want_test.go": "package sum\n\nconst want = 0\n"})
	expect(t, repo, 0, "Check the edit of `sum.TestRed`", "PROVEN")
}
