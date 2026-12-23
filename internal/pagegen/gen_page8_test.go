// go test ./internal/pagegen -update writes this file from exprblank/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "3de20404242191157f6c4b85a68edf685cde666a02bccb1dcb21c8b48fd6e48c",
		IRDigest:   "96f539b9242ba1810b0a8bf026bb5ae1d0afbd5bd22c2862e360db8f43d45264",
		Component:  "Page",
		Source:     "exprblank/page.gsx",
		Render:     page8Component0,
	})
}

// page8Component0 renders Page.
func page8Component0(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Raw(" ")
	w.Start("<p")
	w.AtAttr(4, 0)
	w.Attr("title", w.Select(w.Select(w.Ident("data"), "missing"), "deep"))
	w.OpenTag("p", ">")
	w.At(1)
	w.Value(w.Eval("data.missing.Trim()"))
	w.Raw("|")
	w.At(3)
	w.Value(w.Select(w.Select(w.Ident("data"), "missing"), "deep"))
	w.CloseTag("p")
	w.Raw(" ")
	w.Start("<p")
	w.OpenTag("p", ">")
	w.At(6)
	w.Value(w.Select(w.Ident("data"), "tags"))
	w.Raw("|")
	w.At(8)
	w.Value(w.Select(w.Ident("data"), "none"))
	w.CloseTag("p")
	w.Raw(" ")
	w.Start("<p")
	w.AtAttr(12, 0)
	w.Attr("title", w.Eval("data.row.type"))
	w.OpenTag("p", ">")
	w.At(11)
	w.Value(w.Eval("\"a \" + (data.on ? \"x\" : \"y\")"))
	w.CloseTag("p")
	w.Raw(" ")
	w.CloseTag("main")
}
