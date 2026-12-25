package scene

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"

	"m31labs.dev/gosx/internal/scenechunks"
)

// Content-gated Scene3D feature keys from the shared registry.
const (
	LazyFeatureVisBuffer        = scenechunks.VisBuffer
	LazyFeatureVSM              = scenechunks.VSM
	LazyFeatureTAAU             = scenechunks.TAAU
	LazyFeatureHairSSS          = scenechunks.HairSSS
	LazyFeatureGPUBVH           = scenechunks.GPUBVH
	LazyFeatureGI               = scenechunks.GI
	LazyFeaturePathTracer       = scenechunks.PathTracer
	LazyFeatureNeuralML         = scenechunks.NeuralML
	LazyFeatureElioVFX          = scenechunks.ElioVFX
	LazyFeatureElioSynth        = scenechunks.ElioSynth
	LazyFeatureWorldStream      = scenechunks.WorldStream
	LazyFeaturePipelineIDBCache = scenechunks.PipelineIDBCache
	LazyFeatureSWRaster         = scenechunks.SWRaster
	LazyFeatureVisBufferTile    = scenechunks.VisBufferTile
	LazyFeatureRadianceCascades = scenechunks.RadianceCascades
	LazyFeatureOptics           = scenechunks.Optics
	LazyFeatureStudioIBL        = scenechunks.StudioIBL
	LazyFeaturePlanarReflector  = scenechunks.PlanarReflector
	LazyFeatureSelenaEffect     = scenechunks.SelenaEffect
	LazyFeatureGPUDriven        = scenechunks.GPUDriven
	LazyFeatureFoliage          = scenechunks.Foliage
	LazyFeatureWaterWakes       = scenechunks.WaterWakes
)

// GPUDrivenConfig opts a Scene3D into the optional GPU-driven subgroup path.
type GPUDrivenConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// Batches configures level of detail and depth order; see GPUDriven.Batches.
	Batches []GPUDrivenBatch `json:"batches,omitempty"`
}

func (c *GPUDrivenConfig) IsEnabled() bool { return c != nil && c.Enabled }

// FoliageConfig opts a Scene3D into procedural WebGPU foliage.
type FoliageConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// Field describes the grass field. Nil uses DefaultFoliageField. Start from
	// NewFoliageField so every value is set.
	Field *FoliageField `json:"-"`
}

func (c *FoliageConfig) IsEnabled() bool { return c != nil && c.Enabled }

// WaterWakesConfig opts a Scene3D into WebGPU water wake simulation. Enabled
// alone uses DefaultWaterWakeConfig and has no emitters.
type WaterWakesConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	WaterWakeConfig
	Emitters []WaterWakeEmitter `json:"emitters,omitempty"`
}

func (c *WaterWakesConfig) IsEnabled() bool { return c != nil && c.Enabled }

// AllLazyFeatureKeys returns the canonical ordered content-gated feature keys.
func AllLazyFeatureKeys() []string {
	var out []string
	for _, spec := range scenechunks.Legacy() {
		out = append(out, spec.Key)
	}
	return out
}

// VisBufferConfig opts a Scene3D into GPU-driven meshlet visibility-buffer
// rendering with two-pass Hi-Z occlusion culling and deferred compute PBR.
// Meshes and materials it cannot draw, and devices that lack what it needs, use
// the forward renderer.
type VisBufferConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// MeshletMaxVertices and MeshletMaxTriangles limit the size of the meshlets
	// built in the browser. Zero means no vertex limit and 64 triangles; a
	// meshlet never holds more than 64.
	MeshletMaxVertices  int `json:"meshletMaxVertices,omitempty"`
	MeshletMaxTriangles int `json:"meshletMaxTriangles,omitempty"`
	// DAGURL loads a same-origin meshlet.WriteHierarchy or meshlet.WriteDAG
	// asset. Its material IDs index Materials. A WriteHierarchy asset with UVs
	// also shows their texture maps. Regular draws remain available while loading
	// and on devices that use the forward fallback.
	DAGURL string `json:"dagURL,omitempty"`
	// Materials are the materials of the DAGURL asset. Without them, its material
	// IDs index the materials that the scene's objects use, in the order in which
	// the browser finds them. It is a pointer because configs can be compared
	// with ==.
	Materials *VisBufferMaterials `json:"materials,omitempty"`
	// Placements draws a copy of the DAGURL asset for each entry, so an empty
	// list draws nothing. When it is not set, the asset is drawn once, in world
	// space. It is a pointer because configs can be compared with ==.
	Placements *VisBufferPlacements `json:"placements,omitempty"`
	// CastShadow draws a WriteHierarchy asset, with all its copies, into the
	// shadow maps of directional and spot lights, with half the detail that each
	// map can hold. Environment.VSM holds them too, but not the shadow atlas.
	CastShadow bool `json:"castShadow,omitempty"`
	// ReceiveShadow lets shadows fall on the DAGURL asset and its copies.
	ReceiveShadow bool `json:"receiveShadow,omitempty"`
	// LODErrorPixels is how many pixels a simplified surface may be away from
	// the original. Zero means 1 for a WriteHierarchy asset, whose detail varies
	// within each copy. For a WriteDAG asset, which has one level at a time, zero
	// draws the finest.
	LODErrorPixels float64 `json:"lodErrorPixels,omitempty"`
	// CacheBytes is the most graphics memory for the geometry of a
	// WriteHierarchy asset. An asset that needs more is drawn with the parts that
	// the picture needs most. Zero means 256 MB.
	CacheBytes int  `json:"cacheBytes,omitempty"`
	HybridSW   bool `json:"hybridSW,omitempty"`
	// TileClassify shades in screen tiles sorted by material, which skips the
	// background. It applies to scenes with at most eight materials.
	TileClassify bool `json:"tileClassify,omitempty"`

	// HiZOcclusion has no effect: occlusion culling always runs.
	//
	// Deprecated: leave it unset.
	HiZOcclusion bool `json:"-"`
	// ForwardFallback has no effect: the forward renderer always draws what the
	// visibility buffer cannot.
	//
	// Deprecated: leave it unset.
	ForwardFallback bool `json:"-"`
}

