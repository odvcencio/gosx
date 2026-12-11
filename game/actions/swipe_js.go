//go:build js && wasm

package actions

import "syscall/js"

// AttrSwipe marks an element as a swipe surface and names it:
// data-gosx-swipe="sheet". A finger that lands on it (or on anything inside
// it that is not a stick or a hold button) makes a stroke that AttachSwipe
// reads. Give the element touch-action: none, or the browser scrolls with
// the finger and takes the touch away.
const AttrSwipe = "data-gosx-swipe"

// SwipeConfig tunes AttachSwipe.
type SwipeConfig struct {
	// Root hears the pointer events. The zero value is the document.
	Root js.Value
	// Swipe is the stroke reader; set Distance, Slope and Repeat on it. The
	// zero Swipe works.
	Swipe *Swipe
	// Swiped is called when a stroke fires, with the surface's name and the
	// direction, during the finger's move.
	Swiped func(name string, dir Direction)
	// Allow, if set, is asked when a finger lands on a surface. Returning
	// false leaves the touch to the page.
	Allow func(name string) bool
	// Mouse lets the primary mouse button swipe too. Off by default: a mouse
	// has the wheel and the pointer.
	Mouse bool
}

// AttachSwipe reads strokes on the page's swipe surfaces and reports each as a
// flick. A stroke that fired takes the click the browser makes of its lift
// (the lift lands on the element the finger started on, and a page turn
// should not also press the card under it). The returned function removes the
// listeners.
func AttachSwipe(cfg SwipeConfig) func() {
	global := js.Global()
	doc := global.Get("document")
	root := cfg.Root
	if root.IsUndefined() || root.IsNull() {
		root = doc
	}
	sw := cfg.Swipe
	if sw == nil {
		sw = &Swipe{}
	}
	names := map[int]string{}
	type reg struct {
		name string
		fn   js.Func
	}
	var regs []reg
	add := func(name string, fn func(ev js.Value)) {
		f := js.FuncOf(func(_ js.Value, args []js.Value) any {
			if len(args) > 0 {
				fn(args[0])
			}
			return nil
		})
		root.Call("addEventListener", name, f)
		regs = append(regs, reg{name, f})
	}
	var swallow bool
	// One reusable timeout callback for the swallow reset: creating a fresh
	// js.FuncOf per completed swipe leaked a callback registration each time,
	// since nothing ever released it. The pending timer is cancelled with
	// clearTimeout before the callback is released on detach.
	var swallowTimer js.Value
	swallowPending := false
	swallowFn := js.FuncOf(func(js.Value, []js.Value) any {
		swallow = false
		swallowPending = false
		return nil
	})
	add("pointerdown", func(ev js.Value) {
		if ev.Get("pointerType").String() == "mouse" && (!cfg.Mouse || ev.Get("button").Int() != 0) {
			return
		}
		target := ev.Get("target")
		if !target.Truthy() || target.Get("closest").Type() != js.TypeFunction {
			return
		}
		if target.Call("closest", "["+AttrStick+"],["+AttrHold+"]").Truthy() {
			return
		}
		el := target.Call("closest", "["+AttrSwipe+"]")
		if !el.Truthy() {
			return
		}
		name := el.Call("getAttribute", AttrSwipe).String()
		if cfg.Allow != nil && !cfg.Allow(name) {
			return
		}
		pointer := ev.Get("pointerId").Int()
		names[pointer] = name
		sw.Down(pointer, ev.Get("clientX").Float(), ev.Get("clientY").Float())
	})
	add("pointermove", func(ev js.Value) {
		pointer := ev.Get("pointerId").Int()
		name, ok := names[pointer]
		if !ok {
			return
		}
		if dir, fired := sw.Move(pointer, ev.Get("clientX").Float(), ev.Get("clientY").Float()); fired && cfg.Swiped != nil {
			cfg.Swiped(name, dir)
		}
	})
	end := func(ev js.Value) {
		pointer := ev.Get("pointerId").Int()
		if _, ok := names[pointer]; !ok {
			return
		}
		delete(names, pointer)
		if sw.Up(pointer) && ev.Get("type").String() == "pointerup" {
			swallow = true
			swallowTimer = global.Call("setTimeout", swallowFn, 0)
			swallowPending = true
		}
	}
	add("pointerup", end)
	add("pointercancel", end)
	click := js.FuncOf(func(_ js.Value, args []js.Value) any {
		if swallow && len(args) > 0 {
			args[0].Call("preventDefault")
			args[0].Call("stopPropagation")
		}
		return nil
	})
	// The capture phase, so the stroke's click never reaches the card.
	root.Call("addEventListener", "click", click, true)
	return func() {
		if swallowPending {
			global.Call("clearTimeout", swallowTimer)
			swallowPending = false
		}
		swallowFn.Release()
		for _, r := range regs {
			root.Call("removeEventListener", r.name, r.fn)
			r.fn.Release()
		}
		root.Call("removeEventListener", "click", click, true)
		click.Release()
	}
}
