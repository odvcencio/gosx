package bundle

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"sync"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/csscolor"
	"m31labs.dev/gosx/render/compute"
	"m31labs.dev/gosx/render/gpu"
)

// shadowMapSize is the square resolution of each shadow-map layer.
// 2048² per layer × 4 layers (3 cascades and the static layer) = ~64 MB of depth
// memory on depth32float.
const shadowMapSize = 2048

// cascadeCount is the number of shadow cascades, fixed at three.
//
// Making it variable needs runtime-sized bind-group arrays, a variable shadow
// texture layer count, a variable scene uniform layout, and a WGSL constant.
// Two cascades would save a whole shadow pass every frame, so the question is
// whether two serve a typical scene.
//
// They do not. TestThreeCascadesBeatTwoOnNearFieldResolution measures it: two
// cascades stretch the near cascade over the first third of the view range
// instead of the first fifth, which coarsens every shadow texel within about 20
// units of the camera by half again. Shadows are looked at close up, so that is
// the wrong place to spend the saving. Three stays.
const cascadeCount = 3

// Renderer consumes engine.RenderBundle values and issues draw calls against
// a gpu.Device. One Renderer instance serves one canvas / one engine runtime.
// Not safe for concurrent use.
type Renderer struct {
	materialDiagnostics materialDiagnosticsCache
	unsupported         unsupportedDiagnostics
	placeholders        []engine.RenderDiagnostic

	device        gpu.Device
	surface       gpu.Surface
	surfaceFormat gpu.TextureFormat
	depthFormat   gpu.TextureFormat
	srgbColors    bool

	// Render-coupled compute extension (M0): external passes plus the
	// per-frame bus of resources they publish for later passes to consume.
	externalPasses []compute.ExternalComputePass
	published      map[string]compute.GPUResource
	frame          uint64

	// Pipelines created once and reused across frames.
	unlitPipeline gpu.RenderPipeline
	decalLayer
	contactLayer
	subsurfaceLayer
	glassLayer
	weightedLayer
	overlayLayer
	smaaLayer
	rayLayer
	blendedLayer
	reflectionLayer
	occlusionLayer
	toneLayer
	worldLineLayer
	wideLineLayer
	temporalLayer
	motionBlurLayer
	finishLayer
	skyLayer
	pointLayer
	spriteLayer
	labelLayer
	unlitBGLayout            gpu.BindGroupLayout
	litPipeline              gpu.RenderPipeline
	litBGLayout              gpu.BindGroupLayout
	litMaterialLayout        gpu.BindGroupLayout
	skinnedLitPipeline       gpu.RenderPipeline
	skinnedLitBGLayout       gpu.BindGroupLayout
	skinnedLitMaterialLayout gpu.BindGroupLayout
	skinnedPaletteLayout     gpu.BindGroupLayout
	surfacePipelines         map[string]gpu.RenderPipeline
	surfaceBGLayouts         map[string]gpu.BindGroupLayout
	surfaceMaterialLayouts   map[string]gpu.BindGroupLayout
	surfaceBindGrps          map[string]gpu.BindGroup
	worldLinePipeline        gpu.RenderPipeline
	worldLineBGLayout        gpu.BindGroupLayout
	worldLineBindGrp         gpu.BindGroup
	shadowPipeline           gpu.RenderPipeline
	shadowBGLayout           gpu.BindGroupLayout
	shadowMaskPipeline       gpu.RenderPipeline
	shadowMaskLayout         gpu.BindGroupLayout
	shadowMaskGroups         [shadowLayerCount]gpu.BindGroup

	// Scene uniforms (viewProj + 3 lightViewProjs + camera + light + env).
	sceneUniformBuf gpu.Buffer
	// Scene light array. litWGSL reads it as a runtime-sized storage array, so
	// no compile-time light cap exists. The buffer grows by doubling and never
	// shrinks, because a scene that once held many lights normally holds them
	// again on the next frame.
	lightStorageBuf gpu.Buffer
	lightStorageCap int
	rectTableBuf    gpu.Buffer // see ensureRectTable
	rectTableSize   int
	// Shadow-pass uniforms: one buffer per cascade, each holding the
	// cascade's lightViewProj (64 bytes). Separate bind groups per buffer.
	shadowUniformBufs [shadowLayerCount]gpu.Buffer
	shadowBindGrps    [shadowLayerCount]gpu.BindGroup

	// Per-pipeline bind groups.
	unlitBindGrp      gpu.BindGroup
	litBindGrp        gpu.BindGroup
	skinnedLitBindGrp gpu.BindGroup

	// Main-pass depth attachment, resized lazily to surface.
	depthTex    gpu.Texture
	depthView   gpu.TextureView
	depthWidth  int
	depthHeight int

	// Cascaded shadow map: one 3-layer depth texture array. Per-cascade
	// layer views are used as depth render targets in the shadow passes; the
	// full-array view is bound in the lit main pass for sampling.
	shadowTex        gpu.Texture
	shadowArrayView  gpu.TextureView
	shadowLayerViews [shadowLayerCount]gpu.TextureView
	shadowSampler    gpu.Sampler
	// local holds the shadow maps of the other lights.
	local localShadows
	// shadowCascadesClear is true when the last submitted shadow pass drew
	// nothing, so every cascade still holds the far-plane clear value. Only then
	// may recordShadowPass skip a caster-free frame. It starts false, so the
	// first such frame still runs the pass once and clears.
	shadowCascadesClear bool
	shadowPCF           bool
	// staticShadowDrawn and staticShadowKey record the static layer's last
	// pass: it is drawn again only when the key changes. staticShadowActive is
	// true while the current frame has a static layer, and staticShadowPassCount
	// counts the passes drawn since construction.
	staticShadowDrawn     bool
	staticShadowKey       uint64
	staticShadowActive    bool
	staticShadowPassCount uint64

	// Shared material texture sampler (separate from the comparison sampler
	// used for shadows; this one does anisotropic color lookup).
	materialSampler gpu.Sampler
	// panoramaSampler wraps around an equirectangular image and stops at its poles.
	panoramaSampler gpu.Sampler
	// 1x1 white fallback texture bound when a material has no Texture URL.
	fallbackTexture     *textureResources
	fallbackCubeTexture *textureResources
	imageProbes         imageProbes
	// probeSets counts how often imageProbes was filled.
	probeSets       int
	envBindGroupKey string

	// GPU-driven culling pipeline + layout. Per-mesh resources live in
	// cullCache.
	cullPipeline gpu.ComputePipeline
	cullBGLayout gpu.BindGroupLayout

	// Post-FX present pipeline + HDR intermediate. The main pass writes
	// to hdrTex; the present pass tone-maps that into the swap chain.
	presentPipeline gpu.RenderPipeline
	presentBGLayout gpu.BindGroupLayout
	presentBindGrp  gpu.BindGroup
	presentSampler  gpu.Sampler
	fxaaPipeline    gpu.RenderPipeline
	fxaaBGLayout    gpu.BindGroupLayout
	fxaaBindGrp     gpu.BindGroup
	hdrFormat       gpu.TextureFormat
	hdrTex          gpu.Texture
	hdrView         gpu.TextureView
	hdrWidth        int
	hdrHeight       int
	postFXTex       gpu.Texture
	postFXView      gpu.TextureView
	postFXWidth     int
	postFXHeight    int

	// R4 GPU picking: per-pixel object ID as a second color attachment on
	// the main pass + the async readback state that ties QueuePick to the
	// copy-to-buffer + map-async sequence.
	idBufferTex  gpu.Texture
	idBufferView gpu.TextureView
	pickMu       sync.Mutex
	pendingPick  *pickRequest
	retiredPicks []*pickRequest
	// pickSpans maps runs of pick IDs back to bundle entries. Frame refreshes
	// it with no allocation; a queued pick snapshots it. The renderer no longer
	// builds a per-instance result map every frame.
	pickSpans        []pickSpan
	pickBases        []uint32
	objectPickBases  []uint32
	surfacePickBases []uint32

	// Bloom chain (bright-pass + 2 blur passes → composited into present).
	brightPipeline                    gpu.RenderPipeline
	brightBGLayout                    gpu.BindGroupLayout
	blurPipeline                      gpu.RenderPipeline
	blurBGLayout                      gpu.BindGroupLayout
	bloom                             *bloomResources
	brightSourceKey, presentSourceKey string

	// Native depth-backed post-FX run in HDR before bloom/present.
	dofPipeline        gpu.RenderPipeline
	dofBGLayout        gpu.BindGroupLayout
	vignettePipeline   gpu.RenderPipeline
	vignetteBGLayout   gpu.BindGroupLayout
	colorGradePipeline gpu.RenderPipeline
	colorGradeBGLayout gpu.BindGroupLayout
	nativePostFX       *nativePostFXResources
	// Retain only pipelines and failed compilations referenced by the active chain.
	customPostCache map[nativePostKey]*nativeCustomPostResources

	// Compute-particle pipelines. Per-system resources live in particleCache.
	particleUpdatePipeline gpu.ComputePipeline
	particleUpdateBGLayout gpu.BindGroupLayout
	particleRenderPipeline gpu.RenderPipeline
	particleRenderBGLayout gpu.BindGroupLayout

	// Override kernel config stored from New so buildParticlePipelines can use
	// it without plumbing cfg through every call site.
	particleOverrideWGSL       string
	particleOverrideEntryPoint string

	// Per-system authored render pipelines keyed by content hash. Built lazily
	// when a bundle entry carries RenderVertexWGSL/RenderFragmentWGSL.
	particleRenderOverrideCache map[particleRenderOverrideKeyStruct]*particleRenderOverride
	// Failed authored render keys — avoid re-attempting broken shaders.
	particleRenderOverrideFailed map[particleRenderOverrideKeyStruct]bool

	// cascadeLambda blends the logarithmic and uniform cascade split schedules.
	// Set from Config.ShadowCascadeLambda at construction.
	cascadeLambda float32

	// Tracks the previous frame's time for particle dt integration.
	lastFrameTime    float64
	hasLastFrameTime bool
	// frameDtRaw is the unclamped interval ending at the frame in progress;
	// stats record it while particle integration consumes the clamped dt.
	frameDtRaw float64

	// Frame stats + device-lost state. Populated on every Frame call.
	stats frameStatsRecorder

	// Caches keyed by identity strings, reused across frames.
	passCache map[string]*passResources
	// transientPasses holds buffers allocated for unkeyed passes during the
	// frame in progress. They are released after submission (or at the next
	// frame / Destroy when a frame was abandoned), because the cache never
	// owns them.
	transientPasses    []*passResources
	primitiveCache     map[string]*primitiveResources
	meshVerticesCache  map[uint64]*meshVerticesResources
	objectMeshCache    map[string]*objectMeshResources
	surfaceCache       map[string]*surfaceResources
	worldLineCache     *worldLineResources
	materialCache      map[materialFingerprint]*materialResources
	textureCache       map[string]*textureResources
	layerMapStacks     map[string]*layerMapStack
	cullCache          map[string]*cullResources
	particleCache      map[string]*particleResources
	skinCache          map[string]*skinResources
	bonePalettes       map[string]*BonePalette
	defaultBonePalette *BonePalette

	// Per-slot cache for the bundle's InstancedMeshes. prepareMeshStates fills
	// it once per frame; the cull pass, the shadow passes, and the main pass all
	// read from it instead of recomputing cache keys and materials.
	meshStates []meshFrameState

	// materialFPs memoizes one material fingerprint per bundle material index
	// for the frame in progress. Many meshes normally share few materials.
	materialFPs materialFingerprintMemo

	// Reusable encode buffers. Every queue write copies its input, so one
	// buffer per payload shape is enough and a steady-state frame allocates
	// nothing for uniform or instance packing.
	instanceEncodeScratch []byte
	// lightRecords and lightEncodeScratch hold the packed scene lights for the
	// frame in progress. Both only grow, so a steady-state frame allocates
	// nothing for the light array.
	lightRecords         []packedLight
	lightEncodeScratch   []byte
	lastLightBytes       []byte
	sceneUniformScratch  [sceneUniformSize]byte
	shadowUniformScratch [64]byte
	lastShadowUniforms   [shadowLayerCount][64]byte
	lastShadowValid      [shadowLayerCount]bool
	cullUniformScratch   [cullUniformSize]byte
	drawArgsScratch      [16]byte

	// Reusable render-pass attachment records. WebGPU consumes a pass
	// descriptor when the pass begins, so one set per pass shape avoids a slice
	// allocation on every frame.
	mainColorAttachments  [2]gpu.RenderPassColorAttachment
	mainDepthAttachment   gpu.RenderPassDepthStencilAttachment
	shadowDepthAttachment [shadowLayerCount]gpu.RenderPassDepthStencilAttachment
	// postAttachments holds the single color attachment of every fullscreen
	// post pass. Each pass owns its own slot, so a descriptor stays valid for
	// the whole life of its pass.
	postAttachments [postPassSlotCount]gpu.RenderPassColorAttachment
	// vec4Scratch backs vec4Bytes. Every post-FX uniform block is one vec4.
	vec4Scratch [16]byte
	// submitScratch carries the frame's single command buffer into Submit
	// without building a variadic slice.
	submitScratch [1]gpu.CommandBuffer
}

// postPassSlot names one fullscreen post pass. Each slot owns a reusable color
// attachment record in Renderer.postAttachments.
type postPassSlot int

const (
	postSlotBloomBright postPassSlot = iota
	postSlotBloomBlurH
	postSlotBloomBlurV
	postSlotPresentCompose
	postSlotFXAA
	postSlotNativeEffect
	postSlotDecals
	postSlotTemporal
	postSlotTemporalStore
	postSlotReflectionHits
	postSlotOcclusionGather
	postSlotOcclusionBlend
	postSlotSMAAEdges
	postSlotSMAAWeights
	postSlotRays
	postSlotMotionBlur
	postSlotMotionBlurTiles
	postSlotMotionBlurNeighbors
	postPassSlotCount
)

// postColorAttachments fills one slot with a clear-then-store color attachment
// and returns it as a one-element slice. The slice header points at Renderer
// memory, so no frame allocates for it.
func (r *Renderer) postColorAttachments(slot postPassSlot, view gpu.TextureView) []gpu.RenderPassColorAttachment {
	r.postAttachments[slot] = gpu.RenderPassColorAttachment{
		View:       view,
		LoadOp:     gpu.LoadOpClear,
		StoreOp:    gpu.StoreOpStore,
		ClearValue: gpu.Color{R: 0, G: 0, B: 0, A: 1},
	}
	return r.postAttachments[slot : slot+1]
}

// vec4Bytes packs four floats into a Renderer-owned 16-byte buffer and returns
// it. WriteBuffer copies its input, so one buffer serves every post-FX uniform
// write in a frame.
func (r *Renderer) vec4Bytes(x, y, z, w float32) []byte {
	out := r.vec4Scratch[:]
	binary.LittleEndian.PutUint32(out[0:4], math.Float32bits(x))
	binary.LittleEndian.PutUint32(out[4:8], math.Float32bits(y))
	binary.LittleEndian.PutUint32(out[8:12], math.Float32bits(z))
	binary.LittleEndian.PutUint32(out[12:16], math.Float32bits(w))
	return out
}

