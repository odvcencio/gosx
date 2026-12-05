package speech

import (
	"math"
	"testing"
)

func TestSharedRNGBitIdentical(t *testing.T) {
	for _, seed := range []uint64{0, 1, 42, ^uint64(0)} {
		r, rf := rng{s: seed}, rng{s: seed}
		state := seed
		for range 4096 {
			state += 0x9e3779b97f4a7c15
			z := state
			z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
			z = (z ^ (z >> 27)) * 0x94d049bb133111eb
			want := z ^ (z >> 31)
			if r.next() != want {
				t.Fatal("speech sequence changed")
			}
			if math.Float64bits(rf.float()) != math.Float64bits(float64(want>>11)/(1<<53)) {
				t.Fatal("speech float bits changed")
			}
		}
	}
}
