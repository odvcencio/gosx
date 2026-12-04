// Ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Sources: assets/engine/gfx/renderer.js:282-601, passes/sun.js, passes/bloom.js.
// Changes: explicit Go options; optional effects retain defaults while disabled.

package lit2d

import "image"

// Env is scene lighting data. Start with DefaultEnv, then edit its values;
// the zero value is not a resolved environment. Colours are linear RGB.
// Enabled flags distinguish absent optional effects from valid zero settings.
// Pointer overrides distinguish inheritance from an explicitly authored zero.
type Env struct {
	Sky          SkyEnv
	Ambient      AmbientEnv
	Sun          SunEnv
	Fog          FogEnv
	Haze         HazeEnv
	GI           GIEnv
	Lights       LightsEnv
	Shafts       ShaftsEnv
	Bloom        BloomEnv
	Grade        GradeEnv
	AreaGlow     AreaGlowEnv
	Areas        []Area            // at most MaxAreas
	Casters      []image.Rectangle // at most MaxCasters, world pixels
	DOF          DOFEnv
	WarmCap      WarmCapEnv
	Rim          RimEnv
	Well         *Well
	Frame        *FrameEnv
	ActorLight   *[3]float64
	Toe          *[4]float64 // RGB lift and optional spread
	ToeAlbedo    *[3]float64 // strength, range, maximum depth
	PaletteB     *Palette
	PaletteMix   float64
	FGLight      float64
	EmissiveGain float64
	Dark         float64
	DarkGain     float64
	DarkFar      *float64 // nil follows Dark
	DarkFarGain  float64
	DarkFarRate  float64
	DarkAmbient  float64
	LitClamp     float64
	Occlusion    OcclusionEnv
	Loop         float64 // seconds; 0 disables loop snapping of motion periods
}

// SkyEnv describes the unlit backdrop and optional glow.
type SkyEnv struct {
	Top, Bottom [3]float64
	Gain        float64
	Glow        SkyGlow
}

// SkyGlow is disabled until Enabled is set. RadiusY 0 inherits Radius.
type SkyGlow struct {
	Enabled         bool
	X, Y, Radius    float64
	Color           [3]float64
	Levels          int32
	Dither, RadiusY float64
	Ramp            [][3]float64
}

// AmbientEnv holds the near/far fill and optional background-band overrides.
type AmbientEnv struct {
	Near, Far [3]float64
	BG        [3]*[3]float64
	Form      float64
}

// SunEnv describes travel direction and key light, depth shadows and cookies.
// DefaultEnv uses intensity 0.6 (absent source block); DefaultSun uses 1
// (an explicitly present source block). Direction is normalized by the runtime.
type SunEnv struct {
	Enabled                                      bool
	Dir                                          [2]float64
	Color                                        [3]float64
	Intensity, Wrap, Face                        float64
	ShadowLength, Softness, Bias, Slack, MaxDist float64
	CasterMin, CasterClamp, ShadowStrength       float64
	FarFade, FarWellRange                        [2]float64
	FarWell, FarShadow, FarShadowAir             float64
	FarShadowEnabled                             bool
	Cast                                         SunCast
	Cookie                                       SunCookie
}

// SunCast controls solid and form-caster shadows. ActorDist nil has no separate
// mover cap. TopDist defaults to Dist; reapply it when changing Dist if desired.
type SunCast struct {
	Enabled, Self                 bool
	Dist, Floor, FloorFar, Spread float64
	Near, Soak                    [2]float64
	TopDist, CasterDist           float64
	ActorDist                     *float64
}

// SunCookie is off when Contrast is 0. Cloud selects translating cloud masses;
// false selects dappled noise. Wind is normalized by the runtime.
type SunCookie struct {
	Cloud                                      bool
	Scale, Contrast, Speed, Coverage, Softness float64
	Wind                                       [2]float64
	FPS, Far, Aspect, FarAspect                float64
}

