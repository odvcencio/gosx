//go:build js && wasm

package actions

import (
	"strconv"
	"strings"
	"syscall/js"

	"m31labs.dev/gosx/internal/browserdom"
)

// BrowserConfig tunes Attach.
type BrowserConfig struct {
	// Target receives keyboard, mouse and wheel listeners. The zero value
	// selects the window for keys and the document for the rest.
	Target js.Value
	// PreventDefault, if set, is asked for each key code; returning true calls
	// preventDefault so the browser does not scroll on Space or arrows.
	PreventDefault func(code string) bool
	// PreventWheel, if set, makes the wheel listener active (not passive) and
	// is asked for each wheel turn; returning true calls preventDefault, so a
	// game that reads the wheel does not also scroll the page around it (a
	// game in an OpenGame frame would scroll the host page). A browser makes a
	// window or document wheel listener passive unless the listener asks
	// otherwise, so without this field a wheel turn cannot be cancelled.
	// Return false while a scrollable dialog or list is open.
	PreventWheel func() bool
	// A key press aimed at a form control (an input, textarea, select or
	// contenteditable element) is skipped, so typing in a field or stepping
	// through a menu does not move the player. KeepEditable turns that off
	// for every key. A key release is never skipped: a key that went down
	// before the focus moved into a field must not stay down.
	KeepEditable bool
	// KeepKey, if set, is asked for each key press aimed at a form control,
	// with the key's code and the control's kind (ControlText, ControlSelect,
	// ControlRange, ControlToggle or ControlButton). Returning true sends the
	// key to the game as well; the control still acts on it unless
	// PreventDefault says otherwise. KeepUnusedKeys keeps every key the
	// control does not use itself. It is not asked when KeepEditable is set.
	KeepKey func(code, kind string) bool
	// PointerLockOnly makes MouseDX and MouseDY report only while the pointer
	// is locked (the default for game cameras). Wheel and buttons always report.
	PointerLockOnly bool
	// StopRepeatClicks keeps a held Enter or Space from pressing a control
	// the focus moved to while the key was down. The browser repeats a held
	// key, and a repeat presses whatever has the focus by then: the press
	// that opens a dialog goes on to press the dialog's main button, and the
	// one after it. With this set a held key acts only on the control it
	// went down on; a new press acts anywhere (RepeatClicks says which
	// elements it covers).
	StopRepeatClicks bool
}

