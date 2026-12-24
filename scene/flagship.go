package scene

import (
	"math"
	"slices"
	"strings"
)

// Scene is the chainable scene-authoring handle used by NewFlagshipShowroom.
// It aliases Builder so its Build and Props methods remain available.
type Scene = Builder

// FlagshipAgXLook selects a tuned AgX presentation grade for the showroom.
type FlagshipAgXLook string

const (
	FlagshipLookDefault FlagshipAgXLook = "default"
	FlagshipLookPunchy  FlagshipAgXLook = "punchy"
	FlagshipLookGolden  FlagshipAgXLook = "golden"
	FlagshipLookNoir    FlagshipAgXLook = "noir"
)

// FlagshipPipelineConfig describes the lighting, reflection, and post stack for
// the Wave 44 flagship showroom.
type FlagshipPipelineConfig struct {
	IBLPreset   string
	AgXLook     FlagshipAgXLook
	EDRHeadroom float64
	// GlareStrength is the lens glare of the optics pipeline, or the bloom
	// strength when EDRHeadroom 0 leaves optics off, 0..2 (default 0.16).
	GlareStrength float64
	// ChromaticGlare tints the lens glare with its source colour, 0..1
	// (default 0.015). It needs optics.
	ChromaticGlare float64
	// AnamorphicGlare stretches the lens glare sideways, from round (0) to four
	// times as wide as high (1); default 0.24. It needs optics.
	AnamorphicGlare        float64
	EnableVSM              bool
	EnableGTAO             bool
	EnableSSR              bool
	EnablePlanarMirror     bool
	EnableRadianceCascades bool
	EnableSelenaPost       bool
	EnableCyclorama        bool
	CycloramaColor         string
	Exposure               float64
}

// DefaultFlagshipPipelineConfig returns the calibrated neutral showroom setup.
func DefaultFlagshipPipelineConfig() FlagshipPipelineConfig {
	return FlagshipPipelineConfig{
		IBLPreset:              string(StageShowroom),
		AgXLook:                FlagshipLookDefault,
		EDRHeadroom:            1.5,
		GlareStrength:          0.16,
		ChromaticGlare:         0.015,
		AnamorphicGlare:        0.24,
		EnableVSM:              true,
		EnableGTAO:             true,
		EnableSSR:              true,
		EnablePlanarMirror:     true,
		EnableRadianceCascades: true,
		EnableSelenaPost:       true,
		EnableCyclorama:        true,
		CycloramaColor:         "#E6E4DF",
		Exposure:               1.02,
	}
}

// FlagshipOption customizes a FlagshipPipelineConfig.
type FlagshipOption func(*FlagshipPipelineConfig)

func WithFlagshipAgXLook(look FlagshipAgXLook) FlagshipOption {
	return func(config *FlagshipPipelineConfig) { config.AgXLook = look }
}

func WithFlagshipVSM(enabled bool) FlagshipOption {
	return func(config *FlagshipPipelineConfig) { config.EnableVSM = enabled }
}

func WithFlagshipPlanarMirror(enabled bool) FlagshipOption {
	return func(config *FlagshipPipelineConfig) { config.EnablePlanarMirror = enabled }
}

func WithFlagshipEDR(headroom float64) FlagshipOption {
	return func(config *FlagshipPipelineConfig) { config.EDRHeadroom = headroom }
}

func WithFlagshipIBLPreset(preset string) FlagshipOption {
	return func(config *FlagshipPipelineConfig) { config.IBLPreset = preset }
}

func WithFlagshipGlare(strength, chromatic, anamorphic float64) FlagshipOption {
	return func(config *FlagshipPipelineConfig) {
		config.GlareStrength = strength
		config.ChromaticGlare = chromatic
		config.AnamorphicGlare = anamorphic
	}
}

func WithFlagshipCyclorama(enabled bool, color ...string) FlagshipOption {
	return func(config *FlagshipPipelineConfig) {
		config.EnableCyclorama = enabled
		if len(color) != 0 {
			config.CycloramaColor = color[0]
		}
	}
}

func WithFlagshipRadianceCascades(enabled bool) FlagshipOption {
	return func(config *FlagshipPipelineConfig) { config.EnableRadianceCascades = enabled }
}

func WithFlagshipSelenaPost(enabled bool) FlagshipOption {
	return func(config *FlagshipPipelineConfig) { config.EnableSelenaPost = enabled }
}

