//go:build js && wasm

package scene

import (
	"syscall/js"
	"testing"

	"m31labs.dev/gosx/client/jsutil"
)

// commandRingFixture installs a fake scene3d bridge whose applyCommandRing
// consumes records from the copied buffer (advancing the tail word at byte
// 20) the way the real bridge does, then returns whatever mode selects.
func commandRingFixture(t *testing.T, mode string) js.Value {
	t.Helper()
	f := js.Global().Get("Function").New("mode", `
const saved = globalThis.__gosx;
const f = { calls: 0, consumed: 0, applied: 0, handlers: [] };
f.restore = () => { globalThis.__gosx = saved; };
globalThis.__gosx = { scene3d: {
  applyCommandRing(target, bytes, opts) {
    f.calls++;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const cap = dv.getUint32(8, true), m = cap * 2;
    let head = dv.getUint32(16, true), tail = dv.getUint32(20, true);
    let n = (head - tail + m) % m;
    dv.setUint32(20, head, true);
    f.consumed += n;
    if (mode === "promise") {
      const p = new Promise(resolve => { f.resolve = () => { f.applied += n; resolve(n); }; });
      p.binary = true; p.count = n;
      return p;
    }
    return n;
  }
} };
return f;
`).Invoke(js.ValueOf(mode))
	t.Cleanup(func() { f.Call("restore") })
	return f
}

func TestDispatchCommandRingNumericSuccessSyncsTail(t *testing.T) {
	f := commandRingFixture(t, "number")
	ring, err := NewCommandRing(4)
	if err != nil {
		t.Fatal(err)
	}
	if !ring.WriteVisibility(42, true, 0) {
		t.Fatal("WriteVisibility failed")
	}
	if err := DispatchCommandRing("stage", ring, nil); err != nil {
		t.Fatalf("DispatchCommandRing numeric success: %v", err)
	}
	if ring.Len() != 0 {
		t.Fatalf("ring Len = %d after consumed dispatch, want 0", ring.Len())
	}
	if err := DispatchCommandRing("stage", ring, nil); err != nil {
		t.Fatalf("second DispatchCommandRing: %v", err)
	}
	if f.Get("calls").Int() != 2 || f.Get("consumed").Int() != 1 {
		t.Fatalf("bridge calls=%d consumed=%d, want 2 calls and exactly 1 consumed record", f.Get("calls").Int(), f.Get("consumed").Int())
	}
}

func TestDispatchCommandRingQueuedPromiseSyncsTailImmediately(t *testing.T) {
	f := commandRingFixture(t, "promise")
	ring, err := NewCommandRing(4)
	if err != nil {
		t.Fatal(err)
	}
	if !ring.WriteVisibility(43, true, 0) {
		t.Fatal("WriteVisibility failed")
	}
	if err := DispatchCommandRing("stage", ring, nil); err != nil {
		t.Fatalf("DispatchCommandRing queued: %v", err)
	}
	if ring.Len() != 0 || f.Get("consumed").Int() != 1 || f.Get("applied").Int() != 0 {
		t.Fatalf("after queued dispatch Len=%d consumed=%d applied=%d, want tail synced before completion", ring.Len(), f.Get("consumed").Int(), f.Get("applied").Int())
	}
	f.Call("resolve")
	if f.Get("applied").Int() != 1 {
		t.Fatalf("applied = %d after resolve, want exactly 1", f.Get("applied").Int())
	}
}

func TestObservePromiseRejectionSharesHandlerAndIgnoresNumbers(t *testing.T) {
	// Numbers and other primitives must not panic or register a callback.
	for _, v := range []js.Value{js.ValueOf(1), js.ValueOf(0), js.ValueOf("x"), js.Undefined(), js.Null()} {
		observePromiseRejection(v)
	}
	if !commandRingAppliedBinary(js.ValueOf(1)) || commandRingAppliedBinary(js.ValueOf(-1)) {
		t.Fatal("numeric applied classification wrong")
	}
	mk := js.Global().Get("Function").New(`return { catch(fn) { this.fn = fn; return Promise.resolve(); } };`)
	a, b := mk.Invoke(), mk.Invoke()
	observePromiseRejection(a)
	observePromiseRejection(b)
	if !a.Get("fn").Equal(b.Get("fn")) {
		t.Fatal("each promise got a different rejection handler; fulfilled callbacks leak")
	}
	if !a.Get("fn").Equal(commandRingRejectionHandler()) {
		t.Fatal("handler is not the shared command-ring handler")
	}
	// A rejected promise still reports through the shared handler.
	fixture := js.Global().Get("Function").New(`
const saved = console.error; const logged = [];
console.error = function () { logged.push(Array.prototype.map.call(arguments, String).join(" ")); };
return { logged, restore() { console.error = saved; } };
`).Invoke()
	t.Cleanup(func() { fixture.Call("restore") })
	rejected := js.Global().Get("Function").New(`return Promise.reject(new Error("ring boom"));`).Invoke()
	if _, err := jsutil.AwaitPromise(rejected.Call("catch", commandRingRejectionHandler())); err != nil {
		t.Fatalf("await rejected: %v", err)
	}
	logged := fixture.Get("logged")
	if logged.Length() != 1 {
		t.Fatalf("logged = %d lines, want 1", logged.Length())
	}
}
