package scene

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene/capability"
)

func TestEnvironmentProbeIR(t *testing.T) {
	probe := EnvironmentProbe{
		ID: " room ", Position: Vec3(0, 1, 0), BlendDistance: .4,
		Influence: ProbeBounds{Min: Vec3(-2, -1, -2), Max: Vec3(2, 2, 2)},
		IBL: EnvironmentIBL{Radiance: TextureDescriptor{URI: "/room/radiance.ktx2"},
			Irradiance: TextureDescriptor{URI: "/room/irradiance.ktx2"}, BRDFLUT: TextureDescriptor{URI: "/room/brdf.ktx2"}},
	}
	props := Props{Environment: Environment{Probes: []EnvironmentProbe{probe}}}
	wire := props.SceneIR()
	canonical := props.CanonicalIR()
	if err := canonical.Validate(); err != nil {
		t.Fatal(err)
	}
	if len(wire.Environment.Probes) != 1 || !reflect.DeepEqual(wire.Environment.Probes, canonical.Environment.Probes) {
		t.Fatalf("probe differs between IR paths: %#v / %#v", wire.Environment.Probes, canonical.Environment.Probes)
	}
	if got := wire.Environment.Probes[0]; got.ID != "room" || got.IBL.Irradiance.Role != TextureRoleEnvironmentIrradiance || got.IBL.Radiance.View != "cube" {
		t.Fatalf("probe was not normalized: %#v", got)
	}
	if !slices.Contains(wire.BackendCaps.Degraded[capability.BackendWebGL], capability.FeatureEnvironmentProbes) ||
		slices.Contains(wire.BackendCaps.Degraded[capability.BackendWebGPU], capability.FeatureEnvironmentProbes) {
		t.Fatalf("unexpected local probe capabilities: %#v", wire.BackendCaps)
	}
	data, err := json.Marshal(wire.Environment)
	if err != nil {
		t.Fatal(err)
	}
	var decoded EnvironmentIR
	if err := json.Unmarshal(data, &decoded); err != nil || !reflect.DeepEqual(decoded.Probes, wire.Environment.Probes) {
		t.Fatalf("wire round trip lost probes: %s (%v)", data, err)
	}
	canonical.Environment.Probes = append(canonical.Environment.Probes, probe)
	canonical.Environment.Probes[1].Position = Vec3(12, 1, 1)
	if err := canonical.Validate(); err == nil || !strings.Contains(err.Error(), ".id must be nonempty and unique") ||
		!strings.Contains(err.Error(), "contain the capture position") {
		t.Fatalf("invalid probe validation = %v", err)
	}
}
