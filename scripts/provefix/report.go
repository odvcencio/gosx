package main

import (
	"fmt"
	"strings"
	"time"
)

const maxBlocks = 10 // of test output in one report

type result string

const (
	passed  result = "pass"
	failed  result = "fail"
	skipped result = "skip"
	noBuild result = "does not build"
	notRun  result = "did not run"
	flaky   result = "flaky"
)

type row struct {
	test               string
	base, change       result
	edited, race       bool
	cut                bool   // the base run reached its limit; a second hang says nothing new
	output, baseOutput string // why it failed

	pkg        *goPackage // how to run a Go test again
	name, file string     // the Go test name, or the Node test file
}

// fixes reports whether the test shows the fix.
func (r row) fixes() bool { return r.base == failed && r.change == passed }

// confirm keeps a proof only when another run agrees with the first one.
func (r *row) confirm(base, change result, output string) {
	if !r.fixes() {
		return
	}
	if base != failed && base != "" {
		r.base = flaky
	}
	if change != passed {
		r.change, r.output = flaky, output
	}
	if base == "" || change == "" {
		r.change = notRun
	}
}

type goneTest struct {
	test, how, output string
	red               bool
}

type report struct {
	base, head  string
	nothing     string // why there is nothing to run
	rows        []row
	gone        []goneTest
	notes       []string
	existing    bool // no test changed, so the existing ones ran
	checked     []string
	browserLeft []string // commands for browser tests that could not run
	browserLate []string // browser tests the budget left no time for
	limit       time.Duration
}

func (r report) proven() bool {
	for _, row := range r.rows {
		if row.fixes() {
			return true
		}
	}
	return false
}

const twoWays = `Two ways out: write a test that uses only what already exists on the base and fails there, or ask a maintainer ` +
	`for the label "no-regression-test" and add the line "No regression test: <reason>" to the pull request text. ` +
	`If this is not a bug fix, start the title with docs:, update: or refactor:.`

// verdict applies the rule: every test passes with the change, at least one
// failed on the base, and no test that was red is removed or skipped. A test
// that does not build on the base is no proof: it shows new code, not a bug.
func (r report) verdict() (string, bool) {
	if r.nothing != "" {
		return r.nothing, true
	}
	var red, broken, late, unbuilt, unsteady []string
	proofs := 0
	for _, g := range r.gone {
		if g.red {
			red = append(red, "`"+cell(g.test)+"`")
		}
	}
	for _, row := range r.rows {
		name := "`" + cell(row.test) + "`"
		switch {
		case row.fixes():
			proofs++
		case row.base == flaky || row.change == flaky:
			unsteady = append(unsteady, name)
		case row.change == notRun:
			late = append(late, name)
		case (row.change == failed || row.change == noBuild) && (row.edited || row.base != failed):
			broken = append(broken, name)
		case row.base == noBuild && row.change == passed && row.edited:
			unbuilt = append(unbuilt, name)
		}
	}
	list := func(names []string) string { return strings.Join(names, ", ") }
	var stopped []string
	if len(broken) > 0 {
		stopped = append(stopped, "These tests do not pass with the change: "+list(broken)+". Their output is above. Fix them first.")
	}
	if len(late) > 0 {
		stopped = append(stopped, fmt.Sprintf("These tests had no turn: %s. The run stopped early, at the limit of %s for each run or at a crash in an earlier test.",
			list(late), r.limit))
	}
	switch {
	case len(red) > 0:
		return "NO PROOF. This change removes or skips a test that fails on the base: " + list(red) +
			". Keep the test and change the code until it passes.", false
	case len(stopped) > 0:
		return "NO PROOF. " + strings.Join(stopped, " "), false
	case proofs > 0:
		return fmt.Sprintf("PROVEN. %d test(s) fail on the base and pass with the change.", proofs), true
	case len(r.browserLate) > 0:
		return fmt.Sprintf("NO PROOF. These browser tests had no turn within the limit of %s for browser tests: %s. ", browserBudget,
			list(r.browserLate)) + "A faster test can show the fix. " + twoWays, false
	case len(unsteady) > 0:
		return "NO PROOF. These tests are flaky: they did not give the same result on every run: " + list(unsteady) +
			". Make each fail on every run of the base and pass on every run with the change.", false
	case len(unbuilt) > 0:
		return "NO PROOF. These tests do not build or load on the base, so they do not show the bug: " + list(unbuilt) + ". " + twoWays, false
	case r.existing:
		where := "no Go package with tests holds the changed code"
		if len(r.checked) > 0 {
			where = "no existing Go test of " + list(r.checked) + " went from fail to pass"
		}
		where += " (Node tests are not tried unless the change edits them)"
		return "NO PROOF. The change edits product code but no test changed, and " + where +
			". Add a test that fails without the fix. " + twoWays, false
	case len(r.rows) == 0:
		return "NO PROOF. No test that the change adds or edits gave a proof here. Add a test that fails without the fix. " + twoWays, false
	}
	return "NO PROOF. No test failed on the base. Add a test that calls the old behaviour and fails without the fix. " + twoWays, false
}

