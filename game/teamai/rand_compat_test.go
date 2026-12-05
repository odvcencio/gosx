package teamai

import (
	"math"
	"testing"
)

// Frozen copies of the pre-port formulas prove that the shared implementation
// preserves both keyed AI decisions and sequential draws, including overflow.
func legacyMix(z uint64) uint64 {
	z += 0x9e3779b97f4a7c15
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	return z ^ (z >> 31)
}

func TestSharedRNGBitIdentical(t *testing.T) {
	for _, seed := range []uint64{0, 1, 42, ^uint64(0)} {
		r, rf := NewRand(seed), NewRand(seed)
		for i := uint64(0); i < 4096; i++ {
			want := legacyMix(seed + i*0x9e3779b97f4a7c15)
			if got := r.Uint64(); got != want {
				t.Fatalf("sequence seed=%d i=%d: %x != %x", seed, i, got, want)
			}
			f := float64(want>>11) / (1 << 53)
			if math.Float64bits(rf.Float64()) != math.Float64bits(f) || Unit(want) != f {
				t.Fatal("float bits")
			}
			h := legacyMix(seed ^ legacyMix(i+0x9e3779b97f4a7c15))
			h = legacyMix(h ^ legacyMix((i+1)+0xbf58476d1ce4e5b9))
			h = legacyMix(h ^ legacyMix((i+2)+0x94d049bb133111eb))
			if Mix(seed, i, i+1, i+2) != h {
				t.Fatal("keyed hash bits")
			}
		}
		a, b := NewRand(seed), NewRand(seed)
		for range 50 {
			want := -3 + float64(10*b.Float64())
			if a.Range(-3, 7) != want {
				t.Fatal("range bits")
			}
		}
	}
}