// FogEnv is disabled by default. BaseY nil uses the runtime's automatic base.
type FogEnv struct {
	Enabled                                    bool
	Near, Far                                  [3]float64
	Density, Start, HeightFalloff, Mist        float64
	BaseY                                      *float64
	HeightRange, MistScale, MistSpeed, MistFPS float64
	Form, Hue, KeepShade, EmissiveCut          float64
	Layers                                     [3]FogLayer
}

// FogLayer optionally replaces one background band's colour, density or amount.
// An explicit Amount takes priority over Density, as in pixelcore.
type FogLayer struct {
	Color           *[3]float64
	Density, Amount *float64
}

// HazeEnv is the composite's shaft depth mask (pixelcore's shafts.zNear,
// shafts.zFar and shafts.gain). Shafts.Enabled controls its contribution.
type HazeEnv struct{ ZNear, ZFar, Gain float64 }

// GIEnv controls emitted radiance and background skylight.
type GIEnv struct {
	Intensity, DepthFalloff, Normal, DirSign float64
	EmissiveGain, BGGain, LightGain, Far     float64
	Sky                                      [3]float64
}

// LightsEnv controls analytic point, spark, glow and plain-light pool terms.
// Budget 0 selects PointBudget. Color nil retains each light's colour.
type LightsEnv struct {
	Enabled                                                         bool
	K, Falloff, Cutoff, Penumbra                                    float64
	Budget, Levels                                                  int32
	Steps                                                           [3][2]float64 // threshold, value
	ShadowMin, Soak, Shadow, Free, Normal, Stride                   float64
	Tint, TintNear                                                  [3]float64
	Color                                                           *[3]float64
	Fade, Dither, Wobble, WobbleScale, Arrive, Breath, BreathPeriod float64
	Spark                                                           SparkEnv
	Pool                                                            PoolEnv
	Glow                                                            GlowEnv
}

// SparkEnv controls the quantized, moving light contribution.
type SparkEnv struct {
	Enabled             bool
	K, Reach, Lit, Self float64
	Levels              int32
	Dither, Wobble      float64
}

// PoolEnv controls the stationary contribution of plain lights in darkness.
type PoolEnv struct {
	Enabled, Own          bool
	K, Reach, Min, Normal float64
	Levels                int32
	Dither, Wobble        float64
}

// GlowEnv controls analytic glow lights.
type GlowEnv struct{ K, Reach float64 }

// ShaftsEnv holds the source parameters consumed by the composite. The shaft
// march and freeze controls will be added with that pass. Haze carries its
// depth interval. Enabled false corresponds to an absent source shafts block.
type ShaftsEnv struct {
	Enabled, OverlayFar bool
	Intensity           float64
	Color               [3]float64
	StreakContrast      float64
	Levels              int32
	LevelTop, Sky       float64
}

// BloomEnv holds bloom and landing defaults. Its pass performs clamping and
// quantization; these are authored values rather than GPU uniform encodings.
type BloomEnv struct {
	Enabled                                               bool
	Gain, Threshold, Knee, Intensity, Radius, Halo, Tight float64
	Emissive, Sky, Max, Quant, Hyst                       float64
	Half                                                  bool
	Dither, DitherFar, Land, LandGain, LandMax            float64
	Glow                                                  BloomGlow
}

// BloomGlow controls the wider halo around point emitters.
type BloomGlow struct {
	Points                                                  bool
	Gain, Radius, Window, Threshold, Knee, Step, StepDither float64
}

// GradeEnv controls colour grading and palette dither.
type GradeEnv struct {
	Exposure, Contrast, Saturation, Shoulder float64
	Tint                                     [3]float64
	Dither, DitherFar                        float64
	Bands                                    float64
}

// AreaGlowEnv supplies inherited defaults to background glow areas. BeamWidth
// and PoolWidth distinguish the two source shape defaults; Pool selects one.
type AreaGlowEnv struct {
	Enabled, Pool                                      bool
	Color                                              [3]float64
	Gain, Spread, Wobble, Height, BeamWidth, PoolWidth float64
	OnMaterial, Falloff                                float64
	Levels                                             [3]float64
}

