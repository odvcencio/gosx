// go test ./internal/pagegen -update writes this file from exprimport/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "6c3631736ef1091dc9c0305bd41f7d32ff57e9fe74a4448df5b99b60786b94d4",
		IRDigest:   "0b15c26083d2b867ea009db419ef1a26589d6b7cc24272f4fbe419ebe1d46a36",
		Component:  "Page",
		Source:     "exprimport/page.gsx",
		Render:     page23Component1,
	})
}

// page23Component0 renders Card.
func page23Component0(w *route.PageWriter) {
	w.Start("<b")
	w.OpenTag("b", ">")
	w.At(0)
	w.Value(w.Ident("title"))
	w.CloseTag("b")
}

// page23Component1 renders Page.
func page23Component1(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Start("<p")
	w.AtAttr(3, 0)
	w.Attr("title", w.Eval("label"))
	w.OpenTag("p", ">")
	w.At(2)
	w.Value(w.Eval("user.Name"))
	w.CloseTag("p")
	w.Call(4, page23Component0, nil)
	w.CloseTag("main")
}
