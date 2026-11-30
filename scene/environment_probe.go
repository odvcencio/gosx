package scene

import (
	"fmt"
	"math"
	"strings"
)

// MaxEnvironmentProbes bounds the number of local lighting volumes in a scene.
const MaxEnvironmentProbes = 4

// ProbeBounds is an axis-aligned box in world space.
type ProbeBounds struct {
	Min Vector3 `json:"min"`
	Max Vector3 `json:"max"`
}

// EnvironmentProbe supplies prebaked diffuse irradiance and specular radiance
// to built-in PBR surfaces inside Influence. Position is where the environment
// was captured. Projection describes the proxy walls used for parallax, and
// defaults to Influence. BlendDistance fades the lighting inward from the
// influence edges, in world units (default 0.5). Intensity defaults to one.
type EnvironmentProbe struct {
	ID            string         `json:"id"`
	Position      Vector3        `json:"position"`
	Influence     ProbeBounds    `json:"influence"`
	Projection    *ProbeBounds   `json:"projection,omitempty"`
	BlendDistance float64        `json:"blendDistance,omitempty"`
	Intensity     *float64       `json:"intensity,omitempty"`
	IBL           EnvironmentIBL `json:"ibl"`
}

func normalizeEnvironmentProbes(probes []EnvironmentProbe) []EnvironmentProbe {
	if len(probes) == 0 {
		return nil
	}
	result := append([]EnvironmentProbe(nil), probes...)
	for i := range result {
		result[i].ID = strings.TrimSpace(result[i].ID)
		result[i].IBL = normalizeEnvironmentIBL(result[i].IBL)
	}
	return result
}

func (box ProbeBounds) valid() bool {
	return probeFinite(box.Min.X) && probeFinite(box.Min.Y) && probeFinite(box.Min.Z) &&
		probeFinite(box.Max.X) && probeFinite(box.Max.Y) && probeFinite(box.Max.Z) &&
		float32(box.Min.X) < float32(box.Max.X) && float32(box.Min.Y) < float32(box.Max.Y) && float32(box.Min.Z) < float32(box.Max.Z)
}

func (box ProbeBounds) contains(position Vector3) bool {
	return box.Min.X < position.X && position.X < box.Max.X &&
		box.Min.Y < position.Y && position.Y < box.Max.Y &&
		box.Min.Z < position.Z && position.Z < box.Max.Z
}

func probeFinite(value float64) bool { return math.Abs(value) <= math.MaxFloat32 }

func validateEnvironmentProbes(probes []EnvironmentProbe) []string {
	var problems []string
	if len(probes) > MaxEnvironmentProbes {
		problems = append(problems, fmt.Sprintf("environment.probes supports at most %d probes", MaxEnvironmentProbes))
	}
	seen := make(map[string]bool, len(probes))
	for i, probe := range probes {
		path := fmt.Sprintf("environment.probes[%d]", i)
		if id := strings.TrimSpace(probe.ID); id == "" || seen[id] {
			problems = append(problems, path+".id must be nonempty and unique")
		} else {
			seen[id] = true
		}
		if !probe.Influence.valid() {
			problems = append(problems, path+".influence must have finite positive extents")
		}
		projection := probe.Influence
		if probe.Projection != nil {
			projection = *probe.Projection
		}
		if !projection.valid() || !projection.contains(probe.Position) {
			problems = append(problems, path+".projection must have finite positive extents and contain the capture position")
		}
		if !probeFinite(probe.BlendDistance) || probe.BlendDistance < 0 ||
			probe.Intensity != nil && (!probeFinite(*probe.Intensity) || *probe.Intensity < 0) {
			problems = append(problems, path+" blend distance and intensity must be finite and nonnegative")
		}
		if probe.IBL.Radiance.IsZero() || probe.IBL.Irradiance.IsZero() || probe.IBL.BRDFLUT.IsZero() {
			problems = append(problems, path+".ibl requires radiance, irradiance and BRDF LUT products")
		}
	}
	return problems
}
