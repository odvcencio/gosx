// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
//gosx:deterministic

// Package clockfeel holds deterministic time controls without a host clock.
package clockfeel

import (
	"m31labs.dev/gosx/det"
	"time"
)

// State is the complete restorable state of the optional clock effects.
type State struct {
	HitstopTicks uint64  `json:"hitstopTicks,omitempty"`
	SlowTicks    uint64  `json:"slowTicks,omitempty"`
	SlowScale    float64 `json:"slowScale,omitempty"`
	// HalfRemainder retains the half nanosecond of an odd-length half step.
	HalfRemainder bool `json:"halfRemainder,omitempty"`
}

// Valid reports whether the state can be restored.
func (s State) Valid() bool {
	return !det.IsNaN(s.SlowScale) && s.SlowScale >= 0 && s.SlowScale <= 1 && (s.SlowTicks == 0 || s.SlowScale > 0)
}

// Scale is the transient multiplier, one when no timed effect is active.
func (s State) Scale() float64 {
	if s.SlowTicks > 0 {
		return s.SlowScale
	}
	return 1
}

// Hitstop retains the larger remaining freeze, never the sum.
func (s *State) Hitstop(ticks int) {
	if ticks > 0 && uint64(ticks) > s.HitstopTicks {
		s.HitstopTicks = uint64(ticks)
	}
}

// SlowMo requests a timed multiplier. A weaker request never replaces a
// stronger active one: the active effect stays unless the new scale is smaller,
// or equal with more ticks than remain. Nonpositive ticks and invalid
// multipliers are ignored; CancelSlowMo ends the effect. The persistent clock
// scale remains independent.
func (s *State) SlowMo(scale float64, ticks int) {
	if ticks <= 0 || !(scale > 0) || scale > 1 {
		return
	}
	t := uint64(ticks)
	if s.SlowTicks > 0 && !(scale < s.SlowScale || (scale == s.SlowScale && t > s.SlowTicks)) {
		return
	}
	s.SlowScale, s.SlowTicks = scale, t
}

// CancelSlowMo ends the timed multiplier at once.
func (s *State) CancelSlowMo() { s.SlowTicks, s.SlowScale = 0, 0 }

const maxInt = int(^uint(0) >> 1)

// TicksFor converts a duration to whole fixed steps, rounding up. A
// nonpositive duration or step gives zero; the result saturates at MaxInt.
func TicksFor(d, step time.Duration) int {
	if d <= 0 || step <= 0 {
		return 0
	}
	n := uint64(d / step)
	if d%step != 0 {
		n++
	}
	if n > uint64(maxInt) {
		return maxInt
	}
	return int(n)
}

// TakeFrozen consumes one frozen slot, before calling its hook.
func (s *State) TakeFrozen() bool {
	if s.HitstopTicks == 0 {
		return false
	}
	s.HitstopTicks--
	return true
}

// Updated completes one simulation update. Frozen slots never call it.
func (s *State) Updated() {
	if s.SlowTicks > 0 {
		s.SlowTicks--
		if s.SlowTicks == 0 {
			s.SlowScale = 0
		}
	}
}

// Snap corrects display jitter near 1x, .5x and 2x the configured fixed step.
// Tolerances are 9%, 6% and 12% of a step, scaling pixelcore's windows to the
// configured rate. The strict comparisons match the original formulas.
func Snap(delta, step time.Duration) time.Duration {
	d, f := float64(delta), float64(step)
	if det.Abs(d-f) < float64(.09*f) {
		return step
	}
	if det.Abs(d-.5*f) < float64(.06*f) {
		return step / 2
	}
	if det.Abs(d-2*f) < float64(.12*f) && step <= time.Duration(1<<62-1) {
		return 2 * step
	}
	return delta
}

// SnapDelta carries sub-nanosecond halves so two snapped half steps always
// accumulate to one configured step, including odd nanosecond step lengths.
func (s *State) SnapDelta(delta, step time.Duration) time.Duration {
	out := Snap(delta, step)
	if out == step/2 && step%2 != 0 {
		if s.HalfRemainder {
			out++
		}
		s.HalfRemainder = !s.HalfRemainder
	}
	return out
}
