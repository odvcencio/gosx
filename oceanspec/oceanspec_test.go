package oceanspec

import (
	"math"
	"testing"
)

func defaults() (Params, []Cascade) {
	return Params{WindSpeed: 9, FetchKm: 300, Gamma: 3.3, Spread: 8, WindDir: Direction(0), SwellDir: Direction(0), Seed: 1},
		[]Cascade{{1600, 2 * math.Pi / 1600, 0.12}, {250, 0.12, 0.80}}
}

// The PCG key is the signed wavenumber index, so +-ix keys differ and the hash
// matches Jarzynski and Olano's reference words.
func TestNormalsAreKeyedBySignedIndex(t *testing.T) {
	a0, a1 := normals(1, 0, 3, -4)
	b0, b1 := normals(1, 0, -3, 4)
	if a0 == b0 && a1 == b1 {
		t.Fatal("mirror bins share a key")
	}
	c0, c1 := normals(1, 0, 3, -4)
	if a0 != c0 || a1 != c1 {
		t.Fatal("same key gave different normals")
	}
	if z0, _ := normals(0, 0, 0, 0); math.IsNaN(z0) {
		t.Fatal("seed 0 failed")
	}
}

func TestBinsStayInBandAndOffNyquist(t *testing.T) {
	p, cs := defaults()
	for ci, c := range cs {
		bins := Bins(p, c, ci)
		if len(bins) == 0 {
			t.Fatalf("cascade %d has no bins", ci)
		}
		for _, w := range bins {
			if w.K < c.KMin || w.K >= c.KMax || w.IX == 32 || w.IZ == 32 || (w.IX == 0 && w.IZ == 0) {
				t.Fatalf("cascade %d bin (%d,%d) k=%g outside the band or on a zero line", ci, w.IX, w.IZ, w.K)
			}
			if math.Abs(math.Hypot(w.DirX, w.DirZ)-1) > 1e-15 {
				t.Fatalf("direction of (%d,%d) is not a unit vector", w.IX, w.IZ)
			}
			w0 := 2 * math.Pi / DefaultLoopPeriod
			if m := w.Omega / w0; math.Abs(m-math.Round(m)) > 1e-9 {
				t.Fatalf("omega %g is not a multiple of omega0", w.Omega)
			}
		}
	}
}

// A 2 pi metre tile has dk = 1, so the bins on an axis sit at an integer k with
// no rounding. The band [KMin, KMax) keeps a bin that is exactly on KMin and
// drops one that is exactly on KMax.
func TestBandIncludesItsLowerEdgeAndExcludesItsUpperEdge(t *testing.T) {
	p, _ := defaults()
	bins := Bins(p, Cascade{Size: twoPi, KMin: 1, KMax: 2}, 0)
	var onLower, between int
	for _, w := range bins {
		switch {
		case w.K == 1:
			onLower++
		case w.K > 1 && w.K < 2:
			between++
		default:
			t.Errorf("bin (%d,%d) k=%g is outside the band [1, 2)", w.IX, w.IZ, w.K)
		}
	}
	// (+-1, 0) and (0, +-1) sit on KMin; (+-1, +-1) are between; (+-2, 0) and
	// (0, +-2) sit on KMax and are out.
	if onLower != 4 || between != 4 || len(bins) != 8 {
		t.Fatalf("%d bins on KMin and %d between, %d in all; want 4, 4 and 8", onLower, between, len(bins))
	}
}

func TestStrongestIsPrefixStable(t *testing.T) {
	p, cs := defaults()
	a := Strongest(p, cs, 24)
	b := Strongest(p, cs, 8)
	if len(a) != 24 || len(b) != 8 {
		t.Fatalf("got %d and %d waves", len(a), len(b))
	}
	for i := range b {
		if a[i] != b[i] {
			t.Fatalf("wave %d differs between K=24 and K=8", i)
		}
	}
	for i := 1; i < len(a); i++ {
		if stronger(a[i], a[i-1]) {
			t.Fatalf("wave %d out of order", i)
		}
	}
	if Strongest(p, cs, 0) != nil {
		t.Fatal("K=0 must give no waves")
	}
}

