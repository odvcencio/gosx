// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package rng

import "m31labs.dev/gosx/det"

// Cycle is a sawtooth in [0, 1), with cycles rounded to an integer so the signal
// repeats after period seconds. Phase is measured in cycles. A nonpositive
// period returns the fractional phase. Rounding matches JavaScript Math.round.
func Cycle(t, period, cycles, phase float64) float64 {
	v := phase
	if period > 0 {
		v += float64(det.Floor(cycles+.5)*t) / period
	}
	return v - det.Floor(v)
}

// Wave is a sine wave in [-1, 1] repeating after period seconds.
func Wave(t, period, cycles, phase float64) float64 {
	return det.Sin(float64((2 * det.Pi) * Cycle(t, period, cycles, phase)))
}

// Pulse is one for width of each cycle and zero for the remainder.
func Pulse(t, period, cycles, phase, width float64) float64 {
	if Cycle(t, period, cycles, phase) < width {
		return 1
	}
	return 0
}

// SnapPeriod selects period / round(period / p), with at least one cycle.
// Nonpositive p or period returns p unchanged.
func SnapPeriod(p, period float64) float64 {
	if !(period > 0) || !(p > 0) {
		return p
	}
	return period / det.Max(1, det.Floor(period/p+.5))
}
