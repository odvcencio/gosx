package scene

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene/capability"
)

func TestWave3AManyLightsCapability(t *testing.T) {
	makeLights := func(n int) []Node {
		nodes := make([]Node, 0, n)
		for i := range n {
			nodes = append(nodes, PointLight{
				ID:        string(rune('a' + i)),
				Color:     "#ffffff",
				Intensity: 1,
			})
		}
		return nodes
	}

	irUnderLimit := (Props{Graph: NewGraph(makeLights(8)...)}).SceneIR()
	if slices.Contains(collectFeatures(irUnderLimit), capability.FeatureManyLights) {
		t.Fatalf("expected 8 lights without clustering not to raise %s; got %v", capability.FeatureManyLights, collectFeatures(irUnderLimit))
	}

	irOverLimit := (Props{Graph: NewGraph(makeLights(9)...)}).SceneIR()
	if !slices.Contains(collectFeatures(irOverLimit), capability.FeatureManyLights) {
		t.Fatalf("expected 9 lights to raise %s; got %v", capability.FeatureManyLights, collectFeatures(irOverLimit))
	}
	if !slices.Contains(irOverLimit.BackendCaps.Capable, capability.BackendWebGPU) {
		t.Fatalf("expected WebGPU to remain capable for %s; got %v", capability.FeatureManyLights, irOverLimit.BackendCaps.Capable)
	}
	if !slices.Contains(irOverLimit.BackendCaps.Degraded[capability.BackendWebGL], capability.FeatureManyLights) {
		t.Fatalf("expected WebGL to degrade %s; got %v", capability.FeatureManyLights, irOverLimit.BackendCaps.Degraded[capability.BackendWebGL])
	}

	irClustered := (Props{Environment: Environment{ClusteredLighting: true}}).SceneIR()
	if !slices.Contains(collectFeatures(irClustered), capability.FeatureManyLights) {
		t.Fatalf("expected ClusteredLighting=true to raise %s; got %v", capability.FeatureManyLights, collectFeatures(irClustered))
	}
}

func TestWave3ATemporalUpscaleCapability(t *testing.T) {
	irOff := (Props{PostFX: PostFX{Effects: []PostEffect{TAA{Upscale: false}}}}).SceneIR()
	if slices.Contains(collectFeatures(irOff), capability.FeatureTemporalUpscale) {
		t.Fatalf("expected TAA{Upscale: false} not to raise %s; got %v", capability.FeatureTemporalUpscale, collectFeatures(irOff))
	}

	irOn := (Props{PostFX: PostFX{Effects: []PostEffect{TAA{Upscale: true}}}}).SceneIR()
	if !slices.Contains(collectFeatures(irOn), capability.FeatureTemporalUpscale) {
		t.Fatalf("expected TAA{Upscale: true} to raise %s; got %v", capability.FeatureTemporalUpscale, collectFeatures(irOn))
	}
	if !slices.Contains(irOn.BackendCaps.Degraded[capability.BackendWebGL], capability.FeatureTemporalUpscale) {
		t.Fatalf("expected WebGL to degrade %s; got %v", capability.FeatureTemporalUpscale, irOn.BackendCaps.Degraded[capability.BackendWebGL])
	}
}