// IsEnabled reports whether c explicitly opts into visibility-buffer rendering.
func (c *VisBufferConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// SWRasterConfig opts a Scene3D into the software raster fallback on WebGPU.
type SWRasterConfig struct {
	Enabled bool `json:"enabled,omitempty"`
}

// IsEnabled reports whether c explicitly opts into software rasterization.
func (c *SWRasterConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// RadianceCascadesConfig opts a Scene3D into radiance-cascades global illumination.
type RadianceCascadesConfig struct {
	Enabled      bool `json:"enabled,omitempty"`
	CascadeCount int  `json:"cascadeCount,omitempty"`
}

// IsEnabled reports whether c explicitly opts into radiance-cascades GI.
func (c *RadianceCascadesConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// OpticsConfig opts a Scene3D into the WebGPU optics and tonemapping pipeline.
type OpticsConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// ToneMapping is OpticsAgX (the default) or OpticsPBRNeutral. The browser
	// reports an unknown name once in the console and draws AgX.
	ToneMapping string `json:"toneMapping,omitempty"`
	// Glare spreads the light of surfaces brighter than paper white, on WebGPU
	// and WebGL2. It is off by default. The native Go renderer draws a bloom of
	// the same strength in its place, without tint or stretch.
	Glare bool `json:"glare,omitempty"`
	// GlareStrength scales the glare (default 0.16; scene.Zero adds none).
	GlareStrength float64 `json:"glareStrength,omitempty"`
	// ChromaticGlare blends the glare from grey (0, the default) to the colour
	// of its source (1).
	ChromaticGlare float64 `json:"chromaticGlare,omitempty"`
	// AnamorphicGlare is the width of the glare as a multiple of its height
	// (default 1, round); larger values give horizontal streaks. Values above 16
	// draw as 16.
	AnamorphicGlare float64 `json:"anamorphicGlare,omitempty"`
	// EDRHeadroom is how far above standard white highlights may reach on a
	// high-dynamic-range screen, when WebGPUToneMapping is "extended". Values
	// run from above 1 to 16; 1 or less keeps standard range, and zero means
	// the default of 4.
	EDRHeadroom float64 `json:"edrHeadroom,omitempty"`
}

// The curves OpticsConfig.ToneMapping accepts.
const (
	OpticsAgX        = "agx"
	OpticsPBRNeutral = "pbr-neutral"
)

// IsEnabled reports whether c explicitly opts into the optics pipeline.
func (c *OpticsConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// StudioIBLConfig opts into generated studio image-based lighting.
type StudioIBLConfig struct {
	Enabled bool   `json:"enabled,omitempty"`
	Preset  string `json:"preset,omitempty"`
}

func (c *StudioIBLConfig) IsEnabled() bool { return c != nil && c.Enabled }

// PlanarReflectorConfig opts into planar reflection rendering.
type PlanarReflectorConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// BlurPasses is how often a rough reflection is blurred, 1 to 4.
	BlurPasses int `json:"blurPasses,omitempty"`
	// Roughness from 0 (sharp mirror) to 1 widens the blur.
	Roughness float64 `json:"roughness,omitempty"`
	// MirrorNode is the ID of the flat mesh that reflects. Empty selects the
	// first plane mesh in the scene.
	MirrorNode string `json:"mirrorNode,omitempty"`
	// Reflectivity from 0 to 1 is the share of the reflection in the surface
	// colour. Zero selects 0.8.
	Reflectivity float64 `json:"reflectivity,omitempty"`
}

func (c *PlanarReflectorConfig) IsEnabled() bool { return c != nil && c.Enabled }

// SelenaEffectConfig opts into Selena curl-particle effects (WebGPU only).
// Particles start inside a sphere, follow a curl-noise flow around its centre,
// and are hidden by opaque objects in front of them.
type SelenaEffectConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// ParticleCount defaults to 1024 and is limited to 262144.
	ParticleCount int `json:"particleCount,omitempty"`
	// Center of the sphere in world units. Nil means the origin.
	Center *Vector3 `json:"center,omitempty"`
	// Radius of the sphere in world units. Zero means 1.5.
	Radius float64 `json:"radius,omitempty"`
	// ParticleSize is the half width of one particle. Zero means 0.035.
	ParticleSize float64 `json:"particleSize,omitempty"`
	// Color is "#rrggbb" or "#rgb". Empty means a light blue.
	Color string `json:"color,omitempty"`
	// Speed scales the flow, up to 20. Nil means 1; 0 holds the particles still.
	Speed *float64 `json:"speed,omitempty"`
}

func (c *SelenaEffectConfig) IsEnabled() bool { return c != nil && c.Enabled }

// SelenaPostChainConfig opts into the Selena post-processing chain (WebGPU
// only). Every pass is the built-in cinematic pass: bloom, colour fringe,
// vignette and grain on the linear HDR image, before tone mapping. To run a
// Selena shader of your own, use a CustomPost post effect instead.
type SelenaPostChainConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// PassCount runs that many passes with default settings, at most 8. Zero
	// means 1. It is ignored when Passes is set. These passes share the default
	// bloomStrength, so that more of them do not mean more glow.
	PassCount int `json:"passCount,omitempty"`
	// Passes gives each pass its own settings, at most 8.
	Passes []SelenaPostPass `json:"passes,omitempty"`
}

// SelenaPostPass is one pass of the Selena post chain.
type SelenaPostPass struct {
	Label string `json:"label,omitempty"`
	// Params sets bloomStrength (glow and horizontal streak, default 0.55; 0 is
	// none), chromaticAberration (the colour fringe's shift in pixels at the
	// left and right edges of the picture, or the top and bottom of a tall one;
	// nothing at the centre; default 0.8), vignetteStrength (0.32), grainStrength (0.01), exposure (1) or
	// depthFade (0). Other names are ignored.
	Params map[string]float64 `json:"params,omitempty"`
}

func (c *SelenaPostChainConfig) IsEnabled() bool { return c != nil && c.Enabled }

// FrameGraphConfig opts into an explicit frame graph built from Selena passes.
// It places the SelenaPostChain targets so that the scene image is reused as one
// of them: a chain of two or more passes then holds one extra texture, not two.
// The picture does not change. Without a post chain it has nothing to place.
type FrameGraphConfig struct {
	Enabled bool `json:"enabled,omitempty"`
}

func (c *FrameGraphConfig) IsEnabled() bool { return c != nil && c.Enabled }

// VSMConfig opts a Scene3D into Virtual Shadow Maps with physical page-table
// allocation, virtual address translation, and static-page cache invalidation.
// Virtual shadow maps cover the casting directional and spot lights (at most
// four) on WebGPU. WebGL2 and point lights keep their ordinary shadow maps.
type VSMConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// VirtualResolution is the side of each light's virtual map in texels. Zero
	// sizes it to the pages in the pool. A device that cannot hold it gets a
	// smaller one, and the browser console says so.
	VirtualResolution int `json:"virtualResolution,omitempty"`
	// PageSize is the side of a page in texels: a power of two from 32 to 1024,
	// other values round down. Zero means 128.
	PageSize int `json:"pageSize,omitempty"`
	// PhysicalPages is how many pages the pool holds, rounded up to a square.
	// Zero means a 4096 by 4096 pool.
	PhysicalPages int `json:"physicalPages,omitempty"`
	// StaticPageCache keeps drawn pages between frames. A frame then draws only
	// the pages that come into view and those with a caster that moves. False
	// (default) draws the visible pages again every frame.
	StaticPageCache bool `json:"staticPageCache,omitempty"`
	// ClipmapLevels gives a directional light this many maps of growing size
	// around the camera, so near shadows are finer. Each level takes the area
	// of two by two of the next finer one. Zero or one means one map over the
	// whole scene. At most 8.
	ClipmapLevels int `json:"clipmapLevels,omitempty"`
}

// IsEnabled reports whether c explicitly opts into Virtual Shadow Maps.
func (c *VSMConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// TAAUConfig opts a Scene3D into compute FSR2-class Temporal Anti-Aliasing
// Upscaling with reactive masks. It needs compute shaders, so only the WebGPU
// renderer runs it; the scene reports temporal-upscale as degraded on WebGL2.
type TAAUConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// RenderScale is the size the scene is drawn at, as a fraction of the
	// output, from 0.5 to 1. Zero means 1: temporal anti-aliasing without
	// upscaling. TAAU needs a perspective camera; a scene with an orthographic
	// camera draws at full size without it.
	RenderScale float64 `json:"renderScale,omitempty"`
	// ReactiveMask also keeps less history where alpha-blended and additive
	// meshes are drawn, so moving glass and glows do not smear. Particles and
	// fast brightness changes are handled with or without it.
	ReactiveMask bool `json:"reactiveMask,omitempty"`
	// HistoryWeight is how much of the previous frame a pixel keeps. Zero
	// means the default of 0.92; scene.Zero keeps none.
	HistoryWeight float64 `json:"historyWeight,omitempty"`
	// Sharpness is the strength of the sharpening after upscaling, 0 to 1. Zero
	// means the default of 0.6; scene.Zero turns sharpening off.
	Sharpness float64 `json:"sharpness,omitempty"`
}

