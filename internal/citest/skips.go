package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"sort"
	"strings"
)

// testEvent is one line of `go test -json`.
type testEvent struct {
	Action  string
	Package string
	Test    string
	Output  string
}

type skippedTest struct{ Package, Test, Reason string }

// runGoTest runs `go test` with args and prints what it prints: package results
// and failing tests, or everything with -v. Then it lists the skipped tests by
// reason. A skipped test counts as passed, so a job that loses its browser or
// compiler would otherwise stay green without a trace.
func runGoTest(goBinary string, args []string, stdout, stderr io.Writer) error {
	command := exec.Command(goBinary, append([]string{"test", "-json"}, args...)...)
	command.Stderr, command.Stdin = stderr, os.Stdin
	events, err := command.StdoutPipe()
	if err != nil {
		return err
	}
	if err := command.Start(); err != nil {
		return err
	}
	skipped, readErr := copyTestEvents(events, stdout, slices.Contains(args, "-v"))
	runErr := command.Wait()
	return errors.Join(runErr, readErr, reportSkips(stdout, skipped))
}

// copyTestEvents turns `go test -json` output back into text and returns the
// skipped tests. Lines that are not events pass through unchanged.
func copyTestEvents(events io.Reader, w io.Writer, verbose bool) ([]skippedTest, error) {
	type testKey struct{ pkg, name string }
	pending := map[testKey][]string{}
	var skipped []skippedTest
	print := func(lines ...string) {
		for _, line := range lines {
			io.WriteString(w, line)
		}
	}
	reader := bufio.NewReader(events)
	for {
		line, err := reader.ReadString('\n')
		var event testEvent
		if line != "" && json.Unmarshal([]byte(line), &event) != nil {
			print(line)
		}
		key := testKey{event.Package, event.Test}
		switch event.Action {
		case "output", "build-output":
			// Without -v, go test drops its "=== RUN" progress lines.
			if event.Test != "" && !strings.HasPrefix(event.Output, "=== ") {
				pending[key] = append(pending[key], event.Output)
			}
			if verbose || (event.Test == "" && event.Output != "PASS\n") {
				print(event.Output)
			}
		case "fail":
			for unfinished, lines := range pending {
				// A crash ends the package without a result for the tests that
				// were running, so print those with the package's own result.
				if unfinished == key || (event.Test == "" && unfinished.pkg == event.Package) {
					if !verbose {
						print(lines...)
					}
					delete(pending, unfinished)
				}
			}
		case "skip":
			if event.Test != "" {
				skipped = append(skipped, skippedTest{event.Package, event.Test, skipReason(pending[key])})
			}
			delete(pending, key)
		case "pass":
			delete(pending, key)
		}
		if err == io.EOF {
			return skipped, nil
		}
		if err != nil {
			return skipped, err
		}
	}
}

var testLogPrefix = regexp.MustCompile(`^\s*\S+\.go:\d+: `)

// skipReason returns the message a test passed to Skip: the last line it logged.
func skipReason(output []string) string {
	for _, line := range slices.Backward(output) {
		if testLogPrefix.MatchString(line) {
			return strings.TrimSpace(testLogPrefix.ReplaceAllString(line, ""))
		}
	}
	return "no reason given"
}

// reportSkips lists skipped tests by reason, most common first, on w and on the
// GitHub run's summary page.
func reportSkips(w io.Writer, skipped []skippedTest) error {
	if len(skipped) == 0 {
		return nil
	}
	byReason := map[string][]string{}
	for _, s := range skipped {
		byReason[s.Reason] = append(byReason[s.Reason], s.Package+"."+s.Test)
	}
	reasons := make([]string, 0, len(byReason))
	for reason := range byReason {
		reasons = append(reasons, reason)
	}
	sort.Slice(reasons, func(i, j int) bool {
		a, b := byReason[reasons[i]], byReason[reasons[j]]
		return len(a) > len(b) || len(a) == len(b) && reasons[i] < reasons[j]
	})
	var report strings.Builder
	fmt.Fprintf(&report, "citest: %d tests skipped\n", len(skipped))
	for _, reason := range reasons {
		fmt.Fprintf(&report, "%5d  %s\n", len(byReason[reason]), reason)
		for _, name := range byReason[reason] {
			fmt.Fprintf(&report, "         %s\n", name)
		}
	}
	fmt.Fprint(w, report.String())

	summary := os.Getenv("GITHUB_STEP_SUMMARY")
	if summary == "" {
		return nil
	}
	f, err := os.OpenFile(summary, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	_, writeErr := fmt.Fprintf(f, "```\n%s```\n", report.String())
	return errors.Join(writeErr, f.Close())
}
