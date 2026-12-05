// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package particles2d

import (
	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/rng"
)

// Loop is a set of closed-form particles for seamless loops (weather sheets,
// ambient motes). Nothing is simulated: particle i at time t is a pure function
// of (t, i, seed), so t and t+period give identical output. The pixelcore
// original is loopParticles in assets/engine/core/period.js (lines 85-107).
type Loop struct {
	count  int
	life   float64
	period float64
	cycles int
	seed   uint64
	phase  []float64
}

// NewLoop makes count particles that each live life seconds, repeating every
// period seconds. life is snapped to a divisor of period (rng.SnapPeriod) so
// the loop closes. A nonpositive period means no loop: time is not wrapped. A
// nonpositive life or count gives an empty Loop. It allocates the phase table;
// Each allocates nothing.
func NewLoop(count int, life, period float64, seed uint64) *Loop {
	l := &Loop{period: period, seed: seed}
	if count <= 0 || !(life > 0) {
		return l
	}
	l.count = count
	l.life = rng.SnapPeriod(life, period)
	if period > 0 {
		l.cycles = int(det.Floor(period/l.life + .5))
	}
	l.phase = make([]float64, count)
	for i := range l.phase {
		l.phase[i] = rng.Unit(rng.Hash2(seed, uint64(i), 7))
	}
	return l
}

// Count is the number of particles.
func (l *Loop) Count() int { return l.count }

// Life is the per-particle cycle length after snapping.
func (l *Loop) Life() float64 { return l.life }

// Each calls fn for every particle at time t. age is in [0, 1). r1 and r2 are
// random values in [0, 1) that are stable for that particle and cycle and
// repeat every loop, so a spawn point can vary per cycle yet match across loops.
// Output at t and t+period agrees up to the float rounding of the sum; a
// particle sitting exactly on a cycle boundary can land on either side of it.
// cycle is the cycle number, wrapped to [0, period/life) when looping.
func (l *Loop) Each(t float64, fn func(i int, age, r1, r2 float64, cycle int)) {
	if l.period > 0 {
		t -= float64(det.Floor(t/l.period) * l.period)
	}
	base := t / l.life
	for i := 0; i < l.count; i++ {
		v := base + l.phase[i]
		fl := det.Floor(v)
		c := int(fl)
		if l.cycles > 0 {
			c = ((c % l.cycles) + l.cycles) % l.cycles
		}
		r1 := rng.Unit(rng.Hash3(l.seed, uint64(i), uint64(int64(c)), 1))
		r2 := rng.Unit(rng.Hash3(l.seed, uint64(i), uint64(int64(c)), 2))
		fn(i, v-fl, r1, r2, c)
	}
}

// Wave, Cycle, Pulse and SnapPeriod are in package rng; use them to drive
// per-particle sway or blinking from the age and the loop time.
