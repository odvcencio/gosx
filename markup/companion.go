package markup

import (
	"fmt"
	"strings"

	"m31labs.dev/gosx/internal/companion"
	"m31labs.dev/gosx/internal/htmlattr"
)

// The functions here serve the framework's page renderers. They record what a
// piece of HTML needs while it is built, so the finished document is not parsed
// again.

const (
	nodeMarked   uint8 = 1 << iota // marks describe this raw HTML completely
	nodeBalanced                   // every element opened inside is closed inside
)

// MarkedHTML is RawHTML whose companion features the writer already recorded.
func MarkedHTML(html string, marks companion.Set, balanced bool) Node {
	n := Node{kind: kindRawHTML, text: html, marks: marks, flags: nodeMarked}
	if balanced {
		n.flags |= nodeBalanced
	}
	return n
}

// BalancedFragment is a Fragment whose parts open and close elements across
// each other but are balanced as a whole.
func BalancedFragment(children ...Node) Node {
	return Node{kind: kindFragment, children: children, flags: nodeBalanced}
}

// KnownBalanced reports that n is HTML a renderer proved to open and close its
// own elements. False means unknown.
func KnownBalanced(n Node) bool { return n.flags&nodeBalanced != 0 }

// UnscannedRaw returns the text of raw HTML that carries no record of its
// companion marks.
func UnscannedRaw(n Node) (string, bool) {
	return n.text, n.kind == kindRawHTML && n.flags&nodeMarked == 0
}

// HasHTML reports whether n can render any output, without rendering it.
func HasHTML(n Node) bool {
	switch n.kind {
	case kindElement:
		return n.tag != ""
	case kindText, kindExpr, kindRawHTML:
		return n.text != ""
	case kindFragment:
		for _, child := range n.children {
			if HasHTML(child) {
				return true
			}
		}
	}
	return false
}

// CompanionMarks returns the companion features n renders. It calls scan only
// for raw HTML that carries no record. exact is false when some raw HTML can
// change how its surroundings parse; the caller must then scan the rendered
// document instead.
func CompanionMarks(n Node, scan func(string) (companion.Set, bool)) (marks companion.Set, exact bool) {
	exact = true
	collectCompanionMarks(n, scan, &marks, &exact)
	return marks, exact
}

func collectCompanionMarks(n Node, scan func(string) (companion.Set, bool), marks *companion.Set, exact *bool) {
	switch n.kind {
	case kindRawHTML:
		if n.flags&nodeMarked != 0 {
			*marks |= n.marks
			return
		}
		found, contained := scan(n.text)
		*marks |= found
		*exact = *exact && contained
	case kindFragment:
		for _, child := range n.children {
			collectCompanionMarks(child, scan, marks, exact)
		}
	case kindElement:
		if !htmlattr.ValidTag(n.tag) {
			return
		}
		inert := strings.EqualFold(n.tag, "template")
		if !inert {
			for _, attr := range n.attrs {
				*marks |= attributeMarks(attr)
			}
		}
		if inert || isTextElement(n.tag) {
			// Nothing inside counts, unless raw HTML closes this element early.
			if rawClosesTag(n.children) {
				*exact = false
			}
			return
		}
		for _, child := range n.children {
			collectCompanionMarks(child, scan, marks, exact)
		}
	}
}

func attributeMarks(attr Attribute) companion.Set {
	if len(attr.name) < len("data-gosx-") || !strings.EqualFold(attr.name[:len("data-gosx-")], "data-gosx-") ||
		(!attr.dispatch && !htmlattr.SafeAuthoredName(attr.name)) {
		return 0
	}
	switch v := attr.value.(type) {
	case string:
		return companion.Attr(attr.name, v)
	case bool:
		if attr.presence || htmlattr.IsBoolean(attr.name) {
			if !v {
				return 0
			}
			return companion.Attr(attr.name, "")
		}
	}
	return companion.Attr(attr.name, fmt.Sprint(attr.value))
}

func isTextElement(tag string) bool {
	switch strings.ToLower(tag) {
	case "iframe", "noembed", "noframes", "noscript", "plaintext", "script", "style", "textarea", "title", "xmp":
		return true
	}
	return false
}

func rawClosesTag(children []Node) bool {
	for _, child := range children {
		if child.kind == kindRawHTML && strings.Contains(child.text, "</") || rawClosesTag(child.children) {
			return true
		}
	}
	return false
}
