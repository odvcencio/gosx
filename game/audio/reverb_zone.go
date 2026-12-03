package audio

import (
	"math"
	"sort"

	"m31labs.dev/gosx/game"
)

// ReverbZoneShape selects the 3D volume geometry of a ReverbZone.
type ReverbZoneShape int

const (
	// ReverbZoneSphere defines a spherical reverb zone using Center, InnerRadius, and OuterRadius.
	ReverbZoneSphere ReverbZoneShape = iota
	// ReverbZoneBox defines an axis-aligned box reverb zone using Min/Max (or Center/HalfExtents) and BlendDistance.
	ReverbZoneBox
)

// ReverbPreset identifies built-in acoustic environment presets for ReverbZoneParams.
type ReverbPreset string

const (
	ReverbPresetCustom    ReverbPreset = ""
	ReverbPresetOutdoor   ReverbPreset = "outdoor"
	ReverbPresetRoom      ReverbPreset = "room"
	ReverbPresetHall      ReverbPreset = "hall"
	ReverbPresetCave      ReverbPreset = "cave"
	ReverbPresetCathedral ReverbPreset = "cathedral"
)

// ReverbZoneParams configures the acoustic parameters of a ReverbZone or ambient baseline.
// Non-zero fields override the selected Preset defaults.
type ReverbZoneParams struct {
	Preset   ReverbPreset
	Duration float64 // Impulse length in seconds (> 0).
	Decay    float64 // Exponential decay exponent (> 0).
	Wet      float64 // Wet reverb send/return level in [0, 1].
	Dry      float64 // Direct dry gain multiplier in [0, 1] (0 defaults to 1.0 unless WetOnly is true).
	WetOnly  bool    // Forces Dry to 0.0 when true.
}

// ReverbPresetParams returns the canonical acoustic parameters for preset.
func ReverbPresetParams(preset ReverbPreset) ReverbZoneParams {
	switch preset {
	case ReverbPresetOutdoor:
		return ReverbZoneParams{Preset: preset, Duration: 0.4, Decay: 5.0, Wet: 0.05, Dry: 1.0}
	case ReverbPresetRoom:
		return ReverbZoneParams{Preset: preset, Duration: 0.85, Decay: 3.5, Wet: 0.25, Dry: 1.0}
	case ReverbPresetHall:
		return ReverbZoneParams{Preset: preset, Duration: 2.2, Decay: 2.2, Wet: 0.45, Dry: 0.95}
	case ReverbPresetCave:
		return ReverbZoneParams{Preset: preset, Duration: 3.4, Decay: 1.5, Wet: 0.65, Dry: 0.85}
	case ReverbPresetCathedral:
		return ReverbZoneParams{Preset: preset, Duration: 4.2, Decay: 1.25, Wet: 0.75, Dry: 0.80}
	default:
		return ReverbZoneParams{Preset: ReverbPresetCustom, Duration: 1.8, Decay: 2.5, Wet: 0.0, Dry: 1.0}
	}
}

// Resolved returns normalized parameters with preset defaults and valid bounds applied.
func (p ReverbZoneParams) Resolved() ReverbZoneParams {
	base := ReverbPresetParams(p.Preset)
	out := base
	out.Preset = p.Preset
	if p.Duration > 0 && !math.IsNaN(p.Duration) && !math.IsInf(p.Duration, 0) {
		out.Duration = p.Duration
	}
	if p.Decay > 0 && !math.IsNaN(p.Decay) && !math.IsInf(p.Decay, 0) {
		out.Decay = p.Decay
	}
	if p.Wet > 0 && !math.IsNaN(p.Wet) && !math.IsInf(p.Wet, 0) {
		out.Wet = clamp01(p.Wet)
	} else if p.Preset == ReverbPresetCustom {
		out.Wet = clamp01(p.Wet)
	}
	if p.WetOnly {
		out.Dry = 0
		out.WetOnly = true
	} else if p.Dry > 0 && !math.IsNaN(p.Dry) && !math.IsInf(p.Dry, 0) {
		out.Dry = clamp01(p.Dry)
	}
	return out
}

