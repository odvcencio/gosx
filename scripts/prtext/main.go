// Command prtext checks the text of a pull request against the template. Every
// section and checkbox of the template must be there. A section that asks for
// text needs an answer, not only TBD, x or dots. The section with "results" in
// its heading needs a filled table row or a command in backticks. "Not verified"
// must say something, and an unticked box of the template needs a reason: on its
// line after a dash, below it, or one line for each box after the list. The
// headings come from the template file.
//
// It reads the form of the text, not whether it is true. A reason of several
// lines counts once per line, so it can explain that many boxes, and HTML that
// shows nothing on the page, such as <br>, is read as text.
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
	"unicode"
)

var (
	heading = regexp.MustCompile(`^ {0,3}#{1,6}[ \t]+(.*?)[ \t#]*$`)
	box     = regexp.MustCompile(`^\s*[-*+] \[([ xX])\]\s*(.*?)\s*$`)
	// An answer that says there is no answer. What follows must say why.
	nothing  = regexp.MustCompile(`^(?:(?:nothing|none|n a|na|not applicable)\b(.*)|no$)`)
	noEffect = regexp.MustCompile(`^(?:no effect|no changes?|unchanged|nothing|none|n a|na|not applicable)\b(.*)`)
	todo     = regexp.MustCompile(`^[-*+>\s]*(?:(?:TODO|TBD)\b|(?i:todo|tbd)\s*:)`)
	signed   = regexp.MustCompile(`(?i)^\W*(generated (with|by) \[[^\]]*\]\(|[a-z-]+-by:.*@)`)
	codeSpan = regexp.MustCompile("`[^`]*[\\pL\\pN][^`]*`")
	tableBar = regexp.MustCompile(`^\s*\|?[\s:|-]*-[\s:|-]*$`)
	dash     = regexp.MustCompile(`^\s*(?:-{1,2}|–|—)(.*)$`)
)

type section struct {
	title string
	lines []line
}

// sections splits Markdown at its headings. With known set, only those headings
// split, so an author's own sub-heading stays inside its section.
func sections(text string, known map[string]bool) []section {
	list := []section{{}}
	for _, l := range read(text) {
		if m := heading.FindStringSubmatch(l.text); m != nil && !l.code && !l.html && (known == nil || known[key(m[1])]) {
			list = append(list, section{title: m[1]})
			continue
		}
		list[len(list)-1].lines = append(list[len(list)-1].lines, l)
	}
	return list[1:]
}

func key(s string) string { return strings.ToLower(strings.Join(strings.Fields(s), " ")) }

// boxLine matches a checkbox that a reader can see.
func boxLine(l line) []string {
	if l.code || l.html {
		return nil
	}
	return box.FindStringSubmatch(l.text)
}

func boxes(lines []line) (labels []string) {
	for _, l := range lines {
		if m := boxLine(l); m != nil {
			labels = append(labels, key(m[2]))
		}
	}
	return labels
}

// words are the runs of letters and digits in s, in lower case.
func words(s string) []string {
	return strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
}

// placeholder reports a line that answers nothing: dots, "?", x, TBD or TODO.
func placeholder(s string) bool {
	return todo.MatchString(s) || !slices.ContainsFunc(words(s), func(w string) bool { return w != "x" && w != "tbd" && w != "todo" })
}

// written returns the lines that answer something: not from the template, not a
// fence and not a placeholder.
func written(lines, template []line) []string {
	fromTemplate := map[string]bool{}
	for _, l := range template {
		fromTemplate[key(l.text)] = true
		fromTemplate[key(strings.Trim(l.src, "<!-> "))] = true
	}
	var own []string
	for _, l := range lines {
		t := strings.TrimSpace(l.text)
		if l.mark || placeholder(t) || signed.MatchString(t) || fromTemplate[key(t)] {
			continue
		}
		own = append(own, t)
	}
	return own
}

// proof reports a filled table row, or a command or output in code.
func proof(lines, template []line) bool {
	table := false
	for i, l := range lines {
		switch {
		case len(written(lines[i:i+1], template)) == 0:
		case l.code || codeSpan.MatchString(l.text):
			return true
		}
		switch {
		case !l.code && strings.Contains(l.text, "|") && tableBar.MatchString(l.text):
			table = i > 0 && strings.Contains(lines[i-1].text, "|")
		case !strings.Contains(l.text, "|"):
			table = false
		case table:
			filled := 0
			for _, cell := range strings.Split(l.text, "|") {
				if !placeholder(cell) || strings.ContainsFunc(cell, func(r rune) bool { return unicode.Is(unicode.So, r) }) {
					filled++
				}
			}
			if filled >= 2 {
				return true
			}
		}
	}
	return false
}