// Area is an environment region. Nil option fields inherit AreaGlow defaults;
// nil Level and Gain mean 1. A pool's unspecified height follows its width.
type Area struct {
	X, Y                       float64
	Width, Height, Level, Gain *float64
	Color                      *[3]float64
	Pool                       *bool
	OnMaterial, Falloff        *float64
}

// DOFEnv is optional depth of field, with defaults derived from DefaultDepth.
type DOFEnv struct {
	Enabled                bool
	Focus, Range, Strength float64
}

// WarmCapEnv is an optional shoulder for warm colours.
type WarmCapEnv struct {
	Enabled     bool
	Clamp, Knee float64
	Ratio       [2]float64
}

// RimEnv is optional silhouette lighting. FG is 0 off, 1 foreground, 2 all;
// nil selects foreground for a plain rim and off for a lit plane.
// Plane selects a lit plane; Line selects the optional solid-colour line.
// PlaneWidth and PlaneSolid are the source's separate lit-plane defaults.
type RimEnv struct {
	Enabled, Plane, Line, Bloom                    bool
	Gain                                           float64
	Dir                                            *[2]float64 // nil inherits sun direction
	Color                                          *[3]float64 // nil inherits sun colour
	Width, PlaneWidth, MinThick, Solid, PlaneSolid float64
	FG                                             *uint8
	Emissive, Glow                                 float64
}

// Well anchors the sky glow to a far layer. Y nil preserves the sky glow's Y.
type Well struct {
	X        float64
	Y        *float64
	Parallax float64 // source default 0.25 when authored
}

// FrameEnv paints a near framing band a fixed colour. Z defaults to Depth.FrameZ
// when constructing a frame option; the option is absent from DefaultEnv.
type FrameEnv struct {
	Color [3]float64
	Z     float64
}

// OcclusionEnv scales baked occlusion on fill and key light.
type OcclusionEnv struct{ Fill, Key float64 }

// DefaultSun returns the defaults for an explicitly configured sun at the given
// resolution. Pixel-sized defaults scale by the shorter side / 360.
func DefaultSun(width, height int) SunEnv {
	k := float64(max(1, min(width, height))) / 360
	d := DefaultDepth()
	return SunEnv{
		Enabled: true, Dir: [2]float64{0.35, 0.94}, Color: [3]float64{1, 1, 1},
		Intensity: 1, Wrap: 0.6, Face: 1,
		ShadowLength: float64(90 * k), Softness: 0.5, Bias: 0.012, Slack: 0.75,
		MaxDist: float64(48 * k), CasterMin: 0.24, CasterClamp: d.Hero, ShadowStrength: 1,
		FarFade: [2]float64{d.Wall + 0.015, d.BGStart}, FarWellRange: [2]float64{0.05, 0.35},
		FarShadow: 0.15, FarShadowAir: 1,
		Cast: SunCast{Enabled: true, Self: true, Dist: float64(160 * k), Floor: 0.2,
			FloorFar: 0.55, Spread: 0.06, Near: [2]float64{float64(40 * k), float64(88 * k)},
			Soak: [2]float64{2.5, 6}, TopDist: float64(160 * k), CasterDist: float64(48 * k)},
		Cookie: SunCookie{Scale: float64(140 * k), Coverage: 0.55, Softness: 0.5,
			Wind: [2]float64{1, 0.25}, FPS: 12, Aspect: 1.5, FarAspect: 3},
	}
}

