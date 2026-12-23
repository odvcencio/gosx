// go test ./internal/pagegen -update writes this file from ownslot/page.gsx. DO NOT EDIT.

package pagegen_test

import "m31labs.dev/gosx/route"

func init() {
	route.RegisterCompiledPage(route.CompiledPage{
		SourceHash: "4dc4a2244c64cec1dc51e4331102395d12fdc01cc14beddbfb304a414ba32f48",
		IRDigest:   "c2b111de24f4b3b954c8331d29d413e0b28bdbae660cde0c246ddd0f7a6d5c29",
		Component:  "Page",
		Source:     "ownslot/page.gsx",
		Render:     page20Component1,
	})
}

// page20Component0 renders Slot.
func page20Component0(w *route.PageWriter) {
	w.Start("<aside")
	w.OpenTag("aside", ">")
	w.Raw("own")
	w.CloseTag("aside")
}

// page20Component1 renders Page.
func page20Component1(w *route.PageWriter) {
	w.Start("<main")
	w.OpenTag("main", ">")
	w.Call(2, page20Component0, nil)
	w.CloseTag("main")
}
