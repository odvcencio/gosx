// Package scan reads companion features out of HTML whose attributes were not
// recorded while it was written.
package scan

import (
	"bytes"
	"strings"

	xhtml "golang.org/x/net/html"

	"m31labs.dev/gosx/internal/companion"
)

// Document returns the companions that the elements of body ask for. Elements
// inside <template> are inert and do not count.
func Document(body string) companion.Set {
	if !mayMark(body) {
		return 0
	}
	var marked companion.Set
	tokens := xhtml.NewTokenizer(strings.NewReader(body))
	templateDepth := 0
	for kind := tokens.Next(); kind != xhtml.ErrorToken; kind = tokens.Next() {
		switch kind {
		case xhtml.StartTagToken, xhtml.SelfClosingTagToken:
			// TagName and TagAttr, unlike Token, allocate nothing per tag.
			name, more := tokens.TagName()
			if kind == xhtml.StartTagToken && string(name) == "template" {
				templateDepth++
			}
			if templateDepth > 0 {
				continue
			}
			for more {
				var key, value []byte
				key, value, more = tokens.TagAttr()
				if bytes.HasPrefix(key, []byte("data-gosx-")) {
					marked |= companion.Attr(string(key), string(value))
				}
			}
		case xhtml.EndTagToken:
			if name, _ := tokens.TagName(); string(name) == "template" && templateDepth > 0 {
				templateDepth--
			}
		}
	}
	return marked
}

// StartTag returns the companions one start tag asks for. open is the tag
// without its closing delimiter. It allocates only when the tag names one of the
// attributes, so the renderer can call it for every tag it writes.
func StartTag(open string) companion.Set {
	if !mayMark(open) {
		return 0
	}
	return Document(open + ">")
}

// Fragment scans one piece of a larger document. contained is false when the
// piece can change how the HTML around it parses (a template, or an unclosed
// tag, comment or text element). The caller then has to scan the whole
// document.
func Fragment(html string) (marked companion.Set, contained bool) {
	if strings.IndexByte(html, '<') < 0 && strings.IndexByte(html, '>') < 0 {
		return Document(html), true
	}
	if strings.LastIndexByte(html, '<') > strings.LastIndexByte(html, '>') ||
		strings.Count(html, "<!--") > strings.Count(html, "-->") ||
		!textElementsClosed(html) {
		return 0, false
	}
	return Document(html), true
}

// WalkHook, when a test sets it, is called once for each walk Fragment makes
// over the tags of a piece.
var WalkHook func()

// textElements hold text, not elements, for an HTML parser.
var textElements = [...]string{"iframe", "noembed", "noframes", "noscript", "plaintext", "script", "style", "textarea", "title", "xmp"}

// textElementsClosed walks the tags once. It is false for a piece that names a
// template, or that opens and closes a text element a different number of times.
func textElementsClosed(html string) bool {
	if WalkHook != nil {
		WalkHook()
	}
	var open [len(textElements)]int
	for {
		i := strings.IndexByte(html, '<')
		if i < 0 {
			break
		}
		html = html[i+1:]
		tag, step := html, 1
		if strings.HasPrefix(tag, "/") {
			tag, step = tag[1:], -1
		}
		if tag == "" {
			continue
		}
		// Most tags start with a letter none of the names do.
		switch tag[0] | 0x20 {
		case 'i', 'n', 'p', 's', 't', 'x':
		default:
			continue
		}
		if hasPrefixFold(tag, "template") {
			return false
		}
		for k, name := range textElements {
			if hasPrefixFold(tag, name) {
				open[k] += step
			}
		}
	}
	return open == [len(textElements)]int{}
}

func hasPrefixFold(s, prefix string) bool {
	return len(s) >= len(prefix) && strings.EqualFold(s[:len(prefix)], prefix)
}

// mayMark reports whether html names any attribute that companion.Attr reads.
// It avoids tokenizing the common tag, which has only other data-gosx names.
func mayMark(html string) bool {
	const prefix = "data-gosx-"
	for from := 0; ; {
		// The hyphen after "data" has no case, unlike the letters around it.
		i := strings.IndexByte(html[from:], '-')
		if i < 0 {
			return false
		}
		at := from + i - len("data")
		from += i + 1
		if at < 0 || len(html)-at < len(prefix) || !strings.EqualFold(html[at:at+len(prefix)], prefix) {
			continue
		}
		rest := html[at+len(prefix):]
		for _, name := range [...]string{"reorder", "transfer", "countdown", "watch-effect"} {
			if len(rest) >= len(name) && strings.EqualFold(rest[:len(name)], name) {
				return true
			}
		}
	}
}
