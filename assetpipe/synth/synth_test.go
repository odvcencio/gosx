package synth

import (
	"math"
	"strings"
	"testing"
)

func sampleWeatheredStoneRecipe() Recipe {
	return Recipe{
		Version:    RecipeSchemaVersion,
		Name:       "weathered-cobble",
		Kind:       KindMaterial,
		Resolution: [2]int{1024, 1024},
		Seed:       4242,
		Tileable:   true,
		Nodes: []Node{
			{ID: "macro_fbm", Op: OpFBM, Scale: 4, Octaves: 5, Lacunarity: 2.0, Gain: 0.5},
			{ID: "stones", Op: OpVoronoi, Scale: 6, Jitter: 0.85, Metric: "f2_f1"},
			{ID: "cracks", Op: OpWarp, Inputs: []string{"stones", "macro_fbm"}, Strength: 0.22},
			{ID: "height", Op: OpBlend, Inputs: []string{"cracks", "macro_fbm"}, Mode: "mix", Weight: 0.35},
			{
				ID:     "albedo",
				Op:     OpColorRamp,
				Inputs: []string{"height"},
				Stops: []ColorStop{
					{Pos: 0.0, Color: [4]float32{0.18, 0.17, 0.16, 1}},
					{Pos: 0.5, Color: [4]float32{0.42, 0.40, 0.37, 1}},
					{Pos: 1.0, Color: [4]float32{0.62, 0.60, 0.56, 1}},
				},
			},
		},
		Outputs: OutputsSpec{
			HeightNode:     "height",
			AlbedoNode:     "albedo",
			NormalStrength: 2.5,
			RoughnessRange: [2]float32{0.45, 0.92},
			AORadius:       0.015,
			AOStrength:     0.8,
			MetalnessValue: 0.0,
		},
	}
}

func TestCompileSubstanceRecipeFitsUnder2KBAndDerivesPBR(t *testing.T) {
	r := sampleWeatheredStoneRecipe()
	compiled, err := Compile(&r)
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}
	if !compiled.Within2KB || compiled.BinaryBytes > TargetRecipeBytes {
		t.Fatalf("expected compact recipe <= %d bytes, got %d bytes", TargetRecipeBytes, compiled.BinaryBytes)
	}
	if compiled.EstimatedRawMB < 10 {
		t.Fatalf("EstimatedRawMB = %g, expected 1024x1024 uncompressed albedo+normal+ORM >= 10 MB", compiled.EstimatedRawMB)
	}
	if compiled.NormalSlot < 0 || compiled.RoughnessSlot < 0 || compiled.AOSlot < 0 {
		t.Fatalf("expected derived normal/roughness/AO slots, got n=%d r=%d ao=%d",
			compiled.NormalSlot, compiled.RoughnessSlot, compiled.AOSlot)
	}
	if len(compiled.Ops) != len(r.Nodes)+3 {
		t.Fatalf("compiled ops = %d, want %d (5 graph + 3 derived)", len(compiled.Ops), len(r.Nodes)+3)
	}

	// Deterministic hash check.
	compiled2, err := Compile(&r)
	if err != nil {
		t.Fatalf("second Compile: %v", err)
	}
	if compiled.Hash != compiled2.Hash {
		t.Fatalf("Compile hash not deterministic: %s != %s", compiled.Hash, compiled2.Hash)
	}

	// Binary round-trip preserves exact compiled hash.
	decoded, err := DecodeBinary(compiled.BinaryPayload)
	if err != nil {
		t.Fatalf("DecodeBinary: %v", err)
	}
	recompiled, err := Compile(decoded)
	if err != nil {
		t.Fatalf("recompile decoded: %v", err)
	}
	if recompiled.Hash != compiled.Hash {
		t.Fatalf("binary round-trip changed hash: %s != %s", recompiled.Hash, compiled.Hash)
	}

	// Evaluate deterministic samples and confirm normalized normal and bounded ORM.
	s1 := EvaluateSample(compiled, 0.25, 0.37)
	s2 := EvaluateSample(compiled, 0.25, 0.37)
	if s1 != s2 {
		t.Fatalf("EvaluateSample not deterministic")
	}
	nLen := math.Sqrt(float64(s1.Normal[0]*s1.Normal[0] + s1.Normal[1]*s1.Normal[1] + s1.Normal[2]*s1.Normal[2]))
	if math.Abs(nLen-1.0) > 1e-4 {
		t.Fatalf("normal not unit length: %g", nLen)
	}
	if s1.ORM[0] < 0 || s1.ORM[0] > 1 || s1.ORM[1] < 0.40 || s1.ORM[1] > 1 {
		t.Fatalf("unexpected ORM values: %+v", s1.ORM)
	}
}

