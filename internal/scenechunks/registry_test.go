package scenechunks

import "testing"

func TestRegistryBrowserAndBuildContracts(t *testing.T) {
	seen := map[string]bool{}
	demand := map[int]bool{}
	for _, spec := range All() {
		if seen[spec.Key] {
			t.Fatalf("duplicate chunk %q", spec.Key)
		}
		seen[spec.Key] = true
		if spec.Content == "" || spec.APIKey == "" || len(spec.Sources) == 0 {
			t.Errorf("incomplete chunk contract: %+v", spec)
		}
		if spec.DemandOrder > 0 {
			if demand[spec.DemandOrder] {
				t.Fatalf("duplicate demand order %d", spec.DemandOrder)
			}
			demand[spec.DemandOrder] = true
		}
		for _, key := range []string{spec.Key, spec.FeatureName, spec.ChunkFile} {
			got, ok := Lookup(key)
			if !ok || got.Key != spec.Key {
				t.Errorf("lookup %q: %+v, %v", key, got, ok)
			}
		}
	}
	for i := 1; i <= len(demand); i++ {
		if !demand[i] {
			t.Errorf("missing demand order %d", i)
		}
	}
	if len(Legacy()) != 16 || Legacy()[11].Key != NeuralML || Legacy()[15].Key != Optics {
		t.Fatalf("public flag contract changed: %d entries", len(Legacy()))
	}
}

func TestRegistryCannotBeMutatedThroughResults(t *testing.T) {
	all := All()
	original := all[0].Sources[0]
	all[0].Sources[0] = "changed"
	lookup, _ := Lookup(all[0].Key)
	if lookup.Sources[0] != original {
		t.Fatal("All exposes registry source storage")
	}
	lookup.Sources[0] = "changed again"
	lookup, _ = Lookup(all[0].Key)
	if lookup.Sources[0] != original {
		t.Fatal("Lookup exposes registry source storage")
	}
	legacy := Legacy()
	source := legacy[0].Sources[0]
	legacy[0].Sources[0] = "changed"
	if Legacy()[0].Sources[0] != source {
		t.Fatal("Legacy exposes registry source storage")
	}
}
