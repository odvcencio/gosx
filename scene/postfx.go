package scene

// PostFXMaxPixelsUnbounded opts out of the postfx pixel cap entirely.
// Set PostFX.MaxPixels to this constant when you explicitly need the
// v0.14.0 behavior of running postfx at full canvas resolution.
//
// Value is 1<<30 (1,073,741,824) — effectively unbounded because the
// scaling factor clamps to 1.0 for any physically realistic canvas.
// We use a large integer rather than a negative sentinel so the field
// type remains a simple int with intuitive semantics (bigger = less
// aggressive scaling).
const PostFXMaxPixelsUnbounded = 1 << 30

// Common PostFX.MaxPixels presets. Picked values correspond to common
// display resolutions; pick the one closest to the maximum perceptual
// quality you need for your scene.
const (
	PostFXMaxPixels540p  = 960 * 540   //   518_400
	PostFXMaxPixels720p  = 1280 * 720  //   921_600
	PostFXMaxPixels1080p = 1920 * 1080 // 2_073_600 (default)
	PostFXMaxPixels1440p = 2560 * 1440 // 3_686_400
	PostFXMaxPixels4K    = 3840 * 2160 // 8_294_400
)

// PostFX is the post-processing effect chain attached to a Scene3D.
//
// When Effects is empty (the default), the scene renders directly to the
// canvas with no offscreen framebuffer. When Effects has at least one entry,
// the scene renders to an HDR offscreen target and the effect chain runs in
// order, ping-ponging between framebuffers, with the final pass blitting to
// the canvas.
//
// Lit objects keep their brightness when an effect is added. When an effect
// such as Bloom needs linear light and the chain has no Tonemap or CustomPost,
// GoSX adds the environment's tone curve and exposure after it.
//
// Effects run in declaration order. A typical galaxy chain is:
//
//	scene.PostFX{Effects: []scene.PostEffect{
//	    scene.Bloom{Threshold: 0.7, Strength: 0.6, Radius: 12},
//	    scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.1},
//	}}
type PostFX struct {
	Effects []PostEffect

	// MaxPixels caps the postfx offscreen pipeline at this many pixels
	// (width*height, after devicePixelRatio). When the canvas exceeds the
	// cap, the pipeline scales down uniformly to fit; below the cap, it
	// runs at native resolution. Memory stays flat across display sizes.
	//
	//   zero value (0): apply the safe default cap of 1080p (2_073_600).
	//                   Recommended for most scenes; protects against
	//                   accidental multi-hundred-megabyte framebuffer
	//                   allocations on high-DPR displays.
	//   positive:       explicit cap in pixels. Typically set via one of
	//                   the PostFXMaxPixels* constants.
	//   negative:       treated as zero (safe default). Not recommended;
	//                   use PostFXMaxPixelsUnbounded to opt out instead.
	//
	// Scaling formula:
	//     factor = min(1, sqrt(MaxPixels / canvasPixels))
	//
	// Note: canvasPixels reflects the backing-store size (includes DPR).
	MaxPixels int
}

// PostEffect is the interface satisfied by every post-processing effect.
// Concrete types include Tonemap, Bloom, Vignette, ColorGrade, SSAO, and DOF.
//
// The interface is sealed via an unexported method so external packages
// cannot define their own effects without coordination with the renderer.
type PostEffect interface {
	isPostEffect()
}

// TonemapMode selects the tone mapping curve.
type TonemapMode int

const (
	// TonemapACES is the ACES filmic curve. Default.
	TonemapACES TonemapMode = iota
	// TonemapReinhard is the simple Reinhard operator.
	TonemapReinhard
	// TonemapFilmic is a compact filmic curve with a softer shoulder.
	TonemapFilmic
	// TonemapAgX uses the AgX log-space sigmoid, with colour-preserving highlights.
	TonemapAgX
	// TonemapGT is Uchimura's tone curve per channel: a toe, a straight
	// middle whose slope is Tonemap.Contrast, and a smooth shoulder that reaches
	// white only far above it, so bright fabric keeps its shading. Its post pass
	// writes the exact sRGB encode with a one-code dither.
	TonemapGT
)

