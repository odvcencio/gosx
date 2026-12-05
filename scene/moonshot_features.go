package scene

import (
	"bytes"
	"encoding/json"
	"strings"
)

// Canonical content-gated v0.70 Moonshot Scene3D feature keys.
// These keys map 1:1 to island.MoonshotChunkSpec entries and
// bootstrap-feature-scene3d-<key>.js lazy runtime chunks.
//
// Experimental status note:
//   - VisBuffer, VSM, TAAU, and HairSSS compile standalone WebGPU controllers
//     (__gosx_scene3d_{visbuffer,vsm,taau,hair_sss}_wgpu_api) in lazy chunks,
//     but are NOT yet wired into the core WebGPU frame render/postFX loop.
//   - VolumetricFog (Environment.VolumetricFog) and ClusteredLighting
//     (Environment.ClusteredLighting) ARE wired end-to-end in WebGPU.
const (
	MoonshotFeatureVisBuffer  = "visbuffer"
	MoonshotFeatureVSM        = "vsm"
	MoonshotFeatureTAAU       = "taau"
	MoonshotFeatureHairSSS    = "hair-sss"
	MoonshotFeatureGI         = "gi"
	MoonshotFeaturePathTracer = "pathtracer"
	MoonshotFeatureElioVFX    = "elio-vfx"
	MoonshotFeatureElioSynth  = "elio-synth"
)

var moonshotFeatureOrder = [...]string{
	MoonshotFeatureVisBuffer,
	MoonshotFeatureVSM,
	MoonshotFeatureTAAU,
	MoonshotFeatureHairSSS,
	MoonshotFeatureGI,
	MoonshotFeaturePathTracer,
	MoonshotFeatureElioVFX,
	MoonshotFeatureElioSynth,
}

// AllMoonshotFeatureKeys returns the canonical ordered list of v0.70
// content-gated Scene3D feature keys.
func AllMoonshotFeatureKeys() []string {
	out := make([]string, len(moonshotFeatureOrder))
	copy(out, moonshotFeatureOrder[:])
	return out
}

// VisBufferConfig opts a Scene3D into GPU-driven meshlet visibility-buffer
// rendering with two-pass Hi-Z occlusion culling and deferred compute PBR.
type VisBufferConfig struct {
	Enabled             bool `json:"enabled,omitempty"`
	HiZOcclusion        bool `json:"hiZOcclusion,omitempty"`
	MeshletMaxVertices  int  `json:"meshletMaxVertices,omitempty"`
	MeshletMaxTriangles int  `json:"meshletMaxTriangles,omitempty"`
	ForwardFallback     bool `json:"forwardFallback,omitempty"`
}

