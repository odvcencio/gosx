package main

import (
	"fmt"
	"strings"
)

type result string

const (
	passed  result = "pass"
	failed  result = "fail"
	skipped result = "skip"
	noBuild result = "does not build"
	notRun  result = "did not run"
)

type row struct {
	test         string
	base, change result
}

type report struct {
	base, head string
	rows       []row
	notes      []string
}

// verdict applies the rule: every test passes with the change, and at least one
// failed on the base. A test that does not build on the base counts only when
// no test at all could run there, because it shows new code, not a fixed bug.
func (r report) verdict() (string, bool) {
	if len(r.rows) == 0 {
		return "NO PROOF. The change adds or edits no test that can run here. Add a test that fails without the fix, " +
			`or ask a maintainer for the label "no-regression-test".`, false
	}
	var broken []string
	ran, proofs, unbuilt := 0, 0, 0
	for _, row := range r.rows {
		switch row.change {
		case failed, noBuild, notRun:
			broken = append(broken, "`"+row.test+"`")
		}
		if row.base == passed || row.base == failed {
			ran++
		}
		if row.change == passed && row.base == failed {
			proofs++
		}
		if row.change == passed && row.base == noBuild {
			unbuilt++
		}
	}
	switch {
	case len(broken) > 0:
		return "NO PROOF. These tests do not pass with the change: " + strings.Join(broken, ", ") + ". Fix them first.", false
	case proofs > 0:
		return fmt.Sprintf("PROVEN. %d test(s) fail on the base and pass with the change.", proofs), true
	case unbuilt > 0 && ran == 0:
		return fmt.Sprintf("PROVEN BY COMPILE FAILURE ONLY. %d test(s) do not build on the base and no other new test could run there. "+
			"This shows that the tests use new code, not that they catch a bug.", unbuilt), true
	}
	return "NO PROOF. No test failed on the base. Add a test that calls the old behaviour and fails without the fix, " +
		`or ask a maintainer for the label "no-regression-test".`, false
}

func cell(s string) string {
	return strings.NewReplacer("|", `\|`, "`", "'", "\n", " ").Replace(s)
}

func (r report) markdown() string {
	var b strings.Builder
	head := "the working tree"
	if r.head != "" {
		head = "`" + short(r.head) + "`"
	}
	fmt.Fprintf(&b, "### Proof that the change does what it says\n\nBase `%s`, change %s.\n\n", short(r.base), head)
	if len(r.rows) > 0 {
		b.WriteString("| Test | Base | Change |\n|---|---|---|\n")
		var both []string
		for _, row := range r.rows {
			fmt.Fprintf(&b, "| `%s` | %s | %s |\n", cell(row.test), row.base, row.change)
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
	verdict, _ := r.verdict()
	fmt.Fprintf(&b, "%s\n", verdict)
	return b.String()
}

func short(ref string) string {
	if len(ref) == 40 {
		return ref[:10]
	}
	return ref
}
