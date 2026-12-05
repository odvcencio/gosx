//go:build js && wasm

package actions

import (
	"syscall/js"
	"testing"
)

// fakeWindow installs a window and a document that record their listeners,
// and returns a target that does the same.
func fakeWindow(t *testing.T) js.Value {
	t.Helper()
	g := js.Global()
	mk := js.Global().Get("Function").New(`
		const make = () => { const l = []; return { l,
			addEventListener(type, fn, options) { l.push({type, fn, options}); },
			removeEventListener(type, fn) { const i = l.findIndex(x => x.type === type && x.fn === fn); if (i >= 0) l.splice(i, 1); } }; };
		const target = make();
		globalThis.__fakeDoc = Object.assign(make(), {hidden: false});
		globalThis.__prevAdd = globalThis.addEventListener;
		globalThis.__prevRemove = globalThis.removeEventListener;
		globalThis.__prevDoc = globalThis.document;
		globalThis.addEventListener = () => {};
		globalThis.removeEventListener = () => {};
		globalThis.document = globalThis.__fakeDoc;
		return target;`)
	target := mk.Invoke()
	t.Cleanup(func() {
		g.Set("addEventListener", g.Get("__prevAdd"))
		g.Set("removeEventListener", g.Get("__prevRemove"))
		g.Set("document", g.Get("__prevDoc"))
	})
	return target
}

type nullSink struct{ events []Event }

func (s *nullSink) Feed(e Event) { s.events = append(s.events, e) }
func (s *nullSink) ReleaseAll()  {}

func wheelListener(target js.Value) js.Value {
	l := target.Get("l")
	for i := 0; i < l.Length(); i++ {
		if l.Index(i).Get("type").String() == "wheel" {
			return l.Index(i)
		}
	}
	return js.Undefined()
}

func fireWheel(listener js.Value) (prevented bool) {
	ev := js.Global().Get("Object").New()
	ev.Set("deltaY", 120)
	ev.Set("deltaX", 0)
	fn := js.FuncOf(func(js.Value, []js.Value) any { prevented = true; return nil })
	defer fn.Release()
	ev.Set("preventDefault", fn)
	listener.Get("fn").Invoke(ev)
	return
}

func TestWheelStaysPassiveWithoutPreventWheel(t *testing.T) {
	target := fakeWindow(t)
	sink := &nullSink{}
	detach := Attach(sink, BrowserConfig{Target: target})
	defer detach()
	l := wheelListener(target)
	if l.IsUndefined() {
		t.Fatal("no wheel listener")
	}
	if !l.Get("options").IsUndefined() {
		t.Fatal("the default wheel listener must keep the browser's own options")
	}
	if fireWheel(l) {
		t.Fatal("the wheel was cancelled although the game did not ask")
	}
}

func TestPreventWheelMakesTheListenerActiveAndCancels(t *testing.T) {
	target := fakeWindow(t)
	sink := &nullSink{}
	cancel := true
	detach := Attach(sink, BrowserConfig{Target: target, PreventWheel: func() bool { return cancel }})
	l := wheelListener(target)
	if l.IsUndefined() {
		t.Fatal("no wheel listener")
	}
	if l.Get("options").IsUndefined() || l.Get("options").Get("passive").Truthy() {
		t.Fatal("the wheel listener must be active, or preventDefault is ignored")
	}
	if !fireWheel(l) {
		t.Fatal("a consumed wheel turn was not cancelled")
	}
	cancel = false
	if fireWheel(l) {
		t.Fatal("a wheel turn the game does not consume was cancelled")
	}
	if len(sink.events) != 2 {
		t.Fatalf("wheel events fed = %d, want 2", len(sink.events))
	}
	detach()
	if !wheelListener(target).IsUndefined() {
		t.Fatal("detach left the wheel listener behind")
	}
}