func TestTerrainRecipeSplattingAndValidation(t *testing.T) {
	terrain := Recipe{
		Version:    RecipeSchemaVersion,
		Name:       "alpine-ridge",
		Kind:       KindTerrain,
		Resolution: [2]int{512, 512},
		Seed:       99,
		Tileable:   true,
		Nodes: []Node{
			{ID: "ridge", Op: OpFBM, Scale: 3, Octaves: 6, Lacunarity: 2.1, Gain: 0.52},
			{ID: "moisture", Op: OpPerlin, Scale: 2, SeedOffset: 11},
			{ID: "splat", Op: OpTerrainSplat, Inputs: []string{"ridge", "moisture"}},
		},
		Outputs: OutputsSpec{
			HeightNode: "ridge",
			AlbedoNode: "splat",
		},
	}
	c, err := Compile(&terrain)
	if err != nil {
		t.Fatalf("Compile terrain: %v", err)
	}
	if !c.Within2KB {
		t.Fatalf("terrain recipe exceeded 2KB: %d bytes", c.BinaryBytes)
	}

	// Reject cycles, bad resolution, and unknown inputs.
	badRes := terrain
	badRes.Resolution = [2]int{300, 300}
	if err := Validate(&badRes); err == nil || !strings.Contains(err.Error(), "power-of-two") {
		t.Fatalf("expected power-of-two error, got %v", err)
	}

	cycle := terrain
	cycle.Nodes = []Node{
		{ID: "a", Op: OpLevels, Inputs: []string{"b"}},
		{ID: "b", Op: OpLevels, Inputs: []string{"a"}},
	}
	cycle.Outputs.HeightNode = "a"
	cycle.Outputs.AlbedoNode = "b"
	if err := Validate(&cycle); err == nil || !strings.Contains(err.Error(), "cycle") {
		t.Fatalf("expected cycle error, got %v", err)
	}
}

func TestValidateRejectsUnknownHeightNode(t *testing.T) {
	r := sampleWeatheredStoneRecipe()
	r.Outputs.HeightNode = "typo"
	if err := Validate(&r); err == nil {
		t.Fatal("Validate accepted an unknown height node")
	}
	if _, err := Compile(&r); err == nil {
		t.Fatal("Compile accepted an unknown height node")
	}
	if _, err := EncodeBinary(&r); err == nil {
		t.Fatal("EncodeBinary accepted an unknown height node")
	}
}

func TestEvaluateSampleUsesExplicitRoughnessAndAO(t *testing.T) {
	r := Recipe{
		Version:    RecipeSchemaVersion,
		Name:       "explicit-orm",
		Kind:       KindMaterial,
		Resolution: [2]int{64, 64},
		Seed:       7,
		Nodes: []Node{
			{ID: "height", Op: OpFBM, Scale: 4, Octaves: 3},
			{ID: "albedo", Op: OpColorRamp, Inputs: []string{"height"}, Stops: []ColorStop{{Pos: 0, Color: [4]float32{0.5, 0.4, 0.3, 1}}, {Pos: 1, Color: [4]float32{0.6, 0.5, 0.4, 1}}}},
			{ID: "zero", Op: OpColorRamp, Inputs: []string{"height"}, Stops: []ColorStop{{Pos: 0, Color: [4]float32{0, 0, 0, 1}}, {Pos: 1, Color: [4]float32{0, 0, 0, 1}}}},
		},
		Outputs: OutputsSpec{
			HeightNode:    "height",
			AlbedoNode:    "albedo",
			RoughnessNode: "zero",
			AONode:        "zero",
		},
	}
	compiled, err := Compile(&r)
	if err != nil {
		t.Fatal(err)
	}
	for _, uv := range [][2]float32{{0.1, 0.2}, {0.5, 0.5}, {0.9, 0.3}} {
		out := EvaluateSample(compiled, uv[0], uv[1])
		if out.ORM[0] != 0 {
			t.Fatalf("at %v AO = %v, want explicit 0", uv, out.ORM[0])
		}
		if out.ORM[1] != 0 {
			t.Fatalf("at %v roughness = %v, want explicit 0", uv, out.ORM[1])
		}
	}
}
