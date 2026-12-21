package markup_test

import (
	"errors"
	"io"
	"strings"
	"testing"

	"m31labs.dev/gosx/markup"
)

func benchmarkMarkupSlimNode() markup.Node {
	rows := make([]markup.Node, 0, 64)
	for i := 0; i < cap(rows); i++ {
		rows = append(rows, markup.El("li",
			markup.Attrs(markup.Attr("class", "item")),
			markup.Text("A compact server-rendered item"),
		))
	}
	return markup.El("main",
		markup.Attrs(markup.Attr("id", "results")),
		markup.El("h1", markup.Text("Results")),
		markup.El("ul", markup.Fragment(rows...)),
	)
}

var benchmarkMarkupSlimHTML string
var benchmarkMarkupSlimErr error

func BenchmarkMarkupSlimRenderHTML(b *testing.B) {
	node := benchmarkMarkupSlimNode()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		benchmarkMarkupSlimHTML = markup.RenderHTML(node)
	}
}

func BenchmarkMarkupSlimRenderHTMLTo(b *testing.B) {
	node := benchmarkMarkupSlimNode()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		benchmarkMarkupSlimErr = markup.RenderHTMLTo(io.Discard, node)
	}
}

type renderHTMLTestWriter struct {
	calls int
	err   error
}

func (w *renderHTMLTestWriter) Write(p []byte) (int, error) {
	w.calls++
	if w.err != nil {
		return 0, w.err
	}
	return len(p) - 1, nil
}

func TestRenderHTMLToPropagatesWriteErrorsAndStops(t *testing.T) {
	wantErr := errors.New("writer failed")
	for _, tt := range []struct {
		name string
		err  error
		want error
	}{
		{name: "short write", want: io.ErrShortWrite},
		{name: "writer error", err: wantErr, want: wantErr},
	} {
		t.Run(tt.name, func(t *testing.T) {
			writer := &renderHTMLTestWriter{err: tt.err}
			node := markup.RawHTML(strings.Repeat("x", 128*1024))
			if err := markup.RenderHTMLTo(writer, node); !errors.Is(err, tt.want) {
				t.Fatalf("RenderHTMLTo error = %v, want %v", err, tt.want)
			}
			if writer.calls != 1 {
				t.Fatalf("writer called %d times after first failure, want 1", writer.calls)
			}
		})
	}
}

func TestRenderHTMLToMatchesRenderHTML(t *testing.T) {
	node := benchmarkMarkupSlimNode()
	var output strings.Builder
	if err := markup.RenderHTMLTo(&output, node); err != nil {
		t.Fatal(err)
	}
	if got, want := output.String(), markup.RenderHTML(node); got != want {
		t.Fatalf("RenderHTMLTo output differs from RenderHTML")
	}
}

var _ io.Writer = (*renderHTMLTestWriter)(nil)
