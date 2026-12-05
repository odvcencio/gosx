package scene

import (
	"encoding/json"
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

func TestEnvironmentVolumetricFogLoweringAndClamping(t *testing.T) {
	t.Parallel()

	// nil or disabled VolumetricFog omits from IR/legacyProps cleanly.
	if got := (Environment{}).sceneIR(); got.VolumetricFog != nil || !got.IsZero() {
		t.Fatalf("expected empty Environment to have nil VolumetricFog and IsZero=true, got %+v", got)
	}
	disabled := Environment{VolumetricFog: &VolumetricFogConfig{Enabled: false, BaseDensity: 0.05}}.sceneIR()
	if disabled.VolumetricFog != nil || !disabled.IsZero() {
		t.Fatalf("expected disabled VolumetricFog to lower to nil, got %+v", disabled.VolumetricFog)
	}

	// Enabled VolumetricFog with non-finite values lowers cleanly and clamps finite >= 0.
	env := Environment{
		VolumetricFog: &VolumetricFogConfig{
			Enabled:       true,
			BaseDensity:   math.NaN(),
			HeightFalloff: math.Inf(-1),
			Anisotropy:    math.Inf(1),
			Near:          math.NaN(),
			Far:           math.Inf(1),
			SunDirection:  [3]float64{math.NaN(), 0, 0},
			Albedo:        [3]float64{math.NaN(), 0.9, 1.5},
			Lights: []VolumetricLight{
				{
					Kind:      VolumetricLightSpot,
					Position:  [3]float64{math.NaN(), math.Inf(1), -5},
					Direction: [3]float64{0, 0, 0},
					Color:     [3]float64{math.Inf(1), 0.5, -1},
					Intensity: math.NaN(),
				},
			},
		},
	}
	envIR := env.sceneIR()
	if envIR.VolumetricFog == nil || envIR.IsZero() {
		t.Fatalf("expected enabled VolumetricFog in EnvironmentIR, got %+v", envIR)
	}
	if err := envIR.VolumetricFog.Validate(); err != nil {
		t.Fatalf("normalized lowered VolumetricFog failed Validate: %v", err)
	}
	for _, f := range []float64{
		envIR.VolumetricFog.BaseDensity,
		envIR.VolumetricFog.HeightFalloff,
		envIR.VolumetricFog.Anisotropy,
		envIR.VolumetricFog.Near,
		envIR.VolumetricFog.Far,
		envIR.VolumetricFog.SunDirection[0],
		envIR.VolumetricFog.Albedo[0],
		envIR.VolumetricFog.Lights[0].Position[0],
		envIR.VolumetricFog.Lights[0].Position[1],
		envIR.VolumetricFog.Lights[0].Intensity,
	} {
		if math.IsNaN(f) || math.IsInf(f, 0) {
			t.Fatalf("expected finite normalized field, got %v", f)
		}
	}
	if envIR.VolumetricFog.Lights[0].Intensity < 0 || envIR.VolumetricFog.Albedo[0] < 0 {
		t.Fatalf("expected non-negative clamped light/albedo values, got %+v", envIR.VolumetricFog)
	}
	legacy := envIR.legacyProps()
	if _, ok := legacy["volumetricFog"]; !ok {
		t.Fatalf("expected legacyProps to preserve volumetricFog")
	}
	ir := environmentToIR("", envIR)
	if ir.VolumetricFog == nil || !ir.VolumetricFog.Enabled {
		t.Fatalf("expected IREnvironment to preserve VolumetricFog, got %+v", ir.VolumetricFog)
	}
}

// The browser applies its own temporal blend (0.88) and jitter (on) when the keys are
// absent, so a Go scene that turns both off must send the zero values explicitly.
func TestVolumetricFogPayloadKeepsDisabledTemporalBlendAndJitter(t *testing.T) {
	t.Parallel()

	env := Environment{VolumetricFog: &VolumetricFogConfig{Enabled: true, TemporalBlend: 0, Jitter: false}}
	for name, record := range map[string]any{
		"ir":     env.sceneIR().VolumetricFog,
		"legacy": env.sceneIR().legacyProps()["volumetricFog"],
	} {
		raw, err := json.Marshal(record)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		var payload map[string]any
		if err := json.Unmarshal(raw, &payload); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if blend, ok := payload["temporalBlend"]; !ok || blend != 0.0 {
			t.Errorf("%s: temporalBlend = %v (present %v), want an explicit 0 in %s", name, blend, ok, raw)
		}
		if jitter, ok := payload["jitter"]; !ok || jitter != false {
			t.Errorf("%s: jitter = %v (present %v), want an explicit false in %s", name, jitter, ok, raw)
		}
	}
}
