//go:build js && wasm

package opengame

import (
	"sync"
	"syscall/js"
	"time"

	"m31labs.dev/gosx/client/jsutil"
)

// attachWait bounds how long the host waits for the runtime to load the
// opengame chunk. A page that did not opt in never has it.
var (
	attachWait = 8 * time.Second
	attachStep = 100 * time.Millisecond
)

// jsHost drives window.__gosx.opengame (client/runtime/host/opengame.ts).
type jsHost struct {
	mu      sync.Mutex
	api     js.Value
	onEvent *jsutil.Callback
}

func platformHost() Host { return &jsHost{} }

func lookup() js.Value {
	host := js.Global().Get("__gosx")
	if host.IsUndefined() || host.IsNull() {
		return js.Undefined()
	}
	api := host.Get("opengame")
	if api.IsUndefined() || api.IsNull() || api.Get("open").Type() != js.TypeFunction {
		return js.Undefined()
	}
	return api
}

func (h *jsHost) Open(sink func(kind, payload string)) {
	if api := lookup(); !api.IsUndefined() {
		h.start(api, sink)
		return
	}
	// The chunk loads a moment after the engine starts. Wait for it off the
	// caller's goroutine, so Init never blocks.
	go func() {
		for waited := time.Duration(0); waited < attachWait; waited += attachStep {
			time.Sleep(attachStep)
			if api := lookup(); !api.IsUndefined() {
				h.start(api, sink)
				return
			}
		}
		sink("active", "false")
	}()
}

func (h *jsHost) start(api js.Value, sink func(kind, payload string)) {
	h.mu.Lock()
	h.api = api
	h.onEvent = jsutil.NewCallback(func(_ js.Value, args []js.Value) {
		if len(args) == 2 {
			sink(args[0].String(), args[1].String())
		}
	})
	cb := h.onEvent // released never: the page keeps it for the session
	h.mu.Unlock()
	cfg := js.Global().Get("Object").New()
	cfg.Set("onEvent", cb.Value())
	active := jsutil.Call(api, "open", cfg)
	if active.Type() == js.TypeBoolean && active.Bool() {
		sink("active", "true")
		return
	}
	sink("active", "false")
}

func (h *jsHost) call(name string, args ...any) js.Value {
	h.mu.Lock()
	api := h.api
	h.mu.Unlock()
	if api.IsUndefined() || api.IsNull() {
		return js.Undefined()
	}
	return jsutil.Call(api, name, args...)
}

func (h *jsHost) Ready() { h.call("ready") }

func (h *jsHost) Fullscreen() bool {
	v := h.call("fullscreen")
	return v.Type() == js.TypeBoolean && v.Bool()
}

func (h *jsHost) Track(name, propsJSON string) bool {
	v := h.call("track", name, propsJSON)
	return v.Type() == js.TypeBoolean && v.Bool()
}

// Request carries a request with an answer; the chunk reports the answer as a
// "result" event. The chunk holds a request made while the session is still
// opening and sends it when init settles. A chunk from before requests existed
// has no such call.
func (h *jsHost) Request(id int, op, argsJSON string) bool {
	h.mu.Lock()
	api := h.api
	h.mu.Unlock()
	if api.IsUndefined() || api.IsNull() || api.Get("request").Type() != js.TypeFunction {
		return false
	}
	v := jsutil.Call(api, "request", id, op, argsJSON)
	return v.Type() == js.TypeBoolean && v.Bool()
}