// WithFlagshipPipeline installs the complete showroom stage and renderer opts.
// Options are applied in order; nil options are ignored.
func (b *Builder) WithFlagshipPipeline(opts ...FlagshipOption) *Builder {
	if b == nil {
		return nil
	}
	config := DefaultFlagshipPipelineConfig()
	for _, option := range opts {
		if option != nil {
			option(&config)
		}
	}
	config = normalizeFlagshipPipelineConfig(config)

	b.Stage(StageShowroom)
	props := &b.props
	props.Environment.LightModel = "physical"
	props.Environment.ToneMapping = "agx"
	props.Environment.Exposure = config.Exposure
	props.Environment.StudioIBL = &StudioIBLConfig{Enabled: true, Preset: config.IBLPreset}
	if config.EDRHeadroom > 0 {
		props.Environment.Optics = &OpticsConfig{Enabled: true, ToneMapping: OpticsAgX, EDRHeadroom: config.EDRHeadroom}
		if config.GlareStrength > 0 {
			props.Environment.Optics.Glare = true
			props.Environment.Optics.GlareStrength = config.GlareStrength
			props.Environment.Optics.ChromaticGlare = config.ChromaticGlare
			props.Environment.Optics.AnamorphicGlare = 1 + float64(3*config.AnamorphicGlare)
		}
		if props.WebGPUToneMapping == "" {
			props.WebGPUToneMapping = "extended"
		}
	} else {
		props.Environment.Optics = nil
	}
	if config.EnableVSM {
		props.Environment.VSM = &VSMConfig{Enabled: true, VirtualResolution: 8192, PageSize: 128, PhysicalPages: 512, StaticPageCache: true, ClipmapLevels: 4}
	} else {
		props.Environment.VSM = nil
	}
	if config.EnablePlanarMirror {
		props.Environment.PlanarReflector = &PlanarReflectorConfig{Enabled: true, MirrorNode: "__gosx_flagship_mirror_floor", BlurPasses: 2, Roughness: 0.08}
	} else {
		props.Environment.PlanarReflector = nil
	}
	if config.EnableRadianceCascades {
		props.Environment.RadianceCascades = &RadianceCascadesConfig{Enabled: true, CascadeCount: 6}
	} else {
		props.Environment.RadianceCascades = nil
	}
	if config.EnableSelenaPost {
		// The preset has its own bloom and colour grade, so its pass only adds a light vignette.
		props.Environment.SelenaPostChain = &SelenaPostChainConfig{Enabled: true, Passes: []SelenaPostPass{{Params: map[string]float64{
			"bloomStrength": 0, "chromaticAberration": 0, "vignetteStrength": 0.12, "grainStrength": 0,
		}}}}
	} else {
		props.Environment.SelenaPostChain = nil
	}

	// StageShowroom's area lights are the LTC rect and tube softboxes.
	props.Environment.AreaLights = studioSoftboxLights()
	effects := []PostEffect{
		GTAO{Radius: 4, Intensity: 0.52, Slices: 3, Steps: 6, IndirectStrength: 0.8},
		SSR{MaxDistance: 24, Thickness: 0.22, RoughnessLimit: 0.72, Intensity: 0.85, MaxSteps: 32, BinarySteps: 6, EdgeFade: 0.15},
		Bloom{Threshold: 1.1, Strength: float32(config.GlareStrength), Radius: 4},
		ContactShadows{Distance: 0.8, Thickness: 0.12, Intensity: 0.2},
	}
	if !config.EnableGTAO {
		effects = effects[1:]
	}
	if !config.EnableSSR {
		if config.EnableGTAO {
			effects = append(effects[:1], effects[2:]...)
		} else {
			effects = effects[1:]
		}
	}
	grade := ColorGrade{Exposure: 1, Contrast: 1, Saturation: 1}
	switch config.AgXLook {
	case FlagshipLookPunchy:
		grade.Contrast, grade.Saturation = 1.12, 1.12
	case FlagshipLookGolden:
		grade.Contrast, grade.Saturation = 1.04, 1.08
	case FlagshipLookNoir:
		grade.Contrast, grade.Saturation = 1.1, 0.28
	}
	// The lens glare replaces the bloom, so GlareStrength is not applied twice.
	if props.Environment.Optics != nil && props.Environment.Optics.Glare {
		effects = slices.DeleteFunc(effects, func(effect PostEffect) bool { _, bloom := effect.(Bloom); return bloom })
	}
	props.PostFX.Effects = append(effects, grade)

	if config.EnableCyclorama {
		ApplyStudioCyclorama(props, CycloramaOptions{
			Radius: 5.5, Height: 4, CurveSegments: 32,
			BackgroundColor: config.CycloramaColor, ShadowStrength: 0.28,
			FadeStart: 0.62, FadeEnd: 1, Roughness: 0.92,
		})
		props.Graph.Nodes = removeFlagshipStageGround(props.Graph.Nodes)
	} else {
		props.Graph.Nodes = removeFlagshipCyclorama(props.Graph.Nodes)
	}
	if config.EnablePlanarMirror {
		props.Graph.Nodes = removeFlagshipMirror(props.Graph.Nodes)
		props.Graph.Nodes = append(props.Graph.Nodes, Mesh{
			ID: "__gosx_flagship_mirror_floor", Geometry: PlaneGeometry{Width: 8, Height: 8},
			Material:      StandardMaterial{Color: "#AEB8C5", Roughness: 0.08, Metalness: 0.78, Clearcoat: 0.9, ClearcoatRoughness: 0.04},
			Position:      Vec3(0, 0.003, 0),
			ReceiveShadow: true, PlanarReflection: Bool(true),
		})
	} else {
		props.Graph.Nodes = removeFlagshipMirror(props.Graph.Nodes)
	}
	return b
}

