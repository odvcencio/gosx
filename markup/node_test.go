package markup_test

import (
	"fmt"
	"testing"

	"m31labs.dev/gosx/markup"
)

func ExampleRenderHTML() {
	n := markup.El("p", markup.Attrs(markup.Attr("class", "note")), markup.Text("Saved"))
	fmt.Println(markup.RenderHTML(n))
	// Output: <p class="note">Saved</p>
}

func TestRenderHTMLEscapesTextAndAttributes(t *testing.T) {
	n := markup.El("div", markup.Attrs(markup.Attr("title", `a"b<c`), markup.Attr("hidden", true)),
		markup.Text("<b>x</b>"), markup.RawHTML("<i>y</i>"), markup.El("br"))
	want := `<div title="a&#34;b&lt;c" hidden>&lt;b&gt;x&lt;/b&gt;<i>y</i><br /></div>`
	if got := markup.RenderHTML(n); got != want {
		t.Fatalf("RenderHTML = %q, want %q", got, want)
	}
}

func TestRenderHTMLDropsInvalidTagsAndZeroAttributes(t *testing.T) {
	if got := markup.RenderHTML(markup.El("x y", markup.Text("z"))); got != "" {
		t.Fatalf("invalid tag rendered %q, want empty", got)
	}
	n := markup.El("span", markup.Attrs(markup.Attribute{}, markup.Attr("id", "a")))
	if got, want := markup.RenderHTML(n), `<span id="a"></span>`; got != want {
		t.Fatalf("zero Attribute rendered %q, want %q", got, want)
	}
}

// RenderHTML expands the managed-form shorthand itself, so a form built in a
// browser build renders the same contract as one built on the server.
func TestRenderHTMLExpandsManagedFormShorthand(t *testing.T) {
	n := markup.El("form", markup.Attrs(markup.BoolAttr(markup.ManagedFormShorthandAttr)))
	want := fmt.Sprintf(`<form %s %s="idle" %s="form" %s="bootstrap" %s="native-form"></form>`,
		markup.ManagedFormAttr, markup.ManagedFormStateAttr, markup.EnhancementAttr,
		markup.EnhancementLayerAttr, markup.RuntimeFallbackAttr)
	if got := markup.RenderHTML(n); got != want {
		t.Fatalf("RenderHTML managed form = %q, want %q", got, want)
	}
	if got := markup.RenderAttrs(markup.ManagedFormAttrs(markup.ManagedFormOptions{Method: "POST"})); got != ` data-gosx-form data-gosx-form-mode="post" data-gosx-form-state="idle" data-gosx-enhance="form" data-gosx-enhance-layer="bootstrap" data-gosx-fallback="native-form"` {
		t.Fatalf("ManagedFormAttrs(POST) = %q", got)
	}
}

func TestPlainTextAndExpr(t *testing.T) {
	n := markup.Fragment(markup.Text("a"), markup.Expr(1), markup.RawHTML("<b>"), markup.Expr(markup.Text("c")),
		markup.Expr([]markup.Node{markup.Text("d")}))
	if got := markup.PlainText(n); got != "a1cd" {
		t.Fatalf("PlainText = %q, want a1cd", got)
	}
	if !(markup.Node{}).IsZero() || markup.Text("").IsZero() {
		t.Fatal("IsZero must hold only for the zero Node")
	}
}

func TestElReusedAttrListDoesNotShareBackingArray(t *testing.T) {
	base := make(markup.AttrList, 1, 2)
	base[0] = markup.Attr("id", "x")
	first := markup.El("span", base, markup.Attrs(markup.Attr("title", "first")))
	second := markup.El("span", base, markup.Attrs(markup.Attr("title", "second")))
	if got, want := markup.RenderHTML(first), `<span id="x" title="first"></span>`; got != want {
		t.Fatalf("first = %q, want %q", got, want)
	}
	if got, want := markup.RenderHTML(second), `<span id="x" title="second"></span>`; got != want {
		t.Fatalf("second = %q, want %q", got, want)
	}
}