// Tonemap maps HDR scene colors into the displayable [0,1] range.
type Tonemap struct {
	Mode     TonemapMode
	Exposure float32 // multiplier applied before the curve (default 1.0; scene.Zero draws black)
	// Contrast is the slope of TonemapGT's straight middle (default 1). Values
	// below 0.01, scene.Zero included, draw as 0.01. Other modes ignore it.
	Contrast float32
}

func (Tonemap) isPostEffect() {}

// BloomSource selects the lighting contribution extracted by Bloom.
type BloomSource string

const (
	// BloomSourceColor extracts the final scene color (the default).
	BloomSourceColor BloomSource = "color"
	// BloomSourceSpecular extracts reflected specular radiance only. Diffuse
	// and emissive surfaces do not glow. Requires a browser MRT backend and
	// compatible material outputs; unsupported backends report a diagnostic
	// and skip this effect instead of falling back to color bloom.
	// Standard PBR uses direct and environment reflection. Custom Selena
	// meshes must retain SpecularMRT artifacts (undeclared signals emit zero).
	// Specialized water, cloud, point and line draw paths currently disable
	// selective bloom for their scene so they cannot expose stale radiance.
	BloomSourceSpecular BloomSource = "specular"
)

// Bloom adds an HDR-driven glow around bright pixels.
//
// By default, bright-pass extracts pixels above the luminance Threshold
// into a half-resolution FBO, separable Gaussian blur runs horizontally and
// vertically, and the result is additively composited back onto the scene at
// Strength. A pixel at the Threshold adds nothing, and its share grows with
// its distance e above the Threshold, as e / (e + 1).
type Bloom struct {
	// Source defaults to scene color. Specular allocates an additional HDR
	// attachment at the existing PostFX pixel cap only while requested.
	Source BloomSource

	// Mode selects soft-knee mip-chain bloom when set to "mip".
	// Empty and unknown values preserve the legacy bright-pass blur.
	Mode string

	Threshold float32 // luminance above which pixels bloom (default 0.8; scene.Zero blooms every pixel)
	Strength  float32 // intensity of the bloom contribution (default 0.5; scene.Zero adds none)
	// Radius is how far the glow spreads (default 5): its brightness falls off as
	// a Gaussian with a spread of 0.63 times Radius, in pixels of the bloom image
	// (see Scale). The cost grows with Radius; Mode "mip" is cheaper for a wide
	// glow, and its tent radius is Radius / 5.
	Radius float32

	// Scale is an additional bloom-internal downscale applied on top of
	// the PostFX.MaxPixels factor. The zero value maps to 0.5 (runtime
	// default, matching v0.14.0 behavior). Values outside (0, 1] are
	// silently dropped at the IR boundary — the JS runtime falls back
	// to 0.5 when no scale is emitted.
	//
	// Bloom is a low-frequency blur, so Scale can go much lower than the
	// main pipeline with no visible quality loss.
	Scale float32
}

func (Bloom) isPostEffect() {}

// Vignette darkens the screen edges.
type Vignette struct {
	Intensity float32 // 0..1, default 1.0; scene.Zero darkens nothing
}

func (Vignette) isPostEffect() {}

// ColorGrade applies exposure / contrast / saturation adjustments. A field
// left at 0 keeps its default; scene.Zero asks for 0.
type ColorGrade struct {
	Exposure   float32 // multiplier (default 1.0)
	Contrast   float32 // 0..2, default 1.0; scene.Zero is flat grey
	Saturation float32 // 0..2, default 1.0; scene.Zero is a grey picture
}

func (ColorGrade) isPostEffect() {}