// ReverbZone describes a 3D spatial reverb volume with smooth boundary falloff.
type ReverbZone struct {
	ID            string
	Shape         ReverbZoneShape
	Center        game.Vec3 // Sphere center, or box center when HalfExtents is set.
	InnerRadius   float64   // Sphere radius within which zone weight is 1.0.
	OuterRadius   float64   // Sphere radius beyond which zone weight is 0.0.
	Min           game.Vec3 // Box minimum corner.
	Max           game.Vec3 // Box maximum corner.
	HalfExtents   game.Vec3 // Optional box half-extents around Center when Min == Max.
	BlendDistance float64   // Box outer falloff distance beyond the box boundary.
	Priority      int       // Higher priority zones claim blend budget before lower priority zones.
	Params        ReverbZoneParams
	Disabled      bool
}

// NewSphereReverbZone creates a spherical ReverbZone.
func NewSphereReverbZone(id string, center game.Vec3, innerRadius, outerRadius float64, params ReverbZoneParams) *ReverbZone {
	if innerRadius < 0 {
		innerRadius = 0
	}
	if outerRadius < innerRadius {
		outerRadius = innerRadius
	}
	return &ReverbZone{
		ID:          id,
		Shape:       ReverbZoneSphere,
		Center:      center,
		InnerRadius: innerRadius,
		OuterRadius: outerRadius,
		Params:      params,
	}
}

// NewBoxReverbZone creates an axis-aligned box ReverbZone from [min, max] with
// outer blendDistance falloff.
func NewBoxReverbZone(id string, min, max game.Vec3, blendDistance float64, params ReverbZoneParams) *ReverbZone {
	if blendDistance < 0 {
		blendDistance = 0
	}
	return &ReverbZone{
		ID:            id,
		Shape:         ReverbZoneBox,
		Min:           min,
		Max:           max,
		BlendDistance: blendDistance,
		Params:        params,
	}
}

func smoothFalloff(t float64) float64 {
	t = clamp01(t)
	return 1.0 - t*t*(3.0-2.0*t)
}

func finiteVec3(v game.Vec3) bool {
	return !math.IsNaN(v.X) && !math.IsInf(v.X, 0) &&
		!math.IsNaN(v.Y) && !math.IsInf(v.Y, 0) &&
		!math.IsNaN(v.Z) && !math.IsInf(v.Z, 0)
}

func (z *ReverbZone) boxBounds() (game.Vec3, game.Vec3) {
	bMin, bMax := z.Min, z.Max
	if bMin == bMax && z.HalfExtents != (game.Vec3{}) {
		hx := math.Abs(z.HalfExtents.X)
		hy := math.Abs(z.HalfExtents.Y)
		hz := math.Abs(z.HalfExtents.Z)
		bMin = game.Vec3{X: z.Center.X - hx, Y: z.Center.Y - hy, Z: z.Center.Z - hz}
		bMax = game.Vec3{X: z.Center.X + hx, Y: z.Center.Y + hy, Z: z.Center.Z + hz}
	}
	if bMin.X > bMax.X {
		bMin.X, bMax.X = bMax.X, bMin.X
	}
	if bMin.Y > bMax.Y {
		bMin.Y, bMax.Y = bMax.Y, bMin.Y
	}
	if bMin.Z > bMax.Z {
		bMin.Z, bMax.Z = bMax.Z, bMin.Z
	}
	return bMin, bMax
}

// WeightAt evaluates the zone's spatial influence weight in [0, 1] at pos.
func (z *ReverbZone) WeightAt(pos game.Vec3) float64 {
	if z == nil || z.Disabled || !finiteVec3(pos) {
		return 0
	}
	switch z.Shape {
	case ReverbZoneBox:
		bMin, bMax := z.boxBounds()
		if !finiteVec3(bMin) || !finiteVec3(bMax) {
			return 0
		}
		var dx, dy, dz float64
		if pos.X < bMin.X {
			dx = bMin.X - pos.X
		} else if pos.X > bMax.X {
			dx = pos.X - bMax.X
		}
		if pos.Y < bMin.Y {
			dy = bMin.Y - pos.Y
		} else if pos.Y > bMax.Y {
			dy = pos.Y - bMax.Y
		}
		if pos.Z < bMin.Z {
			dz = bMin.Z - pos.Z
		} else if pos.Z > bMax.Z {
			dz = pos.Z - bMax.Z
		}
		dist := math.Sqrt(dx*dx + dy*dy + dz*dz)
		if dist <= 0 {
			return 1
		}
		blend := z.BlendDistance
		if math.IsNaN(blend) || math.IsInf(blend, 0) || blend <= 0 || dist >= blend {
			return 0
		}
		return smoothFalloff(dist / blend)
	default:
		if !finiteVec3(z.Center) {
			return 0
		}
		inner := z.InnerRadius
		if math.IsNaN(inner) || math.IsInf(inner, 0) || inner < 0 {
			inner = 0
		}
		outer := z.OuterRadius
		if math.IsNaN(outer) || math.IsInf(outer, 0) || outer < inner {
			outer = inner
		}
		dist := vecLen(vecSub(pos, z.Center))
		if dist <= inner {
			return 1
		}
		if outer <= inner || dist >= outer {
			return 0
		}
		return smoothFalloff((dist - inner) / (outer - inner))
	}
}

