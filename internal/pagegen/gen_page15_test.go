// go test ./internal/pagegen -update writes this file from refusedbuiltin/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "dc2050b67d24875f921b07bd6a9962e993d4e42584490e73abdf81bd6dd36d88",
		IRDigest:   "975ded1f16dec6b111aa2ddff2196a402b645eb08449aba85c1d47e81ff5dc3d",
		Component:  "Page",
		Source:     "refusedbuiltin/page.gsx",
		Render:     page15Component0,
	})
}

// page15Component0 renders Page.
func page15Component0(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Node(2)
	w.CloseTag("main")
}
