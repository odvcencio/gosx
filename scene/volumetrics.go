package scene

import (
	"fmt"
	"math"
	"strings"

	"m31labs.dev/gosx/det"
)

const (
	// DefaultFroxelGridWidth is the default froxel frustum grid X resolution.
	DefaultFroxelGridWidth = 160
	// DefaultFroxelGridHeight is the default froxel frustum grid Y resolution.
	DefaultFroxelGridHeight = 90
	// DefaultFroxelGridDepth is the default froxel frustum slice count along Z.
	DefaultFroxelGridDepth = 64

	// MinFroxelGridDim is the minimum allowed froxel dimension per axis.
	MinFroxelGridDim = 8
	// MaxFroxelGridWidth caps horizontal froxel grid size.
	MaxFroxelGridWidth = 512
	// MaxFroxelGridHeight caps vertical froxel grid size.
	MaxFroxelGridHeight = 256
	// MaxFroxelGridDepth caps froxel depth slices.
	MaxFroxelGridDepth = 256
	// MaxVolumetricLights caps local light entries packed into the GPU light buffer.
	MaxVolumetricLights = 64
)

// VolumetricLightKind classifies a light injected into the froxel volume.
type VolumetricLightKind string

const (
	VolumetricLightPoint       VolumetricLightKind = "point"
	VolumetricLightSpot        VolumetricLightKind = "spot"
	VolumetricLightDirectional VolumetricLightKind = "directional"
)

// VolumetricLight describes a local or directional light source for volumetric scattering.
type VolumetricLight struct {
	Kind       VolumetricLightKind `json:"kind"`
	Position   [3]float64          `json:"position"`
	Direction  [3]float64          `json:"direction,omitempty"`
	Color      [3]float64          `json:"color"`
	Intensity  float64             `json:"intensity"`
	Range      float64             `json:"range,omitempty"`
	SpotAngle  float64             `json:"spotAngle,omitempty"`
	CastShadow bool                `json:"castShadow,omitempty"`
}

// VolumetricFogConfig configures 3D froxel volumetric fog and god-rays.
type VolumetricFogConfig struct {
	Enabled           bool    `json:"enabled"`
	GridWidth         int     `json:"gridWidth,omitempty"`
	GridHeight        int     `json:"gridHeight,omitempty"`
	GridDepth         int     `json:"gridDepth,omitempty"`
	Near              float64 `json:"near,omitempty"`
	Far               float64 `json:"far,omitempty"`
	DepthDistribution float64 `json:"depthDistribution,omitempty"`
	BaseDensity       float64 `json:"baseDensity,omitempty"`
	// HeightFalloff thins the fog with height, up to 4. Unset (0) means 0.08;
	// scene.Zero keeps the density even at every height.
	HeightFalloff float64 `json:"heightFalloff,omitempty"`
	BaseHeight    float64 `json:"baseHeight,omitempty"`
	// Anisotropy scatters light forward (above 0) or back (below 0), -0.95 to
	// 0.95. Unset (0) means 0.62; scene.Zero scatters evenly.
	Anisotropy       float64    `json:"anisotropy,omitempty"`
	Albedo           [3]float64 `json:"albedo,omitempty"`
	AmbientColor     [3]float64 `json:"ambientColor,omitempty"`
	AmbientIntensity float64    `json:"ambientIntensity,omitempty"`
	SunColor         [3]float64 `json:"sunColor,omitzero"`
	// SunDirection points toward the sun that lights the fog. Unset, a physical
	// Sky's sun is used.
	SunDirection     [3]float64        `json:"sunDirection,omitempty"`
	SunIntensity     float64           `json:"sunIntensity,omitempty"`
	TemporalBlend    float64           `json:"temporalBlend"`
	Jitter           bool              `json:"jitter"`
	ExtinctionScale  float64           `json:"extinctionScale,omitempty"`
	GodRaysIntensity float64           `json:"godRaysIntensity,omitempty"`
	Lights           []VolumetricLight `json:"lights,omitempty"`
}

// VolumetricSliceSample holds one froxel step's in-scattered radiance and extinction coefficient.
type VolumetricSliceSample struct {
	InScatter  [3]float64
	Extinction float64
	Thickness  float64
}

