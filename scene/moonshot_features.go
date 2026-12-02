package scene

import (
	"bytes"
	"encoding/json"
	"strings"
)

// Canonical content-gated v0.70 Moonshot Scene3D feature keys.
// These keys map 1:1 to island.MoonshotChunkSpec entries and
// bootstrap-feature-scene3d-<key>.js lazy runtime chunks.
const (
	MoonshotFeatureVisBuffer        = "visbuffer"
	MoonshotFeatureVSM              = "vsm"
	MoonshotFeatureTAAU             = "taau"
	MoonshotFeatureHairSSS          = "hair-sss"
	MoonshotFeatureGPUBVH           = "gpu-bvh"
	MoonshotFeatureGI               = "gi"
	MoonshotFeaturePathTracer       = "pathtracer"
	MoonshotFeatureElioVFX          = "elio-vfx"
	MoonshotFeatureElioSynth        = "elio-synth"
	MoonshotFeatureWorldStream      = "world-stream"
	MoonshotFeaturePipelineIDBCache = "pipeline-idb-cache"
)

var moonshotFeatureOrder = [...]string{
	MoonshotFeatureVisBuffer,
	MoonshotFeatureVSM,
	MoonshotFeatureTAAU,
	MoonshotFeatureHairSSS,
	MoonshotFeatureGPUBVH,
	MoonshotFeatureGI,
	MoonshotFeaturePathTracer,
	MoonshotFeatureElioVFX,
	MoonshotFeatureElioSynth,
	MoonshotFeatureWorldStream,
	MoonshotFeaturePipelineIDBCache,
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
	Recipes      []any  `json:"recipes,omitempty"`
}

