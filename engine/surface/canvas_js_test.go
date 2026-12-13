//go:build js && wasm

package surface

import (
	"encoding/base64"
	"syscall/js"
	"testing"
)

func TestRequestFrameJSWithoutBootstrapHook(t *testing.T) {
	g := js.Global()
	saved := g.Get("__gosx_surface_request_frame")
	defer g.Set("__gosx_surface_request_frame", saved)

	obj := g.Get("Object").New()
	obj.Set("id", "x")

	// The shipped bootstrap drives frames itself and installs no
	// __gosx_surface_request_frame hook; requesting a frame must be
	// a no-op rather than a panic on an undefined call.
	g.Set("__gosx_surface_request_frame", js.Undefined())
	RequestFrameJS(obj)

	called := false
	fn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		called = true
		return nil
	})
	defer fn.Release()
	g.Set("__gosx_surface_request_frame", fn)
	RequestFrameJS(obj)
	if !called {
		t.Fatal("installed request-frame hook was not invoked")
	}
}

func TestDecodeBase64PropsPreservesUTF8(t *testing.T) {
	want := []byte("{\"text\":\"café 😀\"}")
	got := DecodeBase64Props(base64.StdEncoding.EncodeToString(want))
	if string(got) != string(want) {
		t.Fatalf("DecodeBase64Props = %q, want %q", got, want)
	}
}
