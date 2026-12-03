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
	return ValidateEnvironmentProbes(probes, EnvironmentIBL{})
}

// ValidateEnvironmentIBL checks the prefiltered global or probe IBL product set.
// It validates only fields that are specified so minimal legacy fixtures that set
// URIs without pixel/mip dimensions remain valid while malformed products fail.
func ValidateEnvironmentIBL(ibl EnvironmentIBL, prefix string) []string {
	if ibl.IsZero() {
		return nil
	}
	if prefix == "" {
		prefix = "environment.ibl"
	}
	var problems []string
	if ibl.Radiance.IsZero() || ibl.Irradiance.IsZero() || ibl.BRDFLUT.IsZero() {
		problems = append(problems, prefix+" requires radiance, irradiance and BRDF LUT products")
	}
	for _, item := range [...]struct {
		name string
		desc TextureDescriptor
		cube bool
	}{
		{"radiance", ibl.Radiance, true},
		{"irradiance", ibl.Irradiance, true},
		{"brdfLUT", ibl.BRDFLUT, false},
	} {
		uri := strings.TrimSpace(item.desc.URI)
		if uri != "" && !selenaKTX2URL(uri) {
			problems = append(problems, fmt.Sprintf("%s.%s.uri %q must use .ktx2", prefix, item.name, uri))
		}
		if item.cube && item.desc.Width > 0 && item.desc.Height > 0 && item.desc.Width != item.desc.Height {
			problems = append(problems, fmt.Sprintf("%s.%s cubemap dimensions %dx%d must be square", prefix, item.name, item.desc.Width, item.desc.Height))
		}
	}
	if ibl.Irradiance.MipLevels > 1 {
		problems = append(problems, fmt.Sprintf("%s.irradiance.mipLevels=%d must be <= 1", prefix, ibl.Irradiance.MipLevels))
	}
	if len(ibl.RoughnessPerLevel) > 0 && ibl.Radiance.MipLevels > 0 && len(ibl.RoughnessPerLevel) != ibl.Radiance.MipLevels {
		problems = append(problems, fmt.Sprintf("%s.roughnessPerLevel length %d must match radiance.mipLevels %d", prefix, len(ibl.RoughnessPerLevel), ibl.Radiance.MipLevels))
	}
	return problems
}

type probeCubeShape struct {
	radW, radH, radMips int
	irrW, irrH, irrMips int
}

func extractProbeCubeShape(ibl EnvironmentIBL) probeCubeShape {
	return probeCubeShape{
		radW: ibl.Radiance.Width, radH: ibl.Radiance.Height, radMips: ibl.Radiance.MipLevels,
		irrW: ibl.Irradiance.Width, irrH: ibl.Irradiance.Height, irrMips: ibl.Irradiance.MipLevels,
	}
}

func cubeShapeMatches(ref, cur probeCubeShape) bool {
	return (ref.radW == 0 || cur.radW == 0 || ref.radW == cur.radW) &&
		(ref.radH == 0 || cur.radH == 0 || ref.radH == cur.radH) &&
		(ref.radMips == 0 || cur.radMips == 0 || ref.radMips == cur.radMips) &&
		(ref.irrW == 0 || cur.irrW == 0 || ref.irrW == cur.irrW) &&
		(ref.irrH == 0 || cur.irrH == 0 || ref.irrH == cur.irrH) &&
		(ref.irrMips == 0 || cur.irrMips == 0 || ref.irrMips == cur.irrMips)
}

// ValidateEnvironmentProbes checks bounds, float32 non-underflow blend distances,
// IBL product validity, and cubemap array shape parity against globalIBL.
func ValidateEnvironmentProbes(probes []EnvironmentProbe, globalIBL EnvironmentIBL) []string {
	var problems []string
	if len(probes) > MaxEnvironmentProbes {
		problems = append(problems, fmt.Sprintf("environment.probes supports at most %d probes", MaxEnvironmentProbes))
	}
	seen := make(map[string]bool, len(probes))
	refShape := extractProbeCubeShape(globalIBL)
	hasRef := refShape != (probeCubeShape{})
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
		} else if probe.BlendDistance > 0 && float32(probe.BlendDistance) <= 0 {
			problems = append(problems, path+".blendDistance underflows float32")
		}
		problems = append(problems, ValidateEnvironmentIBL(probe.IBL, path+".ibl")...)
		curShape := extractProbeCubeShape(probe.IBL)
		if curShape != (probeCubeShape{}) {
			if !hasRef {
				refShape = curShape
				hasRef = true
			} else if !cubeShapeMatches(refShape, curShape) {
				problems = append(problems, path+".ibl cubemap dimensions and mipLevels must match global IBL and all other probes")
			}
		}
	}
	return problems
}
