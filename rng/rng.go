// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
//gosx:deterministic

// Package rng provides seeded random streams and coordinate noise. Hashes use
// GoSX's SplitMix64 mixer rather than pixelcore's 32-bit coordinate hash.
package rng

const increment uint64 = 0x9e3779b97f4a7c15

// Mix64 is the SplitMix64 finalizer, without the sequence increment.
func Mix64(z uint64) uint64 {
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	return z ^ (z >> 31)
}

// Hash3 hashes three ordered integer keys. Convert signed coordinates to uint64;
// their two's-complement representation is stable, including negative values.
// This is bit-identical to game/teamai.Mix.
func Hash3(seed, a, b, c uint64) uint64 {
	h := Mix64((seed ^ Mix64(a+increment+increment)) + increment)
	h = Mix64((h ^ Mix64(b+0xbf58476d1ce4e5b9+increment)) + increment)
	return Mix64((h ^ Mix64(c+0x94d049bb133111eb+increment)) + increment)
}

// Hash2 hashes two ordered keys; swapping coordinates changes the hash.
func Hash2(seed, a, b uint64) uint64 { return Hash3(seed, a, b, 0) }

// Hash1 hashes one integer key.
func Hash1(seed, a uint64) uint64 { return Hash3(seed, a, 0, 0) }

// Unit maps random bits to [0, 1) with 53 bits of precision.
func Unit(bits uint64) float64 { return float64(bits>>11) / (1 << 53) }

// Rand is a SplitMix64 stream. Its zero value has seed zero. It is not safe for
// concurrent use. Fork before drawing to isolate subsystems from draw order.
type Rand struct{ state uint64 }

// New returns a stream seeded with seed.
func New(seed uint64) *Rand { return &Rand{state: seed} }

// Uint64 draws the next 64 random bits.
func (r *Rand) Uint64() uint64 {
	r.state += increment
	return Mix64(r.state)
}

// Skip advances the stream by n draws without producing values, in O(1):
// the state is a counter incremented by a constant per draw, so skipping
// is one multiplication. Callers that must preserve the draw sequence for
// work they do not perform (dropped spawns) use it instead of looping.
func (r *Rand) Skip(n uint64) {
	r.state += n * increment
}

// Float64 draws a value in [0, 1).
func (r *Rand) Float64() float64 { return Unit(r.Uint64()) }

// Range draws a float in [lo, hi).
func (r *Rand) Range(lo, hi float64) float64 {
	return lo + float64((hi-lo)*r.Float64())
}

// Int draws uniformly from [lo, hi], including both endpoints. It panics for an
// inverted range. Rejection avoids modulo bias, even for the full int64 range.
func (r *Rand) Int(lo, hi int64) int64 {
	if hi < lo {
		panic("rng: inverted integer range")
	}
	n := uint64(hi) - uint64(lo) + 1
	if n == 0 {
		return int64(r.Uint64())
	}
	threshold := -n % n
	for {
		x := r.Uint64()
		if x >= threshold {
			return int64(uint64(lo) + x%n)
		}
	}
}

// Fork derives a child from the current state and salt without advancing the
// parent. Equal states and salts produce equal children.
func (r *Rand) Fork(salt uint64) *Rand { return New(Hash1(r.state, salt)) }