// IsEnabled reports whether c explicitly opts into compute TAAU.
func (c *TAAUConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// HairSSSConfig opts a Scene3D into area lights, subsurface scattering (SSS)
// and Marschner hair shading.
//
// HairMarschner, Subsurface and LTCAreaLights choose the effects. With none of
// them set, Enabled turns all three on. With any of them set, only the set ones
// run.
type HairSSSConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// HairMarschner draws Strands with Marschner hair shading.
	HairMarschner bool `json:"hairMarschner,omitempty"`
	// Subsurface scatters light under materials whose Subsurface weight is
	// above 0.
	// It needs WebGPU: WebGL2 does not scatter.
	Subsurface bool `json:"subsurface,omitempty"`
	// LTCAreaLights draws Environment.AreaLights. Without a HairSSSConfig the
	// area lights are always drawn.
	LTCAreaLights bool `json:"ltcAreaLights,omitempty"`
	// ScatterRadius is the width of the scattering; 0 means 1.5.
	ScatterRadius float64 `json:"scatterRadius,omitempty"`
	// SampleCount is the number of scattering taps, 3 to 15, made odd; 0 means 11.
	SampleCount int `json:"sampleCount,omitempty"`
	// Strands are the hair fibres that HairMarschner draws, lit by the first
	// directional light.
	Strands []HairStrand `json:"strands,omitempty"`
	// HairMaterial colours the strands; nil means the defaults.
	HairMaterial *HairMaterial `json:"hairMaterial,omitempty"`
}

// MarshalJSON writes the three effect switches together once any is set, so that
// false reaches the browser, which treats a missing switch as on.
func (c HairSSSConfig) MarshalJSON() ([]byte, error) {
	type config HairSSSConfig
	if !c.HairMarschner && !c.Subsurface && !c.LTCAreaLights {
		return json.Marshal(config(c))
	}
	return json.Marshal(struct {
		Enabled       bool `json:"enabled,omitempty"`
		HairMarschner bool `json:"hairMarschner"`
		Subsurface    bool `json:"subsurface"`
		LTCAreaLights bool `json:"ltcAreaLights"`
		config
	}{c.Enabled, c.HairMarschner, c.Subsurface, c.LTCAreaLights, config(c)})
}

// HairStrand is one hair fibre from root to tip, drawn as a ribbon that faces
// the camera.
type HairStrand struct {
	// Points run from root to tip in world space. A strand needs two or more.
	Points []Vector3 `json:"points"`
	// Widths is the ribbon width at each point in world units. A point without
	// one gets 0.008 at the root, thinning to 0.0032 at the tip.
	Widths []float64 `json:"widths,omitempty"`
}

// HairMaterial colours and shines the hair strands. A field left at 0 takes its
// default; Zero asks for 0.
type HairMaterial struct {
	// Melanin darkens the hair, 0 (white) to 1 (black); 0 means 0.5.
	Melanin float64 `json:"melanin,omitempty"`
	// MelaninRedness is the red share of the melanin, 0 to 1; 0 means 0.25.
	MelaninRedness float64 `json:"melaninRedness,omitempty"`
	// LongitudinalRoughness spreads highlights along the fibre; 0 means 0.25,
	// at least 0.05.
	LongitudinalRoughness float64 `json:"longitudinalRoughness,omitempty"`
	// AzimuthalRoughness spreads highlights around the fibre; 0 means 0.3, at
	// least 0.05.
	AzimuthalRoughness float64 `json:"azimuthalRoughness,omitempty"`
	// CuticleShiftDeg tilts the cuticle scales, in degrees; 0 means -2.5.
	CuticleShiftDeg float64 `json:"cuticleShiftDeg,omitempty"`
	// OpticalDensity is how strongly hair shades itself; 0 means 0.8.
	OpticalDensity float64 `json:"opticalDensity,omitempty"`
	// SpecularScale scales the lit colour; 0 means 1.
	SpecularScale float64 `json:"specularScale,omitempty"`
}

// IsEnabled reports whether c explicitly opts into Hair/SSS/LTC area shading.
func (c *HairSSSConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// The values of GIConfig.Mode. The browser warns about any other name and uses
// GIModeHybrid.
const (
	GIModeHybrid           = "hybrid" // screen-space cascades and probes; the default
	GIModeDDGI             = "ddgi"   // probe volume only
	GIModeRadianceCascades = "radiance-cascades"
)

// GIConfig opts a Scene3D into real-time global illumination: light that
// bounces between surfaces, from the scene's own lights, environment colours
// and materials. It is added to the picture the rasterizer draws.
//
// It needs WebGPU. WebGL2 draws the scene without it, and the scene's
// diagnostics name it as degraded (global-illumination).
type GIConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// Mode is one of the GIMode values. Empty means GIModeHybrid.
	Mode string `json:"mode,omitempty"`
	// CascadeCount is the number of radiance cascades, 1 to 6. 0 means 4.
	CascadeCount int `json:"cascadeCount,omitempty"`
	// ProbeSpacing is the distance between probes in world units, at least 0.25.
	// The grid of 8 x 4 x 8 probes is centred on the world origin, with one
	// layer below it. 0 means 3 across and 2 up.
	ProbeSpacing float64 `json:"probeSpacing,omitempty"`
	// RaysPerProbe is the rays each probe casts, 16 to 256. 0 means 64.
	RaysPerProbe int `json:"raysPerProbe,omitempty"`
	// Hysteresis is the share of a probe's last value that it keeps each frame,
	// up to 0.99. 0 means 0.97; scene.Zero keeps none.
	Hysteresis float64 `json:"hysteresis,omitempty"`
	// IndirectStrength scales the bounced light. 0 means 1; scene.Zero adds none.
	IndirectStrength float64 `json:"indirectStrength,omitempty"`
	// RadianceCascades also runs the screen-space radiance cascades pass.
	RadianceCascades bool `json:"radianceCascades,omitempty"`
}

// IsEnabled reports whether c explicitly opts into real-time GI.
func (c *GIConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// PathTracerConfig opts a Scene3D into the progressive compute path tracer. It
// traces the scene the rasterizer draws: its meshes, materials, lights and
// environment, with the rasterizer's own background behind them.
//
// It needs WebGPU. WebGL2 draws the rasterized scene, and the scene's
// diagnostics name it as degraded (path-tracing).
type PathTracerConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// MaxBounces is the length of a light path, 1 to 8. 0 means 4.
	MaxBounces int `json:"maxBounces,omitempty"`
	// SamplesPerPixel is the paths traced per pixel each frame, 1 to 8. 0 means 1.
	SamplesPerPixel int `json:"samplesPerPixel,omitempty"`
	// MaxFrames is the samples per pixel after which the picture is left alone.
	// 0 means 64; a negative value keeps refining it for as long as it is shown.
	MaxFrames int `json:"maxFrames,omitempty"`
	// ReSTIRDI reuses light samples between pixels and frames. Off, each pixel
	// takes one light sample of its own.
	ReSTIRDI bool `json:"restirDI"`
	// ReSTIRGI reuses bounced light between pixels and frames.
	ReSTIRGI bool `json:"restirGI"`
	// SVGF filters the noise of each frame. Off, the picture is the plain average
	// of its samples, which is what a reference picture wants.
	SVGF bool `json:"svgf"`
	// NeuralDenoise enables the trained reconstruction pass after indirect
	// lighting, in place of SVGF. It needs DenoiseModel.
	NeuralDenoise bool `json:"neuralDenoise,omitempty"`
	// DenoiseModel is the URL of a 16→32→16→4 neural_denoise MLL file.
	DenoiseModel string `json:"denoiseModel,omitempty"`
}

