// go test ./internal/pagegen -update writes this file from owntag/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "b3ba143b422eb2faf4b5599fb8512baa004424f49a9f2d71dd545eb8d2a366ec",
		IRDigest:   "3660e9f28480b58e6de857fee3a9da12bd4086dc6da9d90f76a4874825443889",
		Component:  "Page",
		Source:     "owntag/page.gsx",
		Render:     page18Component1,
	})
}

// page18Component0 renders Form.
func page18Component0(w *route.PageWriter) {
	w.Start("<div class=\"own\"")
	w.AtAttr(2, 1)
	w.Attr("title", w.Select(w.Ident("props"), "title"))
	w.OpenTag("div", ">")
	w.Unreplaced(1, func(w *route.PageWriter) {
		w.If(1, func(w *route.PageWriter) {
			w.At(0)
			w.Value(w.Ident("children"))
		})
	})
	w.CloseTag("div")
}

// page18Component1 renders Page.
func page18Component1(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Call(5, page18Component0, func(w *route.PageWriter) {
		w.Start("<p")
		w.OpenTag("p", ">")
		w.Raw("content")
		w.CloseTag("p")
	})
	w.Unreplaced(7, func(w *route.PageWriter) {
		w.Open(7)
		func(w *route.PageWriter) {
			w.Raw("Static")
		}(w)
		w.CloseTag("a")
	})
	w.CloseTag("main")
}
