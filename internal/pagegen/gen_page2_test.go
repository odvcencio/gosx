// go test ./internal/pagegen -update writes this file from rows/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "04d4b5251ba170dc1f6c2a337721cc0b25554f0f368a75c02b8d49980ca14306",
		IRDigest:   "d9ffc8c3e5485b8b6a0371000eda1caec18f26dded602085a6436db7b3aa6377",
		Component:  "Page",
		Source:     "rows/page.gsx",
		Render:     page2Component0,
	})
}

// page2Component0 renders Page.
func page2Component0(w *route.PageWriter) {
	w.Start("<table")
	w.OpenTag("table", ">")
	w.Raw(" ")
	w.Start("<tbody")
	w.OpenTag("tbody", ">")
	w.Raw(" ")
	w.Unreplaced(16, func(w *route.PageWriter) {
		w.Each(16, func(w *route.PageWriter) {
			w.Raw(" ")
			w.Start("<tr")
			w.AtAttr(14, 0)
			w.Attr("data-index", w.Ident("i"))
			w.AtAttr(14, 1)
			w.Attr("class", w.Select(w.Ident("row"), "tone"))
			w.OpenTag("tr", ">")
			w.Raw(" ")
			w.Start("<td")
			w.OpenTag("td", ">")
			w.At(4)
			w.Value(w.Select(w.Ident("row"), "name"))
			w.CloseTag("td")
			w.Raw(" ")
			w.Start("<td")
			w.OpenTag("td", ">")
			w.At(7)
			w.Value(w.Select(w.Ident("row"), "count"))
			w.CloseTag("td")
			w.Raw(" ")
			w.Start("<td")
			w.OpenTag("td", ">")
			w.Start("<a")
			w.AtAttr(11, 0)
			w.Attr("href", w.Select(w.Ident("row"), "href"))
			w.AtAttr(11, 1)
			w.Attr("title", w.Select(w.Ident("row"), "name"))
			w.OpenTag("a", ">")
			w.Raw("Open")
			w.CloseTag("a")
			w.CloseTag("td")
			w.Raw(" ")
			w.CloseTag("tr")
			w.Raw(" ")
		})
	})
	w.Raw(" ")
	w.CloseTag("tbody")
	w.Raw(" ")
	w.CloseTag("table")
}