// vec4Cache remembers the last vec4 written to one uniform buffer.
// writeVec4IfChanged uses it to skip repeat uploads: post-FX settings hold
// still across frames, so the repeat write is pure overhead.
type vec4Cache struct {
	value [4]float32
	valid bool
}

func (r *Renderer) writeVec4IfChanged(cache *vec4Cache, buf gpu.Buffer, x, y, z, w float32) {
	if buf == nil {
		return
	}
	next := [4]float32{x, y, z, w}
	if cache.valid && cache.value == next {
		return
	}
	cache.value = next
	cache.valid = true
	r.device.Queue().WriteBuffer(buf, 0, r.vec4Bytes(x, y, z, w))
}

// passResources holds the per-pass GPU buffers for a cached RenderPassBundle.
type passResources struct {
	positions   gpu.Buffer
	colors      gpu.Buffer
	vertexCount int
}

// primitiveResources holds GPU vertex buffers for one instanced-mesh Kind.
// Uploaded once and reused across frames.
type primitiveResources struct {
	positions   gpu.Buffer
	colors      gpu.Buffer
	normals     gpu.Buffer
	uvs         gpu.Buffer
	vertexCount int
}

type objectMeshResources struct {
	shadowMask   gpu.BindGroup // borrowed from the current material
	positions    gpu.Buffer
	colors       gpu.Buffer
	normals      gpu.Buffer
	uvs          gpu.Buffer
	instance     gpu.Buffer
	positionLen  int
	colorLen     int
	normalLen    int
	uvLen        int
	instanceLen  int
	vertexCount  int
	posHash      uint64
	colorHash    uint64
	normalHash   uint64
	uvHash       uint64
	instanceHash uint64
	haveHashes   bool
}

type surfaceResources struct {
	positions   gpu.Buffer
	uvs         gpu.Buffer
	pickIDs     gpu.Buffer
	positionLen int
	uvLen       int
	pickIDLen   int
	vertexCount int
	posHash     uint64
	uvHash      uint64
	pickIDHash  uint64
	haveHashes  bool
}

type worldLineResources struct {
	positions   gpu.Buffer
	colors      gpu.Buffer
	positionLen int
	colorLen    int
	vertexCount int
	posHash     uint64
	colorHash   uint64
	haveHashes  bool
}

type skinResources struct {
	joints   gpu.Buffer
	weights  gpu.Buffer
	bindPose gpu.Buffer
}

// Config configures a Renderer.
type Config struct {
	// Device is the GPU device to draw on. Required.
	Device gpu.Device
	// Surface is the render surface (typically a canvas). Required.
	Surface gpu.Surface
	// SRGBColors decodes authored base colors before lighting and presents
	// sRGB on unorm SDR surfaces. Use it for browser-compatible SDR output.
	SRGBColors bool
	// Fonts are the faces that the labels of a scene may name. Other families
	// draw with the built-in Go fonts.
	Fonts []Font
	// ShadowPCF applies the Scene3D browser's four-tap directional shadow
	// filter and view-depth cascade blending. The zero value uses a single
	// hardware comparison.
	ShadowPCF bool
	// HDRFormat overrides automatic HDR intermediate selection when set.
	HDRFormat gpu.TextureFormat
	// HDRMemoryBudgetBytes controls automatic HDR format selection. Zero uses
	// the renderer default budget.
	HDRMemoryBudgetBytes int
	// ExternalComputePasses are render-coupled compute passes contributed from
	// outside the renderer (e.g. Elio-generated kernels). They run at their
	// declared PassPhase within Frame() and may publish bus resources for the
	// draw to consume.
	ExternalComputePasses []compute.ExternalComputePass

	// ShadowCascadeLambda blends the two cascade split schedules. 0 gives
	// uniform splits, which spend shadow resolution far from the camera. 1 gives
	// logarithmic splits, which spend it close to the camera and leave the far
	// cascade coarse. nil selects 0.5, the same default the JavaScript WebGL
	// backend uses, so both renderers place their cascade edges alike.
	//
	// Reach for this when a scene's near shadows read soft: a camera with a very
	// small near plane pushes the uniform term high, and a larger lambda pulls
	// the first cascade back in.
	ShadowCascadeLambda *float64

	// ParticleUpdateWGSL is an optional replacement for the built-in particle
	// integrator kernel. When non-empty the renderer compiles and uses it for
	// all particle-update dispatches. The kernel must expose the same buffer
	// and uniform binding contract as the built-in (binding 0: uniforms,
	// binding 1: particle storage). If empty the built-in kernel is used.
	ParticleUpdateWGSL string
	// ParticleUpdateEntryPoint is the entry-point name for ParticleUpdateWGSL.
	// Ignored when ParticleUpdateWGSL is empty. Defaults to "main" when
	// ParticleUpdateWGSL is set but this field is left empty.
	ParticleUpdateEntryPoint string
}

// New constructs a Renderer, building all pipelines, uniform buffers, and the
// shadow map up-front so the first Frame call just issues draw commands.
func New(cfg Config) (*Renderer, error) {
	if cfg.Device == nil {
		return nil, errors.New("bundle.New: device is required")
	}
	if cfg.Surface == nil {
		return nil, errors.New("bundle.New: surface is required")
	}
	hdrFormat := cfg.HDRFormat
	if hdrFormat == gpu.FormatUndefined {
		hdrFormat = selectHDRFormat(cfg.Device, cfg.HDRMemoryBudgetBytes)
	} else if !gpu.TextureFormatSupported(cfg.Device, hdrFormat) {
		return nil, fmt.Errorf("bundle.New: HDR format %v is not supported by device", hdrFormat)
	}
	r := &Renderer{
		reflectionLayer:              reflectionLayer{normals: normalsTarget()},
		subsurfaceLayer:              subsurfaceLayer{strengths: strengthsTarget()},
		device:                       cfg.Device,
		surface:                      cfg.Surface,
		surfaceFormat:                cfg.Device.PreferredSurfaceFormat(),
		depthFormat:                  gpu.FormatDepth24Plus,
		srgbColors:                   cfg.SRGBColors,
		shadowPCF:                    cfg.ShadowPCF,
		hdrFormat:                    hdrFormat,
		surfacePipelines:             make(map[string]gpu.RenderPipeline),
		surfaceBGLayouts:             make(map[string]gpu.BindGroupLayout),
		surfaceMaterialLayouts:       make(map[string]gpu.BindGroupLayout),
		surfaceBindGrps:              make(map[string]gpu.BindGroup),
		passCache:                    make(map[string]*passResources),
		primitiveCache:               make(map[string]*primitiveResources),
		objectMeshCache:              make(map[string]*objectMeshResources),
		surfaceCache:                 make(map[string]*surfaceResources),
		materialCache:                make(map[materialFingerprint]*materialResources),
		textureCache:                 make(map[string]*textureResources),
		cullCache:                    make(map[string]*cullResources),
		externalPasses:               cfg.ExternalComputePasses,
		published:                    make(map[string]compute.GPUResource),
		particleOverrideWGSL:         cfg.ParticleUpdateWGSL,
		particleOverrideEntryPoint:   cfg.ParticleUpdateEntryPoint,
		particleCache:                make(map[string]*particleResources),
		particleRenderOverrideCache:  make(map[particleRenderOverrideKeyStruct]*particleRenderOverride),
		particleRenderOverrideFailed: make(map[particleRenderOverrideKeyStruct]bool),
		skinCache:                    make(map[string]*skinResources),
		bonePalettes:                 make(map[string]*BonePalette),
		cascadeLambda:                resolveCascadeLambda(cfg.ShadowCascadeLambda),
	}
	r.materialDiagnostics.bindDevice(cfg.Device)
	if err := r.buildUniformBuffers(); err != nil {
		return nil, err
	}
	if err := r.buildShadowResources(); err != nil {
		return nil, err
	}
	if err := r.buildMaterialSampler(); err != nil {
		return nil, err
	}
	if _, err := r.ensureFallbackTexture(); err != nil {
		return nil, err
	}
	if err := r.buildUnlitPipeline(); err != nil {
		return nil, err
	}
	if err := r.buildLitPipeline(); err != nil {
		return nil, err
	}
	if err := r.buildSkinnedLitPipeline(); err != nil {
		return nil, err
	}
	if err := r.buildSurfacePipelines(); err != nil {
		return nil, err
	}
	if err := r.buildWorldLinePipeline(); err != nil {
		return nil, err
	}
	if err := r.buildDefaultBonePalette(); err != nil {
		return nil, err
	}
	if err := r.buildShadowPipeline(); err != nil {
		return nil, err
	}
	if err := r.buildCullPipeline(); err != nil {
		return nil, err
	}
	if err := r.buildPresentSampler(); err != nil {
		return nil, err
	}
	if err := r.buildPresentPipeline(); err != nil {
		return nil, err
	}
	if err := r.registerFonts(cfg.Fonts); err != nil {
		return nil, err
	}
	if err := r.buildFXAAPipeline(); err != nil {
		return nil, err
	}
	if err := r.buildBloomPipelines(); err != nil {
		return nil, err
	}
	if err := r.buildNativePostFXPipelines(); err != nil {
		return nil, err
	}
	if err := r.buildParticlePipelines(); err != nil {
		return nil, err
	}
	if err := r.buildBindGroups(); err != nil {
		return nil, err
	}
	// Subscribe to device-loss events so Frame can short-circuit once the
	// backend reports that the GPU context is gone.
	cfg.Device.OnLost(func(reason, message string) {
		r.stats.markLost(reason, message)
	})
	return r, nil
}

// Stats returns a snapshot of the renderer's frame timing + device health.
// Host apps typically call this every 10–30 frames to drive a perf panel.
func (r *Renderer) Stats() FrameStats {
	return r.stats.snapshot()
}

// Destroy releases all GPU resources owned by the Renderer. The device is
// not destroyed — callers retain ownership.
func (r *Renderer) Destroy() {
	r.releaseTransientPassBuffers()
	for _, p := range r.passCache {
		destroyPassResources(p)
	}
	r.passCache = nil
	for _, p := range r.primitiveCache {
		destroyPrimitiveResources(p)
	}
	r.primitiveCache = nil
	for _, m := range r.meshVerticesCache {
		destroyPrimitiveResources(&m.primitiveResources)
	}
	r.meshVerticesCache = nil
	for _, p := range r.objectMeshCache {
		destroyObjectMeshResources(p)
	}
	r.objectMeshCache = nil
	for _, s := range r.surfaceCache {
		destroySurfaceResources(s)
	}
	r.surfaceCache = nil
	destroyWorldLineResources(r.worldLineCache)
	r.worldLineCache = nil
	for _, m := range r.materialCache {
		if m != nil && m.buf != nil {
			m.buf.Destroy()
		}
		if m != nil && m.bindGroup != nil {
			m.bindGroup.Destroy()
		}
		if m != nil && m.skinnedBindGroup != nil {
			m.skinnedBindGroup.Destroy()
		}
		if m != nil && m.shadowMask != nil {
			m.shadowMask.Destroy()
		}
		for _, bg := range m.surfaceBindGroups {
			if bg != nil {
				bg.Destroy()
			}
		}
	}
	r.materialCache = nil
	for _, tx := range r.textureCache {
		if tx != nil && tx.tex != nil {
			tx.tex.Destroy()
		}
	}
	r.textureCache = nil
	for _, stack := range r.layerMapStacks {
		stack.tex.Destroy()
	}
	r.layerMapStacks = nil
	for _, c := range r.cullCache {
		destroyCullResources(c)
	}
	r.cullCache = nil
	// meshStates hold pointers into the caches just released.
	r.meshStates = nil
	if r.cullPipeline != nil {
		r.cullPipeline.Destroy()
	}
	if r.hdrTex != nil {
		r.hdrTex.Destroy()
		r.hdrTex = nil
	}
	if r.postFXTex != nil {
		r.postFXTex.Destroy()
		r.postFXTex = nil
	}
	if r.presentBindGrp != nil {
		r.presentBindGrp.Destroy()
		r.presentBindGrp = nil
	}
	if r.fxaaBindGrp != nil {
		r.fxaaBindGrp.Destroy()
		r.fxaaBindGrp = nil
	}
	if r.idBufferTex != nil {
		r.idBufferTex.Destroy()
		r.idBufferTex = nil
	}
	if r.bloom != nil {
		destroyBloomResources(r.bloom)
		r.bloom = nil
	}
	if r.nativePostFX != nil {
		destroyNativePostFXResources(r.nativePostFX)
		r.nativePostFX = nil
	}
	r.pruneCustomPostPipelines(nil)
	if r.brightPipeline != nil {
		r.brightPipeline.Destroy()
	}
	if r.blurPipeline != nil {
		r.blurPipeline.Destroy()
	}
	if r.dofPipeline != nil {
		r.dofPipeline.Destroy()
	}
	if r.vignettePipeline != nil {
		r.vignettePipeline.Destroy()
	}
	if r.colorGradePipeline != nil {
		r.colorGradePipeline.Destroy()
	}
	if r.presentPipeline != nil {
		r.presentPipeline.Destroy()
	}
	if r.fxaaPipeline != nil {
		r.fxaaPipeline.Destroy()
	}
	for _, p := range r.particleCache {
		destroyParticleResources(p)
	}
	r.particleCache = nil
	for _, s := range r.skinCache {
		destroySkinResources(s)
	}
	r.skinCache = nil
	if r.defaultBonePalette != nil {
		r.DestroyBonePalette(r.defaultBonePalette)
		r.defaultBonePalette = nil
	}
	if r.particleUpdatePipeline != nil {
		r.particleUpdatePipeline.Destroy()
	}
	if r.particleRenderPipeline != nil {
		r.particleRenderPipeline.Destroy()
	}
	if r.fallbackTexture != nil && r.fallbackTexture.tex != nil {
		r.fallbackTexture.tex.Destroy()
		r.fallbackTexture = nil
	}
	if r.fallbackCubeTexture != nil && r.fallbackCubeTexture.tex != nil {
		r.fallbackCubeTexture.tex.Destroy()
		r.fallbackCubeTexture = nil
	}
	if r.depthTex != nil {
		r.depthTex.Destroy()
		r.depthTex = nil
	}
	if r.shadowTex != nil {
		r.shadowTex.Destroy()
		r.shadowTex = nil
	}
	r.destroyLocalShadows()
	r.imageProbes.release()
	if r.sceneUniformBuf != nil {
		r.sceneUniformBuf.Destroy()
	}
	if r.rectTableBuf != nil {
		r.rectTableBuf.Destroy()
		r.rectTableBuf, r.rectTableSize = nil, 0
	}
	if r.lightStorageBuf != nil {
		r.lightStorageBuf.Destroy()
		r.lightStorageBuf = nil
		r.lightStorageCap = 0
		r.lastLightBytes = r.lastLightBytes[:0]
	}
	for i := range r.shadowUniformBufs {
		if group := r.shadowMaskGroups[i]; group != nil {
			group.Destroy()
			r.shadowMaskGroups[i] = nil
		}
		if r.shadowUniformBufs[i] != nil {
			r.shadowUniformBufs[i].Destroy()
		}
		r.lastShadowValid[i] = false
	}
	if r.unlitPipeline != nil {
		r.unlitPipeline.Destroy()
	}
	if r.litPipeline != nil {
		r.litPipeline.Destroy()
	}
	if r.skinnedLitPipeline != nil {
		r.skinnedLitPipeline.Destroy()
	}
	r.destroyDecals()
	r.destroyContacts()
	r.destroySubsurface()
	r.destroyGlass()
	r.destroySMAA()
	r.destroyRays()
	r.destroyMotionBlur()
	r.finish[0].destroy()
	r.finish[1].destroy()
	r.earlyEdges.destroy()
	r.destroyWeighted()
	r.blended.destroy()
	r.depthless.destroy()
	r.depthWriting.destroy()
	for i := range r.overlays {
		r.overlays[i].destroy()
	}
	r.destroyReflections()
	r.destroyOcclusion()
	r.destroyToneCurve()
	for _, pipeline := range r.surfacePipelines {
		if pipeline != nil {
			pipeline.Destroy()
		}
	}
	r.surfacePipelines = nil
	for _, bg := range r.surfaceBindGrps {
		if bg != nil {
			bg.Destroy()
		}
	}
	r.surfaceBindGrps = nil
	r.destroyWorldLineLayer()
	r.destroyWideLines()
	r.destroyTemporal()
	r.destroySky()
	r.destroyPoints()
	r.destroySprites()
	if r.worldLineBindGrp != nil {
		r.worldLineBindGrp.Destroy()
		r.worldLineBindGrp = nil
	}
	if r.worldLinePipeline != nil {
		r.worldLinePipeline.Destroy()
	}
	if r.shadowMaskPipeline != nil {
		r.shadowMaskPipeline.Destroy()
		r.shadowMaskPipeline = nil
	}
	if r.shadowPipeline != nil {
		r.shadowPipeline.Destroy()
	}
}

