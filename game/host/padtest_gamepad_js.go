//go:build js && wasm && gosx_padtest

package host

import "syscall/js"

// init lets a build with the gosx_padtest tag connect to a pad test server
// before the game reads any pad. In an ordinary build connectPadTest is empty.
func init() { connectPadTest() }

// callGetGamepads invokes nav.getGamepads, reporting false when the browser
// throws (for example a permissions policy denying gamepad access in an
// iframe): polling must degrade to no pads, not panic the game.
func callGetGamepads(nav js.Value) (pads js.Value, ok bool) {
	defer func() {
		if recover() != nil {
			pads, ok = js.Undefined(), false
		}
	}()
	return nav.Call("getGamepads"), true
}

// NavigatorSource reads gamepad state from navigator.getGamepads(). The zero
// value is ready to use.
type NavigatorSource struct{}

// Gamepads implements Source.
func (NavigatorSource) Gamepads() []GamepadState {
	nav := js.Global().Get("navigator")
	if nav.IsUndefined() || nav.IsNull() {
		return nil
	}
	getGamepads := nav.Get("getGamepads")
	if getGamepads.Type() != js.TypeFunction {
		return nil
	}
	pads, ok := callGetGamepads(nav)
	if !ok {
		return nil
	}
	count := pads.Length()
	out := make([]GamepadState, 0, count)
	for i := 0; i < count; i++ {
		pad := pads.Index(i)
		if !pad.Truthy() {
			continue
		}
		state := GamepadState{
			Index:   pad.Get("index").Int(),
			ID:      pad.Get("id").String(),
			Mapping: pad.Get("mapping").String(),
		}
		buttons := pad.Get("buttons")
		state.Buttons = make([]float64, buttons.Length())
		for b := range state.Buttons {
			state.Buttons[b] = buttons.Index(b).Get("value").Float()
		}
		axes := pad.Get("axes")
		state.Axes = make([]float64, axes.Length())
		for a := range state.Axes {
			state.Axes[a] = axes.Index(a).Float()
		}
		out = append(out, state)
	}
	return out
}

// GamepadReader reads navigator.getGamepads() into buffers it reuses, for a
// game that polls every frame. It reads a pad's buttons and axes only when the
// pad's timestamp changed, and its id and mapping only when it connects, so
// polling idle pads allocates almost nothing: syscall/js still makes one handle
// for the pad list and one per connected pad.
//
// Unlike NavigatorSource, the slice Gamepads returns and the Buttons and Axes
// in it are the reader's own: they stay valid until the next call. Copy what
// you keep. game/gamepad.Poller copies. A GamepadReader is not safe for
// concurrent use.
//
// A pad can leave and another take its slot between two polls. The reader
// listens for the window's gamepadconnected and gamepaddisconnected events
// and reads a slot's id and mapping again after either (gamepad_js.go does
// the same in an ordinary build).
//
// In a build with the gosx_padtest tag, and only when the page URL carries the
// pad test query field, the reader returns the test driver's pads instead (see
// padtest_js.go). Its method set and its real-pad behaviour do not change.
type GamepadReader struct {
	resolved  bool
	nav       js.Value
	slots     []gamepadSlot
	out       []GamepadState
	changed   []int
	listen    js.Func
	hasListen bool
	listening bool
}

type gamepadSlot struct {
	present   bool
	seen      bool
	timestamp float64
	state     GamepadState
}

// NewGamepadReader creates a GamepadReader.
func NewGamepadReader() *GamepadReader { return &GamepadReader{} }

