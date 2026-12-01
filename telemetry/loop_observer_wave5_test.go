//go:build !js || !wasm

package telemetry

import (
	"testing"
	"time"

	"m31labs.dev/gosx/game/loop"
)

func TestLoopObserverAdapter(t *testing.T) {
	for _, tel := range []*Telemetry{nil, {}} {
		for _, l := range []*Loop{nil, {}} {
			if tel.LoopObserver(l) != nil {
				t.Fatal("expected nil for inert telemetry/loop")
			}
		}
	}
	l := portableLoop(t)
	tel := l.kind.owner
	tel.active.Store(true)
	if tel.LoopObserver(&Loop{}) != nil || (&Telemetry{}).LoopObserver(l) != nil {
		t.Fatal("expected nil for foreign or inert loop")
	}

	obs := loop.ObserveDuration(tel.LoopObserver(l))
	if obs == nil {
		t.Fatal("expected live LoopObserver")
	}
	obs.ObserveFrame(loop.FrameEvent{Duration: 4 * time.Millisecond})
	if h := l.Health(); h.Samples != 1 || h.MaxMS != 4 {
		t.Fatalf("unexpected health after ObserveFrame: %+v", h)
	}

	l.slot.mu.Lock()
	l.slot.kind = nil
	l.slot.mu.Unlock()
	if tel.LoopObserver(l) != nil {
		t.Fatal("expected nil for closed loop")
	}

	tel.active.Store(false)
	if tel.LoopObserver(l) != nil {
		t.Fatal("expected nil when telemetry disabled")
	}
}