// SSAO applies depth-based screen-space ambient occlusion: Jimenez 2016
// horizon-based GTAO with bilateral spatial denoising and indirect-only ambient
// attenuation, on WebGPU and WebGL2. A field left at 0 keeps its default;
// scene.Zero asks for 0 in Intensity, IndirectStrength and BilateralBlur.
// It is opt-in: admit "ssao" only on QualityLadder rungs with frame headroom.
type SSAO struct {
	Radius           float32 // sample radius in pixels (default 4)
	Intensity        float32 // 0..2, default 0.55
	Bias             float32 // self-occlusion bias (default 0.01)
	Slices           int     // GTAO horizon slice count, 1..8 (0 uses runtime default 3)
	Steps            int     // GTAO steps per slice, 2..12 (0 uses runtime default 6)
	Falloff          float32 // GTAO view-space distance falloff (0 uses runtime default 1.0)
	IndirectStrength float32 // indirect-only ambient attenuation weight, 0..1 (0 uses runtime default 1.0)
	BilateralBlur    float32 // depth-aware bilateral denoise strength, 0..2 (0 uses runtime default 1.0)
}

func (SSAO) isPostEffect() {}

// GTAO applies horizon-based ground-truth ambient occlusion (Jimenez 2016)
// with depth-aware bilateral spatial denoising and indirect-only ambient
// attenuation, on WebGPU and WebGL2. It dims only the share of each pixel that
// Environment.AmbientColor and AmbientIntensity light. A field left at 0 keeps
// its default; scene.Zero asks for 0 in Intensity, IndirectStrength and
// BilateralBlur.
type GTAO struct {
	Radius           float32 // sample radius in pixels (default 4)
	Intensity        float32 // 0..2, default 0.55
	Bias             float32 // horizon bias (default 0.01)
	Slices           int     // horizon slice count, 1..8 (default 3)
	Steps            int     // steps per slice, 2..12 (default 6)
	Falloff          float32 // view-space distance falloff (default 1.0)
	IndirectStrength float32 // indirect-only ambient attenuation weight, 0..1 (default 1.0)
	BilateralBlur    float32 // depth-aware bilateral denoise strength, 0..2 (default 1.0)
}

func (GTAO) isPostEffect() {}

// SSR applies ray-marched screen-space reflections with roughness cone blur,
// screen-edge fade, and automatic IBL fallback on ray misses, on WebGPU and
// WebGL2. Reflections are strongest at grazing angles. A field left at 0 keeps
// its default; scene.Zero asks for 0 in Intensity and EdgeFade.
type SSR struct {
	MaxDistance    float32 // maximum ray travel distance in world units (default 24)
	Thickness      float32 // depth intersection slab thickness in world units (default 0.25)
	RoughnessLimit float32 // maximum surface roughness receiving SSR, 0..1 (default 0.65)
	Intensity      float32 // reflection blend intensity, 0..2 (default 1.0)
	MaxSteps       int     // linear ray-march steps, 4..64 (default 32)
	BinarySteps    int     // binary search refinement steps, 1..12 (default 6)
	EdgeFade       float32 // screen-edge fade width, 0..0.5 (default 0.15)
}

func (SSR) isPostEffect() {}

// Sharpen applies AMD FidelityFX RCAS contrast-adaptive sharpening.
// Place after Tonemap / TAA so edges are sharpened without amplifying HDR noise.
type Sharpen struct {
	Strength float32 // RCAS sharpness, 0..1 (default 0.5)
	Clamp    float32 // ringing clamp limit, 0..1 (default 0.25)
}

func (Sharpen) isPostEffect() {}

// WBOIT enables opt-in McGuire-Bavoil Weighted-Blended Order-Independent Transparency
// accumulation and resolve passes for transparent surfaces, on WebGPU and
// WebGL2. WebGL2 needs float render targets (EXT_color_buffer_float); without
// them surfaces keep the sorted blending. scene.Zero asks for 0 in Opacity.
type WBOIT struct {
	WeightPower float32 // depth weight exponent, 0.5..8 (default 3.0)
	DepthScale  float32 // view-space depth scale for weighting (default 1.0)
	Opacity     float32 // resolve opacity scale, 0..1 (default 1.0)
}

func (WBOIT) isPostEffect() {}

// ContactShadows adds short, soft screen-space shadows near visible objects.
// It supplements shadow maps: casters outside the image still need those maps.
// Admit "contactShadows" only on QualityLadder rungs with frame headroom.
type ContactShadows struct {
	Distance  float32 // maximum ray length in world units (default 1, capped at 10)
	Thickness float32 // depth intersection tolerance in world units (default 0.15)
	Bias      float32 // receiver offset in world units (default 0.01)
	Intensity float32 // maximum darkening, 0..1 (default 0.45)
	Direction Vector3 // light travel direction; zero uses the first directional light
}

