package markup

import (
	"strings"
	"testing"
)

func TestViewTransitionAttributesRender(t *testing.T) {
	got := RenderHTML(El("a",
		Attrs(
			Attr("href", "/products/42"),
			ViewTransitionName("product-42"),
			ViewTransitionClass("product-card"),
			SoftNavViewTransition(),
		),
		Text("Open product"),
	))
	for _, want := range []string{
		`href="/products/42"`,
		`style="view-transition-name: product-42"`,
		`style="view-transition-class: product-card"`,
		`data-gosx-view-transition`,
		`Open product`,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("RenderHTML() = %q; missing %q", got, want)
		}
	}
}

func TestPrefetchHelpersUseNavigationHostModes(t *testing.T) {
	tests := []struct {
		name string
		attr Attribute
		want string
	}{
		{name: "hover intent", attr: PrefetchOnHover(), want: `data-gosx-prefetch="intent"`},
		{name: "visible render", attr: PrefetchOnVisible(), want: `data-gosx-prefetch="render"`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := RenderHTML(El("a", Attrs(Attr("href", "/next"), tt.attr), Text("Next")))
			if !strings.Contains(got, tt.want) {
				t.Errorf("RenderHTML() = %q; want %q", got, tt.want)
			}
		})
	}
}

func TestViewTransitionAndPrefetchHelpersComposeWithElements(t *testing.T) {
	got := RenderHTML(El("main",
		El("a", Attrs(Attr("href", "/next"), SoftNavViewTransition(), PrefetchOnHover()), Text("Next")),
	))
	for _, want := range []string{`<main>`, `<a `, `data-gosx-view-transition`, `data-gosx-prefetch="intent"`, `</main>`} {
		if !strings.Contains(got, want) {
			t.Errorf("RenderHTML() = %q; missing %q", got, want)
		}
	}
}
