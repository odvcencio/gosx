// go test ./internal/pagegen -update writes this file from errpanic/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "d5df7babfd6fd5f077d55ab7a044d784ec35cb5534f7202b9bd638fdcf1f154c",
		IRDigest:   "3f24c87ecf5e85a68d378b5ea3acc18857cf8a38e4986935357e65a96488064a",
		Component:  "Page",
		Source:     "errpanic/page.gsx",
		Render:     page12Component0,
	})
}

// page12Component0 renders Page.
func page12Component0(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Start("<p")
	w.OpenTag("p", ">")
	w.Raw("before")
	w.CloseTag("p")
	w.Node(2)
	w.CloseTag("main")
}
