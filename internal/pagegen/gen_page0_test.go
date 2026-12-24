// go test ./internal/pagegen -update writes this file from layout.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "62705b0c6d2fe2b747b03869a070e8c6f6d3b9ea39005c12a1317aa62b9eab43",
		IRDigest:   "82e211c4e9761505166b5e76447e5bc394a0bdf6c8a6f37be0fa7a3797df259f",
		Component:  "Layout",
		Source:     "layout.gsx",
		Render:     page0Component0,
	})
}

// page0Component0 renders Layout.
func page0Component0(w *route.PageWriter) {
	w.Start("<div class=\"shell\"")
	w.OpenTag("div", ">")
	w.Raw(" ")
	w.Start("<header")
	w.OpenTag("header", ">")
	w.Unreplaced(2, func(w *route.PageWriter) {
		w.Open(2)
		func(w *route.PageWriter) {
			w.Raw("Home")
		}(w)
		w.CloseTag("a")
	})
	w.CloseTag("header")
	w.Raw(" ")
	w.Node(5)
	w.Raw(" ")
	w.CloseTag("div")
}
