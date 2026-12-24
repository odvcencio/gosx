// go test ./internal/pagegen -update writes this file from hostiletyped/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "399f36990b212fce0757574f0816154e606214a884a976f0ca9fef89db277baf",
		IRDigest:   "e8524b41e081493b9d0535b937e80513a9c74a6cfb18e59fe71decf5eb6832fc",
		Component:  "Page",
		Source:     "hostiletyped/page.gsx",
		Render:     page7Component1,
	})
}

type page7Component0Props struct {
	Value string
}

// page7Component0 renders Tag.
func page7Component0(w *route.PageWriter) {
	var p page7Component0Props
	values, ok := w.Props()
	if ok {
		p.Value, ok = values["Value"].(string)
	}
	if !ok {
		w.Node(1)
		return
	}
	_ = p
	w.Start("<i")
	w.AtAttr(1, 0)
	w.AttrString("title", p.Value)
	w.AtAttr(1, 1)
	w.AttrString("class", p.Value)
	w.OpenTag("i", ">")
	w.At(0)
	w.Text(p.Value)
	w.CloseTag("i")
}

type page7Component1Props struct {
	Value string
}

// page7Component1 renders Page.
func page7Component1(w *route.PageWriter) {
	var p page7Component1Props
	values, ok := w.Props()
	if ok {
		p.Value, ok = values["Value"].(string)
	}
	if !ok {
		w.Node(10)
		return
	}
	_ = p
	w.Start("<main")
	w.AtAttr(10, 0)
	w.AttrString("class", p.Value)
	w.AtAttr(10, 1)
	w.AttrString("style", p.Value)
	w.AtAttr(10, 2)
	w.AttrString("title", p.Value)
	w.OpenTag("main", ">")
	w.Raw(" ")
	w.Start("<a")
	w.AtAttr(4, 0)
	w.AttrString("href", p.Value)
	w.OpenTag("a", ">")
	w.At(3)
	w.Text(p.Value)
	w.CloseTag("a")
	w.Raw(" ")
	w.Start("<img")
	w.AtAttr(6, 0)
	w.AttrString("src", p.Value)
	w.AtAttr(6, 1)
	w.AttrString("alt", p.Value)
	w.OpenTag("img", " />")
	w.Raw(" ")
	w.Call(8, page7Component0, nil)
	w.Raw(" ")
	w.CloseTag("main")
}
