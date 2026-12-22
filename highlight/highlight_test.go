//go:build !js || !wasm

package highlight

import (
	"strings"
	"testing"

	gotreesitter "github.com/odvcencio/gotreesitter"
	"github.com/odvcencio/gotreesitter/grammars"
)

func TestGoKeywordHighlighting(t *testing.T) {
	result := Go("func main() {}")
	if !strings.Contains(result, "ts-keyword") {
		t.Fatal("expected ts-keyword class for 'func'")
	}
}

func TestGoStringHighlighting(t *testing.T) {
	result := Go(`x := "hello"`)
	if !strings.Contains(result, "ts-string") {
		t.Fatal("expected ts-string class")
	}
}

func TestGoNumberHighlighting(t *testing.T) {
	result := Go("x := 42")
	if !strings.Contains(result, "ts-number") {
		t.Fatal("expected ts-number class")
	}
}

func TestGoCommentHighlighting(t *testing.T) {
	result := Go("// this is a comment")
	if !strings.Contains(result, "ts-comment") {
		t.Fatal("expected ts-comment class")
	}
}

func TestGoTypeHighlighting(t *testing.T) {
	result := Go("var x MyType")
	if !strings.Contains(result, "ts-type") {
		t.Fatalf("expected ts-type class for capitalized identifier, got %q", result)
	}
}

func TestGoBuiltinHighlighting(t *testing.T) {
	result := Go("x := len(s)")
	if !strings.Contains(result, "ts-builtin") {
		t.Fatal("expected ts-builtin class for 'len'")
	}
}

func TestGoSXHighlighting(t *testing.T) {
	result := GoSX(`func Page() Node {
	return <Scene3D class="scene-shell">{value}</Scene3D>
}`)
	if !strings.Contains(result, `ts-tag">Scene3D</span>`) {
		t.Fatal("expected ts-tag class for GoSX tag")
	}
	if !strings.Contains(result, `ts-attr">class</span>`) {
		t.Fatal("expected ts-attr class for GoSX attribute")
	}
}

func TestGoSXStrictComponentHighlighting(t *testing.T) {
	result := GoSX(`component Card(props: CardProps) {
	return <article>{props.Title}</article>
}`)
	if !strings.Contains(result, `ts-keyword">component</span>`) {
		t.Fatalf("expected strict component keyword highlighting, got %q", result)
	}
	if !strings.Contains(result, `ts-tag">article</span>`) {
		t.Fatalf("expected strict component tag highlighting, got %q", result)
	}
}

func TestJavaScriptHighlighting(t *testing.T) {
	result := JavaScript(`await page.goto("/docs/runtime")`)
	if !strings.Contains(result, "ts-keyword") {
		t.Fatal("expected ts-keyword class for JavaScript")
	}
}

func TestJSONHighlighting(t *testing.T) {
	result := JSON(`{"cache": true}`)
	if !strings.Contains(result, "ts-bool") {
		t.Fatal("expected ts-bool class for JSON")
	}
}

func TestNormalizeLanguage(t *testing.T) {
	if got := NormalizeLanguage("gsx"); got != LangGoSX {
		t.Fatalf("expected gsx to normalize to %q, got %q", LangGoSX, got)
	}
	if got := NormalizeLanguage("sh"); got != LangBash {
		t.Fatalf("expected sh to normalize to %q, got %q", LangBash, got)
	}
	if got := NormalizeLanguage("unknown"); got != LangText {
		t.Fatalf("expected unknown to normalize to %q, got %q", LangText, got)
	}
}

func TestLabel(t *testing.T) {
	if got := Label("gosx"); got != "GoSX" {
		t.Fatalf("expected GoSX label, got %q", got)
	}
	if got := Label("json"); got != "JSON" {
		t.Fatalf("expected JSON label, got %q", got)
	}
}

func TestGoEmpty(t *testing.T) {
	result := Go("")
	if result != "" {
		t.Fatalf("expected empty, got %q", result)
	}
}

func TestGoEscaping(t *testing.T) {
	result := Go("x := \"<script>\"")
	if strings.Contains(result, "<script>") {
		t.Fatal("expected HTML escaping")
	}
}

func TestPlainTextEscaping(t *testing.T) {
	result := HTML("text", `<div>unsafe</div>`)
	if strings.Contains(result, "<div>unsafe</div>") {
		t.Fatal("expected plain-text escaping")
	}
}

func TestLineNumbers(t *testing.T) {
	result := LineNumbers(5)
	if !strings.Contains(result, "1") || !strings.Contains(result, "5") {
		t.Fatalf("expected 1-5, got %q", result)
	}
}

func TestLineCount(t *testing.T) {
	if LineCount("a\nb\nc") != 3 {
		t.Fatal("expected 3 lines")
	}
	if LineCount("") != 1 {
		t.Fatal("expected 1 line for empty")
	}
}

func stripHighlightTags(t *testing.T, htmlText string) string {
	t.Helper()
	var b strings.Builder
	for i := 0; i < len(htmlText); {
		if htmlText[i] == '<' {
			end := strings.IndexByte(htmlText[i:], '>')
			if end < 0 {
				t.Fatalf("unterminated tag in %q", htmlText)
			}
			i += end + 1
			continue
		}
		b.WriteByte(htmlText[i])
		i++
	}
	return b.String()
}

func TestBestParseAttemptSkipsFallbackAfterCleanOriginal(t *testing.T) {
	lang := grammars.GoLanguage()
	pool := gotreesitter.NewParserPool(lang)
	calls := 0
	result, err := bestParseAttempt("package main\n", classifyGoNode, func(source string) (*gotreesitter.Tree, *gotreesitter.Language, error) {
		calls++
		tree, err := pool.Parse([]byte(source))
		return tree, lang, err
	}, []parseAttempt{{source: "package main\n"}, {source: "package demo\nfunc _snippet() {}"}})
	if err != nil {
		t.Fatal(err)
	}
	if result == nil {
		t.Fatal("bestParseAttempt returned nil")
	}
	defer result.release()
	if calls != 1 {
		t.Fatalf("parse attempts = %d, want 1", calls)
	}
}

func TestGoHighlightPreservesNonASCIIIdentifiers(t *testing.T) {
	source := "var π = 1\nvar 数据 = 2"
	if got := stripHighlightTags(t, Go(source)); got != source {
		t.Fatalf("highlighted text = %q, want %q", got, source)
	}
}

func TestGoHighlightCommentOnlyAfterStringLiteral(t *testing.T) {
	result := Go(`u := "https://example.org" // comment`)
	if got := strings.Count(result, "ts-comment"); got != 1 {
		t.Fatalf("ts-comment spans = %d, want 1: %s", got, result)
	}
	if !strings.Contains(result, "https://example.org") {
		t.Fatalf("URL literal missing from highlighted output: %s", result)
	}
	if !strings.Contains(result, "// comment") {
		t.Fatalf("trailing comment missing from highlighted output: %s", result)
	}
	stringAt := strings.Index(result, "ts-string")
	urlAt := strings.Index(result, "https://example.org")
	commentAt := strings.Index(result, "ts-comment")
	if !(stringAt >= 0 && stringAt < urlAt && urlAt < commentAt) {
		t.Fatalf("expected URL inside string span before the comment span: %s", result)
	}
}
