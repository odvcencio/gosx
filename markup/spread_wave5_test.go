package markup

import "testing"

func TestSpreadDeterministicOrderAndVoidCase(t *testing.T) {
	attrs := Spread(map[string]any{
		"z-index":    "2",
		"aria-label": "card",
		"data-id":    "42",
		"class":      "box",
		"onclick":    "bad()",
		"href":       "/safe",
	})
	html := RenderHTML(El("DIV", attrs, El("IMG", Attrs(Attr("src", "/a.png")))))
	want := `<DIV aria-label="card" class="box" data-id="42" href="/safe" z-index="2"><IMG src="/a.png" /></DIV>`
	if html != want {
		t.Fatalf("got:\n  %s\nwant:\n  %s", html, want)
	}
}