// NewFlagshipShowroom builds a complete, renderable Wave 44 product showroom.
func NewFlagshipShowroom(opts ...FlagshipOption) *Scene {
	const radius = 0.46
	materials := []StandardMaterial{
		ChromeMaterial("#C7D0DC"),
		TitaniumMaterial(),
		CarPaintMaterial("#B5253C", "#FFD6C0"),
		IridescentMaterial("#E6C6F3", 460),
		CrystalMaterial("#DDF7FF"),
		PBRGlassMaterial("#B7E6FF"),
	}
	positions := [...]float64{-2.55, -1.53, -0.51, 0.51, 1.53, 2.55}
	builder := New().
		WithFlagshipPipeline(opts...).
		HeroShot(Vec3(0, 0.72, 0), 3.35).
		Background("#E6E4DF")
	for i, material := range materials {
		builder.Add(Mesh{
			ID:       []string{"hero-chrome", "hero-titanium", "hero-car-paint", "hero-pearl", "hero-crystal", "hero-glass"}[i],
			Geometry: SphereGeometry{Radius: radius, Segments: 32}, Material: material,
			Position: Vec3(positions[i], radius+0.015, 0), CastShadow: true, ReceiveShadow: true,
		})
	}
	return builder
}

func normalizeFlagshipPipelineConfig(config FlagshipPipelineConfig) FlagshipPipelineConfig {
	if strings.TrimSpace(config.IBLPreset) == "" {
		config.IBLPreset = string(StageShowroom)
	} else {
		config.IBLPreset = strings.TrimSpace(config.IBLPreset)
	}
	switch config.AgXLook {
	case FlagshipLookDefault, FlagshipLookPunchy, FlagshipLookGolden, FlagshipLookNoir:
	default:
		config.AgXLook = FlagshipLookDefault
	}
	config.EDRHeadroom = flagshipClamp(config.EDRHeadroom, 1.5, 0, 4)
	config.GlareStrength = flagshipClamp(config.GlareStrength, 0.16, 0, 2)
	config.ChromaticGlare = flagshipClamp(config.ChromaticGlare, 0.015, 0, 1)
	config.AnamorphicGlare = flagshipClamp(config.AnamorphicGlare, 0.24, 0, 1)
	config.Exposure = flagshipClamp(config.Exposure, 1.02, 0, 16)
	if strings.TrimSpace(config.CycloramaColor) == "" {
		config.CycloramaColor = "#E6E4DF"
	} else {
		config.CycloramaColor = strings.TrimSpace(config.CycloramaColor)
	}
	return config
}

func flagshipClamp(value, fallback, minimum, maximum float64) float64 {
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return fallback
	}
	if value < minimum {
		return minimum
	}
	if value > maximum {
		return maximum
	}
	return value
}

func removeFlagshipStageGround(nodes []Node) []Node {
	out := nodes[:0]
	for _, node := range nodes {
		if mesh, ok := node.(Mesh); ok && mesh.ID == "__gosx_stage_ground" {
			continue
		}
		out = append(out, node)
	}
	return out
}

func removeFlagshipCyclorama(nodes []Node) []Node {
	out := nodes[:0]
	for _, node := range nodes {
		if mesh, ok := node.(Mesh); ok && mesh.ID == cycloramaNodeID {
			continue
		}
		out = append(out, node)
	}
	return out
}

func removeFlagshipMirror(nodes []Node) []Node {
	out := nodes[:0]
	for _, node := range nodes {
		if mesh, ok := node.(Mesh); ok && mesh.ID == "__gosx_flagship_mirror_floor" {
			continue
		}
		out = append(out, node)
	}
	return out
}
