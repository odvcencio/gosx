// go test ./internal/pagegen -update writes this file from ownlink/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "04559f54c0d3da2f495edd381ebef39c0cc9c8f4e4da21a5ebe697674fd2b4b3",
		IRDigest:   "32ee707516093f7d2c5ca3de4e670d1665d6655634e002c3c465ce25b78c03e3",
		Component:  "Page",
		Source:     "ownlink/page.gsx",
		Render:     page19Component2,
	})
}

// page19Component0 renders Link.
func page19Component0(w *route.PageWriter) {
	w.Unreplaced(1, func(w *route.PageWriter) {
		w.Open(1)
		func(w *route.PageWriter) {
			w.At(0)
			w.Value(w.Ident("children"))
		}(w)
		w.CloseTag("a")
	})
}

// page19Component1 renders Row.
func page19Component1(w *route.PageWriter) {
	w.Start("<li")
	w.AtAttr(4, 0)
	w.Attr("class", w.Select(w.Ident("item"), "tone"))
	w.OpenTag("li", ">")
	w.Call(3, page19Component0, func(w *route.PageWriter) {
		w.At(2)
		w.Value(w.Select(w.Ident("item"), "name"))
	})
	w.CloseTag("li")
}

// page19Component2 renders Page.
func page19Component2(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Start("<ul")
	w.OpenTag("ul", ">")
	w.Unreplaced(6, func(w *route.PageWriter) {
		w.Each(6, func(w *route.PageWriter) {
			w.Call(5, page19Component1, nil)
		})
	})
	w.CloseTag("ul")
	w.Start("<p")
	w.OpenTag("p", ">")
	w.At(8)
	w.Value(w.Select(w.Select(w.Ident("data"), "user"), "name"))
	w.At(9)
	w.Value(w.Eval("user.name"))
	w.CloseTag("p")
	w.CloseTag("main")
}
