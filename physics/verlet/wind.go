// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package verlet

import "m31labs.dev/gosx/rng"

const maxPuffs = 8

// WindConfig configures a [WindField].
type WindConfig struct {
	// BaseX, BaseY is the steady wind velocity.
	BaseX, BaseY float64
	// Gust is the gust amplitude (velocity units).
	Gust float64
	// Scale is the gust size in length units; zero or less means 120.
	Scale float64
	// Speed is how fast gusts evolve (1/s); zero or less means 0.35.
	Speed float64
	// Seed selects the noise.
	Seed uint64
}

type puff struct{ x, y, r, vx, vy, life, maxLife float64 }

// WindField is a smooth drifting wind: a steady base plus value-noise gusts
// that travel downwind, plus a few transient local puffs (verlet.js:553-638).
// It implements [Wind]. The result depends only on its config and the
// sequence of Update and Puff calls.
type WindField struct {
	WindConfig
	// Time is the field's clock in seconds, advanced by Update.
	Time  float64
	puffs [maxPuffs]puff
}

// NewWindField returns a wind field, filling in the Scale and Speed defaults.
func NewWindField(c WindConfig) *WindField {
	if !(c.Scale > 0) {
		c.Scale = 120
	}
	if !(c.Speed > 0) {
		c.Speed = 0.35
	}
	return &WindField{WindConfig: c}
}

// Update advances the clock by dt and ages the puffs.
func (w *WindField) Update(dt float64) {
	w.Time += dt
	for i := range w.puffs {
		if w.puffs[i].life > 0 {
			w.puffs[i].life -= dt
		}
	}
}

// Puff adds a short local gust (dash wake, explosion, wing beat) that fades
// over life seconds (zero or less means 0.4). It replaces the puff with the
// least life left.
func (w *WindField) Puff(x, y, radius, vx, vy, life float64) {
	if !(life > 0) {
		life = 0.4
	}
	slot, least := 0, w.puffs[0].life
	for i := 1; i < maxPuffs; i++ {
		if w.puffs[i].life < least {
			slot, least = i, w.puffs[i].life
		}
	}
	w.puffs[slot] = puff{x, y, radius, vx, vy, life, life}
}

// WindAt returns the wind velocity at a position. The two noise taps and
// their mix follow pixelcore (verlet.js:563-596); the lattice hash is
// rng.ValueNoise, not pixelcore's 32-bit hash.
func (w *WindField) WindAt(x, y float64) (float64, float64) {
	scale, t := w.Scale, w.Time
	base := w.BaseX
	if base == 0 {
		base = 20 // verlet.js:566
	}
	drift := float64(t*base) / scale
	n := rng.ValueNoise(x/scale-drift, y/float64(scale*2)+float64(t*w.Speed), w.Seed)*2 - 1
	m := rng.ValueNoise(x/float64(scale*0.37)-float64(drift*2), float64(float64(t*w.Speed)*2.3), w.Seed+31)*2 - 1
	wx := w.BaseX + float64(w.Gust*(float64(n*0.75)+float64(m*0.25)))
	wy := w.BaseY + float64(float64(w.Gust*0.25)*m)
	for i := range w.puffs {
		p := &w.puffs[i]
		if p.life <= 0 {
			continue
		}
		dx, dy := x-p.x, y-p.y
		d2 := float64(dx*dx) + float64(dy*dy)
		if d2 >= float64(p.r*p.r) {
			continue
		}
		f := float64((1 - d2/float64(p.r*p.r)) * (p.life / p.maxLife))
		wx += float64(p.vx * f)
		wy += float64(p.vy * f)
	}
	return wx, wy
}
