package scene

import (
	"encoding/json"
	"slices"
	"testing"

	"m31labs.dev/gosx/scene/capability"
)

func TestClusteredLightingIR(t *testing.T) {
	props := Props{Environment: Environment{ClusteredLighting: true}}
	wire, canonical := props.SceneIR(), props.CanonicalIR()
	if wire.Environment.IsZero() || !wire.Environment.ClusteredLighting || !canonical.Environment.ClusteredLighting {
		t.Fatal("clustered lighting was lost during Scene3D lowering")
	}
	if err := canonical.Validate(); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(wire.BackendCaps.Degraded[capability.BackendWebGL], capability.FeatureClusteredLighting) ||
		slices.Contains(wire.BackendCaps.Degraded[capability.BackendWebGPU], capability.FeatureClusteredLighting) {
		t.Fatalf("unexpected backend capabilities: %#v", wire.BackendCaps)
	}
	data, err := json.Marshal(wire.Environment)
	if err != nil {
		t.Fatal(err)
	}
	var decoded EnvironmentIR
	if err := json.Unmarshal(data, &decoded); err != nil || !decoded.ClusteredLighting {
		t.Fatalf("wire data lost clustered lighting: %s (%v)", data, err)
	}
	if enabled := wire.Environment.legacyProps()["clusteredLighting"]; enabled != true {
		t.Fatalf("legacy clusteredLighting = %v, want true", enabled)
	}
}
