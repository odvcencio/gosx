package scene

import "testing"

// The preset has its own bloom and colour grade. Its chain pass must not apply a
// second bloom, a colour fringe or grain.
func TestFlagshipSelenaPassAddsOnlyAVignette(t *testing.T) {
	chain := New().WithFlagshipPipeline().Build().Environment.SelenaPostChain
	if chain == nil || len(chain.Passes) != 1 {
		t.Fatalf("flagship post chain = %+v, want one pass with its own settings", chain)
	}
	for _, name := range []string{"bloomStrength", "chromaticAberration", "grainStrength"} {
		if value, ok := chain.Passes[0].Params[name]; !ok || value != 0 {
			t.Errorf("flagship pass %s = %v (set %v), want 0", name, value, ok)
		}
	}
}
