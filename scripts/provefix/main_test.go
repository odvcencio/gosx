package main

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func fixture(t *testing.T) (string, func(map[string]string)) {
	t.Helper()
	repo := t.TempDir()
	write := func(files map[string]string) {
		t.Helper()
		for name, body := range files {
			if err := writeFile(filepath.Join(repo, name), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	write(map[string]string{
		"go.mod":      "module example.test/m\n\ngo 1.24\n",
		"sum/sum.go":  "package sum\n\nfunc Add(a, b int) int { return a - b }\n",
		"sum/data.go": "package sum\n\nconst Name = \"sum\"\n",
		"sum/old_test.go": "package sum\n\nimport \"testing\"\n\nfunc TestName(t *testing.T) {\n" +
			"\tif Name != \"sum\" {\n\t\tt.Fatal(Name)\n\t}\n}\n",
	})
	for _, args := range [][]string{
		{"init", "-q"}, {"config", "user.email", "test@example.invalid"}, {"config", "user.name", "Test"}, {"config", "commit.gpgsign", "false"},
		{"add", "-A"}, {"commit", "-qm", "base"},
	} {
		if out, err := exec.Command("git", append([]string{"-C", repo}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	return repo, write
}

const fixedSum = "package sum\n\nfunc Add(a, b int) int { return a + b }\n"

const addTest = `package sum

import "testing"

func TestAdd(t *testing.T) {
	if Add(2, 3) != 5 {
		t.Fatal(Add(2, 3))
	}
}
`

func check(t *testing.T, repo string, wantCode int, want ...string) {
	t.Helper()
	var out strings.Builder
	code, err := run(options{repo: repo, base: "HEAD", timeout: 60e9}, "", &out)
	if code != wantCode {
		t.Fatalf("exit %d, want %d (err %v)\n%s", code, wantCode, err, out.String())
	}
	for _, w := range want {
		if !strings.Contains(out.String(), w) {
			t.Errorf("output lacks %q:\n%s", w, out.String())
		}
	}
}

func TestProofByFailingTest(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": addTest})
	check(t, repo, 0, "| `sum.TestAdd` | fail | pass |", "PROVEN. 1 test(s)")
}

func TestTestThatPassesOnBothSidesIsNoProof(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum, "sum/add_test.go": strings.Replace(addTest, "Add(2, 3) != 5", "Add(0, 0) != 0", 1)})
	check(t, repo, 1, "| `sum.TestAdd` | pass | pass |", "Passed on both sides", "`sum.TestAdd`", "NO PROOF. No test failed on the base")
}

func TestFailingWithTheChangeIsNoProof(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/add_test.go": addTest, "sum/data.go": "package sum\n\nconst Name = \"sum\" // the bug stays\n"})
	check(t, repo, 1, "do not pass with the change: `sum.TestAdd`")
}

func TestNoTestIsNoProof(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/sum.go": fixedSum})
	check(t, repo, 1, "no test changed", "no-regression-test")
}

const newSymbolTest = `package sum

import (
	"strconv"
	"testing"
)

func TestDouble(t *testing.T) {
	if got := strconv.Itoa(Double(2)); got != "4" {
		t.Fatal(got)
	}
}
`

// A behavioural test beside a test of a new symbol still runs on the base, and it decides.
func TestCompileFailureBesideOtherTests(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/double.go": "package sum\n\nfunc Double(a int) int { return 2 * a }\n",
		"sum/double_test.go": newSymbolTest, "sum/sum.go": fixedSum,
		"sum/add_test.go": strings.Replace(addTest, "Add(2, 3) != 5", "Add(0, 0) != 0", 1)})
	check(t, repo, 1, "| `sum.TestAdd` | pass | pass |", "| `sum.TestDouble` | does not build | pass |", "NO PROOF")
	write(map[string]string{"sum/add_test.go": addTest})
	check(t, repo, 0, "| `sum.TestAdd` | fail | pass |", "PROVEN. 1 test(s)")
}

func TestOnlyEditedTestsAreRows(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	old, err := os.ReadFile(filepath.Join(repo, "sum/old_test.go"))
	if err != nil {
		t.Fatal(err)
	}
	write(map[string]string{"sum/sum.go": fixedSum,
		"sum/old_test.go": string(old) + strings.TrimPrefix(addTest, "package sum\n\nimport \"testing\"\n")})
	var out strings.Builder
	if code, err := run(options{repo: repo, base: "HEAD", timeout: 60e9}, "", &out); code != 0 {
		t.Fatal(code, err, out.String())
	}
	if strings.Contains(out.String(), "TestName") {
		t.Errorf("unchanged test listed:\n%s", out.String())
	}
}