// Attach registers keyboard, mouse, wheel, blur and tab-hide listeners that
// feed sink. It returns a function that removes them. Keys arrive on device
// DeviceKeyboard and the mouse on DeviceMouse.
//
// The per-frame work (Map.Update and the query methods) does not allocate.
// The listeners allocate only the Go strings that syscall/js makes for
// event.code; they run per input event, not per frame.
func Attach(sink Sink, cfg BrowserConfig) (detach func()) {
	global := js.Global()
	win := global
	doc := global.Get("document")
	target := cfg.Target
	if target.IsUndefined() || target.IsNull() {
		target = win
	}
	var funcs []js.Func
	type reg struct {
		on   js.Value
		name string
		fn   js.Func
	}
	var regs []reg
	add := func(on js.Value, name string, fn func(ev js.Value)) {
		f := js.FuncOf(func(_ js.Value, args []js.Value) any {
			if len(args) > 0 {
				fn(args[0])
			}
			return nil
		})
		funcs = append(funcs, f)
		on.Call("addEventListener", name, f)
		regs = append(regs, reg{on, name, f})
	}
	// control is the kind of form control the event is aimed at, or "".
	control := func(ev js.Value) string {
		t := ev.Get("target")
		if !t.Truthy() {
			return ""
		}
		tag := t.Get("tagName")
		if tag.Type() != js.TypeString {
			return "" // the window or the document
		}
		kind := ""
		if strings.EqualFold(tag.String(), "input") {
			if typ := t.Get("type"); typ.Type() == js.TypeString {
				kind = typ.String()
			}
		}
		return ControlKind(tag.String(), kind, t.Get("isContentEditable").Truthy())
	}
	// pressedOn is the element Enter or Space last went down on, for
	// StopRepeatClicks.
	var pressedOn js.Value
	key := func(down bool) func(ev js.Value) {
		return func(ev js.Value) {
			if ev.Get("repeat").Truthy() {
				if down && cfg.StopRepeatClicks && !ev.Get("target").Equal(pressedOn) && clicksAgain(ev) {
					ev.Call("preventDefault")
				}
				return
			}
			code := ev.Get("code").String()
			if code == "" {
				return
			}
			if down && cfg.StopRepeatClicks && (code == "Enter" || code == "NumpadEnter" || code == "Space") {
				pressedOn = ev.Get("target")
			}
			if down && !cfg.KeepEditable {
				if kind := control(ev); kind != "" && (cfg.KeepKey == nil || !cfg.KeepKey(code, kind)) {
					return
				}
			}
			v := 0.0
			if down {
				v = 1
			}
			sink.Feed(Event{Device: DeviceKeyboard, Source: Key(code), Value: v})
			if cfg.PreventDefault != nil && cfg.PreventDefault(code) {
				ev.Call("preventDefault")
			}
		}
	}
	add(target, "keydown", key(true))
	add(target, "keyup", key(false))
	button := func(down bool) func(ev js.Value) {
		return func(ev js.Value) {
			v := 0.0
			if down {
				v = 1
			}
			sink.Feed(Event{Device: DeviceMouse, Source: Source{KindMouseButton, "Mouse" + strconv.Itoa(ev.Get("button").Int())}, Value: v})
		}
	}
	add(target, "mousedown", button(true))
	add(target, "mouseup", button(false))
	add(target, "mousemove", func(ev js.Value) {
		if cfg.PointerLockOnly && !doc.Get("pointerLockElement").Truthy() {
			return
		}
		if dx := ev.Get("movementX").Float(); dx != 0 {
			sink.Feed(Event{Device: DeviceMouse, Source: Motion(CodeMouseDX), Value: dx})
		}
		if dy := ev.Get("movementY").Float(); dy != 0 {
			sink.Feed(Event{Device: DeviceMouse, Source: Motion(CodeMouseDY), Value: dy})
		}
	})
	wheel := func(ev js.Value) {
		// deltaY > 0 is a scroll down; report positive as "forward" the way
		// most games expect, which is the negation.
		if dy := ev.Get("deltaY").Float(); dy != 0 {
			sink.Feed(Event{Device: DeviceMouse, Source: Motion(CodeWheelY), Value: -dy})
		}
		if dx := ev.Get("deltaX").Float(); dx != 0 {
			sink.Feed(Event{Device: DeviceMouse, Source: Motion(CodeWheelX), Value: dx})
		}
		if cfg.PreventWheel != nil && cfg.PreventWheel() {
			ev.Call("preventDefault")
		}
	}
	if cfg.PreventWheel == nil {
		add(target, "wheel", wheel)
	} else {
		// The listener must be active for preventDefault to count.
		f := js.FuncOf(func(_ js.Value, args []js.Value) any {
			if len(args) > 0 {
				wheel(args[0])
			}
			return nil
		})
		funcs = append(funcs, f)
		options := global.Get("Object").New()
		options.Set("passive", false)
		target.Call("addEventListener", "wheel", f, options)
		regs = append(regs, reg{target, "wheel", f})
	}
	add(win, "blur", func(js.Value) { sink.ReleaseAll() })
	add(doc, "visibilitychange", func(js.Value) {
		if doc.Get("hidden").Truthy() {
			sink.ReleaseAll()
		}
	})
	return func() {
		for _, r := range regs {
			r.on.Call("removeEventListener", r.name, r.fn)
		}
		for _, f := range funcs {
			f.Release()
		}
	}
}

// clicksAgain reports whether a repeated key press would click the element
// it is aimed at once more.
func clicksAgain(ev js.Value) bool {
	t := ev.Get("target")
	if !t.Truthy() {
		return false
	}
	tag := t.Get("tagName")
	if tag.Type() != js.TypeString {
		return false
	}
	text := func(v js.Value) string {
		if v.Type() == js.TypeString {
			return v.String()
		}
		return ""
	}
	role := ""
	if t.Get("getAttribute").Type() == js.TypeFunction {
		role = text(t.Call("getAttribute", "role"))
	}
	return RepeatClicks(text(ev.Get("code")), tag.String(), text(t.Get("type")), role)
}

// RequestPointerLock asks the browser to lock the pointer to el, which must
// happen inside a user gesture such as a click. A refused request leaves the
// pointer free and raises nothing. A game that holds a browser.Element calls
// its RequestPointerLock method instead, and needs no js.Value.
func RequestPointerLock(el js.Value) {
	browserdom.FromJS(el).RequestPointerLock()
}

// ExitPointerLock releases the pointer.
func ExitPointerLock() {
	doc := js.Global().Get("document")
	if doc.Get("exitPointerLock").Type() == js.TypeFunction {
		doc.Call("exitPointerLock")
	}
}

// PointerLocked reports whether the pointer is locked.
func PointerLocked() bool {
	return js.Global().Get("document").Get("pointerLockElement").Truthy()
}
