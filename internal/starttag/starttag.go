// Package starttag reads the attribute names that a start tag spells out.
//
// golang.org/x/net/html drops a repeated attribute, as a browser does, so its
// tokens and trees cannot show that a document had one. Checks that must refuse
// such a document read the tag's bytes here. The package links an HTML parser,
// so nothing that ships to a browser may import it.
package starttag

import (
	"bytes"
	"io"
	"strings"

	"golang.org/x/net/html"
)

// Repeated reports whether a start tag names an attribute twice. tag is the raw
// bytes of one start tag, as html.Tokenizer.Raw returns them.
func Repeated(tag []byte) bool {
	seen := map[string]bool{}
	for _, name := range names(tag) {
		if seen[name] {
			return true
		}
		seen[name] = true
	}
	return false
}

// DocumentRepeats reports whether any start tag in a document names an
// attribute twice. Tag-shaped text inside scripts and styles does not count.
func DocumentRepeats(document []byte) bool {
	tokenizer := html.NewTokenizer(bytes.NewReader(document))
	for {
		switch tokenizer.Next() {
		case html.ErrorToken:
			// Anything but the end of input leaves the rest unread.
			return tokenizer.Err() != io.EOF
		case html.StartTagToken, html.SelfClosingTagToken:
			if Repeated(tokenizer.Raw()) {
				return true
			}
		}
	}
}

// names follows the attribute states of the HTML tokenizer.
func names(tag []byte) []string {
	const space = " \t\r\n\f"
	i := 1 // past '<'
	at := func(set string) bool { return i < len(tag) && strings.IndexByte(set, tag[i]) >= 0 }
	skip := func(set string) {
		for at(set) {
			i++
		}
	}
	until := func(set string) {
		for i < len(tag) && !at(set) {
			i++
		}
	}
	until(space + "/>")
	var found []string
	for {
		skip(space + "/")
		if i >= len(tag) || tag[i] == '>' {
			return found
		}
		start := i
		i++ // a name may begin with '='
		until(space + "/>=")
		found = append(found, lowerASCII(tag[start:i]))
		skip(space)
		if !at("=") {
			continue
		}
		i++
		skip(space)
		if at(`"'`) {
			quote := tag[i]
			i++
			until(string(quote))
			i++
		} else {
			until(space + ">")
		}
	}
}

func lowerASCII(name []byte) string {
	out := []byte(string(name))
	for i, c := range out {
		if 'A' <= c && c <= 'Z' {
			out[i] = c + 'a' - 'A'
		}
	}
	return string(out)
}
