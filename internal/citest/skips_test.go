package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The fixture module has one test of each kind that a CI log must show.
func TestRunGoTestShowsFailuresAndSkips(t *testing.T) {
	module := t.TempDir()
	write := func(name, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(filepath.Join(module, name)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(module, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	header := "package p\n\nimport \"testing\"\n\n"
	write("go.mod", "module fixture\n\ngo 1.25\n")
	write("mixed/a_test.go", header+`func TestPass(t *testing.T) { t.Log("quiet pass") }
func TestFail(t *testing.T) { t.Run("sub", func(t *testing.T) { t.Error("loud failure") }) }
func TestNoBrowser(t *testing.T) { t.Log("looked on PATH"); t.Skip("Chrome not found") }
func TestNoReason(t *testing.T) { t.SkipNow() }
`)
	write("crash/b_test.go", header+`func TestCrash(t *testing.T) { t.Log("before the crash"); panic("boom") }
`)
	write("broken/c_test.go", header+`func TestBroken(t *testing.T) { undefinedName() }
`)
	write("clean/d_test.go", header+`func TestClean(t *testing.T) {}
`)
	t.Chdir(module)
	summary := filepath.Join(t.TempDir(), "summary.md")
	t.Setenv("GITHUB_STEP_SUMMARY", summary)
	t.Setenv("GOWORK", "off")
	t.Setenv("GOFLAGS", "")

	var out, errOut strings.Builder
	err := runGoTest("go", []string{"./..."}, &out, &errOut)
	if err == nil {
		t.Fatal("a run with failing packages succeeded")
	}
	for _, want := range []string{
		"loud failure", "--- FAIL: TestFail/sub", "panic: boom", "before the crash", "undefinedName",
		"ok  \tfixture/clean", "citest: 2 tests skipped", "1  Chrome not found", "fixture/mixed.TestNoBrowser", "1  no reason given",
	} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("output lacks %q", want)
		}
	}
	for _, unwanted := range []string{"quiet pass", "=== RUN", `"Action"`} {
		if strings.Contains(out.String(), unwanted) {
			t.Errorf("output without -v contains %q", unwanted)
		}
	}
	if page, err := os.ReadFile(summary); err != nil || !strings.Contains(string(page), "Chrome not found") {
		t.Errorf("the run summary lacks the skip: %q, %v", page, err)
	}

	out.Reset()
	if err := runGoTest("go", []string{"-v", "./clean"}, &out, &errOut); err != nil {
		t.Fatalf("a passing run failed: %v\n%s", err, errOut.String())
	}
	if !strings.Contains(out.String(), "--- PASS: TestClean") || strings.Contains(out.String(), "tests skipped") {
		t.Errorf("verbose output of a clean run:\n%s", out.String())
	}
	if t.Failed() {
		t.Logf("output:\n%s", out.String())
	}
}
