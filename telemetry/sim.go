package telemetry

import (
	"time"

	"m31labs.dev/gosx/internal/simevent"
)

type simObserver struct{ loop *Loop }

func (o simObserver) ObserveTick(e simevent.TickEvent) {
	_ = o.loop.Observe(e.Duration, TickInfo{Lag: e.Lag, StateBytes: e.StateBytes, Inputs: e.Inputs})
}

func (t *Telemetry) ownsLiveLoop(l *Loop) bool {
	if t == nil || !t.Enabled() || l == nil || l.kind == nil || l.kind.owner != t {
		return false
	}
	if l.slot == nil {
		return !l.closed.Load() && !t.loops.closed.Load()
	}
	l.slot.mu.Lock()
	active := l.slot.kind == l.kind && l.slot.epoch == l.epoch
	l.slot.mu.Unlock()
	return active
}

// SimObserver binds the runner's whole-tick event to this handle's loop meter.
// The result is a sim.Observer.
// Disabled, inert, foreign or closed meters return nil, preserving the runner's
// path without timing reads. The application still owns the runner and meter.
func (t *Telemetry) SimObserver(l *Loop) simevent.Observer {
	if !t.ownsLiveLoop(l) {
		return nil
	}
	return simObserver{loop: l}
}

// LoopObserver returns a duration recorder bound to a live owned loop meter, or
// nil when the meter is disabled, inert, foreign, or closed.
func (t *Telemetry) LoopObserver(l *Loop) func(time.Duration) {
	if !t.ownsLiveLoop(l) {
		return nil
	}
	return func(d time.Duration) {
		_ = l.Observe(d, TickInfo{})
	}
}
