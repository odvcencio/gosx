package markup_test

import (
	"strconv"
	"testing"

	"m31labs.dev/gosx"
)

func benchmarkPageTree(marked bool) gosx.Node {
	rows := make([]any, 100)
	for i := range rows {
		attrs := gosx.Attrs(gosx.Attr("id", "row-"+strconv.Itoa(i)), gosx.Attr("class", "row"))
		if marked && i%10 == 0 {
			attrs = append(attrs, gosx.Attr("data-gosx-countdown", "2030-01-01T00:00:00Z"))
		}
		rows[i] = gosx.El("li", attrs, gosx.Text("A row of page text"))
	}
	return gosx.El("main", gosx.El("ul", rows...))
}

func benchmarkRenderTree(b *testing.B, marked bool) {
	tree := benchmarkPageTree(marked)
	b.ReportAllocs()
	for b.Loop() {
		b.SetBytes(int64(len(gosx.RenderHTML(tree))))
	}
}

func BenchmarkPageTreeRender(b *testing.B)       { benchmarkRenderTree(b, false) }
func BenchmarkPageTreeRenderMarked(b *testing.B) { benchmarkRenderTree(b, true) }