// IsEnabled reports whether c explicitly opts into the progressive path tracer.
func (c *PathTracerConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// ElioVFXConfig adds a particle fountain simulated on the GPU. It needs compute
// shaders, so it draws on WebGPU only; a page on WebGL2 shows the scene without
// it.
type ElioVFXConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// MaxParticles is the most particles alive at once, 64 to 1048576. Zero
	// means 4096.
	MaxParticles int `json:"maxParticles,omitempty"`
	// Position is the middle of the emitter disc.
	Position Vector3 `json:"position"`
	// Radius is the radius of the emitter disc. Zero means 0.5; scene.Zero
	// emits from one point.
	Radius float64 `json:"radius,omitempty"`
	// Rate is particles born each second. Zero means 3840; scene.Zero emits
	// none.
	Rate float64 `json:"rate,omitempty"`
	// Color is any CSS color. Empty means warm orange.
	Color string `json:"color,omitempty"`
	// Gravity accelerates the particles. The zero vector means {Y: -9.81};
	// {Y: scene.Zero} turns gravity off.
	Gravity Vector3 `json:"gravity"`
	// Floor, when set, is the height of a level floor that particles and cloth
	// cannot pass.
	Floor *float64 `json:"floor,omitempty"`
	// DepthCollision bounces particles off the surfaces the camera sees. A
	// particle more than 0.5 units behind one passes by.
	DepthCollision bool `json:"depthCollision,omitempty"`
	// SDFCollision bounces particles off the scene's meshes, seen or not, using
	// a 64-cell distance volume of at most 100000 triangles. Instanced meshes
	// are not in it. The volume is built a few milliseconds in each frame, so
	// it trails a moving mesh, and a large scene collides only after its first
	// volume is ready.
	SDFCollision bool `json:"sdfCollision,omitempty"`
	// RibbonTrails draws a tapering trail behind each particle, for the first
	// 16384 particles.
	RibbonTrails bool `json:"ribbonTrails,omitempty"`
	// XPBDCloth adds the sheet that Cloth describes.
	XPBDCloth bool      `json:"xpbdCloth,omitempty"`
	Cloth     ElioCloth `json:"cloth"`
	// IndirectCulling draws only the particles inside the camera's view.
	IndirectCulling bool `json:"indirectCulling,omitempty"`
}

// ElioCloth is a sheet that hangs from its top edge, for ElioVFXConfig.XPBDCloth.
type ElioCloth struct {
	// Position is the middle of the pinned top edge.
	Position Vector3 `json:"position"`
	// Width and Height are its size in scene units. Zero means 2.
	Width  float64 `json:"width,omitempty"`
	Height float64 `json:"height,omitempty"`
	// Columns and Rows are its points across and down, 2 to 32. Zero means 16.
	Columns int `json:"columns,omitempty"`
	Rows    int `json:"rows,omitempty"`
	// Color is any CSS color. Empty means brick red.
	Color string `json:"color,omitempty"`
}

// IsEnabled reports whether c explicitly opts into Elio Niagara VFX.
func (c *ElioVFXConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// ElioSynthConfig builds material textures in the browser from small recipes,
// on WebGPU and WebGL2. A material takes a recipe's maps by naming it with
// SynthTexture.
type ElioSynthConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// Resolution is the side of the textures, in texels, of a recipe that gives
	// no resolution of its own: a power of two, at least 16. Zero means 512.
	Resolution int `json:"resolution,omitempty"`
	// Format is "rgba8unorm" (the default) or "rgba16float". The browser logs
	// a warning and uses rgba8unorm for any other name.
	Format string `json:"format,omitempty"`
	// GenerateMips gives the textures mip levels, which stops distant surfaces
	// from sparkling.
	GenerateMips bool `json:"generateMips"`
	// NormalMap gives a material that names a recipe in Texture the recipe's
	// normal map too, unless it sets NormalMap itself.
	NormalMap bool `json:"normalMap"`
	// ORMMap does the same for the roughness, metalness and ambient occlusion
	// maps.
	ORMMap bool `json:"ormMap"`
	// Recipes are the graphs to build: each a synth.Recipe or the bytes of
	// synth.EncodeBinary. A colour ramp keeps at most 8 stops.
	Recipes []any `json:"recipes,omitempty"`
}

// synthTextureScheme starts the texture name of an Elio Synth recipe.
const synthTextureScheme = "elio-synth://"

// SynthTexture names the maps of an ElioSynthConfig recipe, for use as a
// material texture. The slot picks the map: base colour in Texture, normals in
// NormalMap, and the packed roughness, metalness and occlusion map in
// RoughnessMap, MetalnessMap or OcclusionMap. The texture stays empty, and the
// server logs it, unless Environment.ElioSynth is enabled.
func SynthTexture(recipe string) string { return synthTextureScheme + recipe }

// applySynthMaps fills the empty map slots of every material that takes its base
// colour from a recipe.
func applySynthMaps(ir *SceneIR) {
	cfg := ir.Environment.ElioSynth
	fill := func(base string, normal, roughness, metalness, occlusion *string) {
		if !cfg.IsEnabled() {
			for _, name := range []string{base, *normal, *roughness, *metalness, *occlusion} {
				if strings.HasPrefix(name, synthTextureScheme) {
					logOnce("scene: texture %q stays empty: Environment.ElioSynth is not enabled", name)
				}
			}
		}
		if cfg == nil || !strings.HasPrefix(base, synthTextureScheme) {
			return
		}
		slots := []*string{}
		if cfg.NormalMap {
			slots = append(slots, normal)
		}
		if cfg.ORMMap {
			slots = append(slots, roughness, metalness, occlusion)
		}
		for _, slot := range slots {
			if *slot == "" {
				*slot = base
			}
		}
	}
	for i := range ir.Objects {
		o := &ir.Objects[i]
		fill(o.Texture, &o.NormalMap, &o.RoughnessMap, &o.MetalnessMap, &o.OcclusionMap)
	}
	for i := range ir.InstancedMeshes {
		m := &ir.InstancedMeshes[i]
		fill(m.Texture, &m.NormalMap, &m.RoughnessMap, &m.MetalnessMap, &m.OcclusionMap)
	}
	for i := range ir.InstancedGLBMeshes {
		m := &ir.InstancedGLBMeshes[i]
		fill(m.Texture, &m.NormalMap, &m.RoughnessMap, &m.MetalnessMap, &m.OcclusionMap)
	}
}

