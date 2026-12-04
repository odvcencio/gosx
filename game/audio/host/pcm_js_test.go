//go:build js && wasm

package audiohost

import (
	"errors"
	"syscall/js"
	"testing"
)

func TestHostJSPCMBuffer(t *testing.T) {
	f := newBrowserAudioFixture(t)
	var channel, backing js.Value
	f.method(f.ctx, "createBuffer", func(args []js.Value) any {
		if args[0].Int() != 1 || args[1].Int() != 5 || args[2].Int() != 44100 {
			t.Fatal("wrong channel count, frame count or sample rate")
		}
		// Include sentinels outside the destination view to prove byte offsets.
		backing = js.Global().Get("Float32Array").New(7)
		backing.SetIndex(0, 123)
		backing.SetIndex(6, 456)
		channel = js.Global().Get("Float32Array").New(backing.Get("buffer"), 4, 5)
		buffer := js.Global().Get("Object").New()
		f.method(buffer, "getChannelData", func(args []js.Value) any {
			if args[0].Int() != 0 {
				t.Fatal("wrong mono channel")
			}
			return channel
		})
		return buffer
	})
	host, err := NewHostJSWithOptions(HostOptions{Private: true})
	if err != nil {
		t.Fatal(err)
	}
	samples := []float32{-1, -.25, 0, .5, 1}
	buffer, err := host.CreatePCMBuffer(samples, 44100)
	if err != nil || buffer == nil {
		t.Fatal("PCM upload failed", err)
	}
	for i, v := range samples {
		if channel.Index(i).Float() != float64(v) {
			t.Fatalf("float32 sample %d changed", i)
		}
	}
	if backing.Index(0).Float() != 123 || backing.Index(6).Float() != 456 {
		t.Fatal("PCM upload wrote outside channel storage")
	}
	if _, err := host.CreatePCMBuffer(nil, 44100); err == nil {
		t.Fatal("empty PCM accepted")
	}
	if _, err := host.CreatePCMBuffer(samples, 0); err == nil {
		t.Fatal("zero sample rate accepted")
	}
	host.closed = true
	if _, err := host.CreatePCMBuffer(samples, 44100); !errors.Is(err, ErrClosed) {
		t.Fatal("closed host accepted PCM", err)
	}
}
