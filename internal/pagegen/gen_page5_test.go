// go test ./internal/pagegen -update writes this file from kitchen/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "806bc3a4393e58fae243f58cf464a4effb7d766009ca1180a0b04191ea85cabd",
		IRDigest:   "060804f1a6aa58c90445b38c48165ea860f04ff78347c045846ff1e3323c0af4",
		Component:  "Page",
		Source:     "kitchen/page.gsx",
		Render:     page5Component1,
	})
}

// page5Component0 renders Card.
func page5Component0(w *route.PageWriter) {
	w.Start("<div class=\"card\"")
	w.AtAttr(6, 1)
	w.Attr("data-kind", w.Select(w.Ident("props"), "kind"))
	w.OpenTag("div", ">")
	w.Raw(" ")
	w.Start("<h2")
	w.OpenTag("h2", ">")
	w.At(1)
	w.Value(w.Select(w.Ident("props"), "title"))
	w.CloseTag("h2")
	w.Raw(" ")
	w.At(4)
	w.Value(w.Ident("children"))
	w.Raw(" ")
	w.CloseTag("div")
}

// page5Component1 renders Page.
func page5Component1(w *route.PageWriter) {
	w.Open(75)
	w.Raw(" ")
	w.Unreplaced(10, func(w *route.PageWriter) {
		w.If(10, func(w *route.PageWriter) {
			w.Start("<p")
			w.OpenTag("p", ">")
			w.Raw("on")
			w.CloseTag("p")
		})
	})
	w.Raw(" ")
	w.Unreplaced(14, func(w *route.PageWriter) {
		w.If(14, func(w *route.PageWriter) {
			w.Start("<p")
			w.OpenTag("p", ">")
			w.Raw("never")
			w.CloseTag("p")
		})
	})
	w.Raw(" ")
	w.Unreplaced(18, func(w *route.PageWriter) {
		w.If(18, func(w *route.PageWriter) {
			w.Start("<p")
			w.OpenTag("p", ">")
			w.At(16)
			w.Value(w.Eval("data.total * 2"))
			w.CloseTag("p")
		})
	})
	w.Raw(" ")
	w.If(22, func(w *route.PageWriter) {
		w.Start("<b")
		w.OpenTag("b", ">")
		w.Raw("conditional")
		w.CloseTag("b")
	})
	w.Raw(" ")
	w.Unreplaced(26, func(w *route.PageWriter) {
		w.Each(26, func(w *route.PageWriter) {
			w.Start("<i")
			w.OpenTag("i", ">")
			w.Raw("x")
			w.CloseTag("i")
		})
	})
	w.Raw(" ")
	w.Unreplaced(30, func(w *route.PageWriter) {
		w.Each(30, func(w *route.PageWriter) {
			w.Start("<i")
			w.AtAttr(29, 0)
			w.Attr("data-key", w.Ident("itemKey"))
			w.OpenTag("i", ">")
			w.At(28)
			w.Value(w.Ident("item"))
			w.CloseTag("i")
		})
	})
	w.Raw(" ")
	w.Call(34, page5Component0, func(w *route.PageWriter) {
		w.Start("<span")
		w.OpenTag("span", ">")
		w.At(32)
		w.Value(w.Select(w.Ident("data"), "total"))
		w.CloseTag("span")
	})
	w.Raw(" ")
	w.Call(36, page5Component0, nil)
	w.Raw(" ")
	w.Unreplaced(39, func(w *route.PageWriter) {
		w.Open(39)
		func(w *route.PageWriter) {
			w.Raw("Static")
		}(w)
		w.CloseTag("a")
	})
	w.Raw(" ")
	w.Unreplaced(42, func(w *route.PageWriter) {
		w.Open(42)
		func(w *route.PageWriter) {
			w.Raw("Here")
		}(w)
		w.CloseTag("a")
	})
	w.Raw(" ")
	w.Unreplaced(45, func(w *route.PageWriter) {
		w.Open(45)
		func(w *route.PageWriter) {
			w.Start("<input name=\"q\"")
			w.AtAttr(44, 1)
			w.Attr("value", w.Select(w.Select(w.Ident("data"), "user"), "name"))
			w.OpenTag("input", " />")
		}(w)
		w.CloseTag("form")
	})
	w.Raw(" ")
	w.Unreplaced(49, func(w *route.PageWriter) {
		w.Open(49)
		func(w *route.PageWriter) {
			w.Start("<button")
			w.OpenTag("button", ">")
			w.Raw("Save")
			w.CloseTag("button")
		}(w)
		w.CloseTag("form")
	})
	w.Raw(" ")
	w.Open(52)
	w.Open(51)
	w.CloseTag("form")
	w.Raw(" ")
	w.Open(54)
	w.CloseTag("form")
	w.Raw(" ")
	w.Start("<br")
	w.OpenTag("br", " />")
	w.Raw(" ")
	w.Node(60)
	w.Raw(" ")
	w.Node(64)
	w.Raw(" ")
	w.At(66)
	w.Value(w.Select(w.Ident("data"), "html"))
	w.At(67)
	w.Value(w.Eval("\"a literal\""))
	w.At(68)
	w.Value(w.Eval("len(data.rows)"))
	w.At(69)
	w.Value(w.Eval("data.rows[0].name"))
	w.Raw(" ")
	w.Start("<p")
	w.OpenTag("p", ">")
	w.At(72)
	w.Value(w.Eval("data.flag ? \"yes\" : \"no\""))
	w.CloseTag("p")
	w.Raw(" ")
	w.CloseTag("main")
}
