//go:build js && wasm

package actions

import (
	"syscall/js"
	"testing"
)

// TestAttachSwipeReusesTimeoutCallback: every completed swipe used to create
// a fresh js.FuncOf for its swallow-reset timeout and never release it, so
// registrations accumulated for the life of the page. The timeout callback
// must now be one reusable function, cleared and released on detach.
func TestAttachSwipeReusesTimeoutCallback(t *testing.T) {
	g := js.Global()
	setup := g.Get("Function").New(`
		const listeners = {};
		const root = {
			addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
			removeEventListener(type, fn) {
				const l = listeners[type] || [];
				const i = l.indexOf(fn);
				if (i >= 0) l.splice(i, 1);
			},
		};
		const surface = {
			attrs: { 'data-gosx-swipe': 'sheet' },
			getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
			closest(sel) {
				return sel.split(',').some(s => s.trim().slice(1, -1) in this.attrs) ? this : null;
			},
		};
		const timeouts = [];
		const stacks = [];
		const cleared = [];
		let nextID = 1;
		const pending = new Map();
		globalThis.__prevSetTimeout = globalThis.setTimeout;
		globalThis.__prevClearTimeout = globalThis.clearTimeout;
		let recording = false;
		globalThis.setTimeout = (fn, ms) => {
			const id = nextID++;
			pending.set(id, fn);
			// The Go runtime schedules its own timers through the same
			// global; only record AttachSwipe's calls, made while a swipe
			// is being fired and not from the runtime's scheduler.
			if (recording) {
				const stack = new Error().stack;
				if (!stack.includes('scheduleTimeoutEvent')) { timeouts.push(fn); stacks.push(stack); }
			}
			return id;
		};
		globalThis.clearTimeout = (id) => {
			if (recording && !new Error().stack.includes('scheduleTimeoutEvent')) cleared.push(id);
			pending.delete(id);
		};
		const fire = (type, props) => {
			const ev = Object.assign({
				type, target: surface, pointerType: 'touch', button: 0,
				pointerId: 1, clientX: 0, clientY: 0,
				preventDefault() {}, stopPropagation() {},
			}, props);
			for (const fn of (listeners[type] || []).slice()) fn(ev);
		};
		const flushTimeouts = () => {
			const fns = [...pending.values()];
			pending.clear();
			fns.forEach(f => f());
		};
		const setRecording = (v) => { recording = !!v; };
		return { root, surface, timeouts, stacks, cleared, fire, flushTimeouts, listeners, setRecording };
	`)
	fake := setup.Invoke()
	t.Cleanup(func() {
		g.Set("setTimeout", g.Get("__prevSetTimeout"))
		g.Set("clearTimeout", g.Get("__prevClearTimeout"))
	})

	var swiped []Direction
	detach := AttachSwipe(SwipeConfig{
		Root:   fake.Get("root"),
		Swiped: func(_ string, dir Direction) { swiped = append(swiped, dir) },
	})

	swipe := func() {
		fake.Call("setRecording", true)
		fake.Call("fire", "pointerdown", js.ValueOf(map[string]any{"clientX": 0.0, "clientY": 0.0}))
		fake.Call("fire", "pointermove", js.ValueOf(map[string]any{"clientX": 100.0, "clientY": 0.0}))
		fake.Call("fire", "pointerup", js.ValueOf(map[string]any{"clientX": 100.0, "clientY": 0.0}))
		fake.Call("setRecording", false)
	}
	// Three completed swipes, flushing the swallow timer between two.
	swipe()
	fake.Call("flushTimeouts")
	swipe()
	swipe()

	if len(swiped) != 3 {
		t.Fatalf("swiped %d times, want 3", len(swiped))
	}
	timeouts := fake.Get("timeouts")
	if timeouts.Length() != 3 {
		t.Fatalf("setTimeout called %d times, want 3; stacks=%v", timeouts.Length(), fake.Get("stacks").Call("join", "\n---\n").String())
	}
	first := timeouts.Index(0)
	for i := 1; i < timeouts.Length(); i++ {
		if !timeouts.Index(i).Equal(first) {
			t.Fatalf("timeout callback %d is a new registration, want the reusable one", i)
		}
	}

	// Detach with a timer still pending: it must be cleared (so releasing
	// the callback cannot strand a live timer), and listeners removed.
	fake.Call("setRecording", true)
	detach()
	fake.Call("setRecording", false)
	if got := fake.Get("cleared").Length(); got != 1 {
		t.Fatalf("clearTimeout called %d times on detach, want 1", got)
	}
	listeners := fake.Get("listeners")
	for _, typ := range []string{"pointerdown", "pointermove", "pointerup", "pointercancel", "click"} {
		v := listeners.Get(typ)
		if v.Truthy() && v.Length() != 0 {
			t.Fatalf("listeners for %s remain after detach", typ)
		}
	}
}