func cell(s string) string {
	return strings.NewReplacer("|", `\|`, "`", "'", "\n", " ").Replace(s)
}

// block shows test output as text that cannot end its own block.
func block(b *strings.Builder, title, output string) {
	if output != "" {
		fmt.Fprintf(b, "%s\n\n~~~text\n%s\n~~~\n\n", title, strings.ReplaceAll(output, "~~~", "~ ~ ~"))
	}
}

func (r report) markdown() string {
	var b strings.Builder
	verdict, _ := r.verdict()
	if r.nothing != "" {
		return "provefix: " + verdict + "\n"
	}
	head := "the working tree"
	if r.head != "" {
		head = "`" + short(r.head) + "`"
	}
	fmt.Fprintf(&b, "### Proof that the change does what it says\n\nBase `%s`, change %s.\n\n", short(r.base), head)
	for _, g := range r.gone {
		on := ""
		if g.red {
			on = ", which fails on the base"
		}
		fmt.Fprintf(&b, "**The change %s `%s`%s.**\n\n", g.how, cell(g.test), on)
	}
	if len(r.rows) > 0 {
		b.WriteString("| Test | Base | Change |\n|---|---|---|\n")
		var both []string
		for _, row := range r.rows {
			with := ""
			if row.race {
				with = " (with -race)"
			}
			fmt.Fprintf(&b, "| `%s`%s | %s | %s |\n", cell(row.test), with, row.base, row.change)
			if row.base == passed && row.change == passed {
				both = append(both, "`"+cell(row.test)+"`")
			}
		}
		b.WriteString("\n")
		if len(both) > 0 {
			fmt.Fprintf(&b, "Passed on both sides, so they do not prove the fix: %s.\n\n", strings.Join(both, ", "))
		}
	}
	for _, note := range r.notes {
		fmt.Fprintf(&b, "- %s\n", note)
	}
	if len(r.notes) > 0 {
		b.WriteString("\n")
	}
	shown := 0 // a large change must not bury the verdict in output
	show := func(title, output string) {
		if output != "" && shown < maxBlocks {
			shown++
			block(&b, title, output)
		}
	}
	for _, g := range r.gone {
		if g.red {
			show("`"+cell(g.test)+"` on the base:", g.output)
		}
	}
	for _, row := range r.rows {
		if row.change == failed || row.change == flaky || row.change == noBuild {
			show("`"+cell(row.test)+"` with the change:", row.output)
		}
	}
	for _, row := range r.rows {
		if row.fixes() {
			show("`"+cell(row.test)+"` on the base, which should be the bug:", row.baseOutput)
		}
	}
	fmt.Fprintf(&b, "%s\n", verdict)
	return b.String()
}

func short(ref string) string {
	if len(ref) == 40 {
		return ref[:10]
	}
	return ref
}
