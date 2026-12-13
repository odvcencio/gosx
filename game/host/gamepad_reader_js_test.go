//go:build js && wasm

package host

import (
	"syscall/js"
	"testing"
)

// The real navigator path: a pad that reports timestamp 0 (some browsers never
// fill it in) is read on every poll, and a nonzero timestamp that did not
// change is not. Delegation must leave both as they were.
func TestGamepadReaderRealPathZeroTimestampIsAlwaysRead(t *testing.T) {
	pad := js.Global().Call("eval", `({index: 0, id: "controller", mapping: "standard", connected: true, timestamp: 0, buttons: [{value: 0}], axes: [0, 0]})`)
	pads := js.Global().Get("Array").New(pad)
	read := js.FuncOf(func(_ js.Value, _ []js.Value) any { return pads })
	t.Cleanup(read.Release)
	replaceGlobal(t, "navigator", map[string]any{"getGamepads": read})
	reader := NewGamepadReader()
	t.Cleanup(reader.Release)
	first := reader.Gamepads()
	buttons := &first[0].Buttons[0]
	pad.Get("buttons").Index(0).Set("value", 1)
	second := reader.Gamepads()
	if second[0].Buttons[0] != 1 || &second[0].Buttons[0] != buttons {
		t.Fatalf("zero timestamp: pad not read again into the same buffer: %+v", second)
	}
	pad.Set("timestamp", 9)
	reader.Gamepads()
	pad.Get("buttons").Index(0).Set("value", 0)
	if got := reader.Gamepads(); got[0].Buttons[0] != 1 {
		t.Fatal("a nonzero timestamp that did not change was read again")
	}
}

// A pad leaves and another takes its slot between two polls, with an
// unchanged timestamp: after the connection event the reader reads the new
// id, so the new pad is never reported as the old one.
func TestGamepadReaderRereadsTheIDAfterAConnectionEvent(t *testing.T) {
	pad := js.Global().Call("eval", `({index: 0, id: "Xbox", mapping: "standard", connected: true, timestamp: 5, buttons: [{value: 0}], axes: [0, 0]})`)
	pads := js.Global().Get("Array").New(pad)
	read := js.FuncOf(func(_ js.Value, _ []js.Value) any { return pads })
	t.Cleanup(read.Release)
	replaceGlobal(t, "navigator", map[string]any{"getGamepads": read})
	reader := NewGamepadReader()
	t.Cleanup(reader.Release)
	if got := reader.Gamepads(); got[0].ID != "Xbox" {
		t.Fatalf("first poll: %+v", got)
	}
	pad.Set("id", "DualSense")
	if got := reader.Gamepads(); got[0].ID != "Xbox" {
		t.Fatal("without an event the slot keeps its id (the cheap path)")
	}
	ev := js.Global().Call("eval", `({gamepad: {index: 0}})`)
	reader.listen.Invoke(ev)
	if got := reader.Gamepads(); got[0].ID != "DualSense" {
		t.Fatalf("after gamepadconnected: %+v", got)
	}
}

// A browser that denies gamepad access (permissions policy in an iframe)
// throws from getGamepads even though the method exists: both readers must
// report no pads instead of panicking.
func TestGamepadReadersSurviveThrowingGetGamepads(t *testing.T) {
	throwing := js.Global().Call("eval", "(function() { throw new Error('denied'); })")
	replaceGlobal(t, "navigator", map[string]any{"getGamepads": throwing})
	if pads := (NavigatorSource{}).Gamepads(); len(pads) != 0 {
		t.Fatalf("NavigatorSource with a throwing getGamepads = %v", pads)
	}
	reader := NewGamepadReader()
	t.Cleanup(reader.Release)
	if got := reader.Gamepads(); len(got) != 0 {
		t.Fatalf("GamepadReader with a throwing getGamepads = %v", got)
	}
	if got := reader.Gamepads(); len(got) != 0 {
		t.Fatalf("second poll with a throwing getGamepads = %v", got)
	}
}

// Release removes the window gamepadconnected/gamepaddisconnected listeners
// and frees the callback, once or repeatedly: after several readers are
// mounted, released and a connection event fires, only the live reader sees
// it and the listener count returns to the baseline (zero).
func TestGamepadReaderReleaseRemovesWindowListeners(t *testing.T) {
	type listener struct {
		typ string
		fn  js.Value
	}
	var listeners []listener
	add := js.FuncOf(func(_ js.Value, args []js.Value) any {
		listeners = append(listeners, listener{typ: args[0].String(), fn: args[1]})
		return nil
	})
	remove := js.FuncOf(func(_ js.Value, args []js.Value) any {
		for i, l := range listeners {
			if l.typ == args[0].String() && l.fn.Equal(args[1]) {
				listeners = append(listeners[:i], listeners[i+1:]...)
				break
			}
		}
		return nil
	})
	t.Cleanup(add.Release)
	t.Cleanup(remove.Release)
	replaceGlobal(t, "addEventListener", add)
	replaceGlobal(t, "removeEventListener", remove)

	pad := js.Global().Call("eval", `({index: 0, id: "Xbox", mapping: "standard", connected: true, timestamp: 5, buttons: [{value: 0}], axes: [0, 0]})`)
	pads := js.Global().Get("Array").New(pad)
	read := js.FuncOf(func(_ js.Value, _ []js.Value) any { return pads })
	t.Cleanup(read.Release)
	replaceGlobal(t, "navigator", map[string]any{"getGamepads": read})

	released := []*GamepadReader{NewGamepadReader(), NewGamepadReader()}
	live := NewGamepadReader()
	for _, r := range append(append([]*GamepadReader{}, released...), live) {
		r.Gamepads()
	}
	if len(listeners) != 6 {
		t.Fatalf("three polled readers registered %d listeners, want 6 (2 each)", len(listeners))
	}
	for _, r := range released {
		r.Release()
		r.Release() // Idempotent: a second Release must not panic or remove more.
	}
	if len(listeners) != 2 {
		t.Fatalf("after releasing two readers: %d listeners, want 2 (only the live reader)", len(listeners))
	}
	pad.Set("id", "DualSense")
	ev := js.Global().Call("eval", `({gamepad: {index: 0}})`)
	for _, l := range listeners {
		if l.typ == "gamepadconnected" {
			l.fn.Invoke(ev)
		}
	}
	if len(live.changed) != 1 {
		t.Fatalf("live reader saw %d connection events, want 1", len(live.changed))
	}
	for i, r := range released {
		if len(r.changed) != 0 {
			t.Fatalf("released reader %d saw %d connection events, want 0", i, len(r.changed))
		}
	}
	if got := live.Gamepads(); len(got) != 1 || got[0].ID != "DualSense" {
		t.Fatalf("live reader after the event: %+v", got)
	}
	live.Release()
	live.Release()
	if len(listeners) != 0 {
		t.Fatalf("after releasing the live reader: %d listeners, want the baseline of 0", len(listeners))
	}
	// A reader used again after Release re-registers, like FrameSourceJS.
	live.Gamepads()
	if len(listeners) != 2 {
		t.Fatalf("reused reader registered %d listeners, want 2", len(listeners))
	}
	live.Release()
	// Release before the first poll, and on a nil reader, are no-ops.
	unused := NewGamepadReader()
	unused.Release()
	unused.Release()
	var nilReader *GamepadReader
	nilReader.Release()
}
