package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const template = `<!-- Keep every heading. -->
## What changes

<!-- One or two sentences. -->

## Checks

- [ ] Tests ran
- [ ] Docs updated, or no
      public behaviour changed

## Not verified

<!-- What you did not check, or "nothing: ..." with a reason. -->
`

const good = "## What changes\r\n\r\nThe cache key now includes the tag.\r\n\r\n## Checks\r\n\r\n" +
	"- [x] Tests ran\r\n- [ ] Docs updated, or no\r\n      public behaviour changed\r\n  No page describes the cache key.\r\n\r\n" +
	"## Not verified\r\n\r\nWindows.\r\n"

func TestCheck(t *testing.T) {
	cases := []struct{ name, body, want string }{
		{"good", good, ""},
		{"good with own sub-heading", strings.Replace(good, "The cache", "### Detail\r\nThe cache", 1), ""},
		{"nothing with a reason", strings.Replace(good, "Windows.", "Nothing: the change is one string in a test.", 1), ""},
		{"section missing", strings.Replace(good, "## Checks", "Checks", 1), `section "Checks" is missing`},
		{"text empty", strings.Replace(good, "The cache key now includes the tag.", "", 1), `"What changes" has no answer`},
		{"only a comment", strings.Replace(good, "The cache key now includes the tag.", "<!-- todo\r\nlater -->", 1), `"What changes" has no answer`},
		{"box deleted", strings.Replace(good, "- [x] Tests ran\r\n", "", 1), "this line is missing: - [ ] Tests ran"},
		{"box without reason", strings.Replace(good, "  No page describes the cache key.\r\n", "", 1), `is not ticked`},
		{"box then box", strings.Replace(good, "[x]", "[ ]", 1), `box "Tests ran" is not ticked`},
		{"not verified empty", strings.Replace(good, "Windows.", "", 1), `"Not verified" has no answer`},
		{"bare nothing", strings.Replace(good, "Windows.", "Nothing.", 1), "without saying why"},
		{"heading in a code block", strings.Replace(good, "## Not verified\r\n\r\nWindows.", "```\r\n## Not verified\r\n```", 1), `"Not verified" is missing`},
	}
	for _, tc := range cases {
		got := strings.Join(check(template, tc.body), "\n")
		if tc.want == "" && got != "" {
			t.Errorf("%s: unexpected problems:\n%s", tc.name, got)
		}
		if tc.want != "" && (!strings.Contains(got, tc.want) || len(check(template, tc.body)) != 1) {
			t.Errorf("%s: want one problem with %q, got:\n%s", tc.name, tc.want, got)
		}
	}
}

// GitHub decides what is a heading and what is a comment, so the check follows
// the CommonMark rules for code blocks, code spans and comments.
func TestMarkdownAsAReaderSeesIt(t *testing.T) {
	const answer = "The cache key now includes the tag."
	with := func(text string) string { return strings.Replace(good, answer, answer+"\r\n\r\n"+text, 1) }
	for name, body := range map[string]string{
		"comment opener in inline code":              with("The parser now keeps `<!--` as text."),
		"comment opener in a code span of two lines": with("The parser now keeps `a\r\nb <!--` as text."),
		"comment opener in a code block":             with("```html\r\n<!-- never closed\r\n```"),
		"comment opener in an indented block":        with("    <!-- never closed"),
		"comment opener in the middle of prose":      with("A lone <!-- is shown as text."),
		"escaped comment opener":                     with("\\<!-- is shown as text."),
		"one-line code span of three backticks":      with("```go test ./router```"),
		"fence that opens in a list item":            with("- ```sh\r\n  make test\r\n  ```"),
		"fence in a list item that never closes":     with("- ```sh\r\n  make test"),
		"four backticks around three":                with("````md\r\n```\r\n````"),
		"pre block that closes":                      with("<pre>\r\nx\r\n</pre>"),
	} {
		if got := check(template, body); len(got) != 0 {
			t.Errorf("%s: unexpected problems:\n%s", name, strings.Join(got, "\n"))
		}
	}
	for name, body := range map[string]string{
		"tilde line inside a backtick fence": "```\r\n~~~\r\n" + good + "```\r\n",
		"three backticks inside four":        "````\r\n```\r\n" + good + "````\r\n",
		"a fence closed with other text":     "```\r\n``` not a close\r\n" + good,
		"inside pre":                         "<pre>\r\n" + good + "</pre>\r\n",
		"inside a comment":                   "<!--\r\n" + good + "-->\r\n",
	} {
		got := strings.Join(check(template, body), "\n")
		if !strings.Contains(got, `section "What changes" is missing`) && !strings.Contains(got, `section "Not verified" is missing`) &&
			!strings.Contains(got, "does not use the template") {
			t.Errorf("%s: hidden headings were counted:\n%s", name, got)
		}
	}
}

