package matmul

import (
	"math"
	"math/rand/v2"
	"slices"
	"testing"
)

// reference multiplies in float64 and rounds after every step. A float32
// product and a float32 sum rounded from float64 are correctly rounded, so this
// is what a version without fused multiply-adds must return.
func reference(a, b [16]float32) (out [16]float32) {
	for col := range 4 {
		for row := range 4 {
			sum := float32(0)
			for k := range 4 {
				product := float32(float64(a[k*4+row]) * float64(b[col*4+k]))
				sum = float32(float64(sum) + float64(product))
			}
			out[col*4+row] = sum
		}
	}
	return out
}

// sameBits is like ==, but tells 0 from -0 and accepts any NaN for a NaN.
func sameBits(a, b [16]float32) bool {
	for i := range a {
		if math.Float32bits(a[i]) != math.Float32bits(b[i]) && (a[i] == a[i] || b[i] == b[i]) {
			return false
		}
	}
	return true
}

// viaEach multiplies one matrix with each, which rewrites a list.
func viaEach(each func(a *[16]float32, ms []float64)) func(dst, a, b *[16]float32) {
	return func(dst, a, b *[16]float32) {
		var ms [16]float64
		for i, v := range b {
			ms[i] = float64(v)
		}
		each(a, ms[:])
		for i, v := range ms {
			dst[i] = float32(v)
		}
	}
}

func TestMat4MatchesReference(t *testing.T) {
	special := []float32{0, float32(math.Copysign(0, -1)), 1, -1, math.MaxFloat32, math.SmallestNonzeroFloat32, float32(math.Inf(1)), float32(math.NaN())}
	r := rand.New(rand.NewPCG(1, 2))
	random := func(specials bool) (m [16]float32) {
		for i := range m {
			if specials && r.IntN(3) == 0 {
				m[i] = special[r.IntN(len(special))]
				continue
			}
			m[i] = float32(r.NormFloat64() * math.Pow(2, float64(r.IntN(40)-20)))
		}
		return m
	}
	products := map[string]func(dst, a, b *[16]float32){
		"Mat4": Mat4, "mulScalar": mulScalar,
		"Each": viaEach(Each), "eachScalar": viaEach(eachScalar),
	}
	for i := range 100_000 {
		a, b := random(i%2 == 0), random(i%2 == 0)
		want := reference(a, b)
		for name, mul := range products {
			var got [16]float32
			mul(&got, &a, &b)
			if !sameBits(got, want) {
				t.Fatalf("%s(%v, %v)\n got %v\nwant %v", name, a, b, got, want)
			}
			intoA, intoB := a, b
			mul(&intoA, &intoA, &b)
			mul(&intoB, &a, &intoB)
			if !sameBits(intoA, want) || !sameBits(intoB, want) {
				t.Fatalf("%s is wrong when dst is one of its inputs", name)
			}
		}
	}
}

// TestEachMatchesReference covers the length of the list. The values are
// covered above.
func TestEachMatchesReference(t *testing.T) {
	r := rand.New(rand.NewPCG(3, 4))
	for range 2000 {
		var a [16]float32
		for i := range a {
			a[i] = float32(r.NormFloat64())
		}
		// Some lengths leave a part of a matrix at the end.
		ms := make([]float64, r.IntN(70))
		for i := range ms {
			ms[i] = r.NormFloat64() * 100
		}
		want := slices.Clone(ms)
		for start := 0; start+16 <= len(want); start += 16 {
			var b [16]float32
			for i := range b {
				b[i] = float32(want[start+i])
			}
			for i, v := range reference(a, b) {
				want[start+i] = float64(v)
			}
		}
		for name, each := range map[string]func(a *[16]float32, ms []float64){"Each": Each, "eachScalar": eachScalar} {
			got := slices.Clone(ms)
			each(&a, got)
			if !slices.Equal(got, want) {
				t.Fatalf("%s of %d numbers\n got %v\nwant %v", name, len(ms), got, want)
			}
		}
	}
}

func BenchmarkMat4(b *testing.B) {
	x := [16]float32{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16}
	y := [16]float32{0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}
	for b.Loop() {
		Mat4(&x, &x, &y)
	}
}

func BenchmarkEach500(b *testing.B) {
	y := [16]float32{0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}
	ms := make([]float64, 500*16)
	for i := range ms {
		ms[i] = float64(i)
	}
	for b.Loop() {
		Each(&y, ms)
	}
}
