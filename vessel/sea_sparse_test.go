package vessel

import (
	"math"
	"testing"

	"m31labs.dev/gosx/oceanspec"
)

func sparseTestSea() *Sea {
	p := oceanspec.Params{
		WindSpeed: 9, FetchKm: 300, Gamma: 3.3, Spread: 8,
		WindDir: oceanspec.Direction(0), SwellDir: oceanspec.Direction(0), Seed: 1,
	}
	cascades := []oceanspec.Cascade{
		{Size: 1600, KMin: 2 * math.Pi / 1600, KMax: 0.12},
		{Size: 250, KMin: 0.12, KMax: 0.80},
	}
	return NewSpectralSea(2.5, p, cascades)
}

func TestSpectralSeaSparseMatchesGridSurfaceAndVelocity(t *testing.T) {
	sea := sparseTestSea()
	points := []oceanspec.Point{{X: 0, Z: 0}, {X: 15.625, Z: 15.625}, {X: 31.25, Z: -15.625}}
	const at = 1.375
	sparse := sea.SampleSparse(points, at)
	if sea.spectral.cached {
		t.Fatal("sparse sampling unexpectedly built the FFT grid")
	}
	for i, point := range points {
		height, slopeX, slopeZ := sea.Surface(point.X, point.Z, at)
		if math.Abs(sparse[i].Height-height) > 1e-7 || math.Abs(sparse[i].SlopeX-slopeX) > 1e-7 || math.Abs(sparse[i].SlopeZ-slopeZ) > 1e-7 {
			t.Errorf("point %d sparse %+v differs from grid (%g, %g, %g)", i, sparse[i], height, slopeX, slopeZ)
		}
	}

	// The grid API has no velocity output, so compare the analytic sparse
	// velocity against a centered time difference of grid-sampled heights.
	const dt = 0.0001
	for i, point := range points {
		before := sea.Height(point.X, point.Z, at-dt)
		after := sea.Height(point.X, point.Z, at+dt)
		gridVelocity := (after - before) / (2 * dt)
		if math.Abs(sparse[i].Velocity-gridVelocity) > 0.0001 {
			t.Errorf("point %d sparse velocity %g differs from grid time difference %g", i, sparse[i].Velocity, gridVelocity)
		}
	}

	query := sea.QuerySparse(points, at)
	for i := range sparse {
		if query[i] != sparse[i] {
			t.Fatalf("QuerySparse sample %d = %+v, SampleSparse = %+v", i, query[i], sparse[i])
		}
	}
}

func TestSpectralSeaSparseIntoAvoidsGridAndAllocations(t *testing.T) {
	sea := sparseTestSea()
	points := []oceanspec.Point{{X: 3, Z: 4}, {X: -5, Z: 9}}
	dst := make([]oceanspec.Sample, len(points))
	sea.SampleSparseInto(points, 0.5, dst)
	if sea.spectral.cached {
		t.Fatal("sparse into unexpectedly built the FFT grid")
	}
	if allocs := testing.AllocsPerRun(100, func() { sea.SampleSparseInto(points, 0.5, dst) }); allocs != 0 {
		t.Fatalf("reused sparse destination allocated %g times per call", allocs)
	}
}

func BenchmarkSpectralSeaSampleSparse(b *testing.B) {
	sea := sparseTestSea()
	points := make([]oceanspec.Point, 16)
	for i := range points {
		points[i] = oceanspec.Point{X: float64(i) * 3.25, Z: float64(i) * -1.75}
	}
	dst := make([]oceanspec.Sample, len(points))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		sea.SampleSparseInto(points, float64(i)*0.01, dst)
	}
}
