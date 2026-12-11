//go:build js && wasm

package main

import (
	"time"

	"m31labs.dev/gosx/engine/wasm"
)

// main is the browser WASM entry point: it registers the same Counter the
// desktop host runs natively (see Mount in engine.go), behind the browser
// worker transport, under the component name the page declares. Build it
// with GOOS=js GOARCH=wasm go build -o build/engines/counter.wasm
// ./examples/desktop-engine and serve the result at /engines/counter.wasm
// (newHandler does).
func main() {
	if err := wasm.Register(component, mountWorker); err != nil {
		panic(err)
	}
	select {}
}

func mountWorker(ctx wasm.Context) (wasm.Handle, error) {
	view := wasm.NewView(ctx, wasm.ViewOptions{MinInterval: 100 * time.Millisecond})
	c := newCounter(view, 50*time.Millisecond, "worker")
	off, err := wasm.ServeCalls(ctx, callChannel, wasm.CallOptions{Timeout: 5 * time.Second}, c.Call)
	if err != nil {
		c.Dispose()
		view.Dispose()
		return nil, err
	}
	return wasm.HandleFunc(func() {
		off.Dispose()
		c.Dispose()
		view.Dispose()
	}), nil
}
