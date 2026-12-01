package scene

import (
	"math"
	"testing"
)

func TestVolumetricFogPhysicsAndNormalization(t *testing.T) {
	t.Parallel()

	cfg := DefaultVolumetricFogConfig().Normalized()
	if err := cfg.Validate(); err != nil {
		t.Fatalf("default volumetric config invalid: %v", err)
	}

	// Height fog density decays monotonically with altitude above BaseHeight.
	d0 := ComputeHeightFogDensity(0, 0.02, 0.1, 0)
	d10 := ComputeHeightFogDensity(10, 0.02, 0.1, 0)
	d30 := ComputeHeightFogDensity(30, 0.02, 0.1, 0)
	if !(d0 > d10 && d10 > d30 && d30 > 0) {
		t.Fatalf("expected monotonic exponential height decay: d0=%v d10=%v d30=%v", d0, d10, d30)
	}
	if math.Abs(d10-0.02*math.Exp(-1.0)) > 1e-9 {
		t.Fatalf("unexpected height density at y=10: got %v", d10)
	}

	// Froxel depths increase monotonically from near to far with denser clustering near camera.
	z0 := ComputeFroxelDepth(0, 64, 0.1, 120.0, 2.0)
	zMid := ComputeFroxelDepth(32, 64, 0.1, 120.0, 2.0)
	zEnd := ComputeFroxelDepth(64, 64, 0.1, 120.0, 2.0)
	if math.Abs(z0-0.1) > 1e-9 || math.Abs(zEnd-120.0) > 1e-6 {
		t.Fatalf("expected endpoints [0.1, 120], got [%v, %v]", z0, zEnd)
	}
	if zMid <= z0 || zMid >= zEnd || zMid >= 60.0 {
		t.Fatalf("expected near-biased midpoint depth < 60, got %v", zMid)
	}

	// Henyey-Greenstein phase integrates to 1 over the unit sphere and peaks forward for g > 0.
	forward := HenyeyGreensteinPhase(1.0, 0.65)
	backward := HenyeyGreensteinPhase(-1.0, 0.65)
	if !(forward > backward) {
		t.Fatalf("expected forward scattering > backward scattering for g>0: %v vs %v", forward, backward)
	}
	const samples = 2000
	var integral float64
	dMu := 2.0 / samples
	for i := 0; i < samples; i++ {
		mu := -1.0 + (float64(i)+0.5)*dMu
		integral += 2.0 * math.Pi * HenyeyGreensteinPhase(mu, 0.65) * dMu
	}
	if math.Abs(integral-1.0) > 1e-3 {
		t.Fatalf("expected Henyey-Greenstein sphere integral ~ 1.0, got %v", integral)
	}
}

func TestIntegrateFroxelColumnBeerLambert(t *testing.T) {
	t.Parallel()

	// Uniform extinction sigma=0.1 over total distance 10m -> transmittance = exp(-1).
	slices := make([]VolumetricSliceSample, 10)
	for i := range slices {
		slices[i] = VolumetricSliceSample{
			InScatter:  [3]float64{0.2, 0.1, 0.05},
			Extinction: 0.1,
			Thickness:  1.0,
		}
	}
	light, trans := IntegrateFroxelColumn(slices)
	wantTrans := math.Exp(-1.0)
	if math.Abs(trans-wantTrans) > 1e-6 {
		t.Fatalf("expected transmittance %v, got %v", wantTrans, trans)
	}
	// Constant in-scatter S=0.2, sigma=0.1 -> integral = (S/sigma)*(1 - exp(-1)).
	wantR := (0.2 / 0.1) * (1.0 - wantTrans)
	if math.Abs(light[0]-wantR) > 1e-6 {
		t.Fatalf("expected accumulated red %v, got %v", wantR, light[0])
	}
}

func TestBuildVolumetricRenderGraphAliasesTransient3DVolumes(t *testing.T) {
	t.Parallel()

	cfg := DefaultVolumetricFogConfig()
	graph, err := BuildVolumetricRenderGraph(cfg, 1280, 720)
	if err != nil {
		t.Fatalf("BuildVolumetricRenderGraph failed: %v", err)
	}
	compiled, err := graph.Compile(1280, 720)
	if err != nil {
		t.Fatalf("Compile failed: %v", err)
	}
	if len(compiled.PrunedPasses) != 0 {
		t.Fatalf("expected no pruned passes in volumetric graph, got %v", compiled.PrunedPasses)
	}
	wantPasses := []string{"volumetrics-inject", "volumetrics-temporal", "volumetrics-raymarch", "volumetrics-composite"}
	if len(compiled.OrderedPasses) != len(wantPasses) {
		t.Fatalf("got %d passes, want %d", len(compiled.OrderedPasses), len(wantPasses))
	}
	for i, p := range wantPasses {
		if compiled.OrderedPasses[i].Pass.Name != p {
			t.Fatalf("pass %d = %q, want %q", i, compiled.OrderedPasses[i].Pass.Name, p)
		}
	}
	if compiled.MemorySavedBytes <= 0 {
		t.Fatalf("expected froxel-raw and froxel-integrated to alias and save 3D texture memory, got saved=%d", compiled.MemorySavedBytes)
	}
}
