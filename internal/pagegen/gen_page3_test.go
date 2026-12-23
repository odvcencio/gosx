// go test ./internal/pagegen -update writes this file from typed/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "7c5d22ad88542bf76e78f4c9c461ab53a6933957c37af74a7feb95f7beace0de",
		IRDigest:   "b0e2eadb52a8d03224c8ab8d6836a40abc7b208a9648e33a62533328c751ae1b",
		Component:  "Page",
		Source:     "typed/page.gsx",
		Render:     page3Component1,
	})
}

type page3Component0Props struct {
	Label string
}

// page3Component0 renders Badge.
func page3Component0(w *route.PageWriter) {
	var p page3Component0Props
	values, ok := w.Props()
	if ok {
		p.Label, ok = values["Label"].(string)
	}
	if !ok {
		w.Node(1)
		return
	}
	_ = p
	w.Start("<span class=\"badge\"")
	w.AtAttr(1, 1)
	w.AttrString("data-label", p.Label)
	w.OpenTag("span", ">")
	w.At(0)
	w.Text(p.Label)
	w.CloseTag("span")
}

type page3Component1Props struct {
	Count int
	Note  string
	Open  bool
	Title string
}

// page3Component1 renders Page.
func page3Component1(w *route.PageWriter) {
	var p page3Component1Props
	values, ok := w.Props()
	if ok {
		p.Count, ok = values["Count"].(int)
	}
	if ok {
		p.Note, ok = values["Note"].(string)
	}
	if ok {
		p.Open, ok = values["Open"].(bool)
	}
	if ok {
		p.Title, ok = values["Title"].(string)
	}
	if !ok {
		w.Node(16)
		return
	}
	_ = p
	w.Start("<section")
	w.AtAttr(16, 0)
	w.Attr("data-count", p.Count)
	w.AtAttr(16, 1)
	w.Attr("data-open", p.Open)
	w.AtAttr(16, 2)
	w.Attr("hidden", p.Open)
	w.OpenTag("section", ">")
	w.Raw(" ")
	w.Start("<h1")
	w.OpenTag("h1", ">")
	w.At(3)
	w.Text(p.Title)
	w.CloseTag("h1")
	w.Raw(" ")
	w.Start("<p")
	w.AtAttr(7, 0)
	w.AttrString("title", p.Note)
	w.OpenTag("p", ">")
	w.At(6)
	w.Text(p.Note)
	w.CloseTag("p")
	w.Raw(" ")
	w.Start("<output")
	w.OpenTag("output", ">")
	w.At(9)
	w.Value(p.Count)
	w.CloseTag("output")
	w.Raw(" ")
	w.Call(12, page3Component0, nil)
	w.Raw(" ")
	w.Call(14, page3Component0, nil)
	w.Raw(" ")
	w.CloseTag("section")
}
