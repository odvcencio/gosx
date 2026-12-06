//go:build js && wasm

package main

import (
	"syscall/js"

	"m31labs.dev/gosx/client/bridge"
)

// gsxrTable resolves signal IDs for GSXR frames that carry an ID and no name.
// The runtime has one bridge, so it has one table.
var gsxrTable = bridge.NewSignalTable()

// gsxrFrameRuntimeFunc returns __gosx_apply_gsxr_frame(bytes). The page calls
// it with the payload of a binary hub WebSocket frame (a Uint8Array or an
// ArrayBuffer). The runtime decodes the GSXR v2 frame and writes each signal
// into the shared signal store, which re-renders the islands that read it. It
// returns null on success and an error string otherwise, as the other
// __gosx_set_* functions do.
func gsxrFrameRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		if len(args) < 1 {
			return jsErrorf("need 1 arg (frame bytes)")
		}
		src := args[0]
		if !src.InstanceOf(js.Global().Get("Uint8Array")) {
			src = js.Global().Get("Uint8Array").New(src)
		}
		frame := make([]byte, src.Get("byteLength").Int())
		js.CopyBytesToGo(frame, src)
		if err := b.ApplyGSXRFrame(frame, gsxrTable); err != nil {
			return jsError(err)
		}
		return js.Null()
	})
}