// ReverbBlendResult holds the spatially blended acoustic reverb state at a point.
type ReverbBlendResult struct {
	Duration    float64
	Decay       float64
	Wet         float64
	Dry         float64
	TotalWeight float64
	ActiveZones int
	DominantID  string
}

// BlendReverbZones smoothly blends overlapping ReverbZones at pos using
// priority-tiered weight budgeting against base ambient parameters.
func BlendReverbZones(pos game.Vec3, zones []*ReverbZone, base ReverbZoneParams) ReverbBlendResult {
	baseRes := base.Resolved()
	if len(zones) == 0 || !finiteVec3(pos) {
		return ReverbBlendResult{
			Duration: baseRes.Duration,
			Decay:    baseRes.Decay,
			Wet:      baseRes.Wet,
			Dry:      baseRes.Dry,
		}
	}

	type activeZone struct {
		zone   *ReverbZone
		weight float64
		params ReverbZoneParams
	}
	var active []activeZone
	for _, z := range zones {
		w := z.WeightAt(pos)
		if w <= 0 {
			continue
		}
		active = append(active, activeZone{
			zone:   z,
			weight: w,
			params: z.Params.Resolved(),
		})
	}
	if len(active) == 0 {
		return ReverbBlendResult{
			Duration: baseRes.Duration,
			Decay:    baseRes.Decay,
			Wet:      baseRes.Wet,
			Dry:      baseRes.Dry,
		}
	}

	sort.SliceStable(active, func(i, j int) bool {
		return active[i].zone.Priority > active[j].zone.Priority
	})

	rem := 1.0
	var dur, decay, wet, dry float64
	var dominantID string
	maxEff := -1.0
	usedCount := 0

	for i := 0; i < len(active) && rem > 1e-9; {
		prio := active[i].zone.Priority
		j := i
		tierWeight := 0.0
		for j < len(active) && active[j].zone.Priority == prio {
			tierWeight += active[j].weight
			j++
		}
		if tierWeight > 0 {
			alloc := math.Min(rem, tierWeight)
			scale := alloc / tierWeight
			for k := i; k < j; k++ {
				eff := active[k].weight * scale
				if eff <= 0 {
					continue
				}
				usedCount++
				p := active[k].params
				dur += eff * p.Duration
				decay += eff * p.Decay
				wet += eff * p.Wet
				dry += eff * p.Dry
				if eff > maxEff {
					maxEff = eff
					dominantID = active[k].zone.ID
				}
			}
			rem -= alloc
		}
		i = j
	}

	if rem > 0 {
		dur += rem * baseRes.Duration
		decay += rem * baseRes.Decay
		wet += rem * baseRes.Wet
		dry += rem * baseRes.Dry
	}

	return ReverbBlendResult{
		Duration:    dur,
		Decay:       decay,
		Wet:         clamp01(wet),
		Dry:         clamp01(dry),
		TotalWeight: clamp01(1.0 - rem),
		ActiveZones: usedCount,
		DominantID:  dominantID,
	}
}

// SmoothReverbBlend exponentially smooths prev toward target over dtSeconds.
func SmoothReverbBlend(prev, target ReverbBlendResult, dtSeconds, halfLifeSeconds float64) ReverbBlendResult {
	if dtSeconds <= 0 || halfLifeSeconds <= 0 {
		return target
	}
	alpha := 1.0 - math.Exp(-math.Ln2*dtSeconds/halfLifeSeconds)
	out := target
	out.Duration = math.Max(0.05, prev.Duration+(target.Duration-prev.Duration)*alpha)
	out.Decay = math.Max(0.05, prev.Decay+(target.Decay-prev.Decay)*alpha)
	out.Wet = clamp01(prev.Wet + (target.Wet-prev.Wet)*alpha)
	out.Dry = clamp01(prev.Dry + (target.Dry-prev.Dry)*alpha)
	out.TotalWeight = clamp01(prev.TotalWeight + (target.TotalWeight-prev.TotalWeight)*alpha)
	return out
}