// DefaultEnv returns independent, neutral defaults for the supplied resolution.
// Fog, shafts, sky glow, DOF, warm cap and rim retain their enabled-option
// defaults but start disabled. The future runtime resolves enabled flags,
// inherited values, clamping and depth-dependent uniform transforms.
func DefaultEnv(width, height int) Env {
	k := float64(max(1, min(width, height))) / 360
	d := DefaultDepth()
	sun := DefaultSun(width, height)
	sun.Intensity = 0.6
	return Env{
		Sky: SkyEnv{Top: [3]float64{0.03, 0.03, 0.03}, Bottom: [3]float64{0.05, 0.05, 0.05}, Gain: 1,
			Glow: SkyGlow{X: 0.5, Y: 0.1, Radius: 0.6, Levels: 3, Dither: 0.2}},
		Ambient: AmbientEnv{Near: [3]float64{0.3, 0.3, 0.3}, Far: [3]float64{0.4, 0.4, 0.4}},
		Sun:     sun,
		Fog: FogEnv{Near: [3]float64{0.21, 0.21, 0.21}, Far: [3]float64{0.52, 0.52, 0.52},
			Density: 0.825, Start: 0.46, HeightRange: float64(max(1, height)),
			MistScale: float64(90 * k), MistSpeed: float64(6 * k), MistFPS: 10},
		Haze: HazeEnv{ZNear: 0.5, ZFar: 0.95, Gain: 1},
		GI: GIEnv{Intensity: 1, DepthFalloff: 2, Normal: 0.7, DirSign: 1,
			EmissiveGain: 1, BGGain: 0.3, LightGain: 0.35, Far: 0.55},
		Lights: LightsEnv{Enabled: true, K: 3, Falloff: 0.55, Cutoff: 2,
			Steps: [3][2]float64{{0.635, 1.1}, {0.32, 0.42}, {0.15, 0.15}},
			Soak:  float64(28 * k), Shadow: float64(6 * k), Free: float64(3 * k), Normal: 0.3, Stride: 2,
			Tint: [3]float64{1, 1, 1}, TintNear: [3]float64{1, 1, 1}, Fade: 0.4,
			Dither: 0.02, Wobble: 0.4, WobbleScale: float64(9 * k), Arrive: -1, Breath: 0.02, BreathPeriod: 4.2,
			Spark: SparkEnv{Enabled: true, K: 0.5, Reach: 1.5, Lit: 0.12, Self: 0.2, Levels: 3, Dither: 0.1, Wobble: 0.35},
			Pool:  PoolEnv{Enabled: true, Own: true, K: 2.2, Reach: 1.8, Min: 0.2, Normal: 0.55, Wobble: 0.4},
			Glow:  GlowEnv{K: 1, Reach: 0.6}},
		Shafts: ShaftsEnv{Intensity: 0.75, Color: [3]float64{1, 1, 1}, StreakContrast: 0.26, Levels: 3, LevelTop: 0.9, Sky: 1},
		Bloom: BloomEnv{Enabled: true, Gain: 1, Threshold: 0.95, Knee: 0.5, Intensity: 1.6,
			Radius: float64(10 * k), Halo: 0.1, Tight: 1.4, Emissive: 0.8, Sky: 0.1, Max: 6, Quant: 0.05, Hyst: 0.2,
			Land: 0.85, LandGain: 4, LandMax: 1.5,
			Glow: BloomGlow{Points: true, Gain: 1.8, Radius: float64(8 * k), Window: float64(10 * k), Threshold: 0.02, Knee: 0.04}},
		Grade: GradeEnv{Exposure: 1, Contrast: 1, Saturation: 1, Shoulder: 0.6, Tint: [3]float64{1, 1, 1}, Dither: 0.03},
		AreaGlow: AreaGlowEnv{Enabled: true, Color: [3]float64{0.2, 0.2, 0.2}, Gain: 1, Spread: 1,
			Wobble: 0.25, Height: float64(110 * k), BeamWidth: float64(40 * k), PoolWidth: float64(80 * k),
			Falloff: 1, Levels: [3]float64{1, 0.55, 0.25}},
		DOF:     DOFEnv{Focus: (d.PlayMin + d.PlayMax) / 2, Range: (d.PlayMax-d.PlayMin)*0.5 + 0.02, Strength: 0.6},
		WarmCap: WarmCapEnv{Clamp: 0.45, Knee: 0.6, Ratio: [2]float64{1.15, 1.6}},
		Rim:     RimEnv{Gain: 1, Width: 1, PlaneWidth: 2, MinThick: float64(10 * k), Solid: 0.5, PlaneSolid: 0.3},
		FGLight: 0.1, EmissiveGain: 0.5, DarkGain: 1, DarkFarGain: 1, DarkFarRate: 3.5,
		DarkAmbient: 0.6, LitClamp: 0.7, Occlusion: OcclusionEnv{Fill: 0.6, Key: 0.3},
	}
}
