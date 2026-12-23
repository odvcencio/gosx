// go test ./internal/pagegen -update writes this file from exprslice/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "0e1a5b164497c7832e21cbdcc948d5663a8a4d246d1594245aeba7f000a2af0c",
		IRDigest:   "d00d92d8e56b86e6a3d558fe35fdf9332a661450f7f87f58b14aa27b48cadb9b",
		Component:  "Page",
		Source:     "exprslice/page.gsx",
		Render:     page11Component0,
	})
}

// page11Component0 renders Page.
func page11Component0(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Raw(" ")
	w.Start("<p")
	w.OpenTag("p", ">")
	w.At(1)
	w.Value(w.Eval("data.items[0:1]"))
	w.CloseTag("p")
	w.Raw(" ")
	w.CloseTag("main")
}