// Frame renders a bundle to the current surface image. The frame runs:
//
//  1. Cull pass — one compute dispatch per instanced mesh against the camera
//     frustum, plus one per shadow cascade against that cascade's light volume.
//     Each dispatch compacts the survivors and writes indirect draw args.
//  2. Shadow passes — one depth-only pass per cascade, drawing that cascade's
//     compacted casters through DrawIndirect.
//  3. Main pass — color + depth into the HDR target, drawing the camera-frustum
//     survivors through DrawIndirect, with the pick ID buffer as a second
//     colour attachment.
//  4. Post chain — native post-FX, bloom, tone map, then FXAA to the surface.
//
// A steady-state frame allocates nothing on the Go heap. prepareMeshStates
// caches every per-mesh key, resource, and material across frames, and
// recordCullPass compares the instance transforms with the last upload, so
// unchanged geometry costs no upload.
//
// Pre-batched Passes data (legacy) still goes through the unlit pipeline and
// does not cast shadows — R3 revisits this when the pass data grows normals.
func (r *Renderer) Frame(b engine.RenderBundle, width, height int, timeSeconds float64) error {
	// An earlier frame that returned an error abandoned its command buffer
	// without submitting, so its transient pass buffers can go now. A frame
	// that did submit already released them.
	r.releaseTransientPassBuffers()
	// Fast-path out of the frame loop when the device has been lost — the
	// host is responsible for tearing down + rebuilding the Renderer on
	// the next resize or lifecycle event.
	if r.stats.isLost() {
		return gpu.ErrDeviceLost
	}

	if width <= 0 || height <= 0 {
		return nil
	}
	r.frame++
	r.stats.setMaterialFallbacks(r.materialDiagnostics.update(b))
	b = applyNativeAnimations(b, timeSeconds)
	b.PostEffects = r.raysFirst(b)
	r.updatePickSpans(b)
	if err := r.prepareMeshStates(b); err != nil {
		return err
	}
	depthView, err := r.ensureDepth(width, height)
	if err != nil {
		return err
	}

	viewProj, err := r.prepareTemporal(b, computeMVP(b.Camera, width, height), width, height, timeSeconds)
	if err != nil {
		return err
	}
	lightDir, lightColor, ambientColor := resolveDirectionalLight(b)
	skyColor, groundColor := resolveHemisphereAmbient(b)
	// The cascade fit needs the framebuffer aspect. computeMVP applies it to the
	// projection, so a cascade fitted without it covers the wrong volume.
	cascades := computeCascades(b.Camera, lightDir, r.cascadeLambda, float32(width)/float32(height))

	// The light array has to reach the GPU before the scene uniform, because the
	// uniform carries the count the shader loops to.
	var shadowLightIndex int
	r.lightRecords, shadowLightIndex = resolveSceneLights(b, r.lightRecords)
	if err := r.resolveLocalShadows(b, shadowLightIndex); err != nil {
		return err
	}
	if err := r.ensureLightStorage(len(r.lightRecords)); err != nil {
		return err
	}
	if err := r.ensureRectTable(r.lightRecords); err != nil {
		return err
	}
	lightBytes, lightCount := r.lightStorageBytes(r.lightRecords)
	if lightCount > 0 && !bytes.Equal(r.lastLightBytes, lightBytes) {
		r.device.Queue().WriteBuffer(r.lightStorageBuf, 0, lightBytes)
		r.lastLightBytes = append(r.lastLightBytes[:0], lightBytes...)
	}
	if shadowLightIndex >= lightCount {
		shadowLightIndex = -1
	}

	static := r.resolveStaticShadow(b, lightDir, shadowLightIndex)
	r.staticShadowActive = static.active
	var staticParams [4]float32
	if static.active {
		staticParams = [4]float32{1, staticShadowDepthBias, 0, 0}
	}
	staticParams[2], staticParams[3] = weightedSettings(b.PostEffects)
	var shadowPCF float32
	if r.shadowPCF {
		shadowPCF = 1
	}
	var orthographic float32
	if b.Camera.Mode == "orthographic" {
		orthographic = 1
	}
	env, err := r.environment(b.Environment, b.EnvironmentProbes)
	if err != nil {
		return err
	}
	envParams := environmentParams(b.Environment, env)
	glassLevels := glassLevelCount(b, width, height)
	if env.levels != 0 {
		envParams[2], envParams[3] = 0, float32(env.levels)
		ambientColor, skyColor, groundColor = [4]float32{}, [4]float32{}, [4]float32{}
	}
	r.device.Queue().WriteBuffer(r.sceneUniformBuf, 0, r.sceneUniformBytes(sceneUniformBlock{
		viewProj:            viewProj,
		lightViewProjs:      cascades.viewProjs,
		cameraPos:           [4]float32{float32(b.Camera.X), float32(b.Camera.Y), float32(b.Camera.Z), 1},
		lightDir:            [4]float32{lightDir[0], lightDir[1], lightDir[2], float32(glassLevels)},
		lightColor:          lightColor,
		ambientColor:        ambientColor,
		skyColor:            skyColor,
		groundColor:         groundColor,
		cascadeSplits:       cascades.farSplits,
		envParams:           envParams,
		lightParams:         [4]float32{float32(lightCount), float32(shadowLightIndex), shadowPCF, orthographic},
		staticLightViewProj: static.matrix,
		staticParams:        staticParams,
		fogParams:           fogParams(b.Environment),
		displayParams:       r.displayParams(b),
		imageProbes:         r.probeBlock(env, b.EnvironmentProbes),
		wind:                windUniform(b.Environment.Wind, timeSeconds),
		probes:              resolveProbeLight(b, env.levels != 0 || strings.TrimSpace(b.Environment.EnvMap) != ""),
	}))
	for i := 0; i < cascadeCount; i++ {
		putFloat32s(r.shadowUniformScratch[:], cascades.viewProjs[i][:])
		if !r.lastShadowValid[i] || r.lastShadowUniforms[i] != r.shadowUniformScratch {
			r.device.Queue().WriteBuffer(r.shadowUniformBufs[i], 0, r.shadowUniformScratch[:])
			r.lastShadowUniforms[i] = r.shadowUniformScratch
			r.lastShadowValid[i] = true
		}
	}
	if static.active {
		putFloat32s(r.shadowUniformScratch[:], static.matrix[:])
		if !r.lastShadowValid[staticShadowLayer] || r.lastShadowUniforms[staticShadowLayer] != r.shadowUniformScratch {
			r.device.Queue().WriteBuffer(r.shadowUniformBufs[staticShadowLayer], 0, r.shadowUniformScratch[:])
			r.lastShadowUniforms[staticShadowLayer] = r.shadowUniformScratch
			r.lastShadowValid[staticShadowLayer] = true
		}
	}

	// Extract frustum planes once per frame for GPU-driven culling.
	frustum := extractFrustumPlanes(viewProj)

	enc := r.device.CreateCommandEncoder()

	// Render-coupled compute: reset the per-frame bus of published resources.
	for k := range r.published {
		delete(r.published, k)
	}

	// 1) GPU-driven culling: compute pass writes a compacted visible-
	// transforms buffer + indirect draw args per InstancedMesh. It also
	// uploads per-mesh source transforms that the shadow pass binds directly.
	if err := r.recordCullPass(enc, b, frustum, cascades); err != nil {
		return err
	}
	// External render-coupled compute that feeds culling/instancing.
	if err := r.runExternalPasses(enc, compute.PhaseAfterCull); err != nil {
		return err
	}
	if err := r.prepareObjectMeshResources(b); err != nil {
		return err
	}

	// 2) One shadow pass per cascade. Shadow passes intentionally bind the
	// unculled per-mesh transform buffers; a shadow caster outside the main
	// frustum can still cast into it. CSM cascades bound the shadow draw volume
	// on their own.
	//
	// A frame with no caster skips all three passes, but only once the cascades
	// are known clear. Read shadowCascadesClear for why the state is needed.
	casters := shadowLightIndex >= 0 && r.frameCastsShadow(b)
	for i := 0; i < cascadeCount; i++ {
		r.recordShadowPass(enc, b, i, casters)
	}
	// 2a) The static layer: drawn when the light or a static caster changed.
	staticPass := r.recordStaticShadowPass(enc, b, static)
	if err := r.recordLocalShadowPasses(enc, b); err != nil {
		return err
	}

	// 2b) Advance particle state (compute pass). Runs before the main pass
	// so the state storage buffer is ready to be read as vertex data.
	r.frameDtRaw = 0
	if r.hasLastFrameTime {
		if raw := timeSeconds - r.lastFrameTime; raw > 0 {
			r.frameDtRaw = raw
		}
	}
	dt := r.frameDtRaw
	if dt <= 0 || dt > 0.25 {
		// First frame or a stall — clamp to a sensible default step.
		dt = 1.0 / 60.0
	}
	r.lastFrameTime = timeSeconds
	r.hasLastFrameTime = true
	cameraPos := [4]float32{
		float32(b.Camera.X), float32(b.Camera.Y), float32(b.Camera.Z), 1,
	}
	if err := r.recordParticleUpdates(enc, b, dt, timeSeconds, viewProj, cameraPos); err != nil {
		return err
	}
	bloom := resolveBloomConfig(b)
	nativePostFX := withSubsurface(resolveNativePostFXEffects(b), b)
	r.pruneCustomPostPipelines(nativePostFX)

	// The main pass now writes into the HDR intermediate instead of the
	// swap chain. Bloom chain + present pass then tone-map HDR → swap chain.
	hdrView, err := r.ensureHDR(width, height)
	if err != nil {
		return err
	}
	_ = hdrView // main pass picks it up via r.hdrView below
	if err := r.ensureBloom(width, height, bloom); err != nil {
		return err
	}
	r.configureBloom(bloom)
	display := r.displayParams(b)
	tone := r.planTone(b)
	nativePostFX = tone.withToneCurve(nativePostFX, b.PostEffects)
	if err := r.prepareToneCurve(resolveToneMapConfig(b), tone); err != nil {
		return err
	}
	r.configureToneMap(resolveToneMapConfig(b), !tone.light || tone.early, !tone.early || tone.bloomBehind)
	if err := r.ensurePostFX(width, height); err != nil {
		return err
	}
	if len(nativePostFX) > 0 {
		if _, err := r.ensureNativePostFX(width, height, depthView); err != nil {
			return err
		}
		r.configureNativePostFX(nativePostFX)
	}
	if err := r.prepareGlass(glassLevels, width, height); err != nil {
		return err
	}
	if err := r.bindEnvironment(env); err != nil {
		return err
	}
	// The pass of the normals copies the scene bind groups, so it follows them.
	needNormals := nativeEffectIndex(nativePostFX, nativePostFXReflections) >= 0 || nativeEffectIndex(nativePostFX, nativePostFXOcclusion) >= 0
	if err := r.prepareLitTarget(&r.normals, b, needNormals, width, height); err != nil {
		return err
	}
	if err := r.prepareSubsurface(b, width, height); err != nil {
		return err
	}
	if err := r.prepareWeighted(b, width, height); err != nil {
		return err
	}
	if err := r.prepareOverlays(b); err != nil {
		return err
	}
	if err := r.prepareOcclusion(b, nativePostFX, viewProj, depthView, width, height); err != nil {
		return err
	}
	if err := r.prepareReflections(b, nativePostFX, viewProj, depthView, width, height); err != nil {
		return err
	}
	if err := r.prepareDecals(b, nativePostFX, viewProj, depthView); err != nil {
		return err
	}
	if err := r.prepareContacts(b, nativePostFX, viewProj, depthView); err != nil {
		return err
	}
	if err := r.prepareFinish(b.PostEffects, nativePostFX); err != nil {
		return err
	}
	if err := r.prepareRays(b, nativePostFX, viewProj, depthView, width, height); err != nil {
		return err
	}
	if err := r.prepareSky(b, env, display, width, height); err != nil {
		return err
	}
	if err := r.preparePoints(b, viewProj, display, width, height); err != nil {
		return err
	}
	if err := r.prepareSprites(b, width, height); err != nil {
		return err
	}

	// External render-coupled compute that produces geometry/instance data
	// (skinning, procedural meshing) consumed by the main pass.
	if err := r.runExternalPasses(enc, compute.PhaseBeforeMain); err != nil {
		return err
	}

	if err := r.finishTemporal(b, viewProj); err != nil {
		return err
	}
	if err := r.prepareMotionBlur(b, viewProj, depthView, width, height); err != nil {
		return err
	}

	// 3) Main pass — lit scene rendered to the HDR intermediate with depth,
	// plus the GPU picking id buffer as a second color attachment.
	r.mainColorAttachments[0] = gpu.RenderPassColorAttachment{
		View:       r.hdrView,
		LoadOp:     gpu.LoadOpClear,
		StoreOp:    gpu.StoreOpStore,
		ClearValue: r.backgroundColor(b, tone, display),
	}
	// pick ID = 0 means "background / not a pickable surface".
	r.mainColorAttachments[1] = gpu.RenderPassColorAttachment{
		View:       r.idBufferView,
		LoadOp:     gpu.LoadOpClear,
		StoreOp:    gpu.StoreOpStore,
		ClearValue: gpu.Color{R: 0, G: 0, B: 0, A: 0},
	}
	r.mainDepthAttachment = gpu.RenderPassDepthStencilAttachment{
		View:            depthView,
		DepthLoadOp:     gpu.LoadOpClear,
		DepthStoreOp:    gpu.StoreOpStore,
		DepthClearValue: 1.0,
	}
	mainPass := enc.BeginRenderPass(gpu.RenderPassDesc{
		ColorAttachments:       r.mainColorAttachments[:],
		DepthStencilAttachment: &r.mainDepthAttachment,
		Label:                  "bundle.main",
	})

	r.drawSky(mainPass)

	// Unlit pre-batched passes (legacy RenderPassBundle).
	if len(b.Passes) > 0 {
		mainPass.SetPipeline(r.unlitPipeline)
		mainPass.SetBindGroup(0, r.unlitBindGrp)
		for _, pb := range b.Passes {
			res, err := r.ensurePassBuffers(pb)
			if err != nil {
				mainPass.End()
				return err
			}
			if res == nil || res.vertexCount == 0 {
				continue
			}
			mainPass.SetVertexBuffer(0, res.positions)
			mainPass.SetVertexBuffer(1, res.colors)
			mainPass.Draw(res.vertexCount, 1, 0, 0)
		}
	}

	// Lit instanced meshes. prepareMeshStates already resolved each slot's
	// primitive buffers, material bind group, and cull resources before the
	// first pass opened, because a material bind group may write its backing
	// uniform buffer and a queue write inside an open pass is illegal.
	if len(r.meshStates) > 0 {
		mainPass.SetPipeline(r.litPipeline)
		mainPass.SetBindGroup(0, r.litBindGrp)
		for i := range r.meshStates {
			st := &r.meshStates[i]
			if !st.solid() || st.skinned || turnedOff(st.depthWrite) {
				continue
			}
			r.drawRigidMesh(mainPass, st, b.InstancedMeshes[i].ID, st.mat.bindGroup)
		}

		mainPass.SetPipeline(r.skinnedLitPipeline)
		mainPass.SetBindGroup(0, r.skinnedLitBindGrp)
		for i := range r.meshStates {
			st := &r.meshStates[i]
			if !st.solid() || !st.skinned || turnedOff(st.depthWrite) {
				continue
			}
			bones, err := r.meshBones(b.InstancedMeshes[i], r.skinnedLitPipeline, 0)
			if err == nil {
				err = r.drawSkinnedMesh(mainPass, st, b.InstancedMeshes[i], st.mat.skinnedBindGroup, bones)
			}
			if err != nil {
				mainPass.End()
				return err
			}
		}
	}

	if err := r.drawObjectMeshes(mainPass, b); err != nil {
		mainPass.End()
		return err
	}
	if err := r.drawDepthless(mainPass, b); err != nil {
		mainPass.End()
		return err
	}
	if len(b.Surfaces) > 0 {
		r.pruneSurfaceCache(b.Surfaces)
	}
	if err := r.drawSurfaces(mainPass, b, surfacePassOpaque); err != nil {
		mainPass.End()
		return err
	}
	if err := r.uploadWorldLines(b, viewProj, width, height); err != nil {
		mainPass.End()
		return err
	}
	if err := r.drawWorldLines(mainPass, surfacePassOpaque); err != nil {
		mainPass.End()
		return err
	}
	if glassLevels > 0 {
		mainPass.End()
		mainPass = r.recordGlass(enc, depthView)
	}
	for _, mode := range [...]string{surfacePassAlpha, surfacePassAdditive} {
		if mode == surfacePassAdditive || !r.weightedActive {
			if err := r.drawBlendedMeshes(mainPass, b, viewProj, mode == surfacePassAdditive); err != nil {
				mainPass.End()
				return err
			}
		}
		if err := r.drawSurfaces(mainPass, b, mode); err != nil {
			mainPass.End()
			return err
		}
		if err := r.drawWorldLines(mainPass, mode); err != nil {
			mainPass.End()
			return err
		}
	}

	if !r.weightedActive {
		if err := r.drawOverlays(mainPass, b); err != nil {
			mainPass.End()
			return err
		}
	}

	r.drawPoints(mainPass)

	// Particles last in the main pass so they composite additively over the
	// opaque lit geometry, with depth test but no depth write.
	r.drawParticles(mainPass, b)

	mainPass.End()

	if err := r.recordWeighted(enc, b, viewProj, depthView); err != nil {
		return err
	}
	if err := r.recordOverlays(enc, b, depthView); err != nil {
		return err
	}

	// 3b) If a pick is queued, copy the requested pixel from the id buffer
	// into a staging buffer for async readback after submission. Must run
	// between the main pass (which writes the id buffer) and any later
	// passes that might clobber it.
	r.recordPickCopy(enc, b, width, height)

	if err := r.recordMotion(enc, b, depthView); err != nil {
		return err
	}

	// External render-coupled compute that runs after the main pass resolves
	// into the HDR target, before the post chain consumes it (e.g. screen-space
	// effects driven by Elio kernels — lens distortion, custom grading).
	if err := r.runExternalPasses(enc, compute.PhaseBeforePostFX); err != nil {
		return err
	}

	for _, target := range [...]*litTarget{&r.normals, &r.strengths} {
		if err := r.recordLitTarget(enc, target, b); err != nil {
			return err
		}
	}
	if r.temporalActive {
		// The effects in front of TAA run first, so it smooths them too.
		before := effectsBeforeTemporal(b.PostEffects, nativePostFX)
		scene, _, err := r.recordNativePostFXPasses(enc, nativePostFX[:before])
		if err != nil {
			return err
		}
		if err := r.recordTemporal(enc, scene, depthView); err != nil {
			return err
		}
		nativePostFX = nativePostFX[before:]
	}
	hdrSourceView, hdrSourceScratch, err := r.recordNativePostFXPasses(enc, nativePostFX)
	if err != nil {
		return err
	}
	hdrSourceKey := "hdr"
	if hdrSourceScratch {
		hdrSourceKey = "native"
	}
	if err := r.ensurePresentSource(hdrSourceView, hdrSourceKey); err != nil {
		return err
	}

	// 4) Optional bloom chain (bright-pass + horizontal + vertical blurs).
	if bloom.enabled && (!tone.early || tone.bloomBehind) {
		if err := r.ensureBrightSource(hdrSourceView, hdrSourceKey); err != nil {
			return err
		}
		r.recordBloomPasses(enc)
	}

	// 5) Present compose — HDR + optional bloom → ACES tone map → LDR post-FX.
	r.recordPresentPass(enc)

	// 6) Dedicated FXAA 3.11 pass — final LDR image → swap chain.
	surfaceView, err := r.device.AcquireSurfaceView(r.surface)
	if err != nil {
		return fmt.Errorf("bundle.Frame: acquire surface view: %w", err)
	}
	if err := r.recordFinalPass(enc, surfaceView, b.PostEffects); err != nil {
		return err
	}
	r.drawSprites(enc, surfaceView)

	// Pass the command buffer through a reusable one-element array. A variadic
	// call site would build a fresh slice, and Submit takes an interface, so
	// escape analysis cannot keep that slice on the stack.
	r.submitScratch[0] = enc.Finish()
	r.device.Queue().Submit(r.submitScratch[:]...)
	r.submitScratch[0] = nil
	r.keepTemporal()
	r.keepOcclusion()
	// The submitted commands now own the transient pass buffers' last use;
	// unkeyed passes are re-uploaded next frame, so release them here.
	r.releaseTransientPassBuffers()
	r.shadowCascadesClear = !casters
	r.staticShadowDrawn = static.active
	if staticPass {
		r.staticShadowKey = static.key
		r.staticShadowPassCount++
	}

	// Publish after the passes, so an image replaced in this frame is listed.
	r.stats.setUnsupported(r.unsupported.update(b, r.placeholders, r.temporalActive))

	// After submission, kick off the async pick readback if one was queued.
	// Runs in a goroutine — the frame completes immediately.
	r.finishPickReadback()

	// Record frame timing for Stats(). The unclamped interval is recorded,
	// not the clamped simulation step, so a stall shows up as a long frame
	// (and a dropped frame) instead of a nominal 16.7 ms.
	r.stats.record(r.frameDtRaw)
	return nil
}

