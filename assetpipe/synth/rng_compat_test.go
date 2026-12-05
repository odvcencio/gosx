package synth

import (
	"m31labs.dev/gosx/rng"
	"testing"
)

func TestLegacyNoiseHashRetained(t *testing.T) {
	for _, tt := range []struct {
		x, y       int
		seed, want uint32
	}{{0, 0, 0, 0}, {1, 2, 42, 0x2b393c57}, {-3, 7, 9, 0x46a9510f}} {
		if got := hash2D(tt.x, tt.y, tt.seed); got != tt.want {
			t.Fatalf("legacy synth hash: %x != %x", got, tt.want)
		}
		want := float32(tt.want&0xffffff) / float32(0x1000000)
		if hashFloat(tt.x, tt.y, tt.seed) != want {
			t.Fatal("legacy synth float changed")
		}
		if float32(rng.Unit(rng.Hash2(uint64(tt.seed), uint64(tt.x), uint64(tt.y)))) == want {
			t.Fatal("fixture must distinguish the shared hash")
		}
	}
}