func (ContactShadows) isPostEffect() {}

// DOF applies a depth-of-field blur around the camera focus plane.
type DOF struct {
	FocusDistance float32 // world-space distance from camera (default 8)
	Aperture      float32 // blur strength multiplier (default 0.04)
	MaxBlur       float32 // max blur radius in pixels (default 8)
}

func (DOF) isPostEffect() {}

// Reserved. CustomPostStage names the stage an author wants for a CustomPost pass. It is
// recorded in the lowered post effect (see CustomPostIR.Stage), but no renderer
// reads it: the browser backends (WebGPU, WebGL2) and the native renderer all
// run a CustomPost where it is declared in the post-effect list, so Stage does
// not move a pass.
type CustomPostStage string

const (
	// CustomPostBeforeTonemap is the value recorded when Stage is empty. It does
	// not place the pass before tonemap; declare the pass before Tonemap to
	// run it there.
	CustomPostBeforeTonemap CustomPostStage = "beforeTonemap"
	// CustomPostAfterTonemap is recorded as given. It does not place the pass
	// after tonemap; declare the pass after Tonemap to run it there.
	CustomPostAfterTonemap CustomPostStage = "afterTonemap"
)

// CustomPost inserts a user-authored Selena post-process pass into the
// post-effect chain. The Selena post contract (WGSL fullscreen triangle via
// @builtin(vertex_index), entries vertexMain/fragmentMain, @group(0) bindings
// 0-4 sceneColor/sceneColorSampler/sceneDepth/sceneDepthSampler/UserUniforms)
// is emitted by selena materials with kind "post".
//
// Ordering: the browser backends (WebGPU and WebGL2) and the native renderer
// run post effects, custom passes included, in the order they are declared.
// Stage does not change that order; no renderer reads it. Declare a custom
// pass before or after Tonemap to choose which side of it the pass runs on.
// On the browser backends (WebGPU and WebGL2), a live uniform patch for a named
// pass changes its uniforms without rebuilding the pass or the chain.
//
// On failure (shader validation error, unsupported platform) the pass becomes
// an identity passthrough rather than aborting the frame.
type CustomPost struct {
	// Name is a stable identifier for diagnostics and pipeline caching.
	Name     string
	Material *CustomMaterial
	// Uniforms holds per-frame uniform overrides. Merged with the material's
	// own defaults; keys match the Selena param names.
	Uniforms map[string]any
	// DOMRegions binds DOM element geometry into this custom post pass.
	// Rect and Meta uniforms use vec4 slots:
	// Rect = (centerX, centerY, halfW, halfH)
	// Meta = (cornerRadius, presence, ordinal, flags)
	DOMRegions CustomPostDOMRegions
	// Reserved. Stage is recorded in the lowered post effect but no renderer reads it, so
	// it does not move the pass: position in the post-effect list decides the
	// order on every backend. Empty and "beforeTonemap" lower to the same value.
	Stage CustomPostStage
	// MaterialAnims animates this pass's material uniforms over time.
	// See Mesh.MaterialAnims. Tracks target "post:"+Name, so Name must be
	// non-empty for the anims to lower.
	MaterialAnims []MaterialUniformAnim
}

func (CustomPost) isPostEffect() {}

// DOMRegionUniforms names the uniforms patched by a CustomPost DOMRegions
// tracker. Empty Count and Aspect names fall back to regionCount and
// regionAspect. Rect and Meta are printf-style slot patterns with exactly one
// %d. Empty patterns fall back to region%dRect and region%dMeta.
type DOMRegionUniforms struct {
	Count  string
	Aspect string
	Rect   string
	Meta   string
}

// CustomPostDOMRegionBoundsMode selects how DOM regions bound a CustomPost
// pass. The zero value keeps the pass full-frame.
type CustomPostDOMRegionBoundsMode string