// A box, a reason or an answer must say something.
func TestEmptyAnswers(t *testing.T) {
	real := repositoryTemplate(t)
	full := example(t, "bugfix.md")
	replace := func(title, answer string) string {
		start := strings.Index(full, "## "+title+"\n")
		if start < 0 {
			t.Fatalf("no section %q", title)
		}
		start += len("## " + title + "\n")
		end := strings.Index(full[start:], "\n## ")
		if end < 0 {
			end = len(full) - start
		}
		return full[:start] + "\n" + answer + "\n" + full[start+end:]
	}
	for title, answers := range map[string][]string{
		"What changes for a user, and why": {"TBD", "x", ".", "?", "TODO: fill in later", "- TBD", "`TBD`", "```\n```"},
		"Tests and results": {"TBD", "It works.", "None", "Not needed.",
			"| Claim | Command or scenario | Before | After |\n|---|---|---|---|",
			"| Claim | Command or scenario | Before | After |\n|---|---|---|---|\n| | | | |",
			"| Claim | Command or scenario | Before | After |\n|---|---|---|---|\n| TBD | x | ? | . |"},
		"Counters and page size": {"No effect", "No effect.", "No effect: docs.", "None", "N/A"},
		"Not verified":           {"?", "TBD", "Nothing.", "none", "no", "N/A", "Nothing: docs.", "none: trivial"},
	} {
		for _, answer := range answers {
			if got := check(real, replace(title, answer)); len(got) != 1 || !strings.Contains(got[0], title) {
				t.Errorf("%s = %q: want one problem about that section, got %q", title, answer, got)
			}
		}
	}
	for title, answers := range map[string][]string{
		"Tests and results": {"| Claim | Command or scenario | Before | After |\n|---|---|---|---|\n| The link works | open the page | 404 | 200 |",
			"Claim | Result\n--- | ---\nThe link works | yes, checked by hand", "`go test ./router` passes.", "```\nok router\n```", "    ok router"},
		"Counters and page size": {"No effect: only words change."},
		"Not verified": {"No Windows run.", "No GPU.", "No real GPU.", "No Safari.", "No iOS device.", "Nothing on Windows.",
			"Nothing: the change is one word."},
		"Related issues": {"None", "#12"},
	} {
		for _, answer := range answers {
			if got := check(real, replace(title, answer)); len(got) != 0 {
				t.Errorf("%s = %q: unexpected problems %q", title, answer, got)
			}
		}
	}
}

