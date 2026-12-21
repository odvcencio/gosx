//go:build js && wasm

package main

import (
	"syscall/js"

	"m31labs.dev/gosx/client/bridge"
)

// gsxrTable resolves signal IDs for GSXR frames that carry an ID and no name.
// The runtime has one bridge, so it has one table.
var gsxrTable = bridge.NewSignalTable()

type gsxrFrameScratchState struct {
	bytes []byte
	inUse bool
}

func (s *gsxrFrameScratchState) acquire(size int) ([]byte, bool) {
	if s.inUse {
		// The outer invocation still owns the reusable buffer; a nested call
		// must get independent storage until that invocation returns.
		return make([]byte, size), false
	}
	s.inUse = true
	if cap(s.bytes) < size {
		s.bytes = make([]byte, size)
	}
	return s.bytes[:size], true
}

func (s *gsxrFrameScratchState) release(usingScratch bool) {
	if usingScratch {
		s.inUse = false
	}
}

var gsxrFrameScratch gsxrFrameScratchState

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
		frame, usingScratch := gsxrFrameScratch.acquire(src.Get("byteLength").Int())
		if usingScratch {
			// ApplyGSXRFrame consumes the frame synchronously and does not retain
			// its bytes. Keep the scratch marked busy through the whole call so a
			// callback that re-enters this export receives a fresh buffer.
			defer gsxrFrameScratch.release(true)
		}
		js.CopyBytesToGo(frame, src)
		if err := b.ApplyGSXRFrame(frame, gsxrTable); err != nil {
			return jsError(err)
		}
		return js.Null()
	})
}