// instanceDrawSource selects the instance buffer + indirect-draw args for one
// InstancedMesh draw, preferring an external compute pass's published output
// (RoleInstanceAttr + RoleIndirectArgs under "<key>.instances"/"<key>.drawArgs")
// over the renderer's built-in GPU cull. This is the consumption side of the
// render-coupled compute bus: an Elio-generated culling/instancing pass drives
// the draw in place of the engine cull. Returns ok=false when neither source is
// available, so the caller falls back to an unculled draw.
func (r *Renderer) instanceDrawSource(st *meshFrameState) (instances, drawArgs gpu.Buffer, ok bool) {
	if len(r.published) > 0 {
		if inst, iok := r.published[st.key+".instances"]; iok {
			if args, aok := r.published[st.key+".drawArgs"]; aok &&
				inst.Role == compute.RoleInstanceAttr && args.Role == compute.RoleIndirectArgs &&
				inst.Buffer != nil && args.Buffer != nil {
				return inst.Buffer, args.Buffer, true
			}
		}
	}
	if st.cull != nil {
		return st.cull.outputBuf, st.cull.drawArgsBuf, true
	}
	return nil, nil, false
}

// InstancedMeshKey is the bus key under which the instanced mesh im — at draw
// slot idx in the bundle — resolves its draw-source resources. An external
// compute pass (e.g. an Elio-generated cull) that publishes "<key>.instances"
// and "<key>.drawArgs" drives that mesh's draw in place of the built-in cull
// (see instanceDrawSource). Exposed so external pass authors can target a
// specific mesh's draw without replicating the key construction.
func InstancedMeshKey(idx int, im engine.RenderInstancedMesh) string {
	return instancedMeshKey(idx, im)
}

// ObjectMeshBusKey returns the stable compute-bus prefix for targeting a scene
// object or instanced mesh by its authored ID ("object:" + objectID). External
// compute passes (such as deformable vertex solvers) can publish RoleVertex
// resources under compute.DeformablePositionsKey(ObjectMeshBusKey(id)) and
// compute.DeformableNormalsKey(ObjectMeshBusKey(id)) to drive both shadow and
// main-pass draws without replicating internal cache keys.
func ObjectMeshBusKey(objectID string) string {
	return "object:" + objectID
}

// vertexDrawSource resolves optional RoleVertex position and normal buffers
// published on the per-frame compute bus under "<key>.positions" and
// "<key>.normals". Each stream falls back independently to fallbackPos or
// fallbackNorm when no matching RoleVertex buffer is published for key.
func (r *Renderer) vertexDrawSource(key string, fallbackPos, fallbackNorm gpu.Buffer) (pos, norm gpu.Buffer) {
	pos, norm = fallbackPos, fallbackNorm
	if len(r.published) == 0 || key == "" {
		return pos, norm
	}
	if p, ok := r.published[compute.DeformablePositionsKey(key)]; ok && p.Role == compute.RoleVertex && p.Buffer != nil {
		pos = p.Buffer
	}
	if n, ok := r.published[compute.DeformableNormalsKey(key)]; ok && n.Role == compute.RoleVertex && n.Buffer != nil {
		norm = n.Buffer
	}
	return pos, norm
}

func (r *Renderer) objectVertexDrawSource(cacheKey, objectID string, fallbackPos, fallbackNorm gpu.Buffer) (pos, norm gpu.Buffer) {
	pos, norm = fallbackPos, fallbackNorm
	if len(r.published) == 0 {
		return pos, norm
	}
	if objectID != "" {
		pos, norm = r.vertexDrawSource(ObjectMeshBusKey(objectID), pos, norm)
	}
	if cacheKey != "" {
		pos, norm = r.vertexDrawSource(cacheKey, pos, norm)
	}
	return pos, norm
}

func (r *Renderer) instancedVertexDrawSource(st *meshFrameState, meshID string) (pos, norm gpu.Buffer) {
	pos, norm = st.prim.positions, st.prim.normals
	if len(r.published) == 0 {
		return pos, norm
	}
	if meshID != "" {
		pos, norm = r.vertexDrawSource(ObjectMeshBusKey(meshID), pos, norm)
	}
	pos, norm = r.vertexDrawSource(st.key, pos, norm)
	return pos, norm
}

// DeformableOpticalBuffers resolves optional RoleVertex previous-step position
// and strain/wrinkle/crease-AO/speed buffers published on the per-frame compute
// bus under "<meshKey>.prevPositions" and "<meshKey>.strain".
func (r *Renderer) DeformableOpticalBuffers(meshKey string) (prevPos, strain gpu.Buffer) {
	if len(r.published) == 0 || meshKey == "" {
		return nil, nil
	}
	if p, ok := r.published[compute.DeformablePrevPositionsKey(meshKey)]; ok && p.Role == compute.RoleVertex && p.Buffer != nil {
		prevPos = p.Buffer
	}
	if s, ok := r.published[compute.DeformableStrainKey(meshKey)]; ok && s.Role == compute.RoleVertex && s.Buffer != nil {
		strain = s.Buffer
	}
	return prevPos, strain
}

func (r *Renderer) opticalDrawSource(key string, prevPos, strain gpu.Buffer) (gpu.Buffer, gpu.Buffer) {
	if p, s := r.DeformableOpticalBuffers(key); p != nil || s != nil {
		if p != nil {
			prevPos = p
		}
		if s != nil {
			strain = s
		}
	}
	return prevPos, strain
}

func (r *Renderer) objectOpticalDrawSource(cacheKey, objectID string) (prevPos, strain gpu.Buffer) {
	if len(r.published) == 0 {
		return nil, nil
	}
	if objectID != "" {
		prevPos, strain = r.opticalDrawSource(ObjectMeshBusKey(objectID), prevPos, strain)
	}
	if cacheKey != "" {
		prevPos, strain = r.opticalDrawSource(cacheKey, prevPos, strain)
	}
	return prevPos, strain
}

func (r *Renderer) instancedOpticalDrawSource(st *meshFrameState, meshID string) (prevPos, strain gpu.Buffer) {
	if len(r.published) == 0 {
		return nil, nil
	}
	if meshID != "" {
		prevPos, strain = r.opticalDrawSource(ObjectMeshBusKey(meshID), prevPos, strain)
	}
	if st != nil && st.key != "" {
		prevPos, strain = r.opticalDrawSource(st.key, prevPos, strain)
	}
	return prevPos, strain
}

// instancedMeshKey returns the cull/skin-cache key for one InstancedMesh slot.
// Combines the bundle index with the full primitive key so entries with the
// same Kind but different authored geometry parameters do not share stale
// vertex-count-dependent resources.
//
// Frame does not call this per draw. prepareMeshStates computes the key once
// per slot and reuses it until the slot's geometry parameters change.
func instancedMeshKey(idx int, im engine.RenderInstancedMesh) string {
	if im.Vertices != nil {
		return meshVerticesKey(idx)
	}
	return instancedMeshKeyForParams(idx, primitiveParamsForInstancedMesh(im))
}

func primitiveParamsForInstancedMesh(im engine.RenderInstancedMesh) primitiveParams {
	return primitiveParams{
		Kind:            im.Kind,
		Size:            im.Size,
		Width:           im.Width,
		Height:          im.Height,
		Depth:           im.Depth,
		Radius:          im.Radius,
		RadiusTop:       im.RadiusTop,
		RadiusBottom:    im.RadiusBottom,
		Tube:            im.Tube,
		Segments:        im.Segments,
		RadialSegments:  im.RadialSegments,
		TubularSegments: im.TubularSegments,
	}
}

