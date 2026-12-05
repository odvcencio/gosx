package teamai

import "m31labs.dev/gosx/rng"

// Mix hashes a seed and up to three integer keys into 64 random-looking bits.
// It is SplitMix64's finalizer applied to each key in turn, so the same
// arguments give the same bits on every platform, and a draw never depends on
// how many draws came before. Use it for decisions keyed by (seed, tick,
// agent): Mix(seed, tick, agent, decision).
func Mix(seed uint64, a, b, c uint64) uint64 {
	return rng.Hash3(seed, a, b, c)
}

// Unit maps 64 random bits to a float64 in [0, 1) with 53 bits of precision.
func Unit(bits uint64) float64 {
	return rng.Unit(bits)
}

// Rand is a SplitMix64 sequence: small, seedable, and the same on every
// platform. The zero value is a valid generator with seed 0.
type Rand struct {
	state uint64
}

// NewRand returns a generator with the given seed.
func NewRand(seed uint64) *Rand { return &Rand{state: seed} }

// Uint64 returns the next 64 random bits.
func (r *Rand) Uint64() uint64 {
	r.state += 0x9E3779B97F4A7C15
	return rng.Mix64(r.state)
}

// Float64 returns a float64 in [0, 1).
func (r *Rand) Float64() float64 { return Unit(r.Uint64()) }

// Range returns a float64 in [lo, hi).
func (r *Rand) Range(lo, hi float64) float64 {
	return lo + float64((hi-lo)*r.Float64())
}