// IsEnabled reports whether c explicitly opts into visibility-buffer rendering.
func (c *VisBufferConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// VSMConfig opts a Scene3D into Virtual Shadow Maps with physical page-table
// allocation, virtual address translation, and static-page cache invalidation.
type VSMConfig struct {
	Enabled           bool `json:"enabled,omitempty"`
	VirtualResolution int  `json:"virtualResolution,omitempty"`
	PageSize          int  `json:"pageSize,omitempty"`
	PhysicalPages     int  `json:"physicalPages,omitempty"`
	StaticPageCache   bool `json:"staticPageCache,omitempty"`
	ClipmapLevels     int  `json:"clipmapLevels,omitempty"`
}

// IsEnabled reports whether c explicitly opts into Virtual Shadow Maps.
func (c *VSMConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// TAAUConfig opts a Scene3D into compute FSR2-class Temporal Anti-Aliasing
// Upscaling with reactive masks.
type TAAUConfig struct {
	Enabled       bool    `json:"enabled,omitempty"`
	RenderScale   float64 `json:"renderScale,omitempty"`
	ReactiveMask  bool    `json:"reactiveMask,omitempty"`
	HistoryWeight float64 `json:"historyWeight,omitempty"`
	Sharpness     float64 `json:"sharpness,omitempty"`
}

// IsEnabled reports whether c explicitly opts into compute TAAU.
func (c *TAAUConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// HairSSSConfig opts a Scene3D into LTC area lights, Subsurface Scattering
// (SSS), and Marschner hair shading.
type HairSSSConfig struct {
	Enabled       bool    `json:"enabled,omitempty"`
	HairMarschner bool    `json:"hairMarschner,omitempty"`
	Subsurface    bool    `json:"subsurface,omitempty"`
	LTCAreaLights bool    `json:"ltcAreaLights,omitempty"`
	ScatterRadius float64 `json:"scatterRadius,omitempty"`
	SampleCount   int     `json:"sampleCount,omitempty"`
}

// IsEnabled reports whether c explicitly opts into Hair/SSS/LTC area shading.
func (c *HairSSSConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// GIConfig opts a Scene3D into Tier-1 real-time Global Illumination combining
// Radiance Cascades and DDGI irradiance probe volumes.
type GIConfig struct {
	Enabled          bool    `json:"enabled,omitempty"`
	Mode             string  `json:"mode,omitempty"`
	CascadeCount     int     `json:"cascadeCount,omitempty"`
	ProbeSpacing     float64 `json:"probeSpacing,omitempty"`
	RaysPerProbe     int     `json:"raysPerProbe,omitempty"`
	Hysteresis       float64 `json:"hysteresis,omitempty"`
	IndirectStrength float64 `json:"indirectStrength,omitempty"`
}

// IsEnabled reports whether c explicitly opts into real-time GI.
func (c *GIConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// PathTracerConfig opts a Scene3D into the desktop progressive wavefront
// compute Path Tracer with ReSTIR DI/GI resampling and SVGF denoising.
type PathTracerConfig struct {
	Enabled         bool `json:"enabled,omitempty"`
	MaxBounces      int  `json:"maxBounces,omitempty"`
	SamplesPerPixel int  `json:"samplesPerPixel,omitempty"`
	MaxFrames       int  `json:"maxFrames,omitempty"`
	ReSTIRDI        bool `json:"restirDI,omitempty"`
	ReSTIRGI        bool `json:"restirGI,omitempty"`
	SVGF            bool `json:"svgf,omitempty"`
}

// IsEnabled reports whether c explicitly opts into the progressive path tracer.
func (c *PathTracerConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// ElioVFXConfig opts a Scene3D into the Niagara-class WebGPU VFX runtime
// (alive/dead atomic compaction, indirect dispatch, depth/SDF collision,
// GPU ribbon trails, and XPBD cloth constraints).
type ElioVFXConfig struct {
	Enabled         bool `json:"enabled,omitempty"`
	MaxParticles    int  `json:"maxParticles,omitempty"`
	DepthCollision  bool `json:"depthCollision,omitempty"`
	SDFCollision    bool `json:"sdfCollision,omitempty"`
	RibbonTrails    bool `json:"ribbonTrails,omitempty"`
	XPBDCloth       bool `json:"xpbdCloth,omitempty"`
	IndirectCulling bool `json:"indirectCulling,omitempty"`
}

// IsEnabled reports whether c explicitly opts into Elio Niagara VFX.
func (c *ElioVFXConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// ElioSynthConfig opts a Scene3D into procedural .elio Substance-class
// GPU material and terrain texture synthesis.
type ElioSynthConfig struct {
	Enabled      bool   `json:"enabled,omitempty"`
	Resolution   int    `json:"resolution,omitempty"`
	Format       string `json:"format,omitempty"`
	GenerateMips bool   `json:"generateMips,omitempty"`
	NormalMap    bool   `json:"normalMap,omitempty"`
	ORMMap       bool   `json:"ormMap,omitempty"`
}

// IsEnabled reports whether c explicitly opts into Elio procedural synthesis.
func (c *ElioSynthConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// MoonshotFeatureFlags holds the content-gated opt-in state for each v0.70
// Moonshot Scene3D feature. All fields are false for standard simple scenes.
type MoonshotFeatureFlags struct {
	VisBuffer  bool `json:"visbuffer,omitempty"`
	VSM        bool `json:"vsm,omitempty"`
	TAAU       bool `json:"taau,omitempty"`
	HairSSS    bool `json:"hair-sss,omitempty"`
	GI         bool `json:"gi,omitempty"`
	PathTracer bool `json:"pathtracer,omitempty"`
	ElioVFX    bool `json:"elio-vfx,omitempty"`
	ElioSynth  bool `json:"elio-synth,omitempty"`
}

// Any reports whether any Moonshot feature flag is enabled.
func (f MoonshotFeatureFlags) Any() bool {
	return f.VisBuffer ||
		f.VSM ||
		f.TAAU ||
		f.HairSSS ||
		f.GI ||
		f.PathTracer ||
		f.ElioVFX ||
		f.ElioSynth
}

// Has reports whether the named Moonshot feature key is enabled.
func (f MoonshotFeatureFlags) Has(key string) bool {
	switch strings.TrimSpace(strings.ToLower(key)) {
	case MoonshotFeatureVisBuffer:
		return f.VisBuffer
	case MoonshotFeatureVSM:
		return f.VSM
	case MoonshotFeatureTAAU:
		return f.TAAU
	case MoonshotFeatureHairSSS, "hairsss":
		return f.HairSSS
	case MoonshotFeatureGI:
		return f.GI
	case MoonshotFeaturePathTracer:
		return f.PathTracer
	case MoonshotFeatureElioVFX, "eliovfx":
		return f.ElioVFX
	case MoonshotFeatureElioSynth, "eliosynth":
		return f.ElioSynth
	default:
		return false
	}
}

// Merge returns the logical OR of f and other.
func (f MoonshotFeatureFlags) Merge(other MoonshotFeatureFlags) MoonshotFeatureFlags {
	return MoonshotFeatureFlags{
		VisBuffer:  f.VisBuffer || other.VisBuffer,
		VSM:        f.VSM || other.VSM,
		TAAU:       f.TAAU || other.TAAU,
		HairSSS:    f.HairSSS || other.HairSSS,
		GI:         f.GI || other.GI,
		PathTracer: f.PathTracer || other.PathTracer,
		ElioVFX:    f.ElioVFX || other.ElioVFX,
		ElioSynth:  f.ElioSynth || other.ElioSynth,
	}
}

// EnabledKeys returns the enabled Moonshot feature keys in canonical order.
// It returns nil when no Moonshot features are enabled.
func (f MoonshotFeatureFlags) EnabledKeys() []string {
	if !f.Any() {
		return nil
	}
	var keys []string
	for _, key := range moonshotFeatureOrder {
		if f.Has(key) {
			keys = append(keys, key)
		}
	}
	return keys
}

// Map returns a map of all Moonshot feature keys to their boolean state.
func (f MoonshotFeatureFlags) Map() map[string]bool {
	return map[string]bool{
		MoonshotFeatureVisBuffer:  f.VisBuffer,
		MoonshotFeatureVSM:        f.VSM,
		MoonshotFeatureTAAU:       f.TAAU,
		MoonshotFeatureHairSSS:    f.HairSSS,
		MoonshotFeatureGI:         f.GI,
		MoonshotFeaturePathTracer: f.PathTracer,
		MoonshotFeatureElioVFX:    f.ElioVFX,
		MoonshotFeatureElioSynth:  f.ElioSynth,
	}
}

// MoonshotFeatures bundles the resolved feature flags alongside the decoded
// opt-in configuration structs for a Scene3D payload.
type MoonshotFeatures struct {
	Flags      MoonshotFeatureFlags `json:"flags,omitempty"`
	VisBuffer  *VisBufferConfig     `json:"visBuffer,omitempty"`
	VSM        *VSMConfig           `json:"vsm,omitempty"`
	TAAU       *TAAUConfig          `json:"taau,omitempty"`
	HairSSS    *HairSSSConfig       `json:"hairSSS,omitempty"`
	GI         *GIConfig            `json:"gi,omitempty"`
	PathTracer *PathTracerConfig    `json:"pathTracer,omitempty"`
	ElioVFX    *ElioVFXConfig       `json:"elioVFX,omitempty"`
	ElioSynth  *ElioSynthConfig     `json:"elioSynth,omitempty"`
}

// DetectMoonshotFeatures inspects a serialized Scene3D props payload (either
// flat props or IR-wrapped props.scene) and returns the opt-in Moonshot
// feature flags. Standard simple scenes, /demos/water, empty payloads, and
// malformed JSON all return all-false flags.
func DetectMoonshotFeatures(propsJSON []byte) MoonshotFeatureFlags {
	return ParseMoonshotFeatures(propsJSON).Flags
}

// ParseMoonshotFeatures decodes all opt-in Moonshot feature configurations and
// flags from a serialized Scene3D props payload.
func ParseMoonshotFeatures(propsJSON []byte) MoonshotFeatures {
	trimmed := bytes.TrimSpace(propsJSON)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return MoonshotFeatures{}
	}
	var root rawMoonshotEnvelope
	if json.Unmarshal(trimmed, &root) != nil {
		return MoonshotFeatures{}
	}
	out := parseMoonshotEnvelope(&root)
	if root.Scene != nil {
		nested := parseMoonshotEnvelope(root.Scene)
		out = mergeMoonshotFeatures(out, nested)
	}
	return out
}

type rawMoonshotPostEffect struct {
	Kind    string `json:"kind"`
	Enabled *bool  `json:"enabled"`
}

type rawMoonshotNode struct {
	HairSSS        json.RawMessage `json:"hairSSS"`
	HairSSSKebab   json.RawMessage `json:"hair-sss"`
	ElioVFX        json.RawMessage `json:"elioVFX"`
	ElioVFXKebab   json.RawMessage `json:"elio-vfx"`
	ElioSynth      json.RawMessage `json:"elioSynth"`
	ElioSynthKebab json.RawMessage `json:"elio-synth"`
}

type rawMoonshotEnvelope struct {
	VisBuffer        json.RawMessage         `json:"visBuffer"`
	VSM              json.RawMessage         `json:"vsm"`
	TAAU             json.RawMessage         `json:"taau"`
	HairSSS          json.RawMessage         `json:"hairSSS"`
	HairSSSKebab     json.RawMessage         `json:"hair-sss"`
	GI               json.RawMessage         `json:"gi"`
	PathTracer       json.RawMessage         `json:"pathTracer"`
	ElioVFX          json.RawMessage         `json:"elioVFX"`
	ElioVFXKebab     json.RawMessage         `json:"elio-vfx"`
	ElioSynth        json.RawMessage         `json:"elioSynth"`
	ElioSynthKebab   json.RawMessage         `json:"elio-synth"`
	PostEffects      []rawMoonshotPostEffect `json:"postEffects"`
	PostFX           []rawMoonshotPostEffect `json:"postFX"`
	Materials        []rawMoonshotNode       `json:"materials"`
	Objects          []rawMoonshotNode       `json:"objects"`
	ComputeParticles []rawMoonshotNode       `json:"computeParticles"`
	Scene            *rawMoonshotEnvelope    `json:"scene"`
}

func parseMoonshotEnvelope(env *rawMoonshotEnvelope) MoonshotFeatures {
	if env == nil {
		return MoonshotFeatures{}
	}
	var out MoonshotFeatures

	if cfg, ok := decodeOptInConfig[VisBufferConfig](env.VisBuffer, func(c *VisBufferConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.VisBuffer = cfg
		out.Flags.VisBuffer = true
	}
	if cfg, ok := decodeOptInConfig[VSMConfig](env.VSM, func(c *VSMConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.VSM = cfg
		out.Flags.VSM = true
	}
	if cfg, ok := decodeOptInConfig[TAAUConfig](env.TAAU, func(c *TAAUConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.TAAU = cfg
		out.Flags.TAAU = true
	} else if hasEnabledPostEffectKind(env.PostEffects, MoonshotFeatureTAAU) || hasEnabledPostEffectKind(env.PostFX, MoonshotFeatureTAAU) {
		out.TAAU = &TAAUConfig{Enabled: true}
		out.Flags.TAAU = true
	}

	if cfg, ok := decodeOptInConfigTwo[HairSSSConfig](env.HairSSS, env.HairSSSKebab, func(c *HairSSSConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.HairSSS = cfg
		out.Flags.HairSSS = true
	} else if cfg, ok := firstNodeHairSSS(env.Materials, env.Objects); ok {
		out.HairSSS = cfg
		out.Flags.HairSSS = true
	}

	if cfg, ok := decodeOptInConfig[GIConfig](env.GI, func(c *GIConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.GI = cfg
		out.Flags.GI = true
	}
	if cfg, ok := decodeOptInConfig[PathTracerConfig](env.PathTracer, func(c *PathTracerConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.PathTracer = cfg
		out.Flags.PathTracer = true
	}

	if cfg, ok := decodeOptInConfigTwo[ElioVFXConfig](env.ElioVFX, env.ElioVFXKebab, func(c *ElioVFXConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.ElioVFX = cfg
		out.Flags.ElioVFX = true
	} else if cfg, ok := firstNodeElioVFX(env.ComputeParticles); ok {
		out.ElioVFX = cfg
		out.Flags.ElioVFX = true
	}

	if cfg, ok := decodeOptInConfigTwo[ElioSynthConfig](env.ElioSynth, env.ElioSynthKebab, func(c *ElioSynthConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.ElioSynth = cfg
		out.Flags.ElioSynth = true
	} else if cfg, ok := firstNodeElioSynth(env.Materials, env.Objects); ok {
		out.ElioSynth = cfg
		out.Flags.ElioSynth = true
	}

	return out
}

func firstNodeHairSSS(groups ...[]rawMoonshotNode) (*HairSSSConfig, bool) {
	for _, group := range groups {
		for i := range group {
			if cfg, ok := decodeOptInConfigTwo[HairSSSConfig](group[i].HairSSS, group[i].HairSSSKebab, func(c *HairSSSConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
				return cfg, true
			}
		}
	}
	return nil, false
}

func firstNodeElioVFX(groups ...[]rawMoonshotNode) (*ElioVFXConfig, bool) {
	for _, group := range groups {
		for i := range group {
			if cfg, ok := decodeOptInConfigTwo[ElioVFXConfig](group[i].ElioVFX, group[i].ElioVFXKebab, func(c *ElioVFXConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
				return cfg, true
			}
		}
	}
	return nil, false
}

func firstNodeElioSynth(groups ...[]rawMoonshotNode) (*ElioSynthConfig, bool) {
	for _, group := range groups {
		for i := range group {
			if cfg, ok := decodeOptInConfigTwo[ElioSynthConfig](group[i].ElioSynth, group[i].ElioSynthKebab, func(c *ElioSynthConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
				return cfg, true
			}
		}
	}
	return nil, false
}

func hasEnabledPostEffectKind(effects []rawMoonshotPostEffect, kind string) bool {
	for _, fx := range effects {
		if strings.EqualFold(strings.TrimSpace(fx.Kind), kind) && (fx.Enabled == nil || *fx.Enabled) {
			return true
		}
	}
	return false
}

func decodeOptInConfigTwo[T any](primary, fallback json.RawMessage, enable func(*T)) (*T, bool) {
	if cfg, ok := decodeOptInConfig[T](primary, enable); ok {
		return cfg, true
	}
	return decodeOptInConfig[T](fallback, enable)
}

func decodeOptInConfig[T any](raw json.RawMessage, enable func(*T)) (*T, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("false")) {
		return nil, false
	}
	if bytes.Equal(trimmed, []byte("true")) {
		var cfg T
		enable(&cfg)
		return &cfg, true
	}
	if trimmed[0] != '{' {
		return nil, false
	}
	var cfg T
	if json.Unmarshal(trimmed, &cfg) != nil {
		return nil, false
	}
	return &cfg, true
}

func mergeMoonshotFeatures(a, b MoonshotFeatures) MoonshotFeatures {
	out := MoonshotFeatures{
		Flags:      a.Flags.Merge(b.Flags),
		VisBuffer:  a.VisBuffer,
		VSM:        a.VSM,
		TAAU:       a.TAAU,
		HairSSS:    a.HairSSS,
		GI:         a.GI,
		PathTracer: a.PathTracer,
		ElioVFX:    a.ElioVFX,
		ElioSynth:  a.ElioSynth,
	}
	if out.VisBuffer == nil {
		out.VisBuffer = b.VisBuffer
	}
	if out.VSM == nil {
		out.VSM = b.VSM
	}
	if out.TAAU == nil {
		out.TAAU = b.TAAU
	}
	if out.HairSSS == nil {
		out.HairSSS = b.HairSSS
	}
	if out.GI == nil {
		out.GI = b.GI
	}
	if out.PathTracer == nil {
		out.PathTracer = b.PathTracer
	}
	if out.ElioVFX == nil {
		out.ElioVFX = b.ElioVFX
	}
	if out.ElioSynth == nil {
		out.ElioSynth = b.ElioSynth
	}
	return out
}