// runExternalPasses records every registered ExternalComputePass whose phase
// matches, in registration order, onto enc. Each pass dispatches and may
// publish bus resources (instance/indirect buffers) into r.published for later
// passes to consume. WebGPU auto-synchronizes the compute writes against the
// render passes that follow within this encoder.
func (r *Renderer) runExternalPasses(enc gpu.CommandEncoder, phase compute.PassPhase) error {
	if len(r.externalPasses) == 0 {
		return nil
	}
	if r.published == nil {
		r.published = make(map[string]compute.GPUResource)
	}
	ctx := compute.PassContext{
		Device:  r.device,
		Encoder: enc,
		Frame:   r.frame,
		Publish: func(res compute.GPUResource) { r.published[res.Name] = res },
		Resolve: func(name string) (compute.GPUResource, bool) {
			res, ok := r.published[name]
			return res, ok
		},
	}
	for _, p := range r.externalPasses {
		if p.Phase() != phase {
			continue
		}
		if err := p.Record(ctx); err != nil {
			return fmt.Errorf("bundle: external compute pass %q: %w", p.ID(), err)
		}
	}
	return nil
}

// recordCullPass uploads per-mesh instance data, resets indirect-draw args,
// and dispatches the culling compute shader for every InstancedMesh in the
// bundle. The compacted output + draw args land in GPU buffers that the
// main pass reads later via DrawIndirect.
// A mesh whose transforms did not change since the last frame keeps the bytes
// already resident in its input buffer. Static geometry therefore costs one
// comparison of the source transforms and no upload at all.
func (r *Renderer) recordCullPass(enc gpu.CommandEncoder, b engine.RenderBundle, frustum [6][4]float32, cascades cascadeData) error {
	if len(r.meshStates) == 0 {
		return nil
	}
	// Per-cascade shadow-caster frustum planes, taken from each cascade's light
	// view-projection. The cascade volume already extends toward the light, so
	// culling against its own planes keeps every caster that can reach it.
	var casterPlanes [cascadeCount][6][4]float32
	for cascade := 0; cascade < cascadeCount; cascade++ {
		casterPlanes[cascade] = extractFrustumPlanes(cascades.viewProjs[cascade])
	}
	// Upload instance transforms + reset draw args BEFORE beginning the
	// compute pass — writeBuffer operations within an open pass are not
	// allowed.
	drawable := 0
	for i := range r.meshStates {
		st := &r.meshStates[i]
		if !st.drawable {
			continue
		}
		drawable++
		cull := st.cull
		transforms := b.InstancedMeshes[i].Transforms
		colors := liveColors(b.InstancedMeshes[i].Colors, st.instanceCount)
		wind := windLane(b.InstancedMeshes[i].Wind)
		// sceneBounds compares the instances first when a light needs the box.
		held := st.held
		if !st.compared {
			held = cull.holds(transforms, colors, st.instanceCount, st.pickBase, wind)
		}
		if !held {
			records := r.instanceScratch(st.instanceCount * instanceRecordStride)
			instanceRecordInto(records, transforms, st.instanceCount, st.pickBase)
			instanceColorsInto(records, colors, st.instanceCount, r.srgbColors)
			instanceWindInto(records, wind, st.instanceCount)
			r.device.Queue().WriteBuffer(cull.inputBuf, 0, records)
			cull.remember(transforms, colors, st.instanceCount, st.pickBase, wind)
		}
		if st.compared && !cull.haveBox {
			cull.box, cull.boxRadius, cull.haveBox = r.local.meshes[i], st.radius, true
		}
		r.device.Queue().WriteBuffer(cull.drawArgsBuf, 0, r.drawArgsResetBytes(uint32(st.vertexCount)))
		// Pass the live instance count so the kernel bounds its threads on
		// min(instanceCount, arrayLength(&input)), matching the browser kernel.
		// Omitting it writes 0xffffffff, which makes min() select arrayLength
		// and lets the kernel compact zero-matrix records past the live count.
		r.device.Queue().WriteBuffer(cull.cullUniform, 0,
			r.cullUniformBytes(frustum, uint32(st.vertexCount), st.radius+windReach(b.Environment.Wind, b.InstancedMeshes[i].Wind), uint32(st.instanceCount)))
		if !r.castsIntoCascades(st) {
			// A mesh that stopped casting shadows keeps its caster buffers, but
			// nothing reads them. Skip the writes and the dispatch. A static
			// caster draws into the static layer, which does no culling.
			continue
		}
		for cascade := 0; cascade < cascadeCount; cascade++ {
			caster := cull.casters[cascade]
			if caster == nil {
				continue
			}
			r.device.Queue().WriteBuffer(caster.drawArgsBuf, 0, r.drawArgsResetBytes(uint32(st.vertexCount)))
			r.device.Queue().WriteBuffer(caster.cullUniform, 0,
				r.cullUniformBytes(casterPlanes[cascade], uint32(st.vertexCount), st.radius, uint32(st.instanceCount)))
		}
	}
	if drawable == 0 {
		return nil
	}

	pass := enc.BeginComputePass()
	pass.SetPipeline(r.cullPipeline)
	for i := range r.meshStates {
		st := &r.meshStates[i]
		if !st.drawable {
			continue
		}
		// workgroup_size is 64 in the shader; dispatch (N+63)/64 groups.
		groups := (st.instanceCount + 63) / 64
		pass.SetBindGroup(0, st.cull.bindGroup)
		pass.DispatchWorkgroups(groups, 1, 1)
		if !r.castsIntoCascades(st) {
			continue
		}
		for cascade := 0; cascade < cascadeCount; cascade++ {
			caster := st.cull.casters[cascade]
			if caster == nil {
				continue
			}
			pass.SetBindGroup(0, caster.bindGroup)
			pass.DispatchWorkgroups(groups, 1, 1)
		}
	}
	pass.End()
	return nil
}

// frameCastsShadow reports whether any draw would reach a shadow pass.
//
// It tests the same two conditions recordShadowPass tests, so it cannot report
// "no caster" for a frame that would draw one. It can report a caster for a frame
// whose object mesh cache turns out empty, which costs one pass and no
// correctness.
func (r *Renderer) frameCastsShadow(b engine.RenderBundle) bool {
	for i := range r.meshStates {
		if st := &r.meshStates[i]; st.drawable && r.castsIntoCascades(st) {
			return true
		}
	}
	for _, object := range b.Objects {
		if object.CastShadow && !(r.staticShadowActive && object.StaticShadow) && nativeObjectDrawable(b, object) {
			return true
		}
	}
	return false
}

// recordShadowPass renders cascade-specific depth-only draws into the
// cascade's layer of the shadow texture array. Called once per cascade index.
//
// hasCasters comes from frameCastsShadow. When it is false the pass has nothing
// to draw and only clears, so the whole pass is skipped once the cascades are
// already clear. That clear is not free: the cascades are 2048 squares, and a
// profile of an empty sixteen-pixel frame put most of its samples in it.
//
// The state matters. A frame that skips the pass leaves whatever the previous
// frame drew, so a caster that goes away would keep shadowing until something
// else cleared the map. shadowCascadesClear records that the last submitted pass
// drew nothing, which is the only condition under which the stale contents are
// the same as a fresh clear.
func (r *Renderer) recordShadowPass(enc gpu.CommandEncoder, b engine.RenderBundle, cascade int, hasCasters bool) {
	if !hasCasters && r.shadowCascadesClear {
		return
	}
	r.shadowDepthAttachment[cascade] = gpu.RenderPassDepthStencilAttachment{
		View:            r.shadowLayerViews[cascade],
		DepthLoadOp:     gpu.LoadOpClear,
		DepthStoreOp:    gpu.StoreOpStore,
		DepthClearValue: 1.0,
	}
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{
		DepthStencilAttachment: &r.shadowDepthAttachment[cascade],
		Label:                  "bundle.shadow.cascade",
	})
	groups := shadowGroups{r.shadowBindGrps[cascade], r.shadowMaskGroups[cascade]}
	if len(r.meshStates) > 0 {
		pass.SetPipeline(r.shadowPipeline)
		pass.SetBindGroup(0, groups.opaque)
		masked := false
		for i := range r.meshStates {
			st := &r.meshStates[i]
			if !st.drawable || !r.castsIntoCascades(st) {
				continue
			}
			r.bindShadowMask(pass, groups, &masked, st.mat.shadowMask, st.prim.uvs)
			posBuf, _ := r.instancedVertexDrawSource(st, b.InstancedMeshes[i].ID)
			if caster := st.cull.casters[cascade]; caster != nil {
				// Per-cascade caster cull: draw only the instances whose
				// bounding spheres reach this cascade's light volume.
				pass.SetVertexBuffer(0, posBuf)
				pass.SetVertexBuffer(1, caster.outputBuf)
				pass.DrawIndirect(caster.drawArgsBuf, 0)
				continue
			}
			pass.SetVertexBuffer(0, posBuf)
			pass.SetVertexBuffer(1, st.cull.inputBuf)
			pass.Draw(st.vertexCount, st.instanceCount, 0, 0)
		}
	}
	if len(b.Objects) > 0 {
		pass.SetPipeline(r.shadowPipeline)
		pass.SetBindGroup(0, groups.opaque)
		masked := false
		for i, object := range b.Objects {
			if !object.CastShadow || (r.staticShadowActive && object.StaticShadow) || !nativeObjectDrawable(b, object) {
				continue
			}
			key := objectMeshKey(i, object)
			res := r.objectMeshCache[key]
			if res == nil || res.vertexCount == 0 || res.instance == nil {
				continue
			}
			r.bindShadowMask(pass, groups, &masked, res.shadowMask, res.uvs)
			posBuf, _ := r.objectVertexDrawSource(key, object.ID, res.positions, res.normals)
			pass.SetVertexBuffer(0, posBuf)
			pass.SetVertexBuffer(1, res.instance)
			pass.Draw(res.vertexCount, 1, 0, 0)
		}
	}
	pass.End()
}

// castsIntoCascades reports whether a mesh draws into the cascades this frame.
// A static caster does not while the static layer is active; it draws there.
func (r *Renderer) castsIntoCascades(st *meshFrameState) bool {
	return st.castShadow && !(r.staticShadowActive && st.staticShadow)
}

// ensureDepth allocates or resizes the main-pass depth texture to match the
// surface dimensions.
func (r *Renderer) ensureDepth(width, height int) (gpu.TextureView, error) {
	if r.depthTex != nil && r.depthWidth == width && r.depthHeight == height {
		return r.depthView, nil
	}
	if r.depthTex != nil {
		r.depthTex.Destroy()
		r.depthTex = nil
	}
	tex, err := r.device.CreateTexture(gpu.TextureDesc{
		Width:  width,
		Height: height,
		Format: r.depthFormat,
		Usage:  gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding,
		Label:  "bundle.depth",
	})
	if err != nil {
		return nil, fmt.Errorf("bundle: create depth texture: %w", err)
	}
	r.depthTex = tex
	r.depthView = tex.CreateView()
	r.depthWidth = width
	r.depthHeight = height
	return r.depthView, nil
}

// ensurePrimitiveForMesh uploads the geometry for an instanced mesh on first
// request. The cache key includes primitive parameters, so two torus batches
// with different segment counts do not accidentally share buffers.
func (r *Renderer) ensurePrimitiveForMesh(im engine.RenderInstancedMesh) (*primitiveResources, error) {
	return r.ensurePrimitive(primitiveParamsForInstancedMesh(im))
}

func (r *Renderer) ensurePrimitive(params primitiveParams) (*primitiveResources, error) {
	key := primitiveCacheKey(params)
	if key == "" {
		return nil, nil
	}
	if res, ok := r.primitiveCache[key]; ok {
		return res, nil
	}
	geo := primitiveForParams(params)
	if geo == nil {
		return nil, nil
	}
	res, err := r.uploadPrimitive(key, geo)
	if err == nil {
		r.primitiveCache[key] = res
	}
	return res, err
}

func (r *Renderer) uploadPrimitive(key string, geo *primitiveGeometry) (*primitiveResources, error) {
	posBuf, err := r.uploadVertexBuffer(geo.positions, "bundle.primitive.positions:"+key)
	if err != nil {
		return nil, err
	}
	colBuf, err := r.uploadVertexBuffer(vertexColorStream(geo, r.srgbColors), "bundle.primitive.colors:"+key)
	if err != nil {
		posBuf.Destroy()
		return nil, err
	}
	nrmBuf, err := r.uploadVertexBuffer(geo.normals, "bundle.primitive.normals:"+key)
	if err != nil {
		posBuf.Destroy()
		colBuf.Destroy()
		return nil, err
	}
	uvBuf, err := r.uploadVertexBuffer(geo.uvs, "bundle.primitive.uvs:"+key)
	if err != nil {
		posBuf.Destroy()
		colBuf.Destroy()
		nrmBuf.Destroy()
		return nil, err
	}
	return &primitiveResources{
		positions:   posBuf,
		colors:      colBuf,
		normals:     nrmBuf,
		uvs:         uvBuf,
		vertexCount: geo.vertexCount,
	}, nil
}

func (r *Renderer) uploadVertexBuffer(data []float32, label string) (gpu.Buffer, error) {
	bytes := float32sToBytes(data)
	buf, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  len(bytes),
		Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
		Label: label,
	})
	if err != nil {
		return nil, fmt.Errorf("bundle: create %s: %w", label, err)
	}
	r.device.Queue().WriteBuffer(buf, 0, bytes)
	return buf, nil
}

func (r *Renderer) uploadVertexBytes(data []byte, label string) (gpu.Buffer, error) {
	buf, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  len(data),
		Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
		Label: label,
	})
	if err != nil {
		return nil, fmt.Errorf("bundle: create %s: %w", label, err)
	}
	r.device.Queue().WriteBuffer(buf, 0, data)
	return buf, nil
}

func isSkinnedMesh(im engine.RenderInstancedMesh) bool {
	return im.SkinID != "" || len(im.JointIndices) > 0 || len(im.Weights) > 0 || len(im.BindPose) > 0
}

func (r *Renderer) ensureSkinBuffers(key string, vertexCount int, im engine.RenderInstancedMesh) (*skinResources, error) {
	if res, ok := r.skinCache[key]; ok {
		return res, nil
	}
	joints, err := r.uploadVertexBytes(skinJointBytes(im.JointIndices, vertexCount), "bundle.skin.joints:"+key)
	if err != nil {
		return nil, err
	}
	weights, err := r.uploadVertexBytes(skinWeightBytes(im.Weights, vertexCount), "bundle.skin.weights:"+key)
	if err != nil {
		joints.Destroy()
		return nil, err
	}
	bindPose, err := r.uploadVertexBytes(skinBindPoseBytes(im.BindPose, vertexCount), "bundle.skin.bindpose:"+key)
	if err != nil {
		joints.Destroy()
		weights.Destroy()
		return nil, err
	}
	res := &skinResources{joints: joints, weights: weights, bindPose: bindPose}
	r.skinCache[key] = res
	return res, nil
}

