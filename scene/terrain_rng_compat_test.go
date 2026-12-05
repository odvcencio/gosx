package scene

import (
	"math"
	"testing"
)

func terrainLegacyMix(x uint64) uint64 {
	x ^= x >> 30
	x *= 0xbf58476d1ce4e5b9
	x ^= x >> 27
	x *= 0x94d049bb133111eb
	x ^= x >> 31
	return x
}

func terrainLegacyLattice(seed, salt uint64, x, z int64) float64 {
	h := terrainLegacyMix(seed ^ terrainLegacyMix(salt+0x9e3779b97f4a7c15) ^ terrainLegacyMix(uint64(x)*0xbf58476d1ce4e5b9) ^ terrainLegacyMix(uint64(z)*0x94d049bb133111eb+0x2545f4914f6cdd1d))
	return float64(h>>11) / float64(uint64(1)<<53)
}

func TestTerrainSharedMixerBitIdentical(t *testing.T) {
	for _, seed := range []uint64{0, 42, ^uint64(0)} {
		for x := int64(-32); x <= 32; x++ {
			for z := int64(-16); z <= 16; z++ {
				want := terrainLegacyLattice(seed, 11, x, z)
				if math.Float64bits(latticeValue(seed, 11, x, z)) != math.Float64bits(want) {
					t.Fatal("terrain lattice bits changed", seed, x, z)
				}
				species := uint64(3)
				bits := terrainLegacyMix(seed ^ terrainLegacyMix(species*0x9e3779b97f4a7c15+11) ^ terrainLegacyMix(uint64(x)*0xbf58476d1ce4e5b9) ^ terrainLegacyMix(uint64(z)*0x94d049bb133111eb+0x632be59bd9b4e019))
				if scatterHash(seed, 3, x, z, 11) != float64(bits>>11)/(1<<53) {
					t.Fatal("scatter mixer bits changed")
				}
				fx, fz := .25, .75
				ux, uz := fx*fx*(3-2*fx), fz*fz*(3-2*fz)
				a, b, c, d := want, terrainLegacyLattice(seed, 11, x+1, z), terrainLegacyLattice(seed, 11, x, z+1), terrainLegacyLattice(seed, 11, x+1, z+1)
				top, bottom := a+float64(ux*(b-a)), c+float64(ux*(d-c))
				want = top + float64(uz*(bottom-top))
				if math.Float64bits(valueNoise2D(seed, 11, float64(x)+fx, float64(z)+fz)) != math.Float64bits(want) {
					t.Fatal("terrain interpolation bits changed")
				}
			}
		}
	}
}