// IsEnabled reports whether c explicitly opts into Elio procedural synthesis.
func (c *ElioSynthConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// GPUBVHConfig keeps one bounding volume hierarchy of the scene's triangles,
// built on the CPU and held in GPU buffers, that GIConfig and PathTracerConfig
// share. Without it, each of them builds its own with no limit; without either of
// them, no tree is built.
//
// It needs WebGPU. On other renderers the scene's diagnostics name it as
// degraded (gpu-bvh).
type GPUBVHConfig struct {
	Enabled bool `json:"enabled,omitempty"`
	// MaxTriangles limits the tree: a mesh or instance that would pass it is left
	// out, and the browser console says how many were. 0 means no limit.
	MaxTriangles int `json:"maxTriangles,omitempty"`
	// RefitDynamic updates the bounds of the tree, rather than building it again,
	// while the same meshes only move or deform. It costs less per frame, and
	// tracing slows down as meshes travel far from where the tree was built.
	RefitDynamic bool `json:"refitDynamic,omitempty"`
}

// IsEnabled reports whether c explicitly opts into GPU BVH acceleration.
func (c *GPUBVHConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// PipelineIDBCacheConfig opts a Scene3D into IndexedDB WGSL/pipeline warmup
// caching: the browser stores what the renderer compiles for a page and
// compiles it in the background on the next visit, before the frames that need
// it. WebGPU stores pipelines; WebGL2 stores program sources.
type PipelineIDBCacheConfig struct {
	// Enabled turns the cache on. Default false.
	Enabled bool `json:"enabled,omitempty"`
	// DBName is the IndexedDB database. Default "gosx-scene3d-pipeline-cache".
	DBName string `json:"dbName,omitempty"`
	// MaxEntries caps the pipelines (WebGL2: programs) stored. Zero means the
	// default, 256.
	MaxEntries int `json:"maxEntries,omitempty"`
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

// MaxAreaLights is the number of area lights the browser draws. It reports the
// rest.
const MaxAreaLights = 32

// AreaLight describes a physically based rect, disk, or tube area light.
type AreaLight struct {
	// ID names the light in browser warnings.
	ID string `json:"id,omitempty"`
	// Shape is rect (the default), disk or tube.
	Shape AreaLightShape `json:"shape,omitempty"`
	// Position is the centre of the light.
	Position Vector3 `json:"position"`
	// Direction is where the light faces; zero means straight down. Normal, when
	// set, takes its place.
	Direction Vector3 `json:"direction,omitzero"`
	Normal    Vector3 `json:"normal,omitzero"`
	// Tangent is the width axis of a rect, or the axis of a tube. Zero means the
	// X axis.
	Tangent Vector3 `json:"tangent,omitzero"`
	// Width and Height size a rect. Width is also the length of a tube. 0 means
	// twice Radius; the smallest size is 0.02.
	Width  float64 `json:"width,omitempty"`
	Height float64 `json:"height,omitempty"`
	// Radius is the radius of a disk or tube; 0 means 0.25, at least 0.02. A
	// tube without a Radius takes Height as its radius.
	Radius float64 `json:"radius,omitempty"`
	// Color is a hex or rgb() CSS colour; empty means white.
	Color string `json:"color,omitempty"`
	// Intensity is the radiance of the surface; 0 means 1, and Zero turns the
	// light off.
	Intensity float64 `json:"intensity,omitempty"`
	// CastShadow lets shadow-casting meshes block the light. The shadow is cast
	// from the centre of the light, within 77 degrees of where it faces, and
	// takes one of the two shadow maps that directional and spot lights share;
	// when they hold both, the browser console reports the dropped shadow.
	CastShadow bool `json:"castShadow,omitempty"`
	// TwoSided lights both sides of a rect or disk. A tube shines all around.
	TwoSided bool `json:"twoSided,omitempty"`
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

// LazyFeatureFlags holds the content-gated opt-in state for each v0.70
// Lazy Scene3D feature. All fields are false for standard simple scenes.
type LazyFeatureFlags struct {
	VisBuffer        bool `json:"visbuffer,omitempty"`
	VSM              bool `json:"vsm,omitempty"`
	TAAU             bool `json:"taau,omitempty"`
	HairSSS          bool `json:"hair-sss,omitempty"`
	GPUBVH           bool `json:"gpu-bvh,omitempty"`
	GI               bool `json:"gi,omitempty"`
	PathTracer       bool `json:"pathtracer,omitempty"`
	NeuralML         bool `json:"neural-ml,omitempty"`
	ElioVFX          bool `json:"elio-vfx,omitempty"`
	ElioSynth        bool `json:"elio-synth,omitempty"`
	WorldStream      bool `json:"world-stream,omitempty"`
	PipelineIDBCache bool `json:"pipeline-idb-cache,omitempty"`
	VisBufferTile    bool `json:"visbuffer-tile,omitempty"`
	SWRaster         bool `json:"sw-raster,omitempty"`
	RadianceCascades bool `json:"radiance-cascades,omitempty"`
	Optics           bool `json:"optics,omitempty"`
	StudioIBL        bool `json:"studio-ibl,omitempty"`
	PlanarReflector  bool `json:"planar-reflector,omitempty"`
	SelenaEffect     bool `json:"selena-effect,omitempty"`
	GPUDriven        bool `json:"gpu-driven,omitempty"`
	Foliage          bool `json:"foliage,omitempty"`
	WaterWakes       bool `json:"water-wakes,omitempty"`
}

// Any reports whether any Lazy feature flag is enabled.
func (f LazyFeatureFlags) Any() bool {
	return f.VisBuffer ||
		f.VSM ||
		f.TAAU ||
		f.HairSSS ||
		f.GPUBVH ||
		f.GI ||
		f.PathTracer ||
		f.NeuralML ||
		f.ElioVFX ||
		f.ElioSynth ||
		f.WorldStream ||
		f.PipelineIDBCache ||
		f.VisBufferTile ||
		f.SWRaster ||
		f.RadianceCascades ||
		f.Optics ||
		f.StudioIBL ||
		f.PlanarReflector ||
		f.SelenaEffect ||
		f.GPUDriven ||
		f.Foliage ||
		f.WaterWakes
}

// Has reports whether the named Lazy feature key is enabled.
func (f LazyFeatureFlags) Has(key string) bool {
	switch strings.TrimSpace(strings.ToLower(key)) {
	case LazyFeatureVisBuffer:
		return f.VisBuffer
	case LazyFeatureVSM:
		return f.VSM
	case LazyFeatureTAAU:
		return f.TAAU
	case LazyFeatureHairSSS, "hairsss":
		return f.HairSSS
	case LazyFeatureGPUBVH, "gpubvh":
		return f.GPUBVH
	case LazyFeatureGI:
		return f.GI
	case LazyFeaturePathTracer:
		return f.PathTracer
	case LazyFeatureNeuralML:
		return f.NeuralML
	case LazyFeatureElioVFX, "eliovfx":
		return f.ElioVFX
	case LazyFeatureElioSynth, "eliosynth":
		return f.ElioSynth
	case LazyFeatureWorldStream, "worldstream", "floatingorigin", "floating-origin":
		return f.WorldStream
	case LazyFeaturePipelineIDBCache, "pipelineidbcache":
		return f.PipelineIDBCache
	case LazyFeatureSWRaster:
		return f.SWRaster
	case LazyFeatureVisBufferTile:
		return f.VisBufferTile
	case LazyFeatureRadianceCascades:
		return f.RadianceCascades
	case LazyFeatureOptics:
		return f.Optics
	case LazyFeatureStudioIBL:
		return f.StudioIBL
	case LazyFeaturePlanarReflector:
		return f.PlanarReflector
	case LazyFeatureSelenaEffect:
		return f.SelenaEffect
	case LazyFeatureGPUDriven:
		return f.GPUDriven
	case LazyFeatureFoliage:
		return f.Foliage
	case LazyFeatureWaterWakes:
		return f.WaterWakes
	default:
		return false
	}
}

// Merge returns the logical OR of f and other.
func (f LazyFeatureFlags) Merge(other LazyFeatureFlags) LazyFeatureFlags {
	return LazyFeatureFlags{
		VisBuffer:        f.VisBuffer || other.VisBuffer,
		VSM:              f.VSM || other.VSM,
		TAAU:             f.TAAU || other.TAAU,
		HairSSS:          f.HairSSS || other.HairSSS,
		GPUBVH:           f.GPUBVH || other.GPUBVH,
		GI:               f.GI || other.GI,
		PathTracer:       f.PathTracer || other.PathTracer,
		NeuralML:         f.NeuralML || other.NeuralML,
		ElioVFX:          f.ElioVFX || other.ElioVFX,
		ElioSynth:        f.ElioSynth || other.ElioSynth,
		WorldStream:      f.WorldStream || other.WorldStream,
		PipelineIDBCache: f.PipelineIDBCache || other.PipelineIDBCache,
		VisBufferTile:    f.VisBufferTile || other.VisBufferTile,
		SWRaster:         f.SWRaster || other.SWRaster,
		RadianceCascades: f.RadianceCascades || other.RadianceCascades,
		Optics:           f.Optics || other.Optics,
		StudioIBL:        f.StudioIBL || other.StudioIBL,
		PlanarReflector:  f.PlanarReflector || other.PlanarReflector,
		SelenaEffect:     f.SelenaEffect || other.SelenaEffect,
		GPUDriven:        f.GPUDriven || other.GPUDriven,
		Foliage:          f.Foliage || other.Foliage,
		WaterWakes:       f.WaterWakes || other.WaterWakes,
	}
}

// EnabledKeys returns the enabled Lazy feature keys in canonical order.
// It returns nil when no Lazy features are enabled.
func (f LazyFeatureFlags) EnabledKeys() []string {
	if !f.Any() {
		return nil
	}
	var keys []string
	for _, key := range AllLazyFeatureKeys() {
		if f.Has(key) {
			keys = append(keys, key)
		}
	}
	return keys
}

// Map returns a map of all Lazy feature keys to their boolean state.
func (f LazyFeatureFlags) Map() map[string]bool {
	return map[string]bool{
		LazyFeatureVisBuffer:        f.VisBuffer,
		LazyFeatureVSM:              f.VSM,
		LazyFeatureTAAU:             f.TAAU,
		LazyFeatureHairSSS:          f.HairSSS,
		LazyFeatureGPUBVH:           f.GPUBVH,
		LazyFeatureGI:               f.GI,
		LazyFeaturePathTracer:       f.PathTracer,
		LazyFeatureNeuralML:         f.NeuralML,
		LazyFeatureElioVFX:          f.ElioVFX,
		LazyFeatureElioSynth:        f.ElioSynth,
		LazyFeatureWorldStream:      f.WorldStream,
		LazyFeaturePipelineIDBCache: f.PipelineIDBCache,
		LazyFeatureSWRaster:         f.SWRaster,
		LazyFeatureVisBufferTile:    f.VisBufferTile,
		LazyFeatureRadianceCascades: f.RadianceCascades,
		LazyFeatureOptics:           f.Optics,
		LazyFeatureStudioIBL:        f.StudioIBL,
		LazyFeaturePlanarReflector:  f.PlanarReflector,
		LazyFeatureSelenaEffect:     f.SelenaEffect,
		LazyFeatureGPUDriven:        f.GPUDriven,
		LazyFeatureFoliage:          f.Foliage,
		LazyFeatureWaterWakes:       f.WaterWakes,
	}
}

// LazyFeatures bundles the resolved feature flags alongside the decoded
// opt-in configuration structs for a Scene3D payload.
type LazyFeatures struct {
	Flags            LazyFeatureFlags        `json:"flags,omitempty"`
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
	SWRaster         *SWRasterConfig         `json:"swRaster,omitempty"`
	RadianceCascades *RadianceCascadesConfig `json:"radianceCascades,omitempty"`
	Optics           *OpticsConfig           `json:"optics,omitempty"`
	StudioIBL        *StudioIBLConfig        `json:"studioIBL,omitempty"`
	PlanarReflector  *PlanarReflectorConfig  `json:"planarReflector,omitempty"`
	SelenaEffect     *SelenaEffectConfig     `json:"selenaEffect,omitempty"`
	GPUDriven        *GPUDrivenConfig        `json:"gpuDriven,omitempty"`
	Foliage          *FoliageConfig          `json:"foliage,omitempty"`
	WaterWakes       *WaterWakesConfig       `json:"waterWakes,omitempty"`
	SelenaPostChain  *SelenaPostChainConfig  `json:"selenaPostChain,omitempty"`
	FrameGraph       *FrameGraphConfig       `json:"frameGraph,omitempty"`
	AreaLights       []AreaLight             `json:"areaLights,omitempty"`
}

// DetectLazyFeatures inspects a serialized Scene3D props payload (either
// flat props, IR-wrapped props.scene, or environment blocks) and returns the
// opt-in Lazy feature flags. Standard simple scenes, /demos/water, empty
// payloads, and malformed JSON all return all-false flags.
func DetectLazyFeatures(propsJSON []byte) LazyFeatureFlags {
	return ParseLazyFeatures(propsJSON).Flags
}

// ParseLazyFeatures decodes all opt-in Lazy feature configurations and
// flags from a serialized Scene3D props payload.
func ParseLazyFeatures(propsJSON []byte) LazyFeatures {
	trimmed := bytes.TrimSpace(propsJSON)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return LazyFeatures{}
	}
	var root rawLazyEnvelope
	if json.Unmarshal(trimmed, &root) != nil {
		return LazyFeatures{}
	}
	out := parseLazyEnvelope(&root)
	if root.Environment != nil {
		out = mergeLazyFeatures(out, parseLazyEnvelope(root.Environment))
	}
	if root.Scene != nil {
		out = mergeLazyFeatures(out, parseLazyEnvelope(root.Scene))
		if root.Scene.Environment != nil {
			out = mergeLazyFeatures(out, parseLazyEnvelope(root.Scene.Environment))
		}
	}
	return out
}

type rawLazyPostEffect struct {
	Kind    string `json:"kind"`
	Enabled *bool  `json:"enabled"`
}

type rawLazyNode struct {
	NeuralBRDF     string          `json:"neuralBRDF"`
	HairSSS        json.RawMessage `json:"hairSSS"`
	HairSSSKebab   json.RawMessage `json:"hair-sss"`
	ElioVFX        json.RawMessage `json:"elioVFX"`
	ElioVFXKebab   json.RawMessage `json:"elio-vfx"`
	ElioSynth      json.RawMessage `json:"elioSynth"`
	ElioSynthKebab json.RawMessage `json:"elio-synth"`
}

type rawLazySplat struct {
	Relight json.RawMessage `json:"relight"`
}

func (s rawLazySplat) needsRelighting() bool {
	if len(s.Relight) == 0 {
		return false
	}
	var config SplatRelightConfig
	return json.Unmarshal(s.Relight, &config) == nil && strings.TrimSpace(config.Model) != ""
}

type rawLazyEnvelope struct {
	Sky *struct {
		Mode      string `json:"mode"`
		NeuralIBL string `json:"neuralIBL"`
	} `json:"sky"`
	Splats []rawLazySplat `json:"splats"`
	Nodes  []struct {
		Splat rawLazySplat `json:"splat"`
	} `json:"nodes"`
	VisBuffer             json.RawMessage `json:"visBuffer"`
	ToneMapping           string          `json:"toneMapping"`
	SWRaster              json.RawMessage `json:"swRaster"`
	RadianceCascades      json.RawMessage `json:"radianceCascades"`
	Optics                json.RawMessage `json:"optics"`
	StudioIBL             json.RawMessage `json:"studioIBL"`
	PlanarReflector       json.RawMessage `json:"planarReflector"`
	SelenaEffect          json.RawMessage `json:"selenaEffect"`
	GPUDriven             json.RawMessage `json:"gpuDriven"`
	Foliage               json.RawMessage `json:"foliage"`
	WaterWakes            json.RawMessage `json:"waterWakes"`
	SelenaPostChain       json.RawMessage `json:"selenaPostChain"`
	FrameGraph            json.RawMessage `json:"frameGraph"`
	VSM                   json.RawMessage `json:"vsm"`
	TAAU                  json.RawMessage `json:"taau"`
	HairSSS               json.RawMessage `json:"hairSSS"`
	HairSSSKebab          json.RawMessage `json:"hair-sss"`
	GPUBVH                json.RawMessage `json:"gpuBVH"`
	GPUBVHKebab           json.RawMessage `json:"gpu-bvh"`
	GI                    json.RawMessage `json:"gi"`
	PathTracer            json.RawMessage `json:"pathTracer"`
	ElioVFX               json.RawMessage `json:"elioVFX"`
	ElioVFXKebab          json.RawMessage `json:"elio-vfx"`
	ElioSynth             json.RawMessage `json:"elioSynth"`
	ElioSynthKebab        json.RawMessage `json:"elio-synth"`
	FloatingOrigin        json.RawMessage `json:"floatingOrigin"`
	FloatingOriginKebab   json.RawMessage `json:"floating-origin"`
	WorldStream           json.RawMessage `json:"worldStream"`
	WorldStreamKebab      json.RawMessage `json:"world-stream"`
	PipelineIDBCache      json.RawMessage `json:"pipelineIDBCache"`
	PipelineIDBCacheKebab json.RawMessage `json:"pipeline-idb-cache"`
	AreaLights            []AreaLight     `json:"areaLights"`
	Lights                []struct {
		Kind string `json:"kind"`
	} `json:"lights"`
	PostEffects      []rawLazyPostEffect `json:"postEffects"`
	PostFX           []rawLazyPostEffect `json:"postFX"`
	Materials        []rawLazyNode       `json:"materials"`
	Models           []rawLazyNode       `json:"models"`
	Instances        []rawLazyNode       `json:"instancedMeshes"`
	Objects          []rawLazyNode       `json:"objects"`
	ComputeParticles []rawLazyNode       `json:"computeParticles"`
	Environment      *rawLazyEnvelope    `json:"environment"`
	Scene            *rawLazyEnvelope    `json:"scene"`
}

func parseLazyEnvelope(env *rawLazyEnvelope) LazyFeatures {
	if env == nil {
		return LazyFeatures{}
	}
	var out LazyFeatures

	if cfg, ok := decodeOptInConfig[VisBufferConfig](env.VisBuffer, func(c *VisBufferConfig) { c.Enabled = true }); ok {
		if cfg.IsEnabled() {
			out.VisBuffer = cfg
			out.Flags.VisBuffer = true
		}
		if cfg.HybridSW {
			out.SWRaster = &SWRasterConfig{Enabled: true}
			out.Flags.SWRaster = true
		}
		if cfg.TileClassify {
			out.Flags.VisBufferTile = true
		}
	}
	if cfg, ok := decodeOptInConfig[SWRasterConfig](env.SWRaster, func(c *SWRasterConfig) { c.Enabled = true }); ok && cfg.Enabled {
		out.SWRaster = cfg
		out.Flags.SWRaster = true
	}
	// The software rasterizer fills the visibility buffer, so it needs its code.
	if out.Flags.SWRaster {
		out.Flags.VisBuffer = true
	}
	if cfg, ok := decodeOptInConfig[OpticsConfig](env.Optics, func(c *OpticsConfig) { c.Enabled = true }); ok && cfg.Enabled {
		out.Optics = cfg
		out.Flags.Optics = true
	}
	if cfg, ok := decodeOptInConfig[StudioIBLConfig](env.StudioIBL, func(c *StudioIBLConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.StudioIBL = cfg
		out.Flags.StudioIBL = true
	}
	if cfg, ok := decodeOptInConfig[PlanarReflectorConfig](env.PlanarReflector, func(c *PlanarReflectorConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.PlanarReflector = cfg
		out.Flags.PlanarReflector = true
	}
	if cfg, ok := decodeOptInConfig[SelenaEffectConfig](env.SelenaEffect, func(c *SelenaEffectConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.SelenaEffect = cfg
		out.Flags.SelenaEffect = true
	}
	if cfg, ok := decodeOptInConfig[GPUDrivenConfig](env.GPUDriven, func(c *GPUDrivenConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.GPUDriven = cfg
		out.Flags.GPUDriven = true
	}
	if cfg, ok := decodeOptInConfig[FoliageConfig](env.Foliage, func(c *FoliageConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.Foliage = cfg
		out.Flags.Foliage = true
	}
	if cfg, ok := decodeOptInConfig[WaterWakesConfig](env.WaterWakes, func(c *WaterWakesConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.WaterWakes = cfg
		out.Flags.WaterWakes = true
	}
	if cfg, ok := decodeOptInConfig[SelenaPostChainConfig](env.SelenaPostChain, func(c *SelenaPostChainConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.SelenaPostChain = cfg
		out.Flags.SelenaEffect = true
	}
	if cfg, ok := decodeOptInConfig[FrameGraphConfig](env.FrameGraph, func(c *FrameGraphConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.FrameGraph = cfg
		out.Flags.SelenaEffect = true
	}
	if toneMappingEnablesOptics(env.ToneMapping) {
		if out.Optics == nil {
			out.Optics = &OpticsConfig{Enabled: true, ToneMapping: strings.TrimSpace(env.ToneMapping)}
		}
		out.Flags.Optics = true
	}
	if cfg, ok := decodeOptInConfig[VSMConfig](env.VSM, func(c *VSMConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.VSM = cfg
		out.Flags.VSM = true
	}
	if cfg, ok := decodeOptInConfig[TAAUConfig](env.TAAU, func(c *TAAUConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.TAAU = cfg
		out.Flags.TAAU = true
	} else if hasEnabledPostEffectKind(env.PostEffects, LazyFeatureTAAU) || hasEnabledPostEffectKind(env.PostFX, LazyFeatureTAAU) {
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
	for _, light := range env.Lights {
		if light.Kind == "rect-area" {
			out.Flags.HairSSS = true
			break
		}
	}
	if len(env.AreaLights) > 0 {
		out.AreaLights = normalizeAreaLights(env.AreaLights)
		out.Flags.HairSSS = true
	}

	if cfg, ok := decodeOptInConfigTwo[GPUBVHConfig](env.GPUBVH, env.GPUBVHKebab, func(c *GPUBVHConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.GPUBVH = cfg
		out.Flags.GPUBVH = true
	}
	if cfg, ok := decodeOptInConfig[GIConfig](env.GI, func(c *GIConfig) { c.Enabled = true }); ok {
		if cfg.IsEnabled() {
			out.GI = cfg
			out.Flags.GI = true
		}
		if cfg.RadianceCascades {
			out.RadianceCascades = &RadianceCascadesConfig{Enabled: true}
			out.Flags.RadianceCascades = true
		}
	}
	if cfg, ok := decodeOptInConfig[RadianceCascadesConfig](env.RadianceCascades, func(c *RadianceCascadesConfig) { c.Enabled = true }); ok && cfg.Enabled {
		out.RadianceCascades = cfg
		out.Flags.RadianceCascades = true
	}
	if cfg, ok := decodeOptInConfig[PathTracerConfig](env.PathTracer, func(c *PathTracerConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.PathTracer = cfg
		out.Flags.PathTracer = true
		out.Flags.NeuralML = cfg.NeuralDenoise && strings.TrimSpace(cfg.DenoiseModel) != ""
	}
	if sky := env.Sky; sky != nil && strings.EqualFold(strings.TrimSpace(sky.Mode), "physical") && strings.TrimSpace(sky.NeuralIBL) != "" {
		out.Flags.NeuralML = true
	}
	for _, group := range [][]rawLazyNode{env.Materials, env.Objects, env.Models, env.Instances} {
		for _, m := range group {
			if strings.TrimSpace(m.NeuralBRDF) != "" {
				out.Flags.NeuralML = true
				break
			}
		}
		if out.Flags.NeuralML {
			break
		}
	}
	for _, splat := range env.Splats {
		if splat.needsRelighting() {
			out.Flags.NeuralML = true
			break
		}
	}
	for _, node := range env.Nodes {
		if node.Splat.needsRelighting() {
			out.Flags.NeuralML = true
			break
		}
	}

	if cfg, ok := decodeOptInConfigTwo[ElioVFXConfig](env.ElioVFX, env.ElioVFXKebab, func(c *ElioVFXConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
		out.ElioVFX = cfg
		out.Flags.ElioVFX = true
	} else if cfg, ok := firstNodeElioVFX(env.ComputeParticles); ok {
		out.ElioVFX = cfg
		out.Flags.ElioVFX = true
	}

	if cfg, ok := decodeOptInConfigTwo[ElioSynthConfig](env.ElioSynth, env.ElioSynthKebab, enableElioSynth); ok && cfg.IsEnabled() {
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

func toneMappingEnablesOptics(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "agx", "pbr-neutral":
		return true
	default:
		return false
	}
}

func firstNodeHairSSS(groups ...[]rawLazyNode) (*HairSSSConfig, bool) {
	for _, group := range groups {
		for i := range group {
			if cfg, ok := decodeOptInConfigTwo[HairSSSConfig](group[i].HairSSS, group[i].HairSSSKebab, func(c *HairSSSConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
				return cfg, true
			}
		}
	}
	return nil, false
}

func firstNodeElioVFX(groups ...[]rawLazyNode) (*ElioVFXConfig, bool) {
	for _, group := range groups {
		for i := range group {
			if cfg, ok := decodeOptInConfigTwo[ElioVFXConfig](group[i].ElioVFX, group[i].ElioVFXKebab, func(c *ElioVFXConfig) { c.Enabled = true }); ok && cfg.IsEnabled() {
				return cfg, true
			}
		}
	}
	return nil, false
}

func firstNodeElioSynth(groups ...[]rawLazyNode) (*ElioSynthConfig, bool) {
	for _, group := range groups {
		for i := range group {
			if cfg, ok := decodeOptInConfigTwo[ElioSynthConfig](group[i].ElioSynth, group[i].ElioSynthKebab, enableElioSynth); ok && cfg.IsEnabled() {
				return cfg, true
			}
		}
	}
	return nil, false
}

func hasEnabledPostEffectKind(effects []rawLazyPostEffect, kind string) bool {
	for _, fx := range effects {
		if strings.EqualFold(strings.TrimSpace(fx.Kind), kind) && (fx.Enabled == nil || *fx.Enabled) {
			return true
		}
	}
	return false
}

// enableElioSynth is the bare "elioSynth": true form: every map and mips on.
func enableElioSynth(c *ElioSynthConfig) {
	*c = ElioSynthConfig{Enabled: true, GenerateMips: true, NormalMap: true, ORMMap: true}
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

func mergeLazyFeatures(a, b LazyFeatures) LazyFeatures {
	out := LazyFeatures{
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
		SWRaster:         a.SWRaster,
		RadianceCascades: a.RadianceCascades,
		Optics:           a.Optics,
		StudioIBL:        a.StudioIBL,
		PlanarReflector:  a.PlanarReflector,
		SelenaEffect:     a.SelenaEffect,
		GPUDriven:        a.GPUDriven,
		Foliage:          a.Foliage,
		WaterWakes:       a.WaterWakes,
		SelenaPostChain:  a.SelenaPostChain,
		FrameGraph:       a.FrameGraph,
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
	if out.SWRaster == nil {
		out.SWRaster = b.SWRaster
	}
	if out.RadianceCascades == nil {
		out.RadianceCascades = b.RadianceCascades
	}
	if out.Optics == nil {
		out.Optics = b.Optics
	}
	if out.StudioIBL == nil {
		out.StudioIBL = b.StudioIBL
	}
	if out.PlanarReflector == nil {
		out.PlanarReflector = b.PlanarReflector
	}
	if out.SelenaEffect == nil {
		out.SelenaEffect = b.SelenaEffect
	}
	if out.GPUDriven == nil {
		out.GPUDriven = b.GPUDriven
	}
	if out.Foliage == nil {
		out.Foliage = b.Foliage
	}
	if out.WaterWakes == nil {
		out.WaterWakes = b.WaterWakes
	}
	if out.SelenaPostChain == nil {
		out.SelenaPostChain = b.SelenaPostChain
	}
	if out.FrameGraph == nil {
		out.FrameGraph = b.FrameGraph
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
	norm := cfg.withUnsetDefaults().Normalized()
	return &norm
}

// withUnsetDefaults reads an unset distance of a scene as its default. Zero
// stays a request, because Zero is not equal to 0.
func (cfg FloatingOriginConfig) withUnsetDefaults() FloatingOriginConfig {
	if cfg.ShiftThreshold == 0 {
		cfg.ShiftThreshold = DefaultOriginShiftThreshold
	}
	if cfg.Hysteresis == 0 {
		cfg.Hysteresis = DefaultOriginHysteresis
	}
	return cfg
}

func normalizeWorldStreamConfig(cfg *WorldStreamConfig) *WorldStreamConfig {
	if !cfg.IsEnabled() {
		return nil
	}
	out := *cfg
	if out.FloatingOrigin.Enabled {
		out.FloatingOrigin = out.FloatingOrigin.withUnsetDefaults()
	}
	norm := out.Normalized()
	return &norm
}

// withBatches returns c with the other form's batches added. A batch named in
// both keeps the Environment declaration.
func (c *GPUDrivenConfig) withBatches(other *GPUDrivenConfig) *GPUDrivenConfig {
	if !c.IsEnabled() || other == nil {
		return c
	}
	merged := *c
	merged.Batches = append([]GPUDrivenBatch(nil), c.Batches...)
	for _, batch := range other.Batches {
		if !slices.ContainsFunc(c.Batches, func(held GPUDrivenBatch) bool { return held.Name == batch.Name }) {
			merged.Batches = append(merged.Batches, batch)
		}
	}
	return &merged
}

// gpuDrivenMode is the scene mode either form asks for.
func gpuDrivenMode(props *GPUDriven, environment *GPUDrivenConfig) *GPUDriven {
	if !environment.IsEnabled() {
		return props
	}
	var mode GPUDriven
	if props != nil {
		mode = *props
	}
	mode.Batches = environment.Batches
	return &mode
}

func applyPropsLazyConfigs(dst *EnvironmentIR, p Props) {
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
	if dst.GPUDriven == nil {
		dst.GPUDriven = p.GPUDriven.controllerConfig()
	} else {
		dst.GPUDriven = dst.GPUDriven.withBatches(p.GPUDriven.controllerConfig())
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
	if dst.SWRaster == nil {
		dst.SWRaster = cloneEnabledConfig(p.SWRaster, (*SWRasterConfig).IsEnabled)
	}
	if dst.RadianceCascades == nil {
		dst.RadianceCascades = cloneEnabledConfig(p.RadianceCascades, (*RadianceCascadesConfig).IsEnabled)
	}
	if len(dst.AreaLights) == 0 && len(p.AreaLights) > 0 {
		dst.AreaLights = normalizeAreaLights(p.AreaLights)
	}
}
