// go test ./internal/pagegen -update writes this file from exprhelper/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "de4ae55ec1750f036d020cd185b34db3e53fcb4c6b64e3f64abfa1627706685a",
		IRDigest:   "a044ef6f244a59938b2f19b488307649ea45e9588b1eb8cd2531816c23ba47df",
		Component:  "Page",
		Source:     "exprhelper/page.gsx",
		Render:     page9Component0,
	})
}

// page9Component0 renders Page.
func page9Component0(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Raw(" ")
	w.Start("<p")
	w.OpenTag("p", ">")
	w.At(1)
	w.Value(w.Eval("helper(data.name)"))
	w.CloseTag("p")
	w.Raw(" ")
	w.CloseTag("main")
}