const (
	// CustomPostDOMRegionBoundsOff keeps current full-frame execution.
	CustomPostDOMRegionBoundsOff CustomPostDOMRegionBoundsMode = ""
	// CustomPostDOMRegionBoundsUnion bounds execution to the visible union
	// of measured DOM regions plus PaddingPx.
	CustomPostDOMRegionBoundsUnion CustomPostDOMRegionBoundsMode = "union"
)

// CustomPostDOMRegionBounds configures optional execution bounds for a
// DOMRegions CustomPost pass. PaddingPx uses CSS pixels.
type CustomPostDOMRegionBounds struct {
	Mode      CustomPostDOMRegionBoundsMode
	PaddingPx float64
}

// CustomPostDOMRegions configures browser-side DOM measurement for a
// CustomPost pass. Max defaults to 8 and is capped at 16.
type CustomPostDOMRegions struct {
	Selector string
	Max      int
	Uniforms DOMRegionUniforms
	Bounds   CustomPostDOMRegionBounds
}

// FXAA applies fast approximate anti-aliasing (the FXAA 3.11 quality
// preset) as a full-resolution pass.
//
// Post-processing renders the scene into an offscreen HDR framebuffer
// before compositing to the canvas, which defeats hardware MSAA — once any
// PostEffect is present, Props.MSAASamples no longer smooths the presented
// image. FXAA is how a post-FX scene gets edge smoothing back without a
// second full-scene MSAA-resolve render, and it is cheap enough to run at
// full pass resolution (unlike Bloom, which should run reduced).
//
// FXAA has no tunable fields — it is a fixed pass. Always place it LAST in
// Effects: it edge-searches the final tonemapped/graded LDR image via
// green-channel luma, so running it before Tonemap would search HDR data
// and search wrong.
type FXAA struct{}

func (FXAA) isPostEffect() {}

// SMAA is morphological edge anti-aliasing with no frame history: it finds
// colour edges, rebuilds the silhouette line each edge stair implies and blends
// each edge pixel with its neighbour by the area that line covers. Long, nearly
// horizontal or vertical edges (yard lines, numerals, thin bars) come out
// smoother than with FXAA, and text and texture interiors stay sharp. It has no
// history, so cuts and new objects never ghost; it cannot recover detail smaller
// than a pixel (TAA can).
//
// Thin strokes under oblique minification (receding sidelines, yard hashes)
// average down to a subpixel luma step that oscillates across a pan: at the
// classic 0.1 threshold a roughly 12%-coverage white-on-turf line (~0.066
// luma step) drops out of the edge pass and pops back in as coverage shifts.
// ThinLineSMAA lowers the threshold to 0.05 and extends the along-edge walk
// to the 32-pixel cap so such lines stay continuous; only edge pixels are
// blended, so high-contrast text and numeral edges — already far above
// either threshold — are unaffected. The zero value now takes the same
// 0.05 / 32 defaults, so thin lines stay continuous by default; raise
// Threshold or lower MaxSearchSteps for texture-rich scenes that need the
// stricter edge pass.
//
// Place it LAST, after Tonemap, instead of FXAA or TAA. It runs three passes
// (edges, blend weights, blend) from its own on-demand chunk; a scene without
// SMAA loads no SMAA code and runs no SMAA pass. FXAA stands in until the
// chunk arrives. Zero fields take the defaults.
type SMAA struct {
	Threshold      float32 // luma edge threshold, 0.02..0.5 (default 0.05)
	MaxSearchSteps int     // pixels searched each way along an edge, 4..32 (default 32)
	CornerRounding float32 // share of the rounding kept at a sharp corner, 0..1 (default 0.25)
}

func (SMAA) isPostEffect() {}

// ThinLineSMAA returns the SMAA settings for scenes dominated by thin
// high-contrast strokes at glancing angles — field lines, yard hashes,
// railings — under perspective minification. See the SMAA doc for the
// coverage model behind the numbers. These are now also the zero-value
// defaults; the explicit form retains the intent if the defaults change.
func ThinLineSMAA() SMAA {
	return SMAA{Threshold: 0.05, MaxSearchSteps: 32, CornerRounding: 0.25}
}