// Gamepads implements GamepadSource with the reader's reused buffers.
func (r *GamepadReader) Gamepads() []GamepadState {
	if alt := padOverride(); alt != nil {
		// The pad test adapter is active: its pads are the only pads, and the
		// navigator is not read. The alternate's slice is its own and holds
		// until the next change.
		return alt.Gamepads()
	}
	r.out = r.out[:0]
	if !r.resolved {
		r.resolved = true
		nav := js.Global().Get("navigator")
		if nav.Truthy() && nav.Get("getGamepads").Type() == js.TypeFunction {
			r.nav = nav
			r.listen = js.FuncOf(func(_ js.Value, args []js.Value) any {
				if len(args) > 0 {
					if pad := args[0].Get("gamepad"); pad.Truthy() {
						r.changed = append(r.changed, pad.Get("index").Int())
					}
				}
				return nil
			})
			r.hasListen = true
			if win := js.Global(); win.Get("addEventListener").Type() == js.TypeFunction {
				win.Call("addEventListener", "gamepadconnected", r.listen)
				win.Call("addEventListener", "gamepaddisconnected", r.listen)
				r.listening = true
			}
		}
	}
	if !r.nav.Truthy() {
		return r.out
	}
	pads, ok := callGetGamepads(r.nav)
	if !ok || !pads.Truthy() {
		return r.out
	}
	for i := range r.slots {
		r.slots[i].seen = false
	}
	for _, i := range r.changed {
		if i >= 0 && i < len(r.slots) {
			r.slots[i].present = false
			r.slots[i].timestamp = 0
		}
	}
	r.changed = r.changed[:0]
	count := pads.Length()
	for i := 0; i < count; i++ {
		pad := pads.Index(i)
		if !pad.Truthy() {
			continue
		}
		if connected := pad.Get("connected"); connected.Type() == js.TypeBoolean && !connected.Bool() {
			continue
		}
		index := pad.Get("index").Int()
		if index < 0 {
			continue
		}
		for index >= len(r.slots) {
			r.slots = append(r.slots, gamepadSlot{})
		}
		slot := &r.slots[index]
		slot.seen = true
		timestamp := 0.0
		if ts := pad.Get("timestamp"); ts.Type() == js.TypeNumber {
			timestamp = ts.Float()
		}
		if !slot.present {
			slot.present = true
			slot.state.Index = index
			slot.state.ID = pad.Get("id").String()
			slot.state.Mapping = pad.Get("mapping").String()
		} else if timestamp != 0 && timestamp == slot.timestamp {
			r.out = append(r.out, slot.state)
			continue
		}
		slot.timestamp = timestamp
		buttons := pad.Get("buttons")
		slot.state.Buttons = resizeFloats(slot.state.Buttons, buttons.Length())
		for b := range slot.state.Buttons {
			button := buttons.Index(b)
			if button.Type() == js.TypeNumber {
				slot.state.Buttons[b] = button.Float()
			} else {
				slot.state.Buttons[b] = button.Get("value").Float()
			}
		}
		axes := pad.Get("axes")
		slot.state.Axes = resizeFloats(slot.state.Axes, axes.Length())
		for a := range slot.state.Axes {
			slot.state.Axes[a] = axes.Index(a).Float()
		}
		r.out = append(r.out, slot.state)
	}
	for i := range r.slots {
		if r.slots[i].present && !r.slots[i].seen {
			// Gone: the next pad in this slot reads its id and mapping again.
			r.slots[i].present = false
			r.slots[i].timestamp = 0
		}
	}
	return r.out
}

// Release removes the window gamepadconnected and gamepaddisconnected
// listeners the first poll registered and releases their callback, so a
// discarded reader is no longer retained by the window or fed connection
// events it will never poll. Release is idempotent and safe on a reader that
// never polled (and on a nil reader). The reader can be used again afterwards;
// the next Gamepads poll registers fresh listeners. Call Release when the
// reader is no longer used, for example during owner teardown.
func (r *GamepadReader) Release() {
	if r == nil {
		return
	}
	if r.listening {
		if win := js.Global(); win.Get("removeEventListener").Type() == js.TypeFunction {
			win.Call("removeEventListener", "gamepadconnected", r.listen)
			win.Call("removeEventListener", "gamepaddisconnected", r.listen)
		}
		r.listening = false
	}
	if r.hasListen {
		r.listen.Release()
		r.listen = js.Func{}
		r.hasListen = false
	}
	r.resolved = false
	r.nav = js.Undefined()
	r.changed = r.changed[:0]
}

// resizeFloats returns buf with length n, reusing its storage.
func resizeFloats(buf []float64, n int) []float64 {
	if cap(buf) < n {
		return make([]float64, n)
	}
	return buf[:n]
}
