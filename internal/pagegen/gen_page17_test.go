// go test ./internal/pagegen -update writes this file from refusedparam/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "abf3bee7b7677a7f4941c0571bd1f5cb3cfbf6cdc83053caa3bcca81e628b986",
		IRDigest:   "6227ec74ed1aa059efd944ba453a225ce7466591a026799c22d86acffeae0c1c",
		Component:  "Page",
		Source:     "refusedparam/page.gsx",
		Render:     page17Component1,
	})
}

// page17Component0 renders Guard.
func page17Component0(w *route.PageWriter) {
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

// page17Component1 renders Page.
func page17Component1(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Call(4, page17Component0, nil)
	w.CloseTag("main")
}