// TAA accumulates jittered frames with depth reprojection and neighborhood clamping.
// Place one TAA last, replacing FXAA, and admit "taa" only on quality rungs with
// frame headroom. WebGL2 needs float targets and a depth copy; other paths use
// FXAA. Camera cuts, resize, quality changes, and long frame gaps reset history.
type TAA struct {
	HistoryWeight  float32 // history contribution, 0..0.95 (default 0.9)
	ClampGamma     float32 // neighborhood variance bound, 0.5..3 (default 1)
	DepthThreshold float32 // relative depth rejection tolerance (default 0.01)
	Upscale        bool    // reconstruct to canvas resolution on supported WebGPU post chains
	// TrackInstances retains instance transforms for motion vectors. Blended
	// movers mark a reactive mask to reduce history. The default is false.
	TrackInstances bool
}

func (TAA) isPostEffect() {}

// GameplayPostFX returns a post-processing chain sized for 60fps skinned
// gameplay: half-resolution Bloom with a conservative threshold (so only
// emissive/specular hot spots bloom, not general geometry), ACES Tonemap,
// and a chain-end FXAA pass for edge anti-aliasing.
//
// Budget intent: this is deliberately the minimum chain that still buys
// "glow + clean edges" for active play — 1 bloom bright-pass + 2 separable
// blurs + 1 composite (all at half of the already-720p-capped resolution
// via Bloom.Scale), 1 tonemap pass, and 1 full-res FXAA pass. It
// intentionally omits SSAO, DOF, ColorGrade, and Vignette: those are
// cinematic/static-page effects that cost more passes than a 60fps frame
// budget can absorb alongside skinned-mesh rendering. Compose your own
// richer chain (SSAO+Bloom+Tonemap+ColorGrade+Vignette) for menus,
// portraits, and other static pages instead of reusing this preset there.
func GameplayPostFX() PostFX {
	return PostFX{
		MaxPixels: PostFXMaxPixels720p,
		Effects: []PostEffect{
			Bloom{Threshold: 0.92, Strength: 0.35, Radius: 6, Scale: 0.5},
			Tonemap{Mode: TonemapACES, Exposure: 1.0},
			FXAA{},
		},
	}
}

// resolveMaxPixels normalizes the field for IR emission. Zero or negative
// values become the default 1080p cap; positive values pass through.
func (p PostFX) resolveMaxPixels() int {
	if p.MaxPixels <= 0 {
		return PostFXMaxPixels1080p
	}
	return p.MaxPixels
}

// migrateEnvironmentTonemap implements backwards compatibility for the
// pre-PostFX Environment.ToneMapping / Environment.Exposure fields. When
// those fields are set and the existing PostFX chain does NOT already
// include a Tonemap effect, this returns a Tonemap effect to prepend.
//
// Returns nil if no synthesis is needed (no legacy fields, or user already
// declared a Tonemap explicitly).
func migrateEnvironmentTonemap(env Environment, existing []PostEffectIR) PostEffectIR {
	if env.ToneMapping == "" && env.Exposure == 0 {
		return nil
	}
	for _, e := range existing {
		if _, isTonemap := e.(TonemapIR); isTonemap {
			return nil
		}
	}
	mode := env.ToneMapping
	if mode == "" {
		mode = "aces"
	}
	exposure := env.Exposure
	if exposure == 0 {
		exposure = 1.0
	}
	return TonemapIR{Mode: mode, Exposure: exposure, Environment: true}
}

// GodRays adds depth-occluded radial sun scattering before bloom and tonemap.
// The sun is the physical sky's when Environment.Sky is one; otherwise it is
// the first directional light, whose colour the shafts take.
type GodRays struct {
	Intensity float32 `json:"intensity,omitempty"` // 0..2; default 0.18
	Decay     float32 `json:"decay,omitempty"`     // 0..1; default 0.96
	Density   float32 `json:"density,omitempty"`   // 0..2; default 0.9
	Samples   int     `json:"samples,omitempty"`   // 8..64; default 32
}

func (GodRays) isPostEffect() {}

// Grain adds a stable, subtle display-space film grain. Place after Tonemap.
type Grain struct {
	Intensity float32 `json:"intensity,omitempty"` // 0..0.1; default 0.015
}

func (Grain) isPostEffect() {}