func skinJointBytes(src []uint32, vertexCount int) []byte {
	out := make([]byte, vertexCount*16)
	needed := min(len(src), vertexCount*4)
	for i := 0; i < needed; i++ {
		putUint32LE(out[i*4:i*4+4], src[i])
	}
	return out
}

func skinWeightBytes(src []float64, vertexCount int) []byte {
	values := make([]float32, vertexCount*4)
	if len(src) == 0 {
		for i := 0; i < vertexCount; i++ {
			values[i*4] = 1
		}
	} else {
		needed := min(len(src), vertexCount*4)
		for i := 0; i < needed; i++ {
			values[i] = float32(src[i])
		}
	}
	return float32sToBytes(values)
}

func skinBindPoseBytes(src []float64, vertexCount int) []byte {
	if len(src) > 0 {
		values := make([]float32, vertexCount*16)
		needed := min(len(src), vertexCount*16)
		for i := 0; i < needed; i++ {
			values[i] = float32(src[i])
		}
		return float32sToBytes(values)
	}
	values := make([]float32, vertexCount*16)
	for i := 0; i < vertexCount; i++ {
		base := i * 16
		values[base+0] = 1
		values[base+5] = 1
		values[base+10] = 1
		values[base+15] = 1
	}
	return float32sToBytes(values)
}

func (r *Renderer) bonePaletteForMesh(im engine.RenderInstancedMesh) *BonePalette {
	if im.SkinID != "" {
		if palette := r.bonePalettes[im.SkinID]; palette != nil {
			return palette
		}
	}
	return r.defaultBonePalette
}

func (r *Renderer) ensurePassBuffers(pb engine.RenderPassBundle) (*passResources, error) {
	cacheKey := pb.CacheKey
	if cacheKey != "" {
		if cached, ok := r.passCache[cacheKey]; ok {
			return cached, nil
		}
	}
	posBytes := float64sToFloat32Bytes(pb.Positions)
	if len(posBytes) == 0 {
		return nil, nil
	}
	vertexCount := pb.VertexCount
	if vertexCount == 0 {
		vertexCount = len(pb.Positions) / 3
	}

	posBuf, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  len(posBytes),
		Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
		Label: "bundle.pass.positions:" + cacheKey,
	})
	if err != nil {
		return nil, fmt.Errorf("bundle: create position buffer: %w", err)
	}
	r.device.Queue().WriteBuffer(posBuf, 0, posBytes)

	colBytes := float64sToFloat32Bytes(pb.Colors)
	if len(colBytes) == 0 {
		colBytes = whiteColorsFor(vertexCount)
	}
	colBuf, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  len(colBytes),
		Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
		Label: "bundle.pass.colors:" + cacheKey,
	})
	if err != nil {
		posBuf.Destroy()
		return nil, fmt.Errorf("bundle: create color buffer: %w", err)
	}
	r.device.Queue().WriteBuffer(colBuf, 0, colBytes)

	res := &passResources{
		positions:   posBuf,
		colors:      colBuf,
		vertexCount: vertexCount,
	}
	if cacheKey != "" {
		r.passCache[cacheKey] = res
	} else {
		r.transientPasses = append(r.transientPasses, res)
	}
	return res, nil
}

// releaseTransientPassBuffers destroys every unkeyed pass buffer allocated
// since the last release. Callers invoke it after submission, at the start
// of the next frame (covering abandoned frames), and from Destroy.
func (r *Renderer) releaseTransientPassBuffers() {
	for _, p := range r.transientPasses {
		destroyPassResources(p)
	}
	r.transientPasses = r.transientPasses[:0]
}

// buildUniformBuffers allocates the scene uniform buffer and one shadow
// uniform buffer per cascade.
func (r *Renderer) buildUniformBuffers() error {
	scene, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  sceneUniformSize,
		Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
		Label: "bundle.scene.uniforms",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildUniformBuffers (scene): %w", err)
	}
	r.sceneUniformBuf = scene
	// The lit bind groups are built once, at startup, and they need a light
	// buffer to point at from the first frame.
	if err := r.ensureRectTable(nil); err != nil {
		return err
	}
	if err := r.uploadLocalShadows(nil, 0); err != nil {
		return err
	}
	if err := r.ensureLightStorage(0); err != nil {
		return fmt.Errorf("bundle.buildUniformBuffers (lights): %w", err)
	}
	for i := 0; i < shadowLayerCount; i++ {
		buf, err := r.device.CreateBuffer(gpu.BufferDesc{
			Size:  shadowUniformSize,
			Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
			Label: fmt.Sprintf("bundle.shadow.uniforms.cascade%d", i),
		})
		if err != nil {
			return fmt.Errorf("bundle.buildUniformBuffers (shadow %d): %w", i, err)
		}
		r.shadowUniformBufs[i] = buf
	}
	return nil
}

// buildShadowResources creates the cascaded shadow map (a depth texture
// array), per-cascade layer views, and the comparison sampler used by the
// lit pass to sample it.
func (r *Renderer) buildShadowResources() error {
	tex, err := r.device.CreateTexture(gpu.TextureDesc{
		Width:              shadowMapSize,
		Height:             shadowMapSize,
		DepthOrArrayLayers: shadowLayerCount,
		Format:             gpu.FormatDepth32Float,
		Usage:              gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding,
		Label:              "bundle.shadow.cascades",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildShadowResources (texture): %w", err)
	}
	samp, err := r.device.CreateSampler(gpu.SamplerDesc{
		MagFilter:    gpu.FilterLinear,
		MinFilter:    gpu.FilterLinear,
		MipmapFilter: gpu.FilterNearest,
		AddressU:     gpu.AddressClampToEdge,
		AddressV:     gpu.AddressClampToEdge,
		AddressW:     gpu.AddressClampToEdge,
		Compare:      gpu.CompareLessEqual,
		Label:        "bundle.shadow.sampler",
	})
	if err != nil {
		tex.Destroy()
		return fmt.Errorf("bundle.buildShadowResources (sampler): %w", err)
	}
	r.shadowTex = tex
	r.shadowArrayView = tex.CreateView()
	for i := 0; i < shadowLayerCount; i++ {
		r.shadowLayerViews[i] = tex.CreateLayerView(i)
	}
	r.shadowSampler = samp
	return nil
}

func (r *Renderer) buildUnlitPipeline() error {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{
		SourceWGSL: unlitWGSL,
		Label:      "bundle.unlit",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildUnlitPipeline: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{
			Module:     shader,
			EntryPoint: "vs_main",
			Buffers: []gpu.VertexBufferLayout{
				{ArrayStride: 12, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 0, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				}},
				{ArrayStride: 12, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 1, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				}},
			},
		},
		Fragment: gpu.FragmentStageDesc{
			Module:     shader,
			EntryPoint: "fs_main",
			Targets: []gpu.ColorTargetState{
				{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll},
				{Format: gpu.FormatR32Uint, WriteMask: gpu.ColorWriteAll},
			},
		},
		Primitive: gpu.PrimitiveState{
			Topology:  gpu.TopologyTriangleList,
			CullMode:  gpu.CullBack,
			FrontFace: gpu.FrontFaceCCW,
		},
		DepthStencil: &gpu.DepthStencilState{
			Format:            r.depthFormat,
			DepthWriteEnabled: true,
			DepthCompare:      gpu.CompareLess,
		},
		AutoLayout: true,
		Label:      "bundle.unlit",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildUnlitPipeline: %w", err)
	}
	r.unlitPipeline = pipeline
	r.unlitBGLayout = pipeline.GetBindGroupLayout(0)
	return nil
}

// buildMaterialSampler creates the shared linear-filtering sampler used for
// baseColor texture reads on the material bind group.
func (r *Renderer) buildMaterialSampler() error {
	s, err := r.device.CreateSampler(gpu.SamplerDesc{
		MagFilter:    gpu.FilterLinear,
		MinFilter:    gpu.FilterLinear,
		MipmapFilter: gpu.FilterLinear,
		AddressU:     gpu.AddressRepeat,
		AddressV:     gpu.AddressRepeat,
		AddressW:     gpu.AddressRepeat,
		// The browser renderer's material samplers use the same value.
		MaxAnisotropy: 8,
		Label:         "bundle.material.sampler",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildMaterialSampler: %w", err)
	}
	r.materialSampler = s
	s, err = r.device.CreateSampler(gpu.SamplerDesc{
		MagFilter: gpu.FilterLinear, MinFilter: gpu.FilterLinear, MipmapFilter: gpu.FilterLinear,
		AddressU: gpu.AddressRepeat, AddressV: gpu.AddressClampToEdge, AddressW: gpu.AddressClampToEdge,
		Label: "bundle.environment.sampler",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildMaterialSampler (environment): %w", err)
	}
	r.panoramaSampler = s
	return nil
}

func alphaBlendState() *gpu.BlendState {
	return &gpu.BlendState{
		Color: gpu.BlendComponent{SrcFactor: gpu.BlendSrcAlpha, DstFactor: gpu.BlendOneMinusSrcAlpha, Operation: gpu.BlendOpAdd},
		Alpha: gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOneMinusSrcAlpha, Operation: gpu.BlendOpAdd},
	}
}

// buildLitPipeline is the directional-lit + shadowed pipeline used for
// RenderInstancedMesh entries. 5 vertex buffers: positions, colors, normals,
// uvs, per-instance mat4 (as 4 vec4 attributes).
func (r *Renderer) buildLitPipeline() error {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{
		SourceWGSL: litWGSL,
		Label:      "bundle.lit",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildLitPipeline: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(r.litPipelineDesc(shader))
	if err != nil {
		return fmt.Errorf("bundle.buildLitPipeline: %w", err)
	}
	r.litPipeline = pipeline
	r.litBGLayout = pipeline.GetBindGroupLayout(0)
	r.litMaterialLayout = pipeline.GetBindGroupLayout(1)
	return nil
}

func (r *Renderer) litPipelineDesc(shader gpu.ShaderModule) gpu.RenderPipelineDesc {
	return gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{
			Module:     shader,
			EntryPoint: "vs_main",
			Buffers: []gpu.VertexBufferLayout{
				{ArrayStride: 12, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 0, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				}},
				{ArrayStride: 16, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 1, Offset: 0, Format: gpu.VertexFormatFloat32x4},
				}},
				{ArrayStride: 12, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 2, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				}},
				{ArrayStride: 8, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 3, Offset: 0, Format: gpu.VertexFormatFloat32x2},
				}},
				{ArrayStride: instanceRecordStride, StepMode: gpu.StepInstance, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 4, Offset: 0, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 5, Offset: 16, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 6, Offset: 32, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 7, Offset: 48, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 8, Offset: 64, Format: gpu.VertexFormatUint32x4},
				}},
			},
		},
		Fragment: gpu.FragmentStageDesc{
			Module:     shader,
			EntryPoint: "fs_main",
			Targets: []gpu.ColorTargetState{
				{Format: r.hdrFormat, Blend: alphaBlendState(), WriteMask: gpu.ColorWriteAll},
				{Format: gpu.FormatR32Uint, WriteMask: gpu.ColorWriteAll},
			},
		},
		Primitive: gpu.PrimitiveState{
			Topology:  gpu.TopologyTriangleList,
			CullMode:  gpu.CullNone,
			FrontFace: gpu.FrontFaceCCW,
		},
		DepthStencil: &gpu.DepthStencilState{
			Format:            r.depthFormat,
			DepthWriteEnabled: true,
			DepthCompare:      gpu.CompareLess,
		},
		AutoLayout: true,
		Label:      "bundle.lit",
	}
}

// buildSkinnedLitPipeline is the skeletal-animation variant of the lit
// pipeline. It keeps group 0/1 compatible with the rigid lit path and adds
// group 2 for the bone palette plus three vertex streams: joints, weights,
// and per-vertex bind-pose transforms.
func (r *Renderer) buildSkinnedLitPipeline() error {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{
		SourceWGSL: skinnedLitWGSL(),
		Label:      "bundle.lit.skinned",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildSkinnedLitPipeline: %w", err)
	}
	pipeline, err := r.device.CreateRenderPipeline(r.skinnedLitPipelineDesc(shader))
	if err != nil {
		return fmt.Errorf("bundle.buildSkinnedLitPipeline: %w", err)
	}
	r.skinnedLitPipeline = pipeline
	r.skinnedLitBGLayout = pipeline.GetBindGroupLayout(0)
	r.skinnedLitMaterialLayout = pipeline.GetBindGroupLayout(1)
	r.skinnedPaletteLayout = pipeline.GetBindGroupLayout(2)
	return nil
}

func (r *Renderer) skinnedLitPipelineDesc(shader gpu.ShaderModule) gpu.RenderPipelineDesc {
	return gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{
			Module:     shader,
			EntryPoint: "vs_main",
			Buffers: []gpu.VertexBufferLayout{
				{ArrayStride: 12, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 0, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				}},
				{ArrayStride: 16, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 1, Offset: 0, Format: gpu.VertexFormatFloat32x4},
				}},
				{ArrayStride: 12, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 2, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				}},
				{ArrayStride: 8, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 3, Offset: 0, Format: gpu.VertexFormatFloat32x2},
				}},
				{ArrayStride: instanceRecordStride, StepMode: gpu.StepInstance, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 4, Offset: 0, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 5, Offset: 16, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 6, Offset: 32, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 7, Offset: 48, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 8, Offset: 64, Format: gpu.VertexFormatUint32x4},
				}},
				{ArrayStride: 16, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 9, Offset: 0, Format: gpu.VertexFormatUint32x4},
				}},
				{ArrayStride: 16, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 10, Offset: 0, Format: gpu.VertexFormatFloat32x4},
				}},
				{ArrayStride: 64, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 11, Offset: 0, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 12, Offset: 16, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 13, Offset: 32, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 14, Offset: 48, Format: gpu.VertexFormatFloat32x4},
				}},
			},
		},
		Fragment: gpu.FragmentStageDesc{
			Module:     shader,
			EntryPoint: "fs_main",
			Targets: []gpu.ColorTargetState{
				{Format: r.hdrFormat, Blend: alphaBlendState(), WriteMask: gpu.ColorWriteAll},
				{Format: gpu.FormatR32Uint, WriteMask: gpu.ColorWriteAll},
			},
		},
		Primitive: gpu.PrimitiveState{
			Topology:  gpu.TopologyTriangleList,
			CullMode:  gpu.CullNone,
			FrontFace: gpu.FrontFaceCCW,
		},
		DepthStencil: &gpu.DepthStencilState{
			Format:            r.depthFormat,
			DepthWriteEnabled: true,
			DepthCompare:      gpu.CompareLess,
		},
		AutoLayout: true,
		Label:      "bundle.lit.skinned",
	}
}

// Opaque shadows stay on the position-only pipeline. The first cutout
// material creates the UV pipeline and its compatible cascade groups.
func (r *Renderer) buildShadowPipeline() error {
	pipeline, err := r.newCasterPipeline(false)
	if err != nil {
		return err
	}
	r.shadowPipeline = pipeline
	r.shadowBGLayout = pipeline.GetBindGroupLayout(0)
	return nil
}

