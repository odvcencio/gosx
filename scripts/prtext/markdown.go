package main

import (
	"regexp"
	"strings"
)

// line is one line of Markdown as a reader of the rendered page gets it:
// comments are gone, and code says that nothing in it is a heading or a box.
type line struct {
	text string
	src  string // the line as written, comments included
	code bool   // in a code block or <pre>
	mark bool   // the fence that opens or closes a code block
	html bool   // the rest of a comment block: text, but no Markdown
}

var (
	// A list marker may stand before the fence that opens a block.
	fenceOpen = regexp.MustCompile("^([ \t]*(?:(?:[-*+]|[0-9]{1,9}[.)])[ \t]+)*)(`{3,}|~{3,})(.*)$")
	rawOpen   = regexp.MustCompile(`(?i)^ {0,3}<(pre|script|style|textarea)([ \t>]|$)`)
	listItem  = regexp.MustCompile(`^[ \t]*(?:[-*+]|[0-9]{1,9}[.)])[ \t]+`)
	newBlock  = regexp.MustCompile("^ {0,3}(#|```|~~~|[-*+] |[0-9]+[.)] )")
)

// read follows the CommonMark rules for code blocks, code spans and comments,
// so the check sees the headings that GitHub shows. Other HTML blocks, such as
// <div> and <details>, are read as Markdown.
func read(text string) []line {
	src := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	out := make([]line, len(src))
	var (
		fence            string // the open fence
		column, inside   int    // its column, and the indent of its list item
		item             int    // the indent of the text in the open list item
		raw              string // the closing tag of an open <pre>
		comment, block   bool   // in a comment; one that started its line
		span             int    // the backticks of a code span that goes on
		blank, indenting = true, false
	)
	for i, s := range src {
		s = strings.TrimRight(s, " \t")
		indent := len(s) - len(strings.TrimLeft(s, " \t"))
		wasBlank := blank
		blank = s == ""
		if fence != "" && inside > 0 && !blank && indent < inside {
			fence = "" // the list item ended, and its code block with it
		}
		if fence == "" && raw == "" && !comment && !blank {
			if m := listItem.FindString(s); m != "" {
				item = len(m)
			} else if indent < item {
				item = 0
			}
		}
		switch {
		case fence != "":
			t := strings.TrimLeft(s, " \t")
			closes := indent <= column+3 && strings.HasPrefix(t, fence) && strings.Trim(t, fence[:1]) == ""
			out[i] = line{text: s, code: true, mark: closes}
			if closes {
				fence = ""
			}
		case raw != "":
			out[i] = line{text: s, code: true}
			if strings.Contains(strings.ToLower(s), raw) {
				raw = ""
			}
		case comment:
			end := strings.Index(s, "-->")
			if end < 0 {
				continue
			}
			comment = false
			rest, open, n := inline(s[end+3:], src[i+1:], 0)
			out[i], comment, span = line{text: rest, html: block}, open, n
		case indent >= 4 && !blank && (wasBlank || indenting) && !fenceListed(s):
			indenting = true
			out[i] = line{text: s, code: true}
			continue
		default:
			if m := fenceOpen.FindStringSubmatch(s); m != nil && !(m[2][0] == '`' && strings.Contains(m[3], "`")) {
				fence, column, inside = m[2], len(m[1]), item
				out[i] = line{text: s, code: true, mark: true}
			} else if m := rawOpen.FindStringSubmatch(s); m != nil {
				out[i] = line{text: s, code: true}
				if tag := "</" + strings.ToLower(m[1]) + ">"; !strings.Contains(strings.ToLower(s), tag) {
					raw = tag
				}
			} else if t := strings.TrimLeft(s, " "); indent <= 3 && strings.HasPrefix(t, "<!--") {
				// A comment that starts a line hides everything up to "-->".
				if end := strings.Index(t[2:], "-->"); end >= 0 {
					rest, open, n := inline(t[2+end+3:], src[i+1:], 0)
					out[i], comment, block, span = line{text: rest, html: true}, open, false, n
				} else {
					comment, block = true, true
				}
			} else {
				if blank || newBlock.MatchString(s) {
					span = 0
				}
				rest, open, n := inline(s, src[i+1:], span)
				out[i], span = line{text: rest}, n
				if open {
					comment, block = true, false
				}
			}
		}
		indenting = false
	}
	for i := range out {
		out[i].src = src[i]
	}
	return out
}

func fenceListed(s string) bool {
	m := fenceOpen.FindStringSubmatch(s)
	return m != nil && strings.TrimSpace(m[1]) != ""
}

// inline takes the comments out of one line of prose. A "<!--" in a code span,
// after a backslash, or with no "-->" in its paragraph is text. open says that
// a comment goes on; span is the length of the code span that goes on.
func inline(s string, next []string, span int) (text string, open bool, stillSpan int) {
	var b strings.Builder
	for i := 0; i < len(s); {
		if span > 0 || s[i] == '`' {
			n := ticks(s[i:])
			switch {
			case span > 0 && s[i] != '`':
				n = 1
			case span == n:
				span = 0
			case span == 0 && (closes(s[i+n:], n) || laterInParagraph(next, func(l string) bool { return closes(l, n) })):
				span = n
			}
			b.WriteString(s[i : i+n])
			i += n
			continue
		}
		switch {
		case s[i] == '\\' && i+1 < len(s):
			b.WriteString(s[i : i+2])
			i += 2
		case strings.HasPrefix(s[i:], "<!--"):
			if end := strings.Index(s[i+2:], "-->"); end >= 0 {
				i += 2 + end + 3
			} else if laterInParagraph(next, func(l string) bool { return strings.Contains(l, "-->") }) {
				return b.String(), true, 0
			} else {
				b.WriteString("<!--")
				i += 4
			}
		default:
			b.WriteByte(s[i])
			i++
		}
	}
	return b.String(), false, span
}

// ticks is the number of backticks at the start of s.
func ticks(s string) int { return len(s) - len(strings.TrimLeft(s, "`")) }

// closes reports a run of exactly n backticks in s.
func closes(s string, n int) bool {
	for i := strings.IndexByte(s, '`'); i >= 0; i = strings.IndexByte(s, '`') {
		s = s[i:]
		if ticks(s) == n {
			return true
		}
		s = s[ticks(s):]
	}
	return false
}

func laterInParagraph(next []string, found func(string) bool) bool {
	for _, l := range next {
		if strings.TrimSpace(l) == "" || newBlock.MatchString(l) {
			return false
		}
		if found(l) {
			return true
		}
	}
	return false
}
