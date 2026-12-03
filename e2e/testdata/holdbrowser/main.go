//go:build js && wasm

// Command holdbrowser is the page program for the held-press e2e test. It binds
// one on-screen button, "throw", the way a game would, and writes every press
// and release the action reads, with the page's clock, into window.holdEvents.
// It holds no game logic.
package main

import (
	"syscall/js"
	"time"

	"m31labs.dev/gosx/game/actions"
)

func main() {
	m := actions.NewMap()
	m.Define(actions.Context{Name: "play", Actions: []actions.ActionDef{
		{Name: "throw", Bindings: []actions.Binding{{Source: actions.TouchButton("throw")}}},
	}})
	m.Push("play")
	actions.AttachTouch(m, actions.TouchConfig{})
	events := js.Global().Get("holdEvents")
	push := func(kind string, at float64, held time.Duration, canceled bool) {
		events.Call("push", map[string]any{"kind": kind, "at": at, "heldMS": held.Milliseconds(), "canceled": canceled})
	}
	var last float64
	var tick js.Func
	tick = js.FuncOf(func(_ js.Value, args []js.Value) any {
		now := args[0].Float()
		dt := 16 * time.Millisecond
		if last != 0 {
			dt = time.Duration((now - last) * float64(time.Millisecond))
		}
		last = now
		m.Update(dt)
		st := m.State("throw")
		if st.Pressed {
			push("press", now, 0, false)
		}
		if st.Released {
			push("release", now, st.HeldFor, st.Canceled)
		}
		js.Global().Call("requestAnimationFrame", tick)
		return nil
	})
	js.Global().Call("requestAnimationFrame", tick)
	js.Global().Set("holdReady", true)
	select {}
}
