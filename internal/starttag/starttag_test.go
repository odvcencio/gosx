package starttag

import (
	"math/rand/v2"
	"slices"
	"strings"
	"testing"

	"golang.org/x/net/html"
)

func TestRepeated(t *testing.T) {
	for _, tc := range []struct {
		tag  string
		want bool
	}{
		{`<a href="/x">`, false},
		{`<script src="/a.js" src="/b.js">`, true},
		{`<link rel=preload HREF=/a.js href='/b.js'/>`, true},
		{`<div a="x a=y" b>`, false},
		{`<div a=x/a=y>`, false},
		{`<div a/a>`, true},
		{`<div a = "1"b a>`, true},
		{`<p =x>`, false},
		{`<br/>`, false},
		{`<p a='b" a=c' b>`, false},
		{`<p a=b a="c`, true},
		{`<p a="b a=c>`, false},
	} {
		if got := Repeated([]byte(tc.tag)); got != tc.want {
			t.Errorf("Repeated(%q) = %v, want %v", tc.tag, got, tc.want)
		}
	}
}

func TestDocumentRepeats(t *testing.T) {
	for _, tc := range []struct {
		document string
		want     bool
	}{
		{`<p class="a">x</p>`, false},
		{`<p></p><p id="a" id="b">`, true},
		{`<script>const s = '<p a a>';</script>`, false},
		{`<!-- <p a a> -->`, false},
	} {
		if got := DocumentRepeats([]byte(tc.document)); got != tc.want {
			t.Errorf("DocumentRepeats(%q) = %v, want %v", tc.document, got, tc.want)
		}
	}
}

// The names here must be the ones the pinned tokenizer reads, before it drops
// the repeats.
func TestNamesAgreeWithTokenizer(t *testing.T) {
	alphabet := []string{"a", "B", "=", "\"", "'", "/", " ", "\t", "<", ">", "&amp;", "é"}
	random := rand.New(rand.NewPCG(1, 2))
	for range 200000 {
		var b strings.Builder
		b.WriteString("<p ")
		for range random.IntN(14) {
			b.WriteString(alphabet[random.IntN(len(alphabet))])
		}
		b.WriteString(">")
		tokenizer := html.NewTokenizer(strings.NewReader(b.String()))
		if kind := tokenizer.Next(); kind != html.StartTagToken && kind != html.SelfClosingTagToken {
			continue // the tag did not close
		}
		raw := slices.Clone(tokenizer.Raw())
		var want []string
		for _, attr := range tokenizer.Token().Attr {
			want = append(want, attr.Key)
		}
		var got []string
		for _, name := range names(raw) {
			if !slices.Contains(got, name) {
				got = append(got, name)
			}
		}
		if !slices.Equal(got, want) {
			t.Fatalf("%q: names %q, tokenizer %q", raw, got, want)
		}
	}
}