func (r *Renderer) newCasterPipeline(masked bool) (gpu.RenderPipeline, error) {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{
		SourceWGSL: shadowWGSL,
		Label:      "bundle.shadow",
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.buildShadowPipeline: %w", err)
	}
	defer shader.Destroy()
	desc := gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{
			Module:     shader,
			EntryPoint: "vs_main",
			Buffers: []gpu.VertexBufferLayout{
				{ArrayStride: 12, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 0, Offset: 0, Format: gpu.VertexFormatFloat32x3},
				}},
				{ArrayStride: instanceRecordStride, StepMode: gpu.StepInstance, Attributes: []gpu.VertexAttribute{
					{ShaderLocation: 1, Offset: 0, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 2, Offset: 16, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 3, Offset: 32, Format: gpu.VertexFormatFloat32x4},
					{ShaderLocation: 4, Offset: 48, Format: gpu.VertexFormatFloat32x4},
				}},
			},
		},
		// Fragment classification discards the authored back face without writing color.
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main"},
		Primitive: gpu.PrimitiveState{
			Topology:  gpu.TopologyTriangleList,
			CullMode:  gpu.CullNone,
			FrontFace: gpu.FrontFaceCCW,
		},
		DepthStencil: &gpu.DepthStencilState{
			Format:            gpu.FormatDepth32Float,
			DepthWriteEnabled: true,
			DepthCompare:      gpu.CompareLess,
		},
		AutoLayout: true,
		Label:      "bundle.shadow",
	}
	if masked {
		desc.Label = "bundle.shadow.mask"
		desc.Vertex.EntryPoint = "vs_mask"
		desc.Vertex.Buffers = append(desc.Vertex.Buffers, gpu.VertexBufferLayout{
			ArrayStride: 8, StepMode: gpu.StepVertex, Attributes: []gpu.VertexAttribute{{ShaderLocation: 5, Format: gpu.VertexFormatFloat32x2}},
		})
		desc.Fragment.EntryPoint = "fs_mask"
	}
	pipeline, err := r.device.CreateRenderPipeline(desc)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", desc.Label, err)
	}
	return pipeline, nil
}

// buildBindGroups builds the per-pipeline bind groups. The lit bind group
// holds scene uniforms, shadow resources, and the environment cubemap.
func (r *Renderer) buildBindGroups() error {
	unlit, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  r.unlitBGLayout,
		Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: r.sceneUniformBuf, Size: sceneUniformSize}},
		Label:   "bundle.unlit.bindgroup",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildBindGroups (unlit): %w", err)
	}
	for _, mode := range []string{surfacePassOpaque, surfacePassAlpha, surfacePassAdditive} {
		bg, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
			Layout:  r.surfaceBGLayouts[mode],
			Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: r.sceneUniformBuf, Size: sceneUniformSize}},
			Label:   "bundle.surface.bindgroup." + mode,
		})
		if err != nil {
			return fmt.Errorf("bundle.buildBindGroups (surface %s): %w", mode, err)
		}
		r.surfaceBindGrps[mode] = bg
	}
	worldLine, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  r.worldLineBGLayout,
		Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: r.sceneUniformBuf, Size: sceneUniformSize}},
		Label:   "bundle.worldLine.bindgroup",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildBindGroups (worldLine): %w", err)
	}
	env, err := r.fallbackEnvironment()
	if err != nil {
		return fmt.Errorf("bundle.buildBindGroups (environment): %w", err)
	}
	lit, err := r.createLitSceneBindGroup(r.litBGLayout, env, "bundle.lit.bindgroup")
	if err != nil {
		return fmt.Errorf("bundle.buildBindGroups (lit): %w", err)
	}
	skinnedLit, err := r.createLitSceneBindGroup(r.skinnedLitBGLayout, env, "bundle.lit.skinned.bindgroup")
	if err != nil {
		return fmt.Errorf("bundle.buildBindGroups (skinned lit): %w", err)
	}
	for i := 0; i < shadowLayerCount; i++ {
		bg, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
			Layout: r.shadowBGLayout,
			Entries: []gpu.BindGroupEntry{
				{Binding: 0, Buffer: r.shadowUniformBufs[i], Size: shadowUniformSize},
			},
			Label: fmt.Sprintf("bundle.shadow.bindgroup.cascade%d", i),
		})
		if err != nil {
			return fmt.Errorf("bundle.buildBindGroups (shadow %d): %w", i, err)
		}
		r.shadowBindGrps[i] = bg
	}
	r.unlitBindGrp = unlit
	r.worldLineBindGrp = worldLine
	r.litBindGrp = lit
	r.skinnedLitBindGrp = skinnedLit
	r.envBindGroupKey = fallbackEnvironmentKey
	return nil
}

func (r *Renderer) createLitSceneBindGroup(layout gpu.BindGroupLayout, env environmentTextures, label string) (gpu.BindGroup, error) {
	localMap := r.local.view
	if r.local.texture == nil {
		localMap = r.shadowArrayView
	}
	radiance, irradiance, panorama := env.cube.cubeArrayView(), env.irradiance.cubeArrayView(), env.panorama.view
	if env.probes != nil {
		radiance, irradiance = env.probes.radiance.view, env.probes.irradiance.view
		if env.levels == 0 {
			panorama = env.probes.brdf.view
		}
	}
	// Without glass no shader reads the copy of the scene, so any texture will do.
	behind, sampler := r.glassView, r.glassSampler
	if behind == nil {
		behind, sampler = panorama, r.panoramaSampler
	}
	return r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: layout,
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: r.sceneUniformBuf, Size: sceneUniformSize},
			{Binding: 1, TextureView: r.shadowArrayView},
			{Binding: 2, Sampler: r.shadowSampler},
			{Binding: 3, TextureView: radiance},
			{Binding: 4, Sampler: r.materialSampler},
			{Binding: 5, Buffer: r.lightStorageBuf, Size: r.lightStorageCap * lightRecordSize},
			{Binding: 6, TextureView: panorama},
			{Binding: 7, Sampler: r.panoramaSampler},
			{Binding: 8, TextureView: irradiance},
			{Binding: 9, Buffer: r.rectTableBuf, Size: r.rectTableSize},
			{Binding: 10, TextureView: localMap},
			{Binding: 11, Buffer: r.local.records, Size: maxLocalShadowMaps * localShadowRecordSize},
			{Binding: 12, TextureView: behind},
			{Binding: 13, Sampler: sampler},
		},
		Label: label,
	})
}

// sceneUniformSize is the layout size of the Scene struct in WGSL. 4 mat4
// (viewProj + 3 cascade lightViewProjs) = 256, plus 9 vec4 = 144 -> 400 bytes,
// plus the static shadow layer: a mat4 at 400 and a vec4 at 464 -> 480 bytes,
// plus the fog vec4 at 480 and the display vec4 at 496 -> 512 bytes, plus the
// seven vec4 of the light probes at 512 -> 624 bytes, plus the environment probes:
// a vec4 at 624 and four volumes of five vec4 -> 960 bytes, plus the two vec4 of
// the wind at 960 -> 992 bytes.
//
// lightParams was appended at 384, the static layer lanes at 400, fog at 480,
// displayParams at 496 and the probes at 512. Every earlier offset stayed, so the CPU decode in render/gpu/headless/device.go
// activeLighting needs one added read and no edit to an existing one.
const sceneUniformSize = 992

type sceneUniformBlock struct {
	viewProj       mat4
	lightViewProjs [cascadeCount]mat4
	cameraPos      [4]float32
	// lightDir.w is how many levels the copy of the opaque scene has, or zero when
	// nothing in the scene is glass.
	lightDir     [4]float32
	lightColor   [4]float32
	ambientColor [4]float32
	skyColor     [4]float32
	groundColor  [4]float32
	// cascadeSplits.xyz are the view-space far distances for cascades 0/1/2.
	// Cascade i covers the frustum slice [split_{i-1}, split_i] (split_{-1} =
	// camera near). Cascade 2 extends to the camera far plane regardless.
	cascadeSplits [4]float32
	// envParams.x = intensity, y = Y rotation radians, z = has a cubemap, w = one
	// more than the last mip level of an environment image, or zero without one.
	envParams [4]float32
	// lightParams.x is how many records the light storage buffer holds this
	// frame. lightParams.y is the index of the light the cascaded shadow map is
	// fitted to, or -1 when no light reads it. z turns on four-tap shadows, and w
	// is one for an orthographic camera.
	lightParams [4]float32
	// staticLightViewProj and staticParams describe the static shadow layer:
	// staticParams.x is one when the layer holds a map this frame and y is its
	// depth bias. Both stay zero without a static caster. z and w hold the settings
	// of the weights for see-through meshes, see weightedWGSL.
	staticLightViewProj mat4
	staticParams        [4]float32
	// fogParams holds the fog color and, in w, its density. Zero density is no fog.
	fogParams [4]float32
	// displayParams.x is one more than the mode of the tone curve that the
	// materials apply, or zero when the present pass applies it. y is the
	// exposure. z is 1 when the materials encode sRGB. w is 1 when textured
	// surfaces do so for their texture alone.
	displayParams [4]float32
	probes        probeLight
	imageProbes   environmentProbeBlock
	wind          [2][4]float32
}

// sceneUniformBytes packs the scene uniform block into a Renderer-owned buffer
// and returns it. The writes go straight into the buffer, so packing costs no
// allocation at all. The previous version allocated the output plus eleven
// throwaway float32 conversion slices on every frame.
func (r *Renderer) sceneUniformBytes(s sceneUniformBlock) []byte {
	out := r.sceneUniformScratch[:]
	putFloat32s(out[0:64], s.viewProj[:])
	for i := 0; i < cascadeCount; i++ {
		putFloat32s(out[64+i*64:64+(i+1)*64], s.lightViewProjs[i][:])
	}
	base := 64 + cascadeCount*64
	putFloat32s(out[base+0:base+16], s.cameraPos[:])
	putFloat32s(out[base+16:base+32], s.lightDir[:])
	putFloat32s(out[base+32:base+48], s.lightColor[:])
	putFloat32s(out[base+48:base+64], s.ambientColor[:])
	putFloat32s(out[base+64:base+80], s.skyColor[:])
	putFloat32s(out[base+80:base+96], s.groundColor[:])
	putFloat32s(out[base+96:base+112], s.cascadeSplits[:])
	putFloat32s(out[base+112:base+128], s.envParams[:])
	putFloat32s(out[base+128:base+144], s.lightParams[:])
	putFloat32s(out[base+144:base+208], s.staticLightViewProj[:])
	putFloat32s(out[base+208:base+224], s.staticParams[:])
	putFloat32s(out[base+224:base+240], s.fogParams[:])
	putFloat32s(out[base+240:base+256], s.displayParams[:])
	putFloat32s(out[base+256:base+368], s.probes[:])
	s.imageProbes.pack(out[base+368:])
	putFloat32s(out[base+704:base+720], s.wind[0][:])
	putFloat32s(out[base+720:base+736], s.wind[1][:])
	return out
}

// fogParams packs the exponential-squared fog. A density without a color gives
// gray fog, as in the browser.
func fogParams(env engine.RenderEnvironment) [4]float32 {
	if !(env.FogDensity > 0) {
		return [4]float32{}
	}
	c := parseCSSColor(env.FogColor, [3]float32{0.5, 0.5, 0.5})
	return [4]float32{c[0], c[1], c[2], float32(env.FogDensity)}
}

// displayParams tells the materials to write screen color instead of light. The
// browser runtime does this in every scene whose effects need no light, so the
// background, unlit colors and lines stay as authored and see-through surfaces
// blend screen colors. See planTone. An external pass needs the light too.
func (r *Renderer) displayParams(b engine.RenderBundle) [4]float32 {
	if r.planTone(b).light {
		return [4]float32{}
	}
	cfg := resolveToneMapConfig(b)
	mode := toneMapModeCode(cfg.mode)
	out := [4]float32{mode + 1, float32(cfg.exposure)}
	if r.encodesSRGB() {
		out[2] = 1
	} else if !r.srgbColors {
		out[3] = 1
	}
	return out
}

// planTone is planTone for this renderer, whose external passes may need light.
func (r *Renderer) planTone(b engine.RenderBundle) tonePlan {
	return planTone(b, slices.ContainsFunc(r.externalPasses, func(p compute.ExternalComputePass) bool {
		return p.Phase() == compute.PhaseBeforePostFX
	}))
}

// materialToneCurve reports whether the material shader holds a tone curve.
func materialToneCurve(mode float32) bool { return mode <= 3 }

// authoredColor prepares a color that must reach the screen as authored. Only a
// surface format that encodes sRGB itself needs it decoded.
func (r *Renderer) authoredColor(value float64, display [4]float32) float64 {
	if display[0] > 0 && display[2] == 0 && r.srgbColors {
		return linearizeSRGB(value)
	}
	return value
}

// primaryDirectionalIndex returns the index of the light the cascaded shadow map
// is fitted to, or -1 when no authored light qualifies.
//
// The rule: the first light of kind "directional" with CastShadow wins, and
// without one the first light of kind "directional". A direction of exactly
// zero disqualifies the winner, because a zero vector names no direction. A
// later directional light never replaces a disqualified earlier one.
//
// A winner without CastShadow steers the fit, but reads no shadow map: see
// shadowDirectionalIndex.
//
// resolveDirectionalLight and resolveSceneLights both call this, so the light
// that steers the cascade fit is always the same light that reads the shadow
// map in litWGSL. Two separate rules would drift and put the shadow on a light
// the cascades were never fitted to.
func primaryDirectionalIndex(lights []engine.RenderLight) int {
	first := -1
	for i := range lights {
		if lights[i].Kind != "directional" {
			continue
		}
		if lights[i].CastShadow {
			first = i
			break
		}
		if first < 0 {
			first = i
		}
	}
	if first < 0 {
		return -1
	}
	if l := &lights[first]; l.DirectionX == 0 && l.DirectionY == 0 && l.DirectionZ == 0 {
		return -1
	}
	return first
}

// shadowDirectionalIndex returns the index of the light that reads the cascaded
// shadow map, or -1 when no directional light asks for a shadow.
func shadowDirectionalIndex(lights []engine.RenderLight) int {
	if i := primaryDirectionalIndex(lights); i >= 0 && lights[i].CastShadow {
		return i
	}
	return -1
}

