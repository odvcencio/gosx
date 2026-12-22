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
		{"text empty", strings.Replace(good, "The cache key now includes the tag.", "", 1), `"What changes" is empty`},
		{"only a comment", strings.Replace(good, "The cache key now includes the tag.", "<!-- todo\r\nlater -->", 1), `"What changes" is empty`},
		{"box deleted", strings.Replace(good, "- [x] Tests ran\r\n", "", 1), `box "tests ran" is missing`},
		{"box without reason", strings.Replace(good, "  No page describes the cache key.\r\n", "", 1), `is not ticked`},
		{"box then box", strings.Replace(good, "[x]", "[ ]", 1), `box "Tests ran" is not ticked`},
		{"not verified empty", strings.Replace(good, "Windows.", "", 1), `"Not verified" is empty`},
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

// The template in the repository must be usable: unfilled it fails, and it has
// the section the "nothing: reason" rule reads.
func TestRepositoryTemplate(t *testing.T) {
	path := filepath.Join("..", "..", ".github", "PULL_REQUEST_TEMPLATE.md")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(check(string(data), string(data))) == 0 {
		t.Error("an unfilled template passes the check")
	}
	found := false
	for _, s := range sections(string(data), nil) {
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
	if code := run(tmpl, file("b.json", `{"pull_request":{"body":"","user":{"type":"Bot"}}}`), "", &out); code != 0 {
		t.Errorf("bot: %d", code)
	}
	if code := run(tmpl, "", file("good.md", good), &out); code != 0 {
		t.Errorf("good body file: %d %s", code, out.String())
	}
}
