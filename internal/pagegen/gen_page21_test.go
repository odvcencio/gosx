// go test ./internal/pagegen -update writes this file from refusedself/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "92ed56e75fbb61a2a7878f1516deacd5ad0ec49bc937a59523a98360c4e1bca5",
		IRDigest:   "ec5bd33f5ebb3bd67b0dc8bd8b4760f75baf9610536af01b213a96a77f95c501",
		Component:  "Page",
		Source:     "refusedself/page.gsx",
		Render:     page21Component1,
	})
}

// page21Component0 renders Tree.
func page21Component0(w *route.PageWriter) {
	w.Start("<ul")
	w.OpenTag("ul", ">")
	w.Call(0, page21Component0, nil)
	w.Call(1, page21Component0, nil)
	w.CloseTag("ul")
}

// page21Component1 renders Page.
func page21Component1(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Call(3, page21Component0, nil)
	w.CloseTag("main")
}
