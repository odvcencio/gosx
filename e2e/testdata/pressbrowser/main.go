//go:build js && wasm

// Command pressbrowser is the page program for the press-by-key e2e test. It
// binds the buttons of #panel by their data-control name and writes every
// action, with the control's key, into window.pressActs. It holds no game
// logic.
package main

import (
	"syscall/js"

	"m31labs.dev/gosx/client/browser"
	"m31labs.dev/gosx/client/browser/press"
)

func main() {
	acts := js.Global().Get("pressActs")
	press.Bind(press.Options{
		Root:  browser.CurrentDocument().ByID("panel"),
		Attrs: []string{"data-control"},
		Act: func(p press.Press) {
			el, ok := p.Element()
			attr := ""
			if ok && el.Connected() {
				attr = el.Attr("data-control")
			}
			acts.Call("push", map[string]any{"key": p.Key, "replaced": p.Replaced, "element": attr})
		},
	})
	js.Global().Set("pressReady", true)
	select {}
}