// The base checkout must hold the base version of a file a test reads at run
// time.
func TestBaseHoldsFilesReadAtRunTime(t *testing.T) {
	t.Parallel()
	repo, write := fixture(t)
	write(map[string]string{"sum/greeting.txt": "hello\n", "sum/read_test.go": `package sum

import (
	"os"
	"testing"
)

func TestGreeting(t *testing.T) {
	data, err := os.ReadFile("greeting.txt")
	if err != nil || string(data) != "hello\n" {
		t.Fatal(string(data), err)
	}
}
`})
	check(t, repo, 0, "| `sum.TestGreeting` | fail | pass |")
}

func TestNodeRows(t *testing.T) {
	old := []byte("test(\"kept\", () => {});\n")
	now := []byte("test(\"kept\", () => {});\ntest(\"new one\", () => {});\ntest('only passes', () => {});\n")
	files := []string{"client/js/a.test.ts"}
	side := func(second string) *nodeFile {
		var out []byte
		for _, event := range [][2]string{{"kept", "pass"}, {"new one", second}, {"only passes", "pass"}} {
			out = append(out, `{"kind":"`+event[1]+`","file":"/x/client/js/a.test.ts","name":"`+event[0]+`","nesting":0}`+"\n"...)
		}
		return parseNode(out, "/x", files)[files[0]]
	}
	rows := nodeRows(files[0], old, now, side("fail"), side("pass"))
	got := report{rows: rows}.markdown()
	if len(rows) != 2 || !strings.Contains(got, "new one` | fail | pass") || !strings.Contains(got, "PROVEN. 1 test(s)") {
		t.Fatalf("rows %v\n%s", rows, got)
	}
	broken := `{"kind":"fail","file":"/x/client/js/a.test.ts","name":"client/js/a.test.ts","nesting":0}`
	if parseNode([]byte(broken), "/x", files)[files[0]].loaded {
		t.Fatal("a file that cannot load must be reported")
	}
}

func TestEventGate(t *testing.T) {
	cases := []struct {
		name, title, body, label string
		done                     bool
		code                     int
	}{
		{name: "feature", title: "add(x): y", done: true},
		{name: "not the word fix", title: "fixtures: refresh", done: true},
		{name: "fix runs", title: "fix(scene): y"},
		{name: "waived", title: "fix: y", label: waiverLabel, body: "No regression test: needs a real Windows host", done: true},
		{name: "no reason", title: "fix: y", label: waiverLabel, body: "No regression test:\n", done: true, code: 1},
		{name: "reason in a comment", title: "fix: y", label: waiverLabel, body: "<!-- No regression test: say why here -->", done: true, code: 1},
	}
	for _, tc := range cases {
		var ev event
		ev.PullRequest.Title, ev.PullRequest.Body = tc.title, tc.body
		if tc.label != "" {
			ev.PullRequest.Labels = append(ev.PullRequest.Labels, struct {
				Name string `json:"name"`
			}{tc.label})
		}
		done, code, message := gate(ev)
		if done != tc.done || code != tc.code {
			t.Errorf("%s: done %v code %d %q", tc.name, done, code, message)
		}
	}
	if code, _ := run(options{}, "", io.Discard); code != 2 {
		t.Error("a missing base must be a usage error")
	}
}

func TestDropDeclsKeepsTheRestOfTheFile(t *testing.T) {
	src := []byte(newSymbolTest + "\nfunc TestKept(t *testing.T) {}\n")
	out, names := dropDecls(src, []int{9})
	if len(names) != 1 || names[0] != "TestDouble" {
		t.Fatal(names)
	}
	if got := string(out); !strings.Contains(got, "TestKept") || strings.Contains(got, "Double") {
		t.Fatalf("got:\n%s", got)
	}
	// The compiler then names the import that nothing uses.
	if out, _ = dropDecls(out, []int{4}); strings.Contains(string(out), `"strconv"`) || !strings.Contains(string(out), `"testing"`) {
		t.Fatalf("got:\n%s", out)
	}
	if rest, _ := dropDecls(src, []int{1}); rest != nil {
		t.Fatal("an error outside every declaration must drop the whole file")
	}
}
