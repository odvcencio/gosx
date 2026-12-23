// go test ./internal/pagegen -update writes this file from refusedname/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "5aba352201e2ce9f7fb38d3bc3b92b0ae0a15050794469ff0ba46f93de04144d",
		IRDigest:   "b0d79018f8e451acd11f3b3e181b1a22e2f1b910b712a4917f7bb6f2b4bcffdf",
		Component:  "Page",
		Source:     "refusedname/page.gsx",
		Render:     page16Component0,
	})
}

// page16Component0 renders Page.
func page16Component0(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Unreplaced(2, func(w *route.PageWriter) {
		w.If(2, func(w *route.PageWriter) {
			w.Start("<p")
			w.OpenTag("p", ">")
			w.Raw("guarded")
			w.CloseTag("p")
		})
	})
	w.CloseTag("main")
}