func TestStrongestBreaksTiesBySmallerKThenIndex(t *testing.T) {
	x := Wave{Amplitude: 1, K: 2, IX: 5}
	if !stronger(Wave{Amplitude: 1, K: 1, IX: 9}, x) {
		t.Fatal("smaller |k| must win a tie")
	}
	if !stronger(Wave{Amplitude: 1, K: 2, IX: -3}, x) || stronger(Wave{Amplitude: 1, K: 2, IX: 7}, x) {
		t.Fatal("smaller ix must win when amplitude and |k| tie")
	}
	if !stronger(Wave{Amplitude: 1, K: 2, IX: 5, IZ: -1}, Wave{Amplitude: 1, K: 2, IX: 5, IZ: 1}) {
		t.Fatal("smaller iz must win next")
	}
}

// Direction is the angle theta of the travel vector (cos theta, sin theta) in
// (x, z): 0 degrees travels toward +Z, 90 degrees toward +X.
func TestDirectionIsTheTravelAngle(t *testing.T) {
	for _, c := range []struct{ deg, dx, dz float64 }{{0, 0, 1}, {90, 1, 0}, {180, 0, -1}, {270, -1, 0}, {45, math.Sqrt2 / 2, math.Sqrt2 / 2}} {
		th := Direction(c.deg)
		if math.Abs(math.Cos(th)-c.dx) > 1e-15 || math.Abs(math.Sin(th)-c.dz) > 1e-15 {
			t.Errorf("Direction(%g) = %g, vector (%g, %g), want (%g, %g)", c.deg, th, math.Cos(th), math.Sin(th), c.dx, c.dz)
		}
	}
}

func TestSampleSparseMatchesPlaneWaveAndReusesDestination(t *testing.T) {
	waves := []Wave{{DirX: 0.6, DirZ: 0.8, K: 2.5, Omega: 1.25, Amplitude: 3, Phase: 0.2}}
	points := []Point{{X: 1.2, Z: -0.5}}
	const at = 0.75
	got := SampleSparse(waves, points, at)
	position := waves[0].DirX*points[0].X + waves[0].DirZ*points[0].Z
	arg := waves[0].K*position - waves[0].Omega*at + waves[0].Phase
	sn, cs := math.Sin(arg), math.Cos(arg)
	want := Sample{
		Height:   waves[0].Amplitude * cs,
		SlopeX:   -waves[0].Amplitude * waves[0].K * waves[0].DirX * sn,
		SlopeZ:   -waves[0].Amplitude * waves[0].K * waves[0].DirZ * sn,
		Velocity: waves[0].Amplitude * waves[0].Omega * sn,
	}
	if math.Abs(got[0].Height-want.Height) > 1e-14 || math.Abs(got[0].SlopeX-want.SlopeX) > 1e-14 ||
		math.Abs(got[0].SlopeZ-want.SlopeZ) > 1e-14 || math.Abs(got[0].Velocity-want.Velocity) > 1e-14 {
		t.Fatalf("sample = %+v, want %+v", got[0], want)
	}

	dst := []Sample{{Height: 99}, {Height: 17}}
	SampleSparseInto(waves, points, at, dst)
	if dst[0] != got[0] || dst[1].Height != 17 {
		t.Fatalf("into destination = %+v, want first %+v and untouched tail", dst, got[0])
	}
	if allocs := testing.AllocsPerRun(100, func() { SampleSparseInto(waves, points, at, dst) }); allocs != 0 {
		t.Fatalf("reused sparse destination allocated %g times per call", allocs)
	}
}

func BenchmarkSampleSparse(b *testing.B) {
	p, cascades := defaults()
	var waves []Wave
	for ci, c := range cascades {
		waves = append(waves, Bins(p, c, ci)...)
	}
	points := make([]Point, 16)
	for i := range points {
		points[i] = Point{X: float64(i) * 3.25, Z: float64(i) * -1.75}
	}
	dst := make([]Sample, len(points))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		SampleSparseInto(waves, points, float64(i)*0.01, dst)
	}
}
