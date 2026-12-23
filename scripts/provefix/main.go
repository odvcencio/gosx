// Command provefix checks that a fix has a test that failed before it. It runs
// the tests a change adds or edits on a checkout of the base commit and on a
// checkout of the change, and needs at least one of them to fail on the base and
// all of them to pass with the change. It prints a Markdown table for the pull
// request.
//
//	go run ./scripts/provefix -base origin/main
//	go run ./scripts/provefix -base <commit>^ -head <commit>
//	go run ./scripts/provefix -event "$GITHUB_EVENT_PATH" -head <commit>
//
// Without -head the change is the working tree, uncommitted files included.
// With -event it reads a pull request event: it runs only when the title says
// that it is a fix, and the label "no-regression-test" waives the proof if the
// pull request text gives a reason.
//
// Exit 0: proven, waived or not needed. Exit 1: no proof. Exit 2: could not run.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"time"
)

const waiverLabel = "no-regression-test"

var (
	fixTitle = regexp.MustCompile(`(?i)^\s*(?:[\[(]?wip[\])]?:?\s*)?[\[(]?\s*(?:fix(?:es|ed|ing)?|bug[ -]?fix(?:es)?|hotfix(?:es)?)(?:$|[^\w-])`)
	// "Fixed timestep" names a part of an engine, not a repair.
	fixedStep    = regexp.MustCompile(`(?i)^\W*(?:wip\W+)?fixed[ -]time[ -]?step`)
	htmlComment  = regexp.MustCompile(`(?s)<!--.*?-->`)
	waiverReason = regexp.MustCompile(`(?im)^[\s>*-]*no regression test:[ \t]*(.*)$`)
)

type event struct {
	PullRequest struct {
		Title  string `json:"title"`
		Body   string `json:"body"`
		Labels []struct {
			Name string `json:"name"`
		} `json:"labels"`
		Base struct {
			SHA string `json:"sha"`
		} `json:"base"`
	} `json:"pull_request"`
}

type options struct {
	repo, base, head string
	timeout          time.Duration
}

func main() {
	var opts options
	var eventPath string
	flag.StringVar(&opts.repo, "repo", ".", "repository root")
	flag.StringVar(&opts.base, "base", "", "base commit or branch; the merge base with the change is used")
	flag.StringVar(&opts.head, "head", "", "commit that holds the change (default: the working tree)")
	flag.StringVar(&eventPath, "event", "", "pull request event file")
	flag.DurationVar(&opts.timeout, "timeout", 4*time.Minute, "limit for each test run")
	flag.Parse()

	code, err := run(opts, eventPath, os.Stdout)
	if err != nil {
		fmt.Fprintln(os.Stderr, "provefix:", safe(err.Error()))
	}
	os.Exit(code)
}

// safe keeps text from the pull request and from its tests from reaching the
// CI runner as a command.
func safe(s string) string {
	s = strings.ReplaceAll(s, "\r", " ")
	for strings.Contains(s, "::") {
		s = strings.ReplaceAll(s, "::", ": :")
	}
	return strings.ReplaceAll(s, "##[", "## [")
}

func run(opts options, eventPath string, out io.Writer) (int, error) {
	if eventPath != "" {
		data, err := os.ReadFile(eventPath)
		if err != nil {
			return 2, err
		}
		var ev event
		if err := json.Unmarshal(data, &ev); err != nil {
			return 2, fmt.Errorf("read event: %w", err)
		}
		if done, code, message := gate(ev); done {
			fmt.Fprintln(out, safe(message))
			return code, nil
		}
		if opts.base == "" {
			opts.base = ev.PullRequest.Base.SHA
		}
	}
	if opts.base == "" {
		return 2, fmt.Errorf("set -base, for example -base origin/main (make prove-fix BASE=origin/main)")
	}
	report, err := prove(opts)
	if err != nil {
		return 2, err
	}
	text := safe(report.markdown())
	fmt.Fprint(out, text)
	if summary := os.Getenv("GITHUB_STEP_SUMMARY"); summary != "" {
		f, err := os.OpenFile(summary, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		if err != nil {
			return 2, err
		}
		defer f.Close()
		fmt.Fprint(f, text)
	}
	if _, ok := report.verdict(); !ok {
		return 1, nil
	}
	return 0, nil
}

// gate decides from the pull request whether there is anything to run.
func gate(ev event) (done bool, code int, message string) {
	pr := ev.PullRequest
	if !fixTitle.MatchString(pr.Title) || fixedStep.MatchString(pr.Title) {
		return true, 0, `provefix: the title does not start with "fix:", so no proof is asked for. If it fixes a bug, start the title with "fix:".`
	}
	for _, label := range pr.Labels {
		if label.Name != waiverLabel {
			continue
		}
		m := waiverReason.FindStringSubmatch(htmlComment.ReplaceAllString(pr.Body, ""))
		if m != nil {
			reason := strings.TrimSpace(m[1])
			if len(strings.Fields(reason)) >= 3 {
				return true, 0, fmt.Sprintf("provefix: waived by the label %q. Reason: %s", waiverLabel, reason)
			}
		}
		return true, 1, fmt.Sprintf("provefix: the label %q needs a reason. Add this line to the pull request text:\n"+
			"  No regression test: <why no test can fail on the base code>", waiverLabel)
	}
	return false, 0, ""
}
