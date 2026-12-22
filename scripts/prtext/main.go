// Command prtext checks the text of a pull request against the template. Every
// section and checkbox of the template must be there, a section that asks for
// text must have some, "Not verified" must say something, and an unticked box
// needs a reason on the line below it. The headings come from the template file.
//
//	go run ./scripts/prtext -event "$GITHUB_EVENT_PATH"
//	go run ./scripts/prtext -body my-pull-request.md
//
// The text is untrusted input: it is read from a file and never executed.
// Exit 0: the text passes. Exit 1: it does not. Exit 2: could not check.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"regexp"
	"slices"
	"strings"
)

var (
	comment = regexp.MustCompile(`(?s)<!--.*?(-->|\z)`)
	heading = regexp.MustCompile(`^ {0,3}#{1,6}[ \t]+(.*?)[ \t#]*$`)
	box     = regexp.MustCompile(`^\s*[-*+] \[([ xX])\]\s*(.*?)\s*$`)
	fence   = regexp.MustCompile("^\\s*(```|~~~)")
	nothing = regexp.MustCompile(`(?i)^(?:[-*+]\s+)?(?:nothing|none|n/?a|no)\b[\s:.,;()-]*(.*)$`)
)

type section struct {
	title string
	lines []string // comments removed
}

// sections splits Markdown at its headings. With known set, only those headings
// split, so an author's own sub-heading stays inside its section.
func sections(text string, known map[string]bool) []section {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = comment.ReplaceAllStringFunc(text, func(c string) string {
		return strings.Repeat("\n", strings.Count(c, "\n"))
	})
	list := []section{{}}
	fenced := false
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimRight(line, " \t")
		if fence.MatchString(line) {
			fenced = !fenced
		}
		if m := heading.FindStringSubmatch(line); m != nil && !fenced && (known == nil || known[key(m[1])]) {
			list = append(list, section{title: m[1]})
			continue
		}
		list[len(list)-1].lines = append(list[len(list)-1].lines, line)
	}
	return list[1:]
}

func key(s string) string { return strings.ToLower(strings.Join(strings.Fields(s), " ")) }

func boxes(lines []string) (labels []string) {
	for _, line := range lines {
		if m := box.FindStringSubmatch(line); m != nil {
			labels = append(labels, key(m[2]))
		}
	}
	return labels
}

// written returns the lines an author added: not blank, not from the template,
// and not an empty list marker or code fence.
func written(lines, template []string) []string {
	fromTemplate := map[string]bool{}
	for _, line := range template {
		fromTemplate[key(line)] = true
	}
	var own []string
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if t == "" || t == "-" || t == "*" || fence.MatchString(t) || fromTemplate[key(t)] {
			continue
		}
		own = append(own, t)
	}
	return own
}

// check returns one message per mistake.
func check(template, body string) []string {
	want := sections(template, nil)
	known := map[string]bool{}
	for _, s := range want {
		known[key(s.title)] = true
	}
	got := map[string][]string{}
	for _, s := range sections(body, known) {
		got[key(s.title)] = append(got[key(s.title)], s.lines...)
	}
	var problems []string
	add := func(format string, args ...any) { problems = append(problems, fmt.Sprintf(format, args...)) }
	for i, s := range want {
		name := s.title
		lines, ok := got[key(name)]
		if !ok {
			where := "at the top"
			if i > 0 {
				where = fmt.Sprintf("after %q", want[i-1].title)
			}
			add("The section %q is missing. Add the heading \"## %s\" %s and fill it in.", name, name, where)
			continue
		}
		templateBoxes := boxes(s.lines)
		haveBoxes := boxes(lines)
		for _, label := range templateBoxes {
			if !slices.ContainsFunc(haveBoxes, func(have string) bool { return strings.HasPrefix(have, label) }) {
				add("In %q the box %q is missing. Put it back; leave it unticked with a reason if it does not apply.", name, label)
			}
		}
		own := written(lines, s.lines)
		if strings.Contains(key(name), "not verified") {
			if m := nothing.FindStringSubmatch(strings.Join(own, " ")); len(own) == 0 {
				add("%q is empty. Say what you did not check, or write \"nothing: \" and why.", name)
			} else if m != nil && len(strings.Fields(m[1])) < 3 {
				add("%q says nothing was left unchecked without saying why. Write \"nothing: <how you checked all of it>\".", name)
			}
		} else if len(templateBoxes) == 0 && len(own) == 0 {
			add("%q is empty. Write your answer under that heading, outside the <!-- --> comments.", name)
		}
		problems = append(problems, unexplained(name, lines, s.lines)...)
	}
	return problems
}

// unexplained finds unticked boxes with no reason on the line below.
func unexplained(name string, lines, template []string) []string {
	fromTemplate := map[string]bool{}
	for _, line := range template {
		if t := key(line); t != "" && !box.MatchString(line) {
			fromTemplate[t] = true // a wrapped label or a fixed note is not a reason
		}
	}
	var problems []string
	for i, line := range lines {
		m := box.FindStringSubmatch(line)
		if m == nil || m[1] != " " {
			continue
		}
		next := i + 1
		for next < len(lines) && fromTemplate[key(lines[next])] {
			next++
		}
		if next < len(lines) {
			t := strings.TrimSpace(lines[next])
			if t != "" && !box.MatchString(lines[next]) && !heading.MatchString(lines[next]) {
				continue
			}
		}
		problems = append(problems, fmt.Sprintf("In %q the box %q is not ticked. Tick it, or write the reason on the line directly below it.", name, m[2]))
	}
	return problems
}

func main() {
	template := flag.String("template", ".github/PULL_REQUEST_TEMPLATE.md", "pull request template")
	event := flag.String("event", "", "pull request event file")
	body := flag.String("body", "", "file with the pull request text")
	flag.Parse()
	os.Exit(run(*template, *event, *body, os.Stdout))
}

func run(templatePath, eventPath, bodyPath string, out io.Writer) int {
	fail := func(err error) int {
		fmt.Fprintln(out, "prtext:", err)
		return 2
	}
	template, err := os.ReadFile(templatePath)
	if err != nil {
		return fail(err)
	}
	if len(sections(string(template), nil)) == 0 {
		return fail(fmt.Errorf("%s has no headings", templatePath))
	}
	var body string
	switch {
	case eventPath != "":
		var ev struct {
			PullRequest struct {
				Body string `json:"body"`
				User struct {
					Type string `json:"type"`
				} `json:"user"`
			} `json:"pull_request"`
		}
		data, err := os.ReadFile(eventPath)
		if err != nil {
			return fail(err)
		}
		if err := json.Unmarshal(data, &ev); err != nil {
			return fail(fmt.Errorf("read event: %w", err))
		}
		if ev.PullRequest.User.Type == "Bot" {
			fmt.Fprintln(out, "prtext: opened by a bot; not checked.")
			return 0
		}
		body = ev.PullRequest.Body
	case bodyPath != "":
		data, err := os.ReadFile(bodyPath)
		if err != nil {
			return fail(err)
		}
		body = string(data)
	default:
		return fail(fmt.Errorf("set -event or -body"))
	}
	problems := check(string(template), body)
	if len(problems) == 0 {
		fmt.Fprintln(out, "prtext: the pull request text fills in the template.")
		return 0
	}
	fmt.Fprintf(out, "prtext: %d problem(s) in the pull request text. Edit the description; this check runs again.\n", len(problems))
	for _, p := range problems {
		// One line each, so the text cannot start a workflow command.
		fmt.Fprintln(out, "- "+strings.NewReplacer("\r", " ", "\n", " ").Replace(p))
	}
	return 1
}