// DefaultVolumetricFogConfig returns physically balanced defaults for froxel volumetrics.
func DefaultVolumetricFogConfig() VolumetricFogConfig {
	return VolumetricFogConfig{
		Enabled:           true,
		GridWidth:         DefaultFroxelGridWidth,
		GridHeight:        DefaultFroxelGridHeight,
		GridDepth:         DefaultFroxelGridDepth,
		Near:              0.1,
		Far:               120.0,
		DepthDistribution: 2.0,
		BaseDensity:       0.015,
		HeightFalloff:     0.08,
		BaseHeight:        0.0,
		Anisotropy:        0.62,
		Albedo:            [3]float64{0.85, 0.90, 0.98},
		AmbientColor:      [3]float64{0.18, 0.22, 0.28},
		AmbientIntensity:  0.35,
		SunColor:          [3]float64{1.0, 0.95, 0.85},
		SunDirection:      [3]float64{0.42, 0.56, -0.71},
		SunIntensity:      2.5,
		TemporalBlend:     0.88,
		Jitter:            true,
		ExtinctionScale:   1.0,
		GodRaysIntensity:  1.0,
	}
}

func clampVolFloat(v, lo, hi, def float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return def
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func clampVolInt(v, lo, hi, def int) int {
	if v <= 0 {
		return def
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func normalizeVolVec3(v, def [3]float64) [3]float64 {
	x := clampVolFloat(v[0], -1e6, 1e6, def[0])
	y := clampVolFloat(v[1], -1e6, 1e6, def[1])
	z := clampVolFloat(v[2], -1e6, 1e6, def[2])
	lenSq := float64(x*x) + float64(y*y) + float64(z*z)
	if lenSq < 1e-12 {
		x, y, z = def[0], def[1], def[2]
		lenSq = float64(x*x) + float64(y*y) + float64(z*z)
	}
	invLen := 1.0 / math.Sqrt(lenSq)
	return [3]float64{float64(x * invLen), float64(y * invLen), float64(z * invLen)}
}

func clampVolColor(c, def [3]float64, maxVal float64) [3]float64 {
	if c[0] == 0 && c[1] == 0 && c[2] == 0 {
		return def
	}
	return [3]float64{
		clampVolFloat(c[0], 0, maxVal, def[0]),
		clampVolFloat(c[1], 0, maxVal, def[1]),
		clampVolFloat(c[2], 0, maxVal, def[2]),
	}
}

// Normalized clamps parameters to physically safe ranges and applies defaults for unset values.
func (c VolumetricFogConfig) Normalized() VolumetricFogConfig {
	def := DefaultVolumetricFogConfig()
	out := c
	out.GridWidth = clampVolInt(c.GridWidth, MinFroxelGridDim, MaxFroxelGridWidth, def.GridWidth)
	out.GridHeight = clampVolInt(c.GridHeight, MinFroxelGridDim, MaxFroxelGridHeight, def.GridHeight)
	out.GridDepth = clampVolInt(c.GridDepth, MinFroxelGridDim, MaxFroxelGridDepth, def.GridDepth)

	if c.Near <= 0 {
		out.Near = def.Near
	} else {
		out.Near = clampVolFloat(c.Near, 0.01, 100.0, def.Near)
	}
	if c.Far <= 0 {
		out.Far = def.Far
	} else {
		out.Far = clampVolFloat(c.Far, out.Near+1.0, 10000.0, def.Far)
	}
	if out.Far <= out.Near {
		out.Far = out.Near + 1.0
	}
	if c.DepthDistribution <= 0 {
		out.DepthDistribution = def.DepthDistribution
	} else {
		out.DepthDistribution = clampVolFloat(c.DepthDistribution, 0.5, 4.0, def.DepthDistribution)
	}
	if c.BaseDensity == 0 {
		out.BaseDensity = def.BaseDensity
	} else {
		out.BaseDensity = clampVolFloat(c.BaseDensity, 0, 2.0, def.BaseDensity)
	}
	if c.HeightFalloff == 0 {
		out.HeightFalloff = def.HeightFalloff
	} else {
		out.HeightFalloff = clampVolFloat(c.HeightFalloff, 0, 4.0, def.HeightFalloff)
	}
	out.BaseHeight = clampVolFloat(c.BaseHeight, -10000.0, 10000.0, 0)
	if c.Anisotropy == 0 {
		out.Anisotropy = def.Anisotropy
	} else {
		out.Anisotropy = clampVolFloat(c.Anisotropy, -0.95, 0.95, def.Anisotropy)
	}
	out.Albedo = clampVolColor(c.Albedo, def.Albedo, 1.0)
	out.AmbientColor = clampVolColor(c.AmbientColor, def.AmbientColor, 10.0)
	if c.AmbientIntensity == 0 {
		out.AmbientIntensity = def.AmbientIntensity
	} else {
		out.AmbientIntensity = clampVolFloat(c.AmbientIntensity, 0, 10.0, def.AmbientIntensity)
	}
	out.SunColor = clampVolColor(c.SunColor, def.SunColor, 100.0)
	out.SunDirection = normalizeVolVec3(c.SunDirection, def.SunDirection)
	if c.SunIntensity == 0 {
		out.SunIntensity = def.SunIntensity
	} else {
		out.SunIntensity = clampVolFloat(c.SunIntensity, 0, 100.0, def.SunIntensity)
	}
	out.TemporalBlend = clampVolFloat(c.TemporalBlend, 0, 0.98, def.TemporalBlend)
	if c.ExtinctionScale == 0 {
		out.ExtinctionScale = def.ExtinctionScale
	} else {
		out.ExtinctionScale = clampVolFloat(c.ExtinctionScale, 0, 8.0, def.ExtinctionScale)
	}
	if c.GodRaysIntensity == 0 {
		out.GodRaysIntensity = def.GodRaysIntensity
	} else {
		out.GodRaysIntensity = clampVolFloat(c.GodRaysIntensity, 0, 8.0, def.GodRaysIntensity)
	}

	limit := len(c.Lights)
	if limit > MaxVolumetricLights {
		limit = MaxVolumetricLights
	}
	if limit > 0 {
		out.Lights = make([]VolumetricLight, 0, limit)
		for i := 0; i < limit; i++ {
			l := c.Lights[i]
			kind := VolumetricLightKind(strings.ToLower(strings.TrimSpace(string(l.Kind))))
			switch kind {
			case VolumetricLightPoint, VolumetricLightSpot, VolumetricLightDirectional:
			default:
				kind = VolumetricLightPoint
			}
			l.Kind = kind
			l.Position = [3]float64{
				clampVolFloat(l.Position[0], -1e6, 1e6, 0),
				clampVolFloat(l.Position[1], -1e6, 1e6, 0),
				clampVolFloat(l.Position[2], -1e6, 1e6, 0),
			}
			l.Direction = normalizeVolVec3(l.Direction, [3]float64{0, -1, 0})
			l.Color = clampVolColor(l.Color, [3]float64{1, 1, 1}, 100.0)
			l.Intensity = clampVolFloat(l.Intensity, 0, 1000.0, 1.0)
			if l.Range <= 0 {
				l.Range = 25.0
			} else {
				l.Range = clampVolFloat(l.Range, 0.1, 2000.0, 25.0)
			}
			if l.SpotAngle <= 0 {
				l.SpotAngle = math.Pi / 4.0
			} else {
				l.SpotAngle = clampVolFloat(l.SpotAngle, 0.05, math.Pi, math.Pi/4.0)
			}
			out.Lights = append(out.Lights, l)
		}
	}
	return out
}

// normalizeEnvironmentVolumetricFog lowers the fog of an environment whose
// normalized sky is sky. A fog without a sun direction of its own is lit from
// the sky's sun.
func normalizeEnvironmentVolumetricFog(v *VolumetricFogConfig, sky *Sky) *VolumetricFogConfig {
	if v == nil || !v.Enabled {
		return nil
	}
	lit := *v
	if lit.SunDirection == ([3]float64{}) && sky != nil {
		lit.SunDirection = [3]float64{sky.SunDirection.X, sky.SunDirection.Y, sky.SunDirection.Z}
	}
	norm := lit.Normalized()
	// The browser has the same default, and a DayCycle must be able to tell an
	// authored sun colour from none.
	if v.SunColor == ([3]float64{}) {
		norm.SunColor = [3]float64{}
	}
	return &norm
}

// Validate checks explicit VolumetricFogConfig bounds.
func (c VolumetricFogConfig) Validate() error {
	if c.GridWidth < 0 || c.GridHeight < 0 || c.GridDepth < 0 {
		return fmt.Errorf("scene: volumetric grid dimensions must be non-negative")
	}
	if c.Near < 0 || c.Far < 0 {
		return fmt.Errorf("scene: volumetric near/far planes must be non-negative")
	}
	if c.Near > 0 && c.Far > 0 && c.Far <= c.Near {
		return fmt.Errorf("scene: volumetric far (%v) must exceed near (%v)", c.Far, c.Near)
	}
	if math.IsNaN(c.Anisotropy) || math.IsInf(c.Anisotropy, 0) || c.Anisotropy < -0.99 || c.Anisotropy > 0.99 {
		return fmt.Errorf("scene: volumetric anisotropy %v out of [-0.99, 0.99]", c.Anisotropy)
	}
	if c.BaseDensity < 0 || math.IsNaN(c.BaseDensity) || math.IsInf(c.BaseDensity, 0) {
		return fmt.Errorf("scene: volumetric baseDensity %v must be finite and >= 0", c.BaseDensity)
	}
	if c.HeightFalloff < 0 || math.IsNaN(c.HeightFalloff) || math.IsInf(c.HeightFalloff, 0) {
		return fmt.Errorf("scene: volumetric heightFalloff %v must be finite and >= 0", c.HeightFalloff)
	}
	if c.TemporalBlend < 0 || c.TemporalBlend >= 1.0 || math.IsNaN(c.TemporalBlend) {
		return fmt.Errorf("scene: volumetric temporalBlend %v must be in [0, 1)", c.TemporalBlend)
	}
	return nil
}

// ComputeFroxelDepth returns the view-space distance at slice boundary sliceIndex in [0..numSlices].
// Exponential clustering allocates higher resolution near the camera.
func ComputeFroxelDepth(sliceIndex, numSlices int, near, far, distribution float64) float64 {
	if numSlices <= 0 {
		return near
	}
	if near <= 0 {
		near = 0.01
	}
	if far <= near {
		far = near + 1.0
	}
	if distribution <= 0 {
		distribution = 1.0
	}
	t := float64(sliceIndex) / float64(numSlices)
	if t <= 0 {
		return near
	}
	if t >= 1 {
		return far
	}
	curved := det.Pow(t, distribution)
	return float64(near * det.Pow(far/near, curved))
}

// ComputeFroxelSliceThickness returns the world/view-space Z thickness of froxel slice sliceIndex.
func ComputeFroxelSliceThickness(sliceIndex, numSlices int, near, far, distribution float64) float64 {
	z0 := ComputeFroxelDepth(sliceIndex, numSlices, near, far, distribution)
	z1 := ComputeFroxelDepth(sliceIndex+1, numSlices, near, far, distribution)
	if z1 < z0 {
		return 0
	}
	return z1 - z0
}

// ComputeHeightFogDensity evaluates physically based exponential height fog density at worldY.
func ComputeHeightFogDensity(worldY, baseDensity, heightFalloff, baseHeight float64) float64 {
	if baseDensity <= 0 || math.IsNaN(baseDensity) || math.IsInf(baseDensity, 0) {
		return 0
	}
	if heightFalloff <= 0 || math.IsNaN(heightFalloff) || math.IsInf(heightFalloff, 0) {
		return baseDensity
	}
	deltaH := worldY - baseHeight
	if deltaH <= 0 {
		return baseDensity
	}
	arg := -float64(heightFalloff * deltaH)
	if arg < -40.0 {
		return 0
	}
	return float64(baseDensity * det.Exp(arg))
}

// HenyeyGreensteinPhase evaluates the normalized Henyey-Greenstein scattering phase function
// for cosTheta = dot(viewDir, lightDir) and anisotropy g in (-1, 1).
func HenyeyGreensteinPhase(cosTheta, g float64) float64 {
	g = clampVolFloat(g, -0.98, 0.98, 0)
	cosTheta = clampVolFloat(cosTheta, -1.0, 1.0, 0)
	g2 := float64(g * g)
	twoG := float64(2.0 * g)
	denom := 1.0 + g2 - float64(twoG*cosTheta)
	if denom < 1e-6 {
		denom = 1e-6
	}
	fourPi := float64(4.0 * math.Pi)
	denomSqrt := float64(denom * math.Sqrt(denom))
	return (1.0 - g2) / float64(fourPi*denomSqrt)
}

// IntegrateFroxelColumn performs front-to-back Beer-Lambert volumetric slice integration.
// Returns accumulated in-scattered radiance RGB and remaining transmittance in [0, 1].
func IntegrateFroxelColumn(slices []VolumetricSliceSample) (accumLight [3]float64, transmittance float64) {
	transmittance = 1.0
	for _, s := range slices {
		sigma := s.Extinction
		if sigma < 0 {
			sigma = 0
		}
		dz := s.Thickness
		if dz < 0 {
			dz = 0
		}
		negTau := -float64(sigma * dz)
		sliceTrans := det.Exp(negTau)
		// Analytic constant-extinction slab integral: (1 - exp(-sigma*dz)) / sigma,
		// reducing smoothly to dz as sigma -> 0.
		var weight float64
		if sigma > 1e-5 {
			weight = (1.0 - sliceTrans) / sigma
		} else {
			halfSigma := float64(0.5 * sigma)
			weight = float64(dz * (1.0 - float64(halfSigma*dz)))
		}
		rScatter := float64(transmittance * s.InScatter[0])
		gScatter := float64(transmittance * s.InScatter[1])
		bScatter := float64(transmittance * s.InScatter[2])
		accumLight[0] += float64(rScatter * weight)
		accumLight[1] += float64(gScatter * weight)
		accumLight[2] += float64(bScatter * weight)
		transmittance = float64(transmittance * sliceTrans)
	}
	return accumLight, transmittance
}

// BuildVolumetricRenderGraph constructs a declarative RenderGraph for 3D froxel volumetrics.
func BuildVolumetricRenderGraph(cfg VolumetricFogConfig, viewportW, viewportH int) (RenderGraph, error) {
	if err := cfg.Validate(); err != nil {
		return RenderGraph{}, err
	}
	norm := cfg.Normalized()
	if viewportW < 1 {
		viewportW = 1
	}
	if viewportH < 1 {
		viewportH = 1
	}

	g := RenderGraph{
		Targets: []RenderTargetDesc{
			{
				Name:      "scene-color",
				Kind:      RenderTargetKindColor,
				Format:    RenderTargetFormatRGBA16Float,
				Dimension: RenderTargetDimension2D,
				Lifetime:  RenderTargetLifetimeExternal,
				Width:     viewportW,
				Height:    viewportH,
				Usage:     []RenderTargetUsage{RenderTargetUsageTextureBinding, RenderTargetUsageRenderAttachment},
			},
			{
				Name:      "scene-depth",
				Kind:      RenderTargetKindDepth,
				Format:    RenderTargetFormatDepth32Float,
				Dimension: RenderTargetDimension2D,
				Lifetime:  RenderTargetLifetimeExternal,
				Width:     viewportW,
				Height:    viewportH,
				Usage:     []RenderTargetUsage{RenderTargetUsageTextureBinding, RenderTargetUsageRenderAttachment},
			},
			{
				Name:               "froxel-raw",
				Kind:               RenderTargetKindVolume3D,
				Format:             RenderTargetFormatRGBA16Float,
				Dimension:          RenderTargetDimension3D,
				Lifetime:           RenderTargetLifetimeTransient,
				Width:              norm.GridWidth,
				Height:             norm.GridHeight,
				DepthOrArrayLayers: norm.GridDepth,
				Usage:              []RenderTargetUsage{RenderTargetUsageStorageBinding, RenderTargetUsageTextureBinding},
			},
			{
				Name:               "froxel-history",
				Kind:               RenderTargetKindVolume3D,
				Format:             RenderTargetFormatRGBA16Float,
				Dimension:          RenderTargetDimension3D,
				Lifetime:           RenderTargetLifetimePersistent,
				Width:              norm.GridWidth,
				Height:             norm.GridHeight,
				DepthOrArrayLayers: norm.GridDepth,
				Usage:              []RenderTargetUsage{RenderTargetUsageStorageBinding, RenderTargetUsageTextureBinding, RenderTargetUsageCopyDst},
			},
			{
				Name:               "froxel-accum",
				Kind:               RenderTargetKindVolume3D,
				Format:             RenderTargetFormatRGBA16Float,
				Dimension:          RenderTargetDimension3D,
				Lifetime:           RenderTargetLifetimeTransient,
				Width:              norm.GridWidth,
				Height:             norm.GridHeight,
				DepthOrArrayLayers: norm.GridDepth,
				Usage:              []RenderTargetUsage{RenderTargetUsageStorageBinding, RenderTargetUsageTextureBinding},
			},
			{
				Name:               "froxel-integrated",
				Kind:               RenderTargetKindVolume3D,
				Format:             RenderTargetFormatRGBA16Float,
				Dimension:          RenderTargetDimension3D,
				Lifetime:           RenderTargetLifetimeTransient,
				Width:              norm.GridWidth,
				Height:             norm.GridHeight,
				DepthOrArrayLayers: norm.GridDepth,
				Usage:              []RenderTargetUsage{RenderTargetUsageStorageBinding, RenderTargetUsageTextureBinding},
			},
			{
				Name:      "scene-lit",
				Kind:      RenderTargetKindColor,
				Format:    RenderTargetFormatRGBA16Float,
				Dimension: RenderTargetDimension2D,
				Lifetime:  RenderTargetLifetimeExternal,
				Width:     viewportW,
				Height:    viewportH,
				Usage:     []RenderTargetUsage{RenderTargetUsageRenderAttachment, RenderTargetUsageTextureBinding},
			},
		},
		Passes: []RenderPassNode{
			{
				Name:          "volumetrics-inject",
				Kind:          RenderPassKindCompute,
				WorkgroupSize: [3]int{4, 4, 4},
				Dispatch: [3]int{
					(norm.GridWidth + 3) / 4,
					(norm.GridHeight + 3) / 4,
					(norm.GridDepth + 3) / 4,
				},
				Edges: []ResourceEdge{
					{Target: "froxel-raw", Access: ResourceAccessWrite, Stage: "compute"},
				},
			},
			{
				Name:          "volumetrics-temporal",
				Kind:          RenderPassKindCompute,
				WorkgroupSize: [3]int{4, 4, 4},
				Dispatch: [3]int{
					(norm.GridWidth + 3) / 4,
					(norm.GridHeight + 3) / 4,
					(norm.GridDepth + 3) / 4,
				},
				Edges: []ResourceEdge{
					{Target: "froxel-raw", Access: ResourceAccessRead, Stage: "compute"},
					{Target: "froxel-history", Access: ResourceAccessReadWrite, Stage: "compute"},
					{Target: "froxel-accum", Access: ResourceAccessWrite, Stage: "compute"},
				},
			},
			{
				Name:          "volumetrics-raymarch",
				Kind:          RenderPassKindCompute,
				WorkgroupSize: [3]int{8, 8, 1},
				Dispatch: [3]int{
					(norm.GridWidth + 7) / 8,
					(norm.GridHeight + 7) / 8,
					1,
				},
				Edges: []ResourceEdge{
					{Target: "froxel-accum", Access: ResourceAccessRead, Stage: "compute"},
					{Target: "froxel-integrated", Access: ResourceAccessWrite, Stage: "compute"},
				},
			},
			{
				Name: "volumetrics-composite",
				Kind: RenderPassKindRender,
				Edges: []ResourceEdge{
					{Target: "scene-color", Access: ResourceAccessRead, Stage: "fragment"},
					{Target: "scene-depth", Access: ResourceAccessRead, Stage: "fragment"},
					{Target: "froxel-integrated", Access: ResourceAccessRead, Stage: "fragment"},
					{Target: "scene-lit", Access: ResourceAccessWrite, Stage: "color-attachment", LoadOp: "clear", StoreOp: "store"},
				},
			},
		},
		Outputs: []string{"scene-lit"},
	}
	return g, nil
}