// check returns one message per mistake.
func check(template, body string) []string {
	want := sections(template, nil)
	known := map[string]bool{}
	for _, s := range want {
		known[key(s.title)] = true
	}
	got := map[string][]line{}
	for _, s := range sections(body, known) {
		got[key(s.title)] = append(got[key(s.title)], s.lines...)
	}
	if len(got) == 0 {
		return []string{"The text does not use the template. Copy .github/PULL_REQUEST_TEMPLATE.md into the description and fill it in."}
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
		for _, l := range s.lines {
			if m := boxLine(l); m != nil && !slices.ContainsFunc(haveBoxes, func(have string) bool { return strings.HasPrefix(have, key(m[2])) }) {
				add("In %q this line is missing: - [ ] %s", name, m[2])
			}
		}
		own := written(lines, s.lines)
		all := strings.Join(words(strings.Join(own, " ")), " ")
		switch {
		case strings.Contains(key(name), "not verified"):
			if m := nothing.FindStringSubmatch(all); len(own) == 0 {
				add("%q has no answer. Say what you did not check, or write \"nothing: \" and why. A line that starts with TODO or TBD does not count.", name)
			} else if m != nil && len(strings.Fields(m[1])) < 2 {
				add("%q says nothing was left unchecked without saying why. Write \"nothing: <how you checked all of it>\", in two words or more.", name)
			}
		case len(templateBoxes) > 0:
		case len(own) == 0:
			add("%q has no answer. Write it under that heading, outside the <!-- --> comments. TBD, TODO, x, dots and a line that starts with TODO do not count.", name)
		case strings.Contains(key(name), "results") && !proof(lines, s.lines):
			add("%q shows no proof. Add a filled row to a table, or a command in `backticks` with its result.", name)
		case strings.Contains(key(name), "counters"):
			if m := noEffect.FindStringSubmatch(all); m != nil && len(strings.Fields(m[1])) < 2 {
				add("%q needs a reason of two words or more. Write \"No effect: <why nothing can change>\".", name)
			}
		}
		problems = append(problems, unexplained(name, lines, s.lines)...)
	}
	return problems
}

// unexplained finds unticked boxes with no reason. A reason stands on the box
// line after a dash, or below it. A pull request tool may move the reasons to
// the end of the list, so one line there explains one more box.
func unexplained(name string, lines, template []line) []string {
	labels := boxes(template)
	var pending []string
	spare := 0 // lines after the last box that are not yet a reason
	for i, l := range lines {
		m := boxLine(l)
		if m == nil {
			if len(written(lines[i:i+1], template)) > 0 && !heading.MatchString(l.text) {
				spare++
			}
			continue
		}
		spare = 0
		if m[1] != " " {
			continue
		}
		label := ""
		for _, want := range labels {
			if len(want) > len(label) && strings.HasPrefix(key(m[2]), want) {
				label = want
			}
		}
		if label == "" {
			continue // the author's own list
		}
		rest := strings.Join(strings.Fields(m[2]), " ")[len(label):] // key would hide an upper-case TODO
		if r := dash.FindStringSubmatch(rest); r != nil && !placeholder(r[1]) {
			continue
		}
		if reasonBelow(lines[i+1:], template) {
			spare-- // that line is taken
			continue
		}
		pending = append(pending, m[2])
	}
	if len(pending) <= spare {
		return nil
	}
	var problems []string
	for _, label := range pending {
		problems = append(problems, fmt.Sprintf("In %q the box %q is not ticked. Tick it, or write the reason on the line below it. A line that starts with TODO or TBD does not count.", name, label))
	}
	return problems
}

// reasonBelow looks past the rest of a wrapped label and one blank line.
func reasonBelow(lines, template []line) bool {
	blank := false
	for _, l := range lines {
		switch {
		case strings.TrimSpace(l.text) == "":
			if blank {
				return false
			}
			blank = true
		case boxLine(l) != nil || heading.MatchString(l.text):
			return false
		default:
			if len(written([]line{l}, template)) > 0 {
				return true
			}
			if placeholder(l.text) {
				return false
			}
		}
	}
	return false
}

// inert keeps author text from being read as a workflow command: the runner
// takes "::" at the start of a line and "##[" anywhere in one.
func inert(s string) string {
	return strings.NewReplacer("\r", " ", "\n", " ", "##[", "## [", "::", ": : ").Replace(s)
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
		fmt.Fprintln(out, "prtext:", inert(err.Error()))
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
					Login string `json:"login"`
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
		// Only the dependency bot cannot fill the template in.
		if ev.PullRequest.User.Login == "dependabot[bot]" {
			fmt.Fprintln(out, "prtext: opened by the dependency bot; not checked.")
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
		fmt.Fprintln(out, "- "+inert(p))
	}
	return 1
}
