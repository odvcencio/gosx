// go test ./internal/pagegen -update writes this file from exprupper/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "652ca337aef211a5b987b84f61db3bd2faf2054918395ae9e3396e39c4c8299c",
		IRDigest:   "56923a9e4dd564f01d396a157748d79138b56b57c40fa7001e4294e802665b34",
		Component:  "Page",
		Source:     "exprupper/page.gsx",
		Render:     page10Component0,
	})
}

// page10Component0 renders Page.
func page10Component0(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Raw(" ")
	w.Start("<p")
	w.OpenTag("p", ">")
	w.At(1)
	w.Value(w.Eval("strings.ToUpper(data.name)"))
	w.CloseTag("p")
	w.Raw(" ")
	w.CloseTag("main")
}
