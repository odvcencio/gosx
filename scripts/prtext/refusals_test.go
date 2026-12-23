package main

import (
	"strings"
	"testing"
)

// withSection returns the bug fix example with one section's answer replaced.
func withSection(t *testing.T, title, answer string) string {
	t.Helper()
	full := example(t, "bugfix.md")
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

func TestTemplateWithoutItsCommentMarksIsNotFilledIn(t *testing.T) {
	template := repositoryTemplate(t)
	body := strings.NewReplacer("<!--", "", "-->", "", "- [ ]", "- [x]").Replace(template)
	if got := check(template, body); len(got) < 5 {
		t.Errorf("the guidance counts as the answer: %q", got)
	}
}

func TestMessagesSayWhatToPaste(t *testing.T) {
	template := repositoryTemplate(t)
	if got := check(template, "Reverts the last change."); len(got) != 1 || !strings.Contains(got[0], ".github/PULL_REQUEST_TEMPLATE.md") {
		t.Errorf("a text without the template: %q", got)
	}
	const label = "- [x] The \"Before you push\" checks in AGENTS.md that apply here pass"
	body := strings.Replace(example(t, "bugfix.md"), label, "", 1)
	got := check(template, body)
	if len(got) != 1 {
		t.Fatalf("got %q", got)
	}
	_, line, ok := strings.Cut(got[0], "this line is missing: ")
	if !ok {
		t.Fatalf("got %q", got)
	}
	if again := check(template, strings.Replace(example(t, "bugfix.md"), label, line, 1)); len(again) != 1 || !strings.Contains(again[0], "not ticked") {
		t.Errorf("the pasted line is not accepted: %q", again)
	}
}

func TestHonestAnswersPass(t *testing.T) {
	template := repositoryTemplate(t)
	for _, c := range [][2]string{
		{"Counters and page size", "No effect: docs only."},
		{"Counters and page size", "No effect: tests only."},
		{"Not verified", "Nothing: docs only."},
		{"Not verified", "Checked so far:\n\n- [x] Chrome\n- [ ] Safari"},
		{"Tests and results", "| Claim | Works |\n|---|---|\n| The menu closes on Escape | \u2705 |"},
	} {
		if got := check(template, withSection(t, c[0], c[1])); len(got) != 0 {
			t.Errorf("%s = %q: %q", c[0], c[1], got)
		}
	}
}

func TestMoreSpellingsOfNoAnswer(t *testing.T) {
	template := repositoryTemplate(t)
	for title, answers := range map[string][]string{
		"What changes for a user, and why": {"TODO fill in later", "TBD describe it"},
		"Tests and results":                {"<!-- my tests --> It works."},
		"Counters and page size":           {"No change.", "**No effect**", "Not applicable."},
		"Not verified":                     {"**Nothing**", "(none)", "Nothing: . . .", "N/A: docs"},
	} {
		for _, answer := range answers {
			if got := check(template, withSection(t, title, answer)); len(got) != 1 || !strings.Contains(got[0], title) {
				t.Errorf("%s = %q: want one problem about that section, got %q", title, answer, got)
			}
		}
	}
}

func TestSignatureLineIsNoReason(t *testing.T) {
	template := repositoryTemplate(t)
	unticked := strings.Replace(example(t, "bugfix.md"), "- [x] I read the whole diff", "- [ ] I read the whole diff", 1)
	for _, last := range []string{"Generated with [Some Agent](https://example.com)", "Signed-off-by: A <a@example.com>"} {
		if got := check(template, unticked+"\n"+last+"\n"); len(got) != 1 || !strings.Contains(got[0], "not ticked") {
			t.Errorf("%q: %q", last, got)
		}
	}
}

// A fence on a later line of a list item ends with the item.
func TestCodeBlockInAListItem(t *testing.T) {
	const answer = "The cache key now includes the tag."
	with := func(text string) string { return strings.Replace(good, answer, answer+"\r\n\r\n"+text, 1) }
	if got := check(template, with("1. Run the tests:\r\n\r\n   ```sh\r\n   make test")); len(got) != 0 {
		t.Errorf("never closed: %q", got)
	}
	if got := check(template, with("1. Run the tests:\r\n\r\n   ```sh\r\n```")); len(got) == 0 {
		t.Error("a fence closed at column 0 opens a new block, so the later headings are code")
	}
}

func TestReasonAfterABlankLineBelowAnEarlierBox(t *testing.T) {
	body := strings.Replace(good, "- [x] Tests ran\r\n- [ ] Docs updated, or no\r\n      public behaviour changed\r\n  No page describes the cache key.\r\n",
		"- [ ] Tests ran\r\n\r\nThe host has no compiler.\r\n- [x] Docs updated, or no\r\n      public behaviour changed\r\n", 1)
	if got := check(template, body); len(got) != 0 {
		t.Errorf("got %q", got)
	}
}