func TestWave3AMipStreamingCapability(t *testing.T) {
	props := Props{
		Graph: NewGraph(Mesh{
			ID:       "streamed-box",
			Geometry: BoxGeometry{},
			Material: CustomMaterial{
				ShaderLayout: map[string]any{
					"surfaceTextures": []map[string]any{
						{
							"name":          "albedo",
							"uri":           "/tex/albedo_fallback.ktx2",
							"previewURI":    "/tex/albedo_preview.ktx2",
							"refinementURI": "/tex/albedo_refine.ktx2",
						},
					},
				},
			},
		}),
	}

	ir := props.SceneIR()
	if !slices.Contains(collectFeatures(ir), capability.FeatureMipStreaming) {
		t.Fatalf("expected Props.SceneIR() with surfaceTextures previewURI+refinementURI to raise %s; got %v", capability.FeatureMipStreaming, collectFeatures(ir))
	}
	if !slices.Contains(ir.BackendCaps.Degraded[capability.BackendWebGL], capability.FeatureMipStreaming) {
		t.Fatalf("expected WebGL to degrade %s; got %v", capability.FeatureMipStreaming, ir.BackendCaps.Degraded[capability.BackendWebGL])
	}

	raw, err := json.Marshal(ir)
	if err != nil {
		t.Fatalf("Marshal SceneIR: %v", err)
	}
	var roundTripped SceneIR
	if err := json.Unmarshal(raw, &roundTripped); err != nil {
		t.Fatalf("Unmarshal SceneIR: %v", err)
	}
	features := collectFeatures(roundTripped)
	if !slices.Contains(features, capability.FeatureMipStreaming) {
		t.Fatalf("expected round-tripped SceneIR collectFeatures to include %s; got %v", capability.FeatureMipStreaming, features)
	}
}

func TestWave3AEnvironmentIBLAndProbeValidation(t *testing.T) {
	validIBL := EnvironmentIBL{
		Radiance:          TextureDescriptor{URI: "/ibl/rad.ktx2", Width: 128, Height: 128, MipLevels: 4},
		Irradiance:        TextureDescriptor{URI: "/ibl/irr.ktx2", Width: 32, Height: 32, MipLevels: 1},
		BRDFLUT:           TextureDescriptor{URI: "/ibl/brdf.ktx2", Width: 256, Height: 256, MipLevels: 1},
		RoughnessPerLevel: []float64{0, 0.33, 0.66, 1.0},
	}
	if problems := ValidateEnvironmentIBL(validIBL, "environment.ibl"); len(problems) != 0 {
		t.Fatalf("expected valid IBL to pass, got: %v", problems)
	}

	badIBL := validIBL
	badIBL.Radiance.URI = "/ibl/rad.png"
	badIBL.Radiance.Width = 128
	badIBL.Radiance.Height = 64
	badIBL.Irradiance.MipLevels = 3
	badIBL.RoughnessPerLevel = []float64{0, 1}
	problems := ValidateEnvironmentIBL(badIBL, "")
	joined := strings.Join(problems, "\n")
	for _, want := range []string{".ktx2", "square", "mipLevels=3", "roughnessPerLevel length"} {
		if !strings.Contains(joined, want) {
			t.Errorf("expected IBL validation error containing %q, got:\n%s", want, joined)
		}
	}

	badBlend := EnvironmentProbe{
		ID:            "p1",
		Position:      Vec3(0, 1, 0),
		Influence:     ProbeBounds{Min: Vec3(-5, -5, -5), Max: Vec3(5, 5, 5)},
		BlendDistance: 1e-46, // underflows float32
		IBL:           validIBL,
	}
	mismatchProbe := EnvironmentProbe{
		ID:        "p2",
		Position:  Vec3(0, 1, 0),
		Influence: ProbeBounds{Min: Vec3(-5, -5, -5), Max: Vec3(5, 5, 5)},
		IBL: EnvironmentIBL{
			Radiance:   TextureDescriptor{URI: "/ibl/rad2.ktx2", Width: 64, Height: 64, MipLevels: 3},
			Irradiance: TextureDescriptor{URI: "/ibl/irr2.ktx2", Width: 32, Height: 32, MipLevels: 1},
			BRDFLUT:    TextureDescriptor{URI: "/ibl/brdf2.ktx2", Width: 256, Height: 256, MipLevels: 1},
		},
	}
	probeProblems := strings.Join(ValidateEnvironmentProbes([]EnvironmentProbe{badBlend, mismatchProbe}, validIBL), "\n")
	for _, want := range []string{"underflows float32", "cubemap dimensions and mipLevels"} {
		if !strings.Contains(probeProblems, want) {
			t.Errorf("expected probe validation error containing %q, got:\n%s", want, probeProblems)
		}
	}
}
