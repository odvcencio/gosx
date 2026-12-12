//go:build js && wasm

package kernel

import (
	"syscall/js"
	"testing"

	"m31labs.dev/gosx/game/audio/worklet"
)

func TestClockHandshake(t *testing.T) {
	ready := decode(js.ValueOf(map[string]any{"t": "r", "clock": "exports-v1"}))
	if ready.Type != worklet.MsgReady || ready.Clock != worklet.ClockExportsV1 {
		t.Fatalf("ready decoded as %+v, want clock %q", ready, worklet.ClockExportsV1)
	}
	legacy := decode(js.ValueOf(map[string]any{"t": "r"}))
	if legacy.Clock != "" {
		t.Fatalf("legacy ready clock = %q, want empty", legacy.Clock)
	}
	swapped := decode(js.ValueOf(map[string]any{"t": "t", "r": "next"}))
	if swapped.Type != worklet.MsgSwapped || swapped.Request != "next" {
		t.Fatalf("swapped decoded as %+v, want request next", swapped)
	}
	active := decode(js.ValueOf(map[string]any{
		"t": "a", "r": "next", "tick": 2880, "epoch": 2, "contextFrame": 72000,
	}))
	if active.Type != worklet.MsgActive || active.Request != "next" || active.Tick != 2880 ||
		active.Epoch != 2 || active.ContextFrame != 72000 {
		t.Fatalf("active decoded as %+v, want {next 2880 2 72000}", active)
	}
	var state worklet.State
	state.Apply(active)
	if state.ActiveRequest != "next" {
		t.Fatalf("state after active = %q, want next", state.ActiveRequest)
	}
	exports := &worklet.Transport{Clock: worklet.ClockExportsV1, SeekUnit: 3840}
	if err := clockEchoError(exports, worklet.ClockExportsV1); err != nil {
		t.Fatalf("matching echo refused: %v", err)
	}
	for _, got := range []string{"", "bogus"} {
		if err := clockEchoError(exports, got); err == nil {
			t.Fatalf("missing or wrong echo %q accepted for an exports-v1 transport", got)
		}
	}
	if err := clockEchoError(nil, ""); err != nil {
		t.Fatalf("legacy node without a clock echo refused: %v", err)
	}
	if err := clockEchoError(&worklet.Transport{}, ""); err != nil {
		t.Fatalf("fixed-clock node without a clock echo refused: %v", err)
	}
}
