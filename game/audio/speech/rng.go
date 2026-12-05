package speech

import detrand "m31labs.dev/gosx/rng"

// rng is a SplitMix64 generator. It is small, allocation-free and gives the
// same sequence on every platform, which keeps speech selection deterministic
// from a seed.
type rng struct{ s uint64 }

func (r *rng) next() uint64 {
	r.s += 0x9e3779b97f4a7c15
	return detrand.Mix64(r.s)
}

// float returns a value in [0,1).
func (r *rng) float() float64 { return detrand.Unit(r.next()) }