// resolveDirectionalLight picks a primary directional light from the bundle's
// Lights + Environment. If none exist it falls back to a tasteful default —
// unlit demos should still render usefully.
func resolveDirectionalLight(b engine.RenderBundle) (dir [3]float32, color [4]float32, ambient [4]float32) {
	dir = [3]float32{-0.4, -1.0, -0.3}
	color = [4]float32{1, 0.96, 0.9, 1.0} // w = intensity
	ambient = [4]float32{0.35, 0.38, 0.45, 0.35}

	if idx := primaryDirectionalIndex(b.Lights); idx >= 0 {
		l := b.Lights[idx]
		dx, dy, dz := float32(l.DirectionX), float32(l.DirectionY), float32(l.DirectionZ)
		length := float32(math.Sqrt(float64(float32(dx*dx) + float32(dy*dy) + float32(dz*dz))))
		if length > 0 {
			dir = [3]float32{dx / length, dy / length, dz / length}
		}
		lc := parseCSSColor(l.Color, [3]float32{1, 1, 1})
		intensity := float32(l.Intensity)
		if intensity == 0 {
			intensity = 1.0
		}
		color = [4]float32{lc[0], lc[1], lc[2], intensity}
	}

	env := b.Environment
	if env.NoDefaultLight {
		ac := parseCSSColor(env.AmbientColor, [3]float32{1, 1, 1})
		ambient = [4]float32{ac[0], ac[1], ac[2], float32(env.AmbientIntensity)}
	} else if env.AmbientColor != "" || env.AmbientIntensity != 0 {
		ac := parseCSSColor(env.AmbientColor, [3]float32{0.5, 0.5, 0.5})
		intensity := float32(env.AmbientIntensity)
		if intensity == 0 {
			intensity = 0.3
		}
		ambient = [4]float32{ac[0], ac[1], ac[2], intensity}
	}
	return dir, color, ambient
}

// resolveHemisphereAmbient pulls sky + ground colors from the bundle's
// Environment for the hemisphere-ambient IBL approximation. When unset,
// defaults to a soft overcast (warm sky, cool ground) tuned to read well
// with primitive geometry.
func resolveHemisphereAmbient(b engine.RenderBundle) (sky [4]float32, ground [4]float32) {
	env := b.Environment
	if env.NoDefaultLight {
		return scaledLight(env.SkyColor, [3]float32{0.88, 0.94, 1}, env.SkyIntensity),
			scaledLight(env.GroundColor, [3]float32{0.12, 0.16, 0.22}, env.GroundIntensity)
	}
	skyRGB := parseCSSColor(env.SkyColor, [3]float32{0.80, 0.88, 1.00})
	groundRGB := parseCSSColor(env.GroundColor, [3]float32{0.28, 0.24, 0.22})
	skyI := float32(env.SkyIntensity)
	if skyI == 0 {
		skyI = 1.0
	}
	groundI := float32(env.GroundIntensity)
	if groundI == 0 {
		groundI = 1.0
	}
	return [4]float32{float32(skyRGB[0] * skyI), float32(skyRGB[1] * skyI), float32(skyRGB[2] * skyI), 1},
		[4]float32{float32(groundRGB[0] * groundI), float32(groundRGB[1] * groundI), float32(groundRGB[2] * groundI), 1}
}

func scaledLight(color string, unset [3]float32, intensity float64) [4]float32 {
	rgb, scale := parseCSSColor(color, unset), float32(intensity)
	return [4]float32{float32(rgb[0] * scale), float32(rgb[1] * scale), float32(rgb[2] * scale), 1}
}

// The scene light array.
//
// litWGSL reads a storage array of Light records. The seven vec4 below carry the
// same fields, in the same order, as the browser Light struct in
// client/js/bootstrap-src/16a-scene-webgpu.js.
const (
	// lightFloats is the float count of one packed light: seven vec4.
	lightFloats = 28
	// lightRecordSize is the byte size of one packed light.
	lightRecordSize = lightFloats * 4
	// lightCapacityMin and lightCapacityMax bound the storage buffer. They
	// match SCENE_WEBGPU_LIGHT_CAPACITY_MIN and _MAX in the browser renderer,
	// so neither backend accepts a scene the other rejects.
	lightCapacityMin = 8
	lightCapacityMax = 256
)

// Light kind codes. Codes 0 to 5 are the numbers both browser renderers write,
// so a scene reads the same kind on every backend.
const (
	lightKindAmbient     = 0
	lightKindDirectional = 1
	lightKindPoint       = 2
	lightKindSpot        = 3
	lightKindHemisphere  = 4
	lightKindRectArea    = 5
)

// packedLight is one scene light in the layout litWGSL reads.
type packedLight [lightFloats]float32

// lightKindCode maps an engine.RenderLight kind to its shader kind code.
//
// A light probe maps to ambient, not to point. A probe carries no position, so
// a point code would invent a distance falloff the author never asked for. Both
// browser renderers make the same choice. resolveProbeLight takes a probe with
// coefficients instead.
//
// An unknown kind maps to point, which is what both browser renderers do.
func lightKindCode(kind string) float32 {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "ambient":
		return lightKindAmbient
	case "light-probe":
		return lightKindAmbient
	case "directional":
		return lightKindDirectional
	case "point":
		return lightKindPoint
	case "spot":
		return lightKindSpot
	case "hemisphere":
		return lightKindHemisphere
	case "rect-area", "rectarea", "area", "tube-area":
		return lightKindRectArea
	default:
		return lightKindPoint
	}
}

// resolveSceneLights packs every authored light into out and returns the packed
// slice together with the index of the light that reads the shadow map.
//
// Defaults follow sceneWebGPUPackLights in the browser renderer field for
// field, because engine.RenderBundle marshals with omitempty: a zero on this
// side is an absent field on that side, and an absent field takes the browser
// default. Intensity 0 becomes 1, decay 0 becomes 2, shadow bias 0 becomes
// 0.005, and a direction of exactly zero becomes straight down.
//
// A bundle with no lights at all takes one synthetic key light, which is the
// same fallback resolveDirectionalLight applies. An unlit demo still renders.
// A bundle that authors any light takes only the lights it authored, which is
// what both browser renderers do.
//
// out is reused across frames. Pass the previous slice to allocate nothing.
func resolveSceneLights(b engine.RenderBundle, out []packedLight) ([]packedLight, int) {
	out = out[:0]
	for _, l := range b.Lights {
		var rec packedLight
		// position.xyz + kind code
		rec[0] = float32(l.X)
		rec[1] = float32(l.Y)
		rec[2] = float32(l.Z)
		rec[3] = lightKindCode(l.Kind)

		// direction.xyz + intensity
		dx, dy, dz := float32(l.DirectionX), float32(l.DirectionY), float32(l.DirectionZ)
		if dx == 0 && dy == 0 && dz == 0 {
			dy = -1
		}
		intensity := float32(l.Intensity)
		if intensity == 0 {
			intensity = 1
		}
		if lightHasHarmonics(&l) {
			intensity = 0 // resolveProbeLight adds its light
		}
		rec[4], rec[5], rec[6], rec[7] = dx, dy, dz, intensity

		// color.rgb + range
		lc := parseCSSColor(l.Color, [3]float32{1, 1, 1})
		rec[8], rec[9], rec[10] = lc[0], lc[1], lc[2]
		// scene.Zero computes as 0, which is no limit.
		if l.Range > 1e-20 {
			rec[11] = float32(l.Range)
		}

		// params: decay, shadow bias, 1 + the first shadow map, which
		// resolveLocalShadows sets, and cone angle
		decay := float32(l.Decay)
		if decay == 0 {
			decay = 2
		}
		bias := float32(l.ShadowBias)
		if bias == 0 {
			bias = 0.005
			switch rec[3] {
			case lightKindSpot:
				bias = 0.00002
			case lightKindRectArea:
				bias = 0.0001
			}
		}
		angle := float32(l.Angle)
		if angle <= 0 && strings.EqualFold(l.Kind, "spot") {
			angle = math.Pi / 6 // the cone the browser gives a spot light without one
		}
		if rec[3] == lightKindRectArea {
			angle = lightAreaShape(l)
		}
		rec[12], rec[13], rec[14], rec[15] = decay, bias, 0, angle

		// groundPenumbra: hemisphere ground colour + spot penumbra
		gc := parseCSSColor(l.GroundColor, [3]float32{0, 0, 0})
		rec[16], rec[17], rec[18] = gc[0], gc[1], gc[2]
		rec[19] = clamp01f(float32(l.Penumbra))

		if rec[3] == lightKindRectArea {
			halfWidth, halfHeight := rectLightEdges(l)
			copy(rec[20:], halfWidth[:])
			copy(rec[24:], halfHeight[:])
		}

		out = append(out, rec)
	}
	if len(out) == 0 && b.Environment.NoDefaultLight {
		return out, -1
	}
	if len(out) == 0 {
		out = append(out, fallbackKeyLight())
		// The cascades are fitted to the same fallback direction, so the
		// synthetic light is the one that reads the shadow map.
		return out, 0
	}
	return out, shadowDirectionalIndex(b.Lights)
}

// fallbackKeyLight is the built-in directional light a bundle with no lights
// takes. Its direction, colour and intensity are the defaults
// resolveDirectionalLight substitutes, so a scene with no authored light shades
// exactly as it did before the light array arrived.
//
// The direction stays unnormalized here. litWGSL normalizes it, exactly as it
// normalizes scene.lightDir.
func fallbackKeyLight() packedLight {
	var rec packedLight
	rec[3] = lightKindDirectional
	rec[4], rec[5], rec[6] = -0.4, -1.0, -0.3
	rec[7] = 1
	rec[8], rec[9], rec[10] = 1, 0.96, 0.9
	rec[12] = 2     // decay, unread by a directional light
	rec[13] = 0.005 // shadow bias, unread for the light with the cascades
	return rec
}

// lightStorageCapacityFor returns the record capacity that holds count lights: a
// power of two, at least the minimum, never past the maximum. It mirrors
// sceneWebGPULightCapacityFor in the browser renderer.
func lightStorageCapacityFor(count int) int {
	capacity := lightCapacityMin
	for capacity < count && capacity < lightCapacityMax {
		capacity *= 2
	}
	if capacity > lightCapacityMax {
		return lightCapacityMax
	}
	return capacity
}

// ensureLightStorage grows the light storage buffer to hold count lights.
//
// Growing replaces the buffer, and the lit bind groups hold the old one, so this
// clears the environment bind group key. Frame calls
// ensureEnvironmentBindGroups later in the same frame, which rebuilds both lit
// bind groups against the new buffer.
func (r *Renderer) ensureLightStorage(count int) error {
	capacity := lightStorageCapacityFor(count)
	if r.lightStorageBuf != nil && r.lightStorageCap >= capacity {
		return nil
	}
	buf, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  capacity * lightRecordSize,
		Usage: gpu.BufferUsageStorage | gpu.BufferUsageCopyDst,
		Label: "bundle.scene.lights",
	})
	if err != nil {
		return fmt.Errorf("bundle: create light storage buffer: %w", err)
	}
	if r.lightStorageBuf != nil {
		r.lightStorageBuf.Destroy()
		// Force ensureEnvironmentBindGroups to rebuild the lit bind groups.
		r.envBindGroupKey = ""
	}
	r.lastLightBytes = r.lastLightBytes[:0]
	r.lightStorageBuf = buf
	r.lightStorageCap = capacity
	return nil
}

// lightStorageBytes packs the light records into a Renderer-owned buffer and
// returns it. Records past the buffer capacity are dropped; the count written
// into the scene uniform is clamped to match, so the shader never reads past
// the array.
func (r *Renderer) lightStorageBytes(records []packedLight) ([]byte, int) {
	count := len(records)
	if count > r.lightStorageCap {
		count = r.lightStorageCap
	}
	need := count * lightRecordSize
	if cap(r.lightEncodeScratch) < need {
		r.lightEncodeScratch = make([]byte, need)
	}
	out := r.lightEncodeScratch[:need]
	for i := 0; i < count; i++ {
		putFloat32s(out[i*lightRecordSize:(i+1)*lightRecordSize], records[i][:])
	}
	return out, count
}

func destroyPassResources(p *passResources) {
	if p == nil {
		return
	}
	if p.positions != nil {
		p.positions.Destroy()
	}
	if p.colors != nil {
		p.colors.Destroy()
	}
}

func destroyPrimitiveResources(p *primitiveResources) {
	if p == nil {
		return
	}
	if p.positions != nil {
		p.positions.Destroy()
	}
	if p.colors != nil {
		p.colors.Destroy()
	}
	if p.normals != nil {
		p.normals.Destroy()
	}
}

func destroySkinResources(s *skinResources) {
	if s == nil {
		return
	}
	if s.joints != nil {
		s.joints.Destroy()
	}
	if s.weights != nil {
		s.weights.Destroy()
	}
	if s.bindPose != nil {
		s.bindPose.Destroy()
	}
}

// float64sToFloat32Bytes reinterprets a slice of float64 as little-endian
// float32 bytes. The bundle uses float64 for server-side readability; GPU
// buffers want float32.
func float64sToFloat32Bytes(src []float64) []byte {
	if len(src) == 0 {
		return nil
	}
	out := make([]byte, len(src)*4)
	for i, f := range src {
		bits := math.Float32bits(float32(f))
		out[i*4+0] = byte(bits)
		out[i*4+1] = byte(bits >> 8)
		out[i*4+2] = byte(bits >> 16)
		out[i*4+3] = byte(bits >> 24)
	}
	return out
}

// instanceRecordBytes allocates and packs one instance record per transform.
// Frame does not use it — recordCullPass packs into a reusable buffer through
// instanceRecordInto. Single-shot callers such as the object-mesh upload path
// use this wrapper.
func instanceRecordBytes(transforms []float64, instanceCount int, pickBase uint32) []byte {
	if instanceCount <= 0 {
		return nil
	}
	out := make([]byte, instanceCount*instanceRecordStride)
	instanceRecordInto(out, transforms, instanceCount, pickBase)
	return out
}

// float32sToBytes encodes a float32 slice as little-endian bytes.
func float32sToBytes(src []float32) []byte {
	if len(src) == 0 {
		return nil
	}
	out := make([]byte, len(src)*4)
	for i, f := range src {
		bits := math.Float32bits(f)
		out[i*4+0] = byte(bits)
		out[i*4+1] = byte(bits >> 8)
		out[i*4+2] = byte(bits >> 16)
		out[i*4+3] = byte(bits >> 24)
	}
	return out
}

func putUint32LE(dst []byte, v uint32) {
	dst[0] = byte(v)
	dst[1] = byte(v >> 8)
	dst[2] = byte(v >> 16)
	dst[3] = byte(v >> 24)
}

func whiteColorsFor(vertexCount int) []byte {
	out := make([]byte, vertexCount*12)
	one := math.Float32bits(1.0)
	for i := 0; i < vertexCount*3; i++ {
		out[i*4+0] = byte(one)
		out[i*4+1] = byte(one >> 8)
		out[i*4+2] = byte(one >> 16)
		out[i*4+3] = byte(one >> 24)
	}
	return out
}

// parseBackground reads a clear color. One that says nothing to look at becomes a
// visible near-black, so bad data stays debuggable.
func parseBackground(s string) gpu.Color {
	if rgba, ok := csscolor.Parse(s); ok && rgba[3] > 0 {
		return gpu.Color{R: rgba[0], G: rgba[1], B: rgba[2], A: 1}
	}
	return gpu.Color{R: 0.05, G: 0.06, B: 0.08, A: 1}
}

// parseCSSColor reads any CSS color that csscolor knows, or returns fallback.
func parseCSSColor(s string, fallback [3]float32) [3]float32 {
	if rgb, ok := tryParseCSSColor(s); ok {
		return rgb
	}
	return fallback
}

func tryParseCSSColor(s string) ([3]float32, bool) {
	rgba, ok := csscolor.Parse(s)
	return [3]float32{float32(rgba[0]), float32(rgba[1]), float32(rgba[2])}, ok
}
