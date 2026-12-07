package island

import (
	"testing"

	"m31labs.dev/gosx/client/vm"
)

// TestResolvedHTMLEmitsEmptyTextMarkerBeforeSiblings pins the SSR half of the
// empty-text sibling contract: an empty text node before a following sibling
// emits <!--gosx-empty-text--> so browser HTML parsers keep sibling indices
// aligned with the Go VDOM's child list. Sole and trailing empty text nodes
// emit no marker so minimal markup stays unchanged.
func TestResolvedHTMLEmitsEmptyTextMarkerBeforeSiblings(t *testing.T) {
	const marker = "<!--" + EmptyTextMarker + "-->"

	t.Run("empty text before element sibling", func(t *testing.T) {
		tree := &vm.ResolvedTree{
			Nodes: []vm.ResolvedNode{
				{Tag: "span", Attrs: []vm.ResolvedAttr{{Name: "class", Value: "crest"}}, Children: []int{1, 2, 3}},
				{Tag: "b", Attrs: []vm.ResolvedAttr{{Name: "class", Value: "rank"}}},
				{Text: ""},
				{Tag: "svg", Children: []int{4}},
				{Tag: "path"},
			},
		}
		got := RenderResolvedHTML(nil, tree)
		want := `<span class="crest"><b class="rank"></b>` + marker + `<svg><path></path></svg></span>`
		if got != want {
			t.Fatalf("html =\n%s\nwant\n%s", got, want)
		}
	})

	t.Run("leading empty text before text sibling", func(t *testing.T) {
		tree := &vm.ResolvedTree{
			Nodes: []vm.ResolvedNode{
				{Tag: "div", Children: []int{1, 2}},
				{Text: ""},
				{Text: "after"},
			},
		}
		got := RenderResolvedHTML(nil, tree)
		want := `<div>` + marker + `after</div>`
		if got != want {
			t.Fatalf("html =\n%s\nwant\n%s", got, want)
		}
	})

	t.Run("sole and trailing empty text nodes omit marker", func(t *testing.T) {
		sole := &vm.ResolvedTree{
			Nodes: []vm.ResolvedNode{
				{Tag: "div", Children: []int{1}},
				{Text: ""},
			},
		}
		if got, want := RenderResolvedHTML(nil, sole), `<div></div>`; got != want {
			t.Fatalf("sole empty text = %q, want %q", got, want)
		}
		trailing := &vm.ResolvedTree{
			Nodes: []vm.ResolvedNode{
				{Tag: "div", Children: []int{1, 2}},
				{Tag: "span", Text: "x"},
				{Text: ""},
			},
		}
		if got, want := RenderResolvedHTML(nil, trailing), `<div><span>x</span></div>`; got != want {
			t.Fatalf("trailing empty text = %q, want %q", got, want)
		}
	})

	t.Run("rawtext and rcdata elements omit comment markers", func(t *testing.T) {
		for _, tag := range []string{"textarea", "script", "style", "title"} {
			tree := &vm.ResolvedTree{
				Nodes: []vm.ResolvedNode{
					{Tag: tag, Children: []int{1, 2}},
					{Text: ""},
					{Text: "body"},
				},
			}
			got := RenderResolvedHTML(nil, tree)
			want := "<" + tag + ">body</" + tag + ">"
			if got != want {
				t.Fatalf("%s html = %q, want %q", tag, got, want)
			}
		}
	})

	t.Run("table empty text before row keeps marker", func(t *testing.T) {
		tree := &vm.ResolvedTree{
			Nodes: []vm.ResolvedNode{
				{Tag: "table", Children: []int{1, 2}},
				{Text: ""},
				{Tag: "tr"},
			},
		}
		got := RenderResolvedHTML(nil, tree)
		want := `<table>` + marker + `<tbody data-gosx-implicit=""><tr></tr></tbody></table>`
		if got != want {
			t.Fatalf("table html =\n%s\nwant\n%s", got, want)
		}
	})
}