// IsEnabled reports whether c explicitly opts into Elio procedural synthesis.
func (c *ElioSynthConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// GPUBVHConfig opts a Scene3D into GPU-side LBVH acceleration structures.
type GPUBVHConfig struct {
	Enabled      bool `json:"enabled,omitempty"`
	MaxTriangles int  `json:"maxTriangles,omitempty"`
	RefitDynamic bool `json:"refitDynamic,omitempty"`
}

// IsEnabled reports whether c explicitly opts into GPU BVH acceleration.
func (c *GPUBVHConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// PipelineIDBCacheConfig opts a Scene3D into IndexedDB WGSL/pipeline warmup caching.
type PipelineIDBCacheConfig struct {
	Enabled    bool   `json:"enabled,omitempty"`
	DBName     string `json:"dbName,omitempty"`
	MaxEntries int    `json:"maxEntries,omitempty"`
}

// IsEnabled reports whether c explicitly opts into IndexedDB pipeline caching.
func (c *PipelineIDBCacheConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// AreaLightShape identifies the emitter geometry for an LTC area light.
type AreaLightShape string

const (
	AreaLightShapeRect AreaLightShape = "rect"
	AreaLightShapeDisk AreaLightShape = "disk"
	AreaLightShapeTube AreaLightShape = "tube"
)

// AreaLight describes a physically based LTC rect, disk, or tube area light.
type AreaLight struct {
	ID         string         `json:"id,omitempty"`
	Shape      AreaLightShape `json:"shape,omitempty"`
	Position   Vector3        `json:"position,omitzero"`
	Direction  Vector3        `json:"direction,omitzero"`
	Normal     Vector3        `json:"normal,omitzero"`
	Tangent    Vector3        `json:"tangent,omitzero"`
	Width      float64        `json:"width,omitempty"`
	Height     float64        `json:"height,omitempty"`
	Radius     float64        `json:"radius,omitempty"`
	Color      string         `json:"color,omitempty"`
	Intensity  float64        `json:"intensity,omitempty"`
	CastShadow bool           `json:"castShadow,omitempty"`
	TwoSided   bool           `json:"twoSided,omitempty"`
}

func normalizeAreaLights(lights []AreaLight) []AreaLight {
	if len(lights) == 0 {
		return nil
	}
	out := make([]AreaLight, len(lights))
	for i, l := range lights {
		l.ID = strings.TrimSpace(l.ID)
		l.Color = strings.TrimSpace(l.Color)
		shape := AreaLightShape(strings.ToLower(strings.TrimSpace(string(l.Shape))))
		switch shape {
		case AreaLightShapeRect, AreaLightShapeDisk, AreaLightShapeTube:
			l.Shape = shape
		case "":
			l.Shape = AreaLightShapeRect
		default:
			l.Shape = shape
		}
		out[i] = l
	}
	return out
}

// MoonshotFeatureFlags holds the content-gated opt-in state for each v0.70
// Moonshot Scene3D feature. All fields are false for standard simple scenes.
type MoonshotFeatureFlags struct {
	VisBuffer        bool `json:"visbuffer,omitempty"`
	VSM              bool `json:"vsm,omitempty"`
	TAAU             bool `json:"taau,omitempty"`
	HairSSS          bool `json:"hair-sss,omitempty"`
	GPUBVH           bool `json:"gpu-bvh,omitempty"`
	GI               bool `json:"gi,omitempty"`
	PathTracer       bool `json:"pathtracer,omitempty"`
	ElioVFX          bool `json:"elio-vfx,omitempty"`
	ElioSynth        bool `json:"elio-synth,omitempty"`
	WorldStream      bool `json:"world-stream,omitempty"`
	PipelineIDBCache bool `json:"pipeline-idb-cache,omitempty"`
}

// Any reports whether any Moonshot feature flag is enabled.
func (f MoonshotFeatureFlags) Any() bool {
	return f.VisBuffer ||
		f.VSM ||
		f.TAAU ||
		f.HairSSS ||
		f.GPUBVH ||
		f.GI ||
		f.PathTracer ||
		f.ElioVFX ||
		f.ElioSynth ||
		f.WorldStream ||
		f.PipelineIDBCache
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
	case MoonshotFeatureGPUBVH, "gpubvh":
		return f.GPUBVH
	case MoonshotFeatureGI:
		return f.GI
	case MoonshotFeaturePathTracer:
		return f.PathTracer
	case MoonshotFeatureElioVFX, "eliovfx":
		return f.ElioVFX
	case MoonshotFeatureElioSynth, "eliosynth":
		return f.ElioSynth
	case MoonshotFeatureWorldStream, "worldstream", "floatingorigin", "floating-origin":
		return f.WorldStream
	case MoonshotFeaturePipelineIDBCache, "pipelineidbcache":
		return f.PipelineIDBCache
	default:
		return false
	}
}

// Merge returns the logical OR of f and other.
func (f MoonshotFeatureFlags) Merge(other MoonshotFeatureFlags) MoonshotFeatureFlags {
	return MoonshotFeatureFlags{
		VisBuffer:        f.VisBuffer || other.VisBuffer,
		VSM:              f.VSM || other.VSM,
		TAAU:             f.TAAU || other.TAAU,
		HairSSS:          f.HairSSS || other.HairSSS,
		GPUBVH:           f.GPUBVH || other.GPUBVH,
		GI:               f.GI || other.GI,
		PathTracer:       f.PathTracer || other.PathTracer,
		ElioVFX:          f.ElioVFX || other.ElioVFX,
		ElioSynth:        f.ElioSynth || other.ElioSynth,
		WorldStream:      f.WorldStream || other.WorldStream,
		PipelineIDBCache: f.PipelineIDBCache || other.PipelineIDBCache,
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
		MoonshotFeatureVisBuffer:        f.VisBuffer,
		MoonshotFeatureVSM:              f.VSM,
		MoonshotFeatureTAAU:             f.TAAU,
		MoonshotFeatureHairSSS:          f.HairSSS,
		MoonshotFeatureGPUBVH:           f.GPUBVH,
		MoonshotFeatureGI:               f.GI,
		MoonshotFeaturePathTracer:       f.PathTracer,
		MoonshotFeatureElioVFX:          f.ElioVFX,
		MoonshotFeatureElioSynth:        f.ElioSynth,
		MoonshotFeatureWorldStream:      f.WorldStream,
		MoonshotFeaturePipelineIDBCache: f.PipelineIDBCache,
	}
}

// MoonshotFeatures bundles the resolved feature flags alongside the decoded
// opt-in configuration structs for a Scene3D payload.
type MoonshotFeatures struct {
	Flags            MoonshotFeatureFlags    `json:"flags,omitempty"`
	VisBuffer        *VisBufferConfig        `json:"visBuffer,omitempty"`
	VSM              *VSMConfig              `json:"vsm,omitempty"`
	TAAU             *TAAUConfig             `json:"taau,omitempty"`
	HairSSS          *HairSSSConfig          `json:"hairSSS,omitempty"`
	GPUBVH           *GPUBVHConfig           `json:"gpuBVH,omitempty"`
	GI               *GIConfig               `json:"gi,omitempty"`
	PathTracer       *PathTracerConfig       `json:"pathTracer,omitempty"`
	ElioVFX          *ElioVFXConfig          `json:"elioVFX,omitempty"`
	ElioSynth        *ElioSynthConfig        `json:"elioSynth,omitempty"`
	FloatingOrigin   *FloatingOriginConfig   `json:"floatingOrigin,omitempty"`
	WorldStream      *WorldStreamConfig      `json:"worldStream,omitempty"`
	PipelineIDBCache *PipelineIDBCacheConfig `json:"pipelineIDBCache,omitempty"`
	AreaLights       []AreaLight             `json:"areaLights,omitempty"`
}

// DetectMoonshotFeatures inspects a serialized Scene3D props payload (either
// flat props, IR-wrapped props.scene, or environment blocks) and returns the
// opt-in Moonshot feature flags. Standard simple scenes, /demos/water, empty
// payloads, and malformed JSON all return all-false flags.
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
	if root.Environment != nil {
		out = mergeMoonshotFeatures(out, parseMoonshotEnvelope(root.Environment))
	}
	if root.Scene != nil {
		out = mergeMoonshotFeatures(out, parseMoonshotEnvelope(root.Scene))
		if root.Scene.Environment != nil {
			out = mergeMoonshotFeatures(out, parseMoonshotEnvelope(root.Scene.Environment))
		}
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
	VisBuffer             json.RawMessage         `json:"visBuffer"`
	VSM                   json.RawMessage         `json:"vsm"`
	TAAU                  json.RawMessage         `json:"taau"`
	HairSSS               json.RawMessage         `json:"hairSSS"`
	HairSSSKebab          json.RawMessage         `json:"hair-sss"`
	GPUBVH                json.RawMessage         `json:"gpuBVH"`
	GPUBVHKebab           json.RawMessage         `json:"gpu-bvh"`
	GI                    json.RawMessage         `json:"gi"`
	PathTracer            json.RawMessage         `json:"pathTracer"`
	ElioVFX               json.RawMessage         `json:"elioVFX"`
	ElioVFXKebab          json.RawMessage         `json:"elio-vfx"`
	ElioSynth             json.RawMessage         `json:"elioSynth"`
	ElioSynthKebab        json.RawMessage         `json:"elio-synth"`
	FloatingOrigin        json.RawMessage         `json:"floatingOrigin"`
	FloatingOriginKebab   json.RawMessage         `json:"floating-origin"`
	WorldStream           json.RawMessage         `json:"worldStream"`
	WorldStreamKebab      json.RawMessage         `json:"world-stream"`
	PipelineIDBCache      json.RawMessage         `json:"pipelineIDBCache"`
	PipelineIDBCacheKebab json.RawMessage         `json:"pipeline-idb-cache"`
	AreaLights            []AreaLight             `json:"areaLights"`
	PostEffects           []rawMoonshotPostEffect `json:"postEffects"`
	PostFX                []rawMoonshotPostEffect `json:"postFX"`
	Materials             []rawMoonshotNode       `json:"materials"`
	Objects               []rawMoonshotNode       `json:"objects"`
	ComputeParticles      []rawMoonshotNode       `json:"computeParticles"`
	Environment           *rawMoonshotEnvelope    `json:"environment"`
	Scene                 *rawMoonshotEnvelope    `json:"scene"`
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
	if len(env.AreaLights) > 0 {
		out.AreaLights = normalizeAreaLights(env.AreaLights)
		out.Flags.HairSSS = true
	}

	if cfg, ok := decodeOptInConfigTwo[GPUBVHConfig](env.GPUBVH, env.GPUBVHKebab, func(c *GPUBVHConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.GPUBVH = cfg
		out.Flags.GPUBVH = true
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

	if cfg, ok := decodeOptInConfigTwo[FloatingOriginConfig](env.FloatingOrigin, env.FloatingOriginKebab, func(c *FloatingOriginConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.FloatingOrigin = cfg
		out.Flags.WorldStream = true
	}
	if cfg, ok := decodeOptInConfigTwo[WorldStreamConfig](env.WorldStream, env.WorldStreamKebab, func(c *WorldStreamConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.WorldStream = cfg
		out.Flags.WorldStream = true
	}
	if cfg, ok := decodeOptInConfigTwo[PipelineIDBCacheConfig](env.PipelineIDBCache, env.PipelineIDBCacheKebab, func(c *PipelineIDBCacheConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.PipelineIDBCache = cfg
		out.Flags.PipelineIDBCache = true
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
		Flags:            a.Flags.Merge(b.Flags),
		VisBuffer:        a.VisBuffer,
		VSM:              a.VSM,
		TAAU:             a.TAAU,
		HairSSS:          a.HairSSS,
		GPUBVH:           a.GPUBVH,
		GI:               a.GI,
		PathTracer:       a.PathTracer,
		ElioVFX:          a.ElioVFX,
		ElioSynth:        a.ElioSynth,
		FloatingOrigin:   a.FloatingOrigin,
		WorldStream:      a.WorldStream,
		PipelineIDBCache: a.PipelineIDBCache,
		AreaLights:       a.AreaLights,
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
	if out.GPUBVH == nil {
		out.GPUBVH = b.GPUBVH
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
	if out.FloatingOrigin == nil {
		out.FloatingOrigin = b.FloatingOrigin
	}
	if out.WorldStream == nil {
		out.WorldStream = b.WorldStream
	}
	if out.PipelineIDBCache == nil {
		out.PipelineIDBCache = b.PipelineIDBCache
	}
	if len(out.AreaLights) == 0 && len(b.AreaLights) > 0 {
		out.AreaLights = b.AreaLights
	}
	return out
}

func cloneEnabledConfig[T any](cfg *T, enabled func(*T) bool) *T {
	if cfg == nil || !enabled(cfg) {
		return nil
	}
	copyVal := *cfg
	return &copyVal
}

func normalizeFloatingOriginConfig(cfg *FloatingOriginConfig) *FloatingOriginConfig {
	if !cfg.IsEnabled() {
		return nil
	}
	norm := cfg.Normalized()
	return &norm
}

func normalizeWorldStreamConfig(cfg *WorldStreamConfig) *WorldStreamConfig {
	if !cfg.IsEnabled() {
		return nil
	}
	norm := cfg.Normalized()
	return &norm
}

func applyPropsMoonshotConfigs(dst *EnvironmentIR, p Props) {
	if dst == nil {
		return
	}
	if dst.VisBuffer == nil {
		dst.VisBuffer = cloneEnabledConfig(p.VisBuffer, (*VisBufferConfig).IsEnabled)
	}
	if dst.VSM == nil {
		dst.VSM = cloneEnabledConfig(p.VSM, (*VSMConfig).IsEnabled)
	}
	if dst.GI == nil {
		dst.GI = cloneEnabledConfig(p.GI, (*GIConfig).IsEnabled)
	}
	if dst.PathTracer == nil {
		dst.PathTracer = cloneEnabledConfig(p.PathTracer, (*PathTracerConfig).IsEnabled)
	}
	if dst.TAAU == nil {
		dst.TAAU = cloneEnabledConfig(p.TAAU, (*TAAUConfig).IsEnabled)
	}
	if dst.HairSSS == nil {
		dst.HairSSS = cloneEnabledConfig(p.HairSSS, (*HairSSSConfig).IsEnabled)
	}
	if dst.GPUBVH == nil {
		dst.GPUBVH = cloneEnabledConfig(p.GPUBVH, (*GPUBVHConfig).IsEnabled)
	}
	if dst.ElioVFX == nil {
		dst.ElioVFX = cloneEnabledConfig(p.ElioVFX, (*ElioVFXConfig).IsEnabled)
	}
	if dst.ElioSynth == nil {
		dst.ElioSynth = cloneEnabledConfig(p.ElioSynth, (*ElioSynthConfig).IsEnabled)
	}
	if dst.FloatingOrigin == nil {
		dst.FloatingOrigin = normalizeFloatingOriginConfig(p.FloatingOrigin)
	}
	if dst.WorldStream == nil {
		dst.WorldStream = normalizeWorldStreamConfig(p.WorldStream)
	}
	if dst.PipelineIDBCache == nil {
		dst.PipelineIDBCache = cloneEnabledConfig(p.PipelineIDBCache, (*PipelineIDBCacheConfig).IsEnabled)
	}
	if len(dst.AreaLights) == 0 && len(p.AreaLights) > 0 {
		dst.AreaLights = normalizeAreaLights(p.AreaLights)
	}
}
