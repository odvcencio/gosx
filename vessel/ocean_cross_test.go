package vessel_test

import (
	"math"
	"testing"

	"m31labs.dev/gosx/oceanspec"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/vessel"
)

// Sea keeps only the vertical term of the ocean's Gerstner sum. It should stay
// within a modest share of the wave height of the full query.
func TestSeaTracksSceneOceanQuery(t *testing.T) {
	o := scene.Ocean{WaveHeight: 1.2, WaveLength: 40, WindDirection: 30}
	q := scene.NewOceanQuery(o, "high", nil)
	sea := vessel.NewSea(vessel.SeaConfig{WaveHeight: 1.2, WaveLength: 40, WindDirection: 30})
	var sumSq, sumRef float64
	n := 0
	for i := 0; i < 400; i++ {
		x, z, tm := float64(i)*7.3-1500, float64(i)*-4.1+800, float64(i)*0.37
		want := q.Sample(x, z, tm).Position.Y
		got := sea.Height(x, z, tm)
		sumSq += (want - got) * (want - got)
		sumRef += want * want
		n++
	}
	err, ref := math.Sqrt(sumSq/float64(n)), math.Sqrt(sumRef/float64(n))
	t.Logf("rms difference %.3f m against rms wave %.3f m", err, ref)
	if err > 0.35*ref {
		t.Errorf("Sea differs from scene.OceanQuery by %.3f m rms, wave rms %.3f m", err, ref)
	}
}

// With Swell set, Sea is the vertical part of the swell sum, which is exactly
// what scene.OceanQuery evaluates at the undisplaced point in deep water.
func TestSeaSwellMatchesSceneOceanQuery(t *testing.T) {
	spectrum := scene.OceanPreset("rough")
	o := scene.Ocean{Level: 1.5, WindDirection: 70, Spectrum: &spectrum}
	waves := scene.OceanSwellWaves(spectrum, o.WindDirection, scene.DefaultOceanSwellCount)
	o.SwellWaves = waves
	swell := make([]vessel.SwellWave, len(waves))
	for i, w := range waves {
		swell[i] = vessel.SwellWave(w)
	}
	sea := vessel.NewSea(vessel.SeaConfig{Level: o.Level, Swell: swell, WaveHeight: 9, Speed: 4})
	q := scene.NewOceanQuery(o, "high", nil)
	var worst float64
	for i := 0; i < 400; i++ {
		x, z, tm := float64(i)*7.3-1500, float64(i)*-4.1+800, float64(i)*0.37
		worst = math.Max(worst, math.Abs(q.Evaluate(x, z, tm).Position.Y-sea.Height(x, z, tm)))
	}
	t.Logf("worst difference between Sea and OceanQuery heights: %.3g m", worst)
	if worst > 1e-9 {
		t.Errorf("Sea differs from OceanQuery by %g m", worst)
	}
}

// referenceSpectrumSurface evaluates every authored oceanspec bin directly.
// It intentionally does not use vessel's grid transform or interpolation.
func referenceSpectrumSurface(waves []oceanspec.Wave, x, z, tm float64) (height, slopeX, slopeZ float64) {
	for _, w := range waves {
		arg := w.K*(w.DirX*x+w.DirZ*z) - w.Omega*tm + w.Phase
		sn, cs := math.Sincos(arg)
		height += w.Amplitude * cs
		slopeX -= w.Amplitude * w.K * w.DirX * sn
		slopeZ -= w.Amplitude * w.K * w.DirZ * sn
	}
	return height, slopeX, slopeZ
}

// Full-spectrum Sea updates a spatial grid from all oceanspec bins. Check both
// height and its analytic derivatives against a direct evaluation away from
// grid points; this catches dropped bins, phase/sign mistakes and interpolation
// error independently of the FFT implementation.
func TestSpectralSeaTracksFullOceanSpecSpectrum(t *testing.T) {
	cascades := []oceanspec.Cascade{{Size: 1600, KMin: 2 * math.Pi / 1600, KMax: 0.12}, {Size: 250, KMin: 0.12, KMax: 0.80}}
	params := []oceanspec.Params{
		{WindSpeed: 9, FetchKm: 300, Gamma: 3.3, Spread: 8, WindDir: oceanspec.Direction(0), SwellDir: oceanspec.Direction(0), Seed: 1},
		{WindSpeed: 12, FetchKm: 600, Gamma: 4.5, Spread: 14, Swell: 0.25, WindDir: oceanspec.Direction(42), SwellDir: oceanspec.Direction(16), LoopPeriod: 270, Seed: 99},
	}
	const level = 2.75
	for pi, p := range params {
		sea := vessel.NewSpectralSea(level, p, cascades)
		var waves []oceanspec.Wave
		for ci, c := range cascades {
			waves = append(waves, oceanspec.Bins(p, c, ci)...)
		}
		var heightErr, heightRef, slopeErr, slopeRef float64
		count := 0
		for _, tm := range []float64{0, 37.25, 94.5} {
			for i := 0; i < 128; i++ {
				// Non-grid-aligned, signed positions span multiple tiles and exercise
				// both wrapping and interpolation on each cascade.
				x := float64((i*7919)%4200) - 2100 + 0.137
				z := float64((i*3571)%3800) - 1900 + 0.293
				x += float64(i%7) * 0.071
				z -= float64(i%11) * 0.053
				wantH, wantSX, wantSZ := referenceSpectrumSurface(waves, x, z, tm)
				gotH, gotSX, gotSZ := sea.Surface(x, z, tm)
				wantH += level
				heightErr += (gotH - wantH) * (gotH - wantH)
				heightRef += (wantH - level) * (wantH - level)
				slopeErr += (gotSX-wantSX)*(gotSX-wantSX) + (gotSZ-wantSZ)*(gotSZ-wantSZ)
				slopeRef += wantSX*wantSX + wantSZ*wantSZ
				if got := sea.Height(x, z, tm); got != gotH {
					t.Fatalf("parameter set %d: Height and Surface disagree: %.17g vs %.17g", pi, got, gotH)
				}
				count++
			}
		}
		heightRatio := math.Sqrt(heightErr / heightRef)
		slopeRatio := math.Sqrt(slopeErr / slopeRef)
		t.Logf("parameter set %d: full-spectrum relative RMS height error %.4g, slope error %.4g", pi, heightRatio, slopeRatio)
		if heightRatio > 0.025 || slopeRatio > 0.025 {
			t.Errorf("parameter set %d: full-spectrum relative RMS errors height %.4g, slope %.4g exceed 2.5%% over %d samples", pi, heightRatio, slopeRatio, count)
		}
		allocs := testing.AllocsPerRun(100, func() { _ = sea.Height(12.25, -88.5, 94.5) })
		if allocs != 0 {
			t.Errorf("parameter set %d: cached spectral Height allocated %.2f times per query", pi, allocs)
		}
	}
}
