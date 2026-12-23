// go test ./internal/pagegen -update writes this file from refusedimport/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "fd186b1ff17073448389c053d15caedd183cebc5e684aa7519161c81b68a253a",
		IRDigest:   "2fb44dcd648bedf6160348a717446efa8fe18561b3e3e361331f1c33de97dc41",
		Component:  "Page",
		Source:     "refusedimport/page.gsx",
		Render:     page22Component1,
	})
}

// page22Component0 renders Card.
func page22Component0(w *route.PageWriter) {
	w.Start("<div")
	w.OpenTag("div", ">")
	w.Unreplaced(2, func(w *route.PageWriter) {
		w.If(2, func(w *route.PageWriter) {
			w.Start("<p")
			w.OpenTag("p", ">")
			w.Raw("guarded")
			w.CloseTag("p")
		})
	})
	w.CloseTag("div")
}

// page22Component1 renders Page.
func page22Component1(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Call(4, page22Component0, nil)
	w.CloseTag("main")
}