func TestRenderHTMLBooleanAttributesMatchCSSAndHydration(t *testing.T) {
	css := `[disabled] { opacity: .5 } [aria-disabled="false"] { cursor: pointer } [aria-pressed="mixed"] { font-weight: bold }`
	n := markup.Fragment(
		markup.El("style", markup.RawHTML(css)),
		markup.El("div", markup.Attrs(
			markup.Attr("id", "controls"),
			markup.Attr("data-gosx-island", "Controls"),
			markup.Attr("data-gosx-enhance", "island"),
			markup.Attr("data-gosx-enhance-layer", "runtime"),
			markup.Attr("data-gosx-fallback", "server"),
		),
			markup.El("button", markup.Attrs(
				markup.Attr("class", "true"), markup.Attr("disabled", true),
				markup.Attr("aria-disabled", "true"), markup.Attr("aria-pressed", "true"),
			), markup.Text("true")),
			markup.El("button", markup.Attrs(
				markup.Attr("class", "false"), markup.Attr("disabled", false),
				markup.Attr("aria-disabled", "false"), markup.Attr("aria-pressed", "mixed"),
			), markup.Text("false")),
			markup.El("button", markup.Attrs(
				markup.Attr("class", "empty"), markup.Attr("disabled", ""),
				markup.Attr("aria-disabled", ""), markup.Attr("aria-pressed", "false"),
			), markup.Text("empty")),
			markup.El("button", markup.Attrs(
				markup.Attr("class", "absent"), markup.Attr("aria-disabled", "false"),
				markup.Attr("aria-pressed", "mixed"),
			), markup.Text("absent")),
		),
	)
	want := `<style>` + css + `</style><div id="controls" data-gosx-island="Controls" data-gosx-enhance="island" data-gosx-enhance-layer="runtime" data-gosx-fallback="server"><button class="true" disabled aria-disabled="true" aria-pressed="true">true</button><button class="false" aria-disabled="false" aria-pressed="mixed">false</button><button class="empty" disabled="" aria-disabled="" aria-pressed="false">empty</button><button class="absent" aria-disabled="false" aria-pressed="mixed">absent</button></div>`
	if got := markup.RenderHTML(n); got != want {
		t.Fatalf("RenderHTML boolean attributes = %q, want %q", got, want)
	}
}

func TestRenderHTMLIntegerAttributes(t *testing.T) {
	n := markup.El("div", markup.Attrs(
		markup.Attr("data-int", int(42)),
		markup.Attr("data-neg-int", int(-7)),
		markup.Attr("data-int64", int64(-42000000000)),
		markup.Attr("data-uint", uint(7)),
		markup.Attr("data-uint64", uint64(18446744073709551615)),
	))
	want := `<div data-int="42" data-neg-int="-7" data-int64="-42000000000" data-uint="7" data-uint64="18446744073709551615"></div>`
	if got := markup.RenderHTML(n); got != want {
		t.Fatalf("RenderHTML integer attrs = %q, want %q", got, want)
	}
}

func TestRenderHTMLIconLinkDataURLOnlyOnLink(t *testing.T) {
	const iconHref = "data:image/png;base64,iVBORw0KGgo="
	// A <link rel="icon"> keeps its data: href verbatim (icon exemption
	// from URL filtering).
	icon := markup.El("link", markup.Attrs(
		markup.Attr("rel", "icon"),
		markup.Attr("href", iconHref),
	))
	if got, want := markup.RenderHTML(icon), `<link rel="icon" href="`+iconHref+`" />`; got != want {
		t.Fatalf("icon link = %q, want %q", got, want)
	}
	// The same rel="icon" data: href on a non-link element gets no icon
	// exemption and goes through ordinary URL filtering, which drops the
	// data: URL.
	nonLink := markup.El("a", markup.Attrs(
		markup.Attr("rel", "icon"),
		markup.Attr("href", iconHref),
	), markup.Text("home"))
	if got, want := markup.RenderHTML(nonLink), `<a rel="icon" href="#">home</a>`; got != want {
		t.Fatalf("non-link rel=icon = %q, want %q", got, want)
	}
	// A <link> whose rel is not "icon" likewise gets no exemption.
	stylesheet := markup.El("link", markup.Attrs(
		markup.Attr("rel", "stylesheet"),
		markup.Attr("href", iconHref),
	))
	if got, want := markup.RenderHTML(stylesheet), `<link rel="stylesheet" href="#" />`; got != want {
		t.Fatalf("stylesheet link = %q, want %q", got, want)
	}
}

func TestRenderHTMLVoidElementsCaseInsensitive(t *testing.T) {
	tests := []struct {
		name string
		node markup.Node
		want string
	}{
		{"uppercase BR", markup.El("BR"), `<BR />`},
		{"mixed-case Link", markup.El("Link", markup.Attrs(markup.Attr("rel", "stylesheet"), markup.Attr("href", "/x.css"))), `<Link rel="stylesheet" href="/x.css" />`},
		{"mixed-case Img", markup.El("Img", markup.Attrs(markup.Attr("src", "/x.png"), markup.Attr("alt", "x"))), `<Img src="/x.png" alt="x" />`},
		{"six-letter source", markup.El("source", markup.Attrs(markup.Attr("src", "/x.mp4"))), `<source src="/x.mp4" />`},
		{"uppercase DIV non-void", markup.El("DIV", markup.Text("x")), `<DIV>x</DIV>`},
		{"mixed-case Span non-void", markup.El("Span", markup.Text("x")), `<Span>x</Span>`},
		{"seven-letter section non-void", markup.El("section", markup.Text("x")), `<section>x</section>`},
		{"one-letter A non-void", markup.El("A", markup.Attrs(markup.Attr("href", "/")), markup.Text("x")), `<A href="/">x</A>`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := markup.RenderHTML(tt.node); got != tt.want {
				t.Fatalf("RenderHTML = %q, want %q", got, tt.want)
			}
		})
	}
}
