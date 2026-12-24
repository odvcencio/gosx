// go test ./internal/pagegen -update writes this file from errcall/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "6b43246d44c0e384f569cfefd1d31b437feeacc337a814bef86005eb364b4b14",
		IRDigest:   "4427c0d18c91441badec5b87a4b0d47ab41838d31dee9b49deb35fc7e91266bd",
		Component:  "Page",
		Source:     "errcall/page.gsx",
		Render:     page13Component1,
	})
}

// page13Component0 renders Card.
func page13Component0(w *route.PageWriter) {
	w.Start("<div")
	w.AtAttr(1, 0)
	w.Attr("title", w.Select(w.Ident("props"), "title"))
	w.OpenTag("div", ">")
	w.At(0)
	w.Value(w.Ident("children"))
	w.CloseTag("div")
}

// page13Component1 renders Page.
func page13Component1(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Call(4, page13Component0, func(w *route.PageWriter) {
		w.Start("<p")
		w.OpenTag("p", ">")
		w.Raw("static child")
		w.CloseTag("p")
	})
	w.CloseTag("main")
}
