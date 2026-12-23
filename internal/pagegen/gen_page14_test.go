// go test ./internal/pagegen -update writes this file from refusedcall/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "20bc79b480668d78bac09e30bace808d82dcbf9d5f4bbb7b2a479ad3e58e4c49",
		IRDigest:   "9f39f87d7ee2d2205632e9d31ced1b0965c19ec5e963c0bd9a3522049066c97f",
		Component:  "Page",
		Source:     "refusedcall/page.gsx",
		Render:     page14Component1,
	})
}

// page14Component1 renders Page.
func page14Component1(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Node(4)
	w.CloseTag("main")
}
