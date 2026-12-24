package scan

import (
	"math/rand"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/companion"
)

// perNameFragment is Fragment as it was, with one pass for each name.
func perNameFragment(html string) (companion.Set, bool) {
	if strings.IndexByte(html, '<') < 0 && strings.IndexByte(html, '>') < 0 {
		return Document(html), true
	}
	count := func(rest, prefix string) int {
		n := 0
		for {
			i := strings.IndexByte(rest, '<')
			if i < 0 || len(rest)-i < len(prefix) {
				return n
			}
			if strings.EqualFold(rest[i:i+len(prefix)], prefix) {
				n++
			}
			rest = rest[i+1:]
		}
	}
	if count(html, "<template") > 0 || count(html, "</template") > 0 ||
		strings.LastIndexByte(html, '<') > strings.LastIndexByte(html, '>') ||
		strings.Count(html, "<!--") > strings.Count(html, "-->") {
		return 0, false
	}
	for _, name := range textElements {
		if count(html, "<"+name) != count(html, "</"+name) {
			return 0, false
		}
	}
	return Document(html), true
}

func TestFragmentMatchesThePerNameScan(t *testing.T) {
	parts := []string{"<p>", "</p>", "text", "<template>", "</Template>", "<script>", "</SCRIPT>", "<style>", "</style>", "<!--", "-->", "<", ">", "</", "/", "ſ", "é", "<textarea x>", "</textarea>", "<title>", "</title>", "<p data-gosx-reorder>", "<i DATA-GOSX-COUNTDOWN=1>", "<noscript", "<iframe>", "</iframe>", "<noembed>", "<noframes>", "<plaintext>", "<xmp>", "</xmp>", "<path/>", "<span>"}
	r := rand.New(rand.NewSource(1))
	for n := 0; n < 100000; n++ {
		var b strings.Builder
		for k := r.Intn(8); k > 0; k-- {
			b.WriteString(parts[r.Intn(len(parts))])
		}
		wantMarks, wantContained := perNameFragment(b.String())
		marks, contained := Fragment(b.String())
		if marks != wantMarks || contained != wantContained {
			t.Fatalf("%q: %v %v, want %v %v", b.String(), marks, contained, wantMarks, wantContained)
		}
	}
}