func TestReasonForAnUntickedBox(t *testing.T) {
	const boxes = "- [x] Tests ran\r\n- [ ] Docs updated, or no\r\n      public behaviour changed\r\n  No page describes the cache key.\r\n"
	with := func(list string) string { return strings.Replace(good, boxes, list, 1) }
	const two = "- [ ] Tests ran%s\r\n- [ ] Docs updated, or no\r\n      public behaviour changed\r\n"
	list := func(first, after string) string { return with(strings.Replace(two, "%s", first, 1) + after) }
	for name, body := range map[string]string{
		"on the box line":      list(" - the host has no compiler", "  No page changes.\r\n"),
		"after a long dash":    list(" \u2014 the host has no compiler", "  No page changes.\r\n"),
		"after one blank line": with("- [x] Tests ran\r\n- [ ] Docs updated, or no\r\n      public behaviour changed\r\n\r\nNo page describes the key.\r\n"),
		"all after the list":   list("", "\r\nTests: the host has no compiler.\r\nDocs: no page changes.\r\n"),
	} {
		if got := check(template, body); len(got) != 0 {
			t.Errorf("%s: unexpected problems %q", name, got)
		}
	}
	for name, body := range map[string]string{
		"a dot is no reason":            with("- [x] Tests ran\r\n- [ ] Docs updated, or no\r\n      public behaviour changed\r\n  .\r\n"),
		"a dot on the box line":         list(" - .", "  No page changes.\r\n"),
		"one reason for two boxes":      list("", "  No page changes.\r\n"),
		"two blank lines before reason": list(" - no compiler", "\r\n\r\n"),
	} {
		if got := check(template, body); len(got) != 1 || !strings.Contains(got[0], "is not ticked") {
			t.Errorf("%s: want one unticked box, got %q", name, got)
		}
	}
}

// Complete texts a contributor or a pull request tool would write.
func TestExamples(t *testing.T) {
	real := repositoryTemplate(t)
	for _, name := range []string{"typo.md", "bugfix.md", "renderer.md", "breaking.md", "generated.md"} {
		if got := check(real, example(t, name)); len(got) != 0 {
			t.Errorf("%s: unexpected problems:\n%s", name, strings.Join(got, "\n"))
		}
	}
}

func example(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func repositoryTemplate(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", ".github", "PULL_REQUEST_TEMPLATE.md"))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// The template in the repository must be usable: unfilled it fails, and it has
// the section the "nothing: reason" rule reads.
func TestRepositoryTemplate(t *testing.T) {
	data := repositoryTemplate(t)
	if len(check(data, data)) == 0 {
		t.Error("an unfilled template passes the check")
	}
	found := false
	for _, s := range sections(data, nil) {
		found = found || strings.Contains(key(s.title), "not verified")
	}
	if !found {
		t.Error(`the template has no "Not verified" section`)
	}
}

func TestEvent(t *testing.T) {
	dir := t.TempDir()
	file := func(name, body string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		return p
	}
	tmpl := file("t.md", template)
	var out strings.Builder
	if code := run(tmpl, file("e.json", `{"pull_request":{"body":null}}`), "", &out); code != 1 {
		t.Errorf("empty body: %d %s", code, out.String())
	}
	if code := run(tmpl, file("b.json", `{"pull_request":{"body":"","user":{"type":"Bot","login":"dependabot[bot]"}}}`), "", &out); code != 0 {
		t.Errorf("dependency bot: %d", code)
	}
	if code := run(tmpl, file("a.json", `{"pull_request":{"body":"","user":{"type":"Bot","login":"agent[bot]"}}}`), "", &out); code != 1 {
		t.Errorf("another bot: %d", code)
	}
	// The runner reads "::" and "##[" in output as commands.
	out.Reset()
	body := strings.Replace(good, "- [x] Tests ran", "- [ ] Tests ran ##[error]a ::warning::b :::c", 1)
	run(tmpl, "", file("cmd.md", strings.Replace(body, "## Not verified", "## Not verified\n\n- [ ] ###[add-mask]d\r::error::e\n", 1)), &out)
	if !strings.Contains(out.String(), "error]a") || strings.Contains(out.String(), "##[") || strings.Contains(out.String(), "::") || strings.Contains(out.String(), "\r") {
		t.Errorf("command left in the output: %q", out.String())
	}
	if code := run(tmpl, "", file("good.md", good), &out); code != 0 {
		t.Errorf("good body file: %d %s", code, out.String())
	}
}
