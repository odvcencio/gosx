package scene

import (
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/motion"
)

const DefaultEngineName = "GoSXScene3D"

var defaultCapabilities = []string{"canvas", "webgpu", "webgl", "animation"}

const (
	// ControlOrbit enables pointer-drag orbit and wheel zoom around ControlTarget.
	ControlOrbit = "orbit"
	// ControlFirstPerson enables FPS-style look and WASD movement with a
	// horizon-locked vertical axis.
	ControlFirstPerson = "first-person"
	// ControlFly enables free-flight look and movement, including vertical pitch
	// in the forward vector.
	ControlFly = "fly"
)

// Vector3 is a basic 3D point or direction.
type Vector3 struct {
	X float64 `json:"x,omitempty"`
	Y float64 `json:"y,omitempty"`
	Z float64 `json:"z,omitempty"`
}

// Euler stores XYZ rotation in radians.
type Euler struct {
	X float64 `json:"x,omitempty"`
	Y float64 `json:"y,omitempty"`
	Z float64 `json:"z,omitempty"`
}

// PerspectiveCamera describes the current Scene3D camera contract.
type PerspectiveCamera struct {
	// Position is where the camera stands. A mounted camera without a position
	// (all three zero) stands at Z 6; for one at the origin set Z to
	// scene.Zero.
	Position     Vector3
	Rotation     Euler
	FOV          float64
	PortraitFOV  float64 // optional vertical field of view for portrait viewports
	Near         float64
	Far          float64
	TransitionMS float64 // if > 0, the page eases to this camera over this many milliseconds instead of cutting
	// Orbit, when set, also moves the orbit controls' target and limits, so the
	// player's mouse orbit continues around the new target. Nil leaves them as
	// they are. With orbit controls the mounted camera always faces the orbit
	// target and keeps only this camera's Position, so a camera that looks at a
	// new point must carry that point as Orbit.Target.
	Orbit *Orbit
}

// OrthographicCamera describes a non-perspective camera for CAD, editor, and
// 2D-in-3D views. Left/Right/Top/Bottom are world-space view bounds before
// Zoom. If all bounds are zero the runtime derives a 6-unit-tall view from the
// current viewport aspect ratio. A Props.OrthographicCamera that is not nil
// selects this camera, even with every field zero. As for PerspectiveCamera, a
// mounted camera without a position stands at Z 6.
type OrthographicCamera struct {
	Position     Vector3
	Rotation     Euler
	Left         float64
	Right        float64
	Top          float64
	Bottom       float64
	Zoom         float64
	Near         float64
	Far          float64
	TransitionMS float64 // if > 0, the page eases to this camera over this many milliseconds instead of cutting
}

// Environment describes scene-wide ambient, hemisphere, and image-based lighting.
type Environment struct {
	AmbientColor string
	// AmbientIntensity, SkyIntensity and GroundIntensity are the strengths of
	// the three scene-wide lights, with no upper limit. Unset (0) is no light.
	AmbientIntensity float64
	SkyColor         string
	SkyIntensity     float64
	GroundColor      string
	GroundIntensity  float64
	EnvironmentMap   string
	// IBL carries prefiltered HDR products and their sampling semantics. It is
	// additive metadata; renderer capability remains governed by capability.Matrix.
	IBL EnvironmentIBL
	// Probes supplies local image-based lighting volumes for the WebGPU PBR renderer.
	Probes []EnvironmentProbe
	// ClusteredLighting assigns finite-range lights to view-space cells on WebGPU
	// and in the native renderer.
	ClusteredLighting bool
	// Sky selects the background source drawn behind the scene. A nil Sky
	// keeps the flat Props.Background clear color. See sky.go.
	Sky *Sky
	// Ocean describes the open-ocean surface. See ocean.go.
	Haze          *Haze
	VolumetricFog *VolumetricFogConfig
	Ocean         *Ocean
	// Terrain is the heightmap ground surface. See terrain.go.
	Terrain *Terrain
	// Wind is the shared wind field vegetation sways under. See wind.go.
	Wind *Wind
	// EnvIntensity scales image-based lighting, with no upper limit. Unset (0)
	// means 1; scene.Zero switches it off.
	EnvIntensity float64
	EnvRotation  float64
	// Exposure scales the picture before tone mapping, with no upper limit.
	// Unset (0) means 1; scene.Zero is black.
	Exposure float64
	// AutoExposure adapts exposure to the scene's brightness over time. Nil
	// keeps Exposure fixed. See exposure.go.
	AutoExposure *AutoExposure
	ToneMapping  string // "aces", "reinhard", "filmic", "agx", "gt", "linear", "" (default = aces)
	// LightModel "physical" decodes light, ambient, hemisphere and fog colours
	// from sRGB to linear, and lights ambient and hemisphere terms as indirect
	// diffuse: no light on metals, and darkened by ambient occlusion. Empty
	// (default): the legacy flat model.
	LightModel string
	FogColor   string
	FogDensity float64 // for exponential fog (0 = no fog)
	// Crowds are stadium, arena and concert audiences. See crowd.go and
	// docs/scene3d-crowd.md.
	Crowds []Crowd
	// Content-gated Lazy WebGPU/world-streaming features (nil/empty/disabled = 0 wire bytes).
	VisBuffer        *VisBufferConfig        `json:"visBuffer,omitempty"`
	VSM              *VSMConfig              `json:"vsm,omitempty"`
	GI               *GIConfig               `json:"gi,omitempty"`
	PathTracer       *PathTracerConfig       `json:"pathTracer,omitempty"`
	TAAU             *TAAUConfig             `json:"taau,omitempty"`
	HairSSS          *HairSSSConfig          `json:"hairSSS,omitempty"`
	GPUBVH           *GPUBVHConfig           `json:"gpuBVH,omitempty"`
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
	Transition       Transition
	InState          *EnvironmentProps
	OutState         *EnvironmentProps
	Live             []string
}

// PipelineWarmupDescriptor carries one runtime pipeline warm-up request. The
// descriptor remains open-ended because pipeline layouts are renderer-specific.
//
// Each backend compiles the entries written in its shader language:
//
//   - WebGPU: "wgsl" (one module for every stage) or "wgslSources" keyed by
//     "vertex", "fragment" or "compute"; "descriptor", the GPU pipeline
//     descriptor without its modules (layout defaults to "auto"); and "kind":
//     "render-pipeline" (default), "compute-pipeline" or "shader-module".
//   - WebGL2: "vertexGLSL" and "fragmentGLSL", one program.
//
// "label" names the entry in the console warning of one that fails to compile.
type PipelineWarmupDescriptor map[string]any

// Props is the typed Go-side Scene3D surface. It lowers into the current
// Scene3D compatibility prop bag while preserving room for a real scene graph.
type Props struct {
	ExperienceRef string `json:"experienceRef,omitempty"`

	ProgramRef           string   `json:"-"`
	Capabilities         []string `json:"-"`
	RequiredCapabilities []string `json:"-"`
	Width                int      `json:"width,omitempty"`
	Height               int      `json:"height,omitempty"`
	Label                string   `json:"label,omitempty"`
	AriaLabel            string   `json:"ariaLabel,omitempty"`
	Background           string   `json:"background,omitempty"`
	Controls             string   `json:"controls,omitempty"`
	Walk                 *Walk    `json:"walk,omitempty"`
	Vessel               *Vessel  `json:"vessel,omitempty"`
	AutoRotate           *bool    `json:"autoRotate,omitempty"`
	Responsive           *bool    `json:"responsive,omitempty"`
	FillHeight           *bool    `json:"fillHeight,omitempty"`
	PreferWebGPU         *bool    `json:"preferWebGPU,omitempty"`
	PreferWebGL          *bool    `json:"preferWebGL,omitempty"`
	ForceWebGL           *bool    `json:"forceWebGL,omitempty"`
	RequireWebGL         *bool    `json:"requireWebGL,omitempty"`
	PreferCanvas         *bool    `json:"preferCanvas,omitempty"`
	// OffscreenWorker draws the scene in a web worker. The page keeps controls,
	// picking and DOM layers; scenes whose renderer needs the page, and browsers
	// without OffscreenCanvas, draw on the main thread as before.
	OffscreenWorker    *bool  `json:"offscreenWorker,omitempty"`
	UnsupportedMessage string `json:"unsupportedMessage,omitempty"`
	// CanvasAlpha lets the page show through the canvas where the scene draws
	// nothing. Bool(false) makes the canvas opaque on both backends. Nil (the
	// default) is transparent on WebGPU, and on WebGL2 only when Background is
	// "transparent".
	CanvasAlpha          *bool  `json:"canvasAlpha,omitempty"`
	DragToRotate         *bool  `json:"dragToRotate,omitempty"`
	PointerLock          *bool  `json:"pointerLock,omitempty"`
	DeferPostFX          *bool  `json:"deferPostFX,omitempty"`
	DeferPostFXDelayMS   int    `json:"deferPostFXDelayMS,omitempty"`
	DragSignalNamespace  string `json:"dragSignalNamespace,omitempty"`
	PickSignalNamespace  string `json:"pickSignalNamespace,omitempty"`
	EventSignalNamespace string `json:"eventSignalNamespace,omitempty"`
	// Timelines advertises the optional runtime for finite object and camera playback.
	Timelines *bool `json:"timelines,omitempty"`
	// ParticleBursts advertises the optional runtime and compute support for event effects.
	ParticleBursts *bool `json:"particleBursts,omitempty"`
	// CameraInputSignal: when set, the engine applies the camera from this shared
	// signal (null/absent = user controls). Drives follow-mode without app JS.
	CameraInputSignal string `json:"cameraInputSignal,omitempty"`
	// SelectionInputSignal: when set, the engine reads the selected object id from
	// this shared signal and outlines the match (same render path as Mesh.Selected).
	// Bidirectional: the engine also writes its own viewport picks here (typically
	// PickSignalNamespace + ".selectedID").
	SelectionInputSignal string `json:"selectionInputSignal,omitempty"`
	// CameraOutputSignal: when set, the engine publishes the camera into this shared
	// signal on change. Suppressed while CameraInputSignal is active, including
	// each step of a move that a camera with TransitionMS from that signal starts.
	// Bind it to a different signal than CameraInputSignal: a move that a call
	// starts publishes its steps, and an echo into the input would end that move.
	CameraOutputSignal string `json:"cameraOutputSignal,omitempty"`
	// CursorOutputSignal: when set, the engine publishes the normalized pointer
	// {x,y} in [0,1] over the canvas into this shared signal.
	CursorOutputSignal string `json:"cursorOutputSignal,omitempty"`
	// GizmoInputSignal: when set, the engine reads the active transform-tool
	// mode ("translate" | "rotate" | "scale" | "" for none) from this shared
	// signal and switches the TransformControls gizmo helper live — no page
	// reload / re-render trip needed. Meshes opted into gizmo-mode-driven
	// visibility via Mesh.GizmoRing are shown only while the signal matches
	// "rotate"; everything else is untouched.
	GizmoInputSignal string `json:"gizmoInputSignal,omitempty"`
	// GizmoOutputSignal: when set, the client gizmo drag controller publishes
	// each drag phase ({target, mode, axis, phase, position, rotation, scale})
	// into this shared signal, in addition to dispatching the
	// "gosx:scene3d:input" mount event with kind "gizmo-commit".
	GizmoOutputSignal string       `json:"gizmoOutputSignal,omitempty"`
	CapabilityTier    string       `json:"capabilityTier,omitempty"`
	Compression       *Compression `json:"compression,omitempty"`
	ControlTarget     Vector3
	ControlRotateMode string `json:"controlRotateMode,omitempty"`
	// ControlRotateDirection selects how orbit pointer deltas map to camera
	// motion. "orbit" preserves the historical camera-following direction;
	// "grab" makes the viewport track the pointer like a grabbed scene.
	ControlRotateDirection string  `json:"controlRotateDirection,omitempty"`
	ControlRotateSpeed     float64 `json:"controlRotateSpeed,omitempty"`
	// ControlZoom opts into damped wheel, pinch and focused keyboard zoom in all camera modes.
	// Optics adds a signal-driven instrument without application JavaScript.
	Optics        *Optics       `json:"optics,omitempty"`
	Presentation  *Presentation `json:"presentation,omitempty"`
	DayCycle      *DayCycle     `json:"dayCycle,omitempty"`
	Exploration   *Exploration  `json:"-"`
	MetricsSignal string        `json:"metricsSignal,omitempty"`
	ControlZoom   *bool         `json:"controlZoom,omitempty"`
	// ControlPan adds two-finger screen-space panning to ControlZoom. A named
	// handle also supports pointer drag and arrow keys without taking over
	// single-pointer object interactions on the scene canvas.
	ControlPan         *bool   `json:"controlPan,omitempty"`
	ControlPanHandle   string  `json:"controlPanHandle,omitempty"`
	ControlZoomMinFOV  float64 `json:"controlZoomMinFOV,omitempty"`
	ControlZoomMaxFOV  float64 `json:"controlZoomMaxFOV,omitempty"`
	ControlZoomSpeed   float64 `json:"controlZoomSpeed,omitempty"`
	ControlLookSpeed   float64 `json:"controlLookSpeed,omitempty"`
	ControlMoveSpeed   float64 `json:"controlMoveSpeed,omitempty"`
	ControlMinDistance float64 `json:"controlMinDistance,omitempty"`
	ControlMaxDistance float64 `json:"controlMaxDistance,omitempty"`
	ControlPitchLimit  float64 `json:"controlPitchLimit,omitempty"`
	ScrollCameraStart  float64 `json:"scrollCameraStart,omitempty"`
	ScrollCameraEnd    float64 `json:"scrollCameraEnd,omitempty"`
	// ScrollCameraOffset applies a camera-position delta per CSS pixel scrolled.
	// It complements ScrollCameraStart/End, which preserve the legacy z-range
	// interpolation contract.
	ScrollCameraOffset Vector3 `json:"scrollCameraOffset,omitempty"`
	// ScrollFrameRate temporarily raises the animation cadence while a
	// scroll-camera scene is receiving input. A scene can keep a conservative
	// idle MaxFrameRate while matching the display during active wheel or
	// trackpad movement, then automatically returns to the idle cap after the
	// input quiets. Zero preserves the authored idle cadence for back-compat.
	ScrollFrameRate float64 `json:"scrollFrameRate,omitempty"`
	// MaxFrameRate overrides the default 60 FPS cap for ambient animation.
	// Input and transitions follow the display unless a rate is authored.
	MaxFrameRate    float64 `json:"maxFrameRate,omitempty"`
	MaxFPS          float64 `json:"maxFPS,omitempty"`
	FrameIntervalMS float64 `json:"frameIntervalMS,omitempty"`
	// ModelPreparation advertises the opt-in Surface.PrepareModels authority.
	ModelPreparation *bool `json:"modelPreparation,omitempty"`
	// ShaderWarmup compiles the listed materials and draw variants before the
	// first frame and reports progress. See ShaderWarmup.
	ShaderWarmup *ShaderWarmup `json:"-"`
	// XR offers the scene in a WebXR headset. See XR.
	XR *XR `json:"-"`
	// PipelineWarmup lists renderer-specific pipelines to compile with the
	// first frame, for shaders the scene itself does not name. Default: none.
	PipelineWarmup []PipelineWarmupDescriptor `json:"pipelineWarmup,omitempty"`
	// TextAtlases are label textures (numbers, nameplates) drawn in the
	// browser at mount. Materials use TextAtlas.Texture and TextAtlas.Region.
	TextAtlases []TextAtlas `json:"-"`
	// TextureDeliveryProfile selects model-map variants for this mount.
	// "auto" follows device hints; "low", "standard", and "high" set a
	// delivery ceiling. Empty preserves the legacy capability-only policy.
	TextureDeliveryProfile TextureDeliveryProfile `json:"textureDeliveryProfile,omitempty"`
	// RenderBeforeModels lets the scene draw the first frame without waiting for models; models appear when loaded.
	RenderBeforeModels *bool `json:"renderBeforeModels,omitempty"`
	// FramePacing selects the render-loop pacing policy.
	//
	// The only recognized value is "vsync-divisor". The client measures
	// the display's vsync interval and the recent render cost. It then
	// renders on every k-th vsync tick, where k is an integer. The
	// client picks the smallest k from 1 to 4 for which k vsync
	// intervals cover the render cost, with margin. This policy does
	// not skip ticks by a fixed millisecond threshold.
	//
	// This paces evenly across refresh rates. A fixed MaxFrameRate of 50
	// on a 100 Hz display yields an uneven 40 to 48 fps. The
	// vsync-divisor policy yields an exact 50 fps, with k equal to 2.
	//
	// When MaxFrameRate, MaxFPS, or FrameIntervalMS is also set, it
	// remains an upper bound on the paced rate: k grows past 4 when the
	// authored cap needs a longer interval than four vsync ticks. An
	// empty value, or any other string, keeps the existing
	// fixed-interval behavior. Vsync-divisor replaces the default ambient cap;
	// only authored frame-rate caps constrain its divisor.
	FramePacing string `json:"framePacing,omitempty"`
	// MaxDevicePixelRatio overrides the automatic 1.5 DPR cap on phones
	// (coarse pointer and a screen short side of at most 600 CSS pixels).
	// Capability, adaptive-quality and MaxPixels budgets still apply.
	MaxDevicePixelRatio float64 `json:"maxDevicePixelRatio,omitempty"`
	// MaxPixels caps the render target by total backing pixels after DPR.
	// Zero defaults to 2,073,600 pixels (1080p). MaxPixelsUnbounded opts out.
	MaxPixels int `json:"maxPixels,omitempty"`
	// MinDevicePixelRatio overrides the default pixel budget. An explicit
	// positive MaxPixels still takes precedence over this minimum.
	MinDevicePixelRatio float64 `json:"minDevicePixelRatio,omitempty"`
	// AdaptiveQuality defaults to true and may reduce effects and resolution.
	// Set Bool(false) to keep quality fixed.
	AdaptiveQuality       *bool   `json:"adaptiveQuality,omitempty"`
	AdaptiveTargetFrameMS float64 `json:"adaptiveTargetFrameMS,omitempty"`
	AdaptiveWarmupFrames  int     `json:"adaptiveWarmupFrames,omitempty"`
	AdaptivePostFX        *bool   `json:"adaptivePostFX,omitempty"`
	// AdaptiveBudget "gpu" governs AdaptiveQuality by GPU time alone when the
	// renderer has a GPU timer, so a frame that is slow on the CPU keeps its
	// resolution and effects. Empty (default): the slower of CPU and GPU time.
	AdaptiveBudget string `json:"adaptiveBudget,omitempty"`
	// AdaptiveCooldownMS is the sustained-demotion/promotion cooldown for
	// the auto quality governor, in milliseconds. Zero (the default) keeps
	// the browser's default: 1500 ms with a QualityLadder. Positive values are
	// clamped to 100..10000. See AutoQualityGovernor in scene/quality_ladder.go.
	AdaptiveCooldownMS float64 `json:"adaptiveCooldownMS,omitempty"`
	// AdaptiveSevereCooldownMS gates consecutive severe-miss demotions
	// (frames over the severe threshold, 50 ms by default). Zero keeps the
	// browser's default of 750 ms, never above AdaptiveCooldownMS; positive
	// values are clamped to 50..10000. Severe demotions bypass
	// AdaptiveCooldownMS.
	AdaptiveSevereCooldownMS float64 `json:"adaptiveSevereCooldownMS,omitempty"`
	// AutoQualityGovernor optionally carries the full governor config
	// (target, severe threshold, frame counts, promote threshold). Its
	// fields override the Adaptive* props above field by field; a zero
	// TargetFrameMS falls back to AdaptiveTargetFrameMS. Without a target,
	// severe threshold, promote count or promote threshold, the browser's own
	// default for that field applies.
	AutoQualityGovernor *AutoQualityGovernor `json:"-"`
	// GeometryAssets, when set, takes immutable mesh vertex data of at least
	// GeometryAssetMinBytes out of the page: the scene carries a verticesURL
	// for each such object and instanced mesh, and the browser fetches the
	// data before it mounts. Mount the store's handler at its prefix
	// (app.Mount("/gosx/geometry/", assets)); `gosx export` stages the files
	// it serves under /gosx/geometry/. A scene made of large procedural meshes
	// otherwise writes every vertex into the HTML.
	GeometryAssets *GeometryAssets `json:"-"`
	// MSAASamples selects the geometry sample count, with or without post
	// effects. One disables multisampling. Zero (the default) multisamples on
	// capable devices. WebGPU draws 4 samples for any larger value; WebGL2
	// uses the value up to the GPU's limit.
	MSAASamples int `json:"msaaSamples,omitempty"`
	// WebGPUAlphaMode is "premultiplied" (the default) or "opaque", and
	// overrides CanvasAlpha on WebGPU.
	WebGPUAlphaMode string `json:"webgpuAlphaMode,omitempty"`
	// WebGPUColorSpace is "srgb" (the default) or "display-p3", the color space
	// of the WebGPU canvas. The tone-mapping pass converts to it, so authored
	// colors look the same. A frame without that pass holds only sRGB colors and
	// keeps the sRGB canvas, as WebGL2 does, which shows the same colors.
	WebGPUColorSpace string `json:"webgpuColorSpace,omitempty"`
	// WebGPUToneMapping is "standard" (the default) or "extended". Extended lets
	// highlights pass above standard white on a high-dynamic-range screen (see
	// OpticsConfig.EDRHeadroom). Standard-range screens and WebGL2 keep the
	// standard picture.
	WebGPUToneMapping     string `json:"webgpuToneMapping,omitempty"`
	WebGPUPowerPreference string `json:"webgpuPowerPreference,omitempty"`
	Camera                PerspectiveCamera
	OrthographicCamera    *OrthographicCamera
	Stats                 *bool `json:"stats,omitempty"`
	Inspector             *bool `json:"inspector,omitempty"`
	Environment           Environment
	PostFX                PostFX
	Shadows               Shadows
	Physics               PhysicsWorld
	Graph                 Graph
	// QualityLadder declares a bidirectional work-based ABR (adaptive bit
	// rate) ladder — see scene/quality_ladder.go for the design law this
	// schema enforces by construction (no resolution/DPR/postFX-pixel-budget
	// knob exists on QualityRung). When non-empty, the client governor
	// (20-scene-mount.js sceneUpdateAdaptiveQuality) replaces its legacy
	// dprCap-tier behavior with rung promotion/demotion driven off delivered
	// frame time. Empty (the default): existing adaptiveQuality dprCap-tier
	// behavior is unchanged.
	QualityLadder []QualityRung
	// QualityStartRung selects the index into QualityLadder the governor
	// starts at. Defaults to 0 (the crisp raw-composite floor rung) and is
	// clamped to a valid index at lowering time. Ignored when QualityLadder
	// is empty.
	QualityStartRung int
	// PointQualityGroups maps a points-layer NAME to a QualityRung.LayerGroups
	// tag, for points layers that cannot carry Points.QualityGroup directly —
	// most notably GLB-baked point layers extracted at runtime by layer name
	// (the same name the named-material binding path uses). The client draw
	// filter computes each point entry's effective group as: the entry's own
	// authored qualityGroup if non-empty, else PointQualityGroups[entry.name]
	// if present, else "" (unconditionally visible). Entries whose name has
	// no mapping here and no authored qualityGroup are unconditionally
	// visible at every rung, same as an untagged Points node.
	PointQualityGroups map[string]string
	// Audio optionally declares a gosxAudio manifest (buses + clips) for
	// this scene's engine. It lowers under the "audio" prop key, which the
	// client's mountEngine already forwards to
	// window.__gosx.audio.registerManifest — see the Audio type
	// (scene/audio.go) for the two-engine (gosxAudio/arcadeAudio) model.
	Audio *Audio
	// ComputeGraphs attaches Elio pass graphs (from an ElioArtifact or Module)
	// whose exports bind to Selena materials via "gosx:elio:<id>:<export>".
	ComputeGraphs []ComputeGraph
	// Deformables declares GPU-simulated cloth, soft-body, and thin-shell meshes
	// driven by the NeDO + Elio deformable compute pass and published onto the
	// renderer's RoleVertex bus.
	Deformables []Deformable
	// Splats declares 3D Gaussian-splat assets streamed into the Scene3D runtime.
	Splats []SplatIR
	// GPUDriven opts the scene into GPU-driven instancing on the WebGPU
	// backend. Nil (the default) keeps the classic instanced path. See the
	// GPUDriven type (scene/gpu_driven.go).
	GPUDriven *GPUDriven
	// Content-gated Lazy WebGPU/world-streaming features (nil/empty/disabled = 0 wire bytes).
	VisBuffer        *VisBufferConfig        `json:"visBuffer,omitempty"`
	VSM              *VSMConfig              `json:"vsm,omitempty"`
	GI               *GIConfig               `json:"gi,omitempty"`
	PathTracer       *PathTracerConfig       `json:"pathTracer,omitempty"`
	TAAU             *TAAUConfig             `json:"taau,omitempty"`
	HairSSS          *HairSSSConfig          `json:"hairSSS,omitempty"`
	GPUBVH           *GPUBVHConfig           `json:"gpuBVH,omitempty"`
	ElioVFX          *ElioVFXConfig          `json:"elioVFX,omitempty"`
	ElioSynth        *ElioSynthConfig        `json:"elioSynth,omitempty"`
	FloatingOrigin   *FloatingOriginConfig   `json:"floatingOrigin,omitempty"`
	WorldStream      *WorldStreamConfig      `json:"worldStream,omitempty"`
	PipelineIDBCache *PipelineIDBCacheConfig `json:"pipelineIDBCache,omitempty"`
	SWRaster         *SWRasterConfig         `json:"swRaster,omitempty"`
	RadianceCascades *RadianceCascadesConfig `json:"radianceCascades,omitempty"`
	AreaLights       []AreaLight             `json:"areaLights,omitempty"`
}

// Compression configures scalar quantization for Scene3D vertex data.
//
// The codec is per-chunk min/max quantization with bit packing, implemented in
// scene/compress.go. It does not use TurboQuant, and it has no delta stage.
// When non-nil with BitWidth > 0, IR lowering quantizes bulk float arrays.
type Compression struct {
	BitWidth int `json:"bitWidth"` // 1-8, bits per coordinate. 0 = no compression.

	// Progressive enables multi-resolution transport. When true, the scene
	// ships a fast preview at PreviewBitWidth (default 2) alongside the full
	// resolution at BitWidth. The client renders the preview immediately and
	// upgrades when the full data is ready.
	Progressive     bool `json:"progressive,omitempty"`
	PreviewBitWidth int  `json:"previewBitWidth,omitempty"` // default 2 if Progressive is true
	// ProgressiveDelayMS delays the full-quality client upgrade after first
	// paint. This lets the scene show a cheap preview, then spend upgrade CPU
	// during idle instead of competing with LCP and input setup.
	ProgressiveDelayMS int `json:"progressiveDelayMS,omitempty"`

	// LOD draws Points positions and InstancedMesh transforms at preview quality
	// when their object, measured where it stands in the world (for an instanced
	// mesh, the centre of its instances), is farther than LODThreshold, and at
	// full quality when nearer. Point sizes and animation keys do not switch:
	// they are preview only while a Progressive upgrade is waiting.
	LOD          bool    `json:"lod,omitempty"`
	LODThreshold float64 `json:"lodThreshold,omitempty"` // camera distance threshold; objects farther use preview. Default 20.
}

// MaxPixelsUnbounded opts out of the main canvas pixel budget.
const MaxPixelsUnbounded = -1

// ShadowMaxPixelsUnbounded opts out of the shadow map pixel cap entirely.
// Set Shadows.MaxPixels to this constant when you explicitly need the
// v0.14.0 behavior of allocating shadow maps at each light's requested
// shadowSize without a global cap.
//
// Value is 1<<30 (1,073,741,824) — effectively unbounded because the
// scaling factor clamps to 1.0 for any physically realistic shadow map.
const ShadowMaxPixelsUnbounded = 1 << 30

// Common Shadows.MaxPixels presets. Values correspond to the per-shadow-map
// pixel count (width * height), not total memory. Pick the one closest to
// the maximum shadow sharpness your scene needs.
const (
	ShadowMaxPixels512  = 512 * 512   //   262_144
	ShadowMaxPixels1024 = 1024 * 1024 // 1_048_576 (default)
	ShadowMaxPixels2048 = 2048 * 2048 // 4_194_304
	ShadowMaxPixels4096 = 4096 * 4096 // 16_777_216
)

// HTMLTextureMaxPixelsUnbounded opts out of per-surface HTML texture caps.
const HTMLTextureMaxPixelsUnbounded = 1 << 30

// Common HTML texture pixel caps. The default is 1024² pixels, matching the
// default shadow-map cap and keeping each RGBA8 HTML surface near 4 MB.
const (
	HTMLTextureMaxPixels512  = 512 * 512
	HTMLTextureMaxPixels1024 = 1024 * 1024
	HTMLTextureMaxPixels2048 = 2048 * 2048
)

// Shadows configures scene-wide shadow map allocation policy. Individual
// directional and spot lights still declare their own ShadowSize; this
// struct caps how many pixels each of those shadow maps may actually
// allocate.
type Shadows struct {
	// MaxPixels caps individual shadow maps at this many pixels
	// (width * height). When a light requests a shadow map bigger than
	// the cap, the pipeline scales it down uniformly. Below the cap,
	// the light's requested ShadowSize is honored as-is.
	//
	//   zero value (0): apply the safe default cap of 1024×1024
	//                   (1_048_576 pixels). Recommended for most scenes.
	//   positive:       explicit cap. Typically set via one of the
	//                   ShadowMaxPixels* constants.
	//   negative:       treated as zero (safe default). Not recommended;
	//                   use ShadowMaxPixelsUnbounded to opt out instead.
	//
	// Scaling formula (per shadow map):
	//     factor = min(1, sqrt(MaxPixels / (shadowSize * shadowSize)))
	//     scaledSize = max(1, floor(shadowSize * factor))
	//
	// Shadow maps are self-contained depth textures, so scaling only
	// affects shadow sharpness — no blit or upscale. A 4096-requesting
	// light with MaxPixels=1_048_576 gets a 1024 shadow map; memory
	// drops from 64 MB to 4 MB per light (depth24).
	MaxPixels int
	// Atlas puts every shadow-casting light into one shared depth texture,
	// which lifts the limit of two directional or spot shadows. It takes
	// effect when more than two such lights cast. Default false. A casting
	// PointLight uses the atlas for its six faces either way.
	Atlas bool
	// AtlasSize is the side of the atlas in pixels, rounded down to a power
	// of two from 128 to 8192 and to what the device holds. Zero means 4096.
	AtlasSize int
	// AtlasMaxPixels caps the pixels of all atlas tiles together. Over the
	// cap, every tile shrinks. Zero means the area of the atlas.
	AtlasMaxPixels int
}

// Graph is the typed scene graph lowered into the legacy Scene3D prop bag.
type Graph struct {
	Nodes []Node
}

// Node is a typed scene graph node.
type Node interface {
	sceneNode()
}

// Group applies a transform to descendant nodes. A group that an AnimationClip
// targets keeps its transform as a boundary that the clip moves. Compile accepts
// such a target only for a group with Spin or one that FloatBehavior, Spin or
// OrbitAround made.
type Group struct {
	ID       string
	Position Vector3
	Rotation Euler
	// Scale is inherited by descendants. Each zero component means unit scale,
	// matching the existing Mesh and Model scale defaults. Non-uniform scale is
	// retained as an exact affine transform so rotated children may carry shear.
	Scale Vector3
	// Spin is angular velocity in radians per second. It rotates descendants
	// around this group's local origin, on top of Rotation.
	Spin     Euler
	Children []Node
	// animated marks the groups the behavior helpers make for their clips.
	animated bool
}

// Mesh lowers into one legacy scene object.
type Mesh struct {
	ID       string
	Geometry Geometry
	Material Material
	Position Vector3
	Rotation Euler
	// Scale is a leaf (non-hierarchical) scale applied to this mesh's own
	// geometry. The zero value means unit scale so existing scenes are
	// unaffected. Mesh scale does not propagate to Mesh.Children; Group.Scale
	// is the hierarchical scale contract. The children of a mesh with an ID,
	// or of one that moves by itself, move and turn with it.
	Scale       Vector3
	Pickable    *bool
	Interactive bool
	Label       string
	Visible     *bool
	Selected    bool
	// GizmoRing marks this mesh as a TransformControls rotate-mode ring helper.
	// When Props.GizmoInputSignal is set, the engine shows GizmoRing meshes only
	// while the signal reads "rotate" (mirrors how Selected is driven live by
	// Props.SelectionInputSignal); the initial Visible value above still governs
	// the very first frame, before any signal update lands.
	GizmoRing bool
	// GizmoHelper marks this mesh as part of a TransformControls live helper
	// group (translate axes triad / rotate ring / scale handles). When both
	// Props.SelectionInputSignal and Props.GizmoInputSignal are set, the
	// client (see syncMountedSceneGizmoHelpers in 20-scene-mount.js) drives
	// every GizmoHelper mesh's visibility AND position/rotation live: hidden
	// while the selection signal is empty, shown (only the GizmoFormMode
	// piece matching the active gizmo-mode signal) and repositioned onto the
	// selected object's world transform otherwise — no page navigation or
	// SSR round-trip needed. GizmoRing above still separately opts a mesh
	// into the legacy mode-only (selection-independent) toggle.
	GizmoHelper bool
	// GizmoFormMode labels which TransformControls form this GizmoHelper mesh
	// represents: "translate" (axes triad), "rotate" (ring), or "scale"
	// (handle cubes). Compared against Props.GizmoInputSignal's live value by
	// the client to decide which single form is visible at a time.
	GizmoFormMode string
	OutlineColor  string
	OutlineWidth  float64
	CastShadow    bool
	ReceiveShadow bool
	DepthWrite    *bool // nil = default (true), false = no depth writes
	// Overlay draws this mesh after the opaque, alpha and additive passes
	// so it stays visible through nearer geometry. See OverlayMode.
	Overlay OverlayMode
	// OverlayOrder sorts overlay meshes; lower values draw first.
	OverlayOrder int
	// OverlayBias overrides the depth bias when Overlay is OverlayBias. Nil uses
	// the engine default ({Slope: -2, Units: -2000}). Omitted when nil or when
	// Overlay is not OverlayBias.
	OverlayBias *OverlayDepthBias
	// Spin adds to the angles of Rotation, in radians per second.
	Spin Euler
	// Drift moves the mesh along a loop around Position, up to this far on each
	// axis. DriftSpeed is in radians per second, and DriftPhase is the start.
	Drift      Vector3
	DriftSpeed float64
	DriftPhase float64
	// RigidBody, when non-nil, attaches a physics body to this mesh. The
	// body's initial pose is taken from Position/Rotation above; after
	// simulation starts, the mesh's transform is driven by the physics
	// runner's broadcasts (keyed by Mesh.ID, which becomes the body ID).
	RigidBody  *RigidBody3D
	Transition Transition
	InState    *MeshProps
	OutState   *MeshProps
	Live       []string
	Children   []Node
	// MaterialAnims declares optional per-mesh material-uniform animations
	// (e.g. animated emissive/roughness/color or custom .sel uniforms). Each
	// entry is lowered to a MotionIR keyframe Track targeting this mesh's
	// material (Target.Kind == TargetMaterial, Ref == the mesh's id). The tracks
	// are serialized into a SEPARATE wire program (SceneIR.MaterialMotionProgram)
	// so material packets route independently of transform motion in the runtime.
	MaterialAnims []MaterialUniformAnim
	// QualityGroup optionally tags this mesh as an author-defined visibility
	// layer that a Props.QualityLadder rung can admit or withhold — see
	// QualityRung.LayerGroups (scene/quality_ladder.go). Empty (the default)
	// means the mesh is unconditionally visible at every rung; a ladder only
	// gates meshes that opt in. Toggling is instant (no transition) — the
	// app choreographs any visual blending itself.
	QualityGroup string
	// PlanarReflection controls whether the ocean's planar mirror draws this
	// mesh. Nil and true draw it, like every other mesh. False leaves it out of
	// the mirror and nothing else: the main view, shadows and screen-space
	// reflections still see it. Position and distance never decide this. Set
	// false on geometry that stands in for the sky, such as a moon, a sun disc,
	// a star shell or a dome. The sky already supplies its glint, and its
	// mirror image would land in the near water as a hard-edged shape that no
	// wave breaks up.
	PlanarReflection *bool
	// StaticShadow moves this mesh's shadow into the static shadow layer: one
	// extra depth map per directional shadow light, rendered once and redrawn
	// only when the light direction, the map size or the static casters change.
	// It needs CastShadow. The mesh then casts only into that layer, which
	// covers the bounding box of every static caster at the light's ShadowSize,
	// with no camera distance limit, so large fixed geometry (a stadium bowl,
	// buildings) shadows the play area that the moving cascades do not reach.
	// Spot lights have no static layer and still shadow from the mesh as usual.
	// Receivers must lie inside the static casters' bounding box, or beyond it
	// toward the light, to receive the static shadow.
	StaticShadow bool
}

// MaterialUniformAnim is a flat keyframe spec for one animated material uniform,
// mirroring AnimationChannel. Values is a flat float slice of length
// len(Times)*Arity (the per-key components laid out contiguously). Arity selects
// the component width: 1 (scalar, e.g. roughness/metalness), 3 (vec3, e.g. an
// RGB color), or 4 (vec4/color, e.g. RGBA emissive). Interp is "LINEAR" (default)
// or "STEP". The uniform is a custom uniform of the node's own shader, or, for a
// built-in material, one of color, emissive, roughness, metalness and opacity.
type MaterialUniformAnim struct {
	Uniform  string    // material uniform name (e.g. "emissive", "roughness")
	Arity    int       // component width per key: 1, 3, or 4
	Times    []float64 // keyframe times (seconds)
	Values   []float64 // flat keyframe values, len == len(Times)*Arity
	Interp   string    // "LINEAR" (default) or "STEP"
	Loop     bool      // start again after one pass; false holds the last value
	Duration float64   // length of one pass in seconds; 0 ends at the last of Times

	// Spring and Oscillator are optional procedural generators that REPLACE the
	// keyframe (Times/Values) path when set. They lower to a motion.Generator
	// Track (GenSpring / GenOscillator) targeting the same material uniform, so a
	// .sel glow can spring to a value or pulse continuously without keyframes.
	// When both are nil, the keyframe path is used. Spring takes precedence if
	// both are set (a uniform cannot be two generators at once).
	Spring     *MaterialSpringAnim     // scalar: springs From → To
	Oscillator *MaterialOscillatorAnim // per-component sinusoidal pulse
}

// MaterialSpringAnim drives a SCALAR material uniform from From to To via a
// critically/under-damped spring. Lowers to motion.GenSpring (ArityScalar).
// Mass/Stiffness/Damping/Velocity feed motion.Spring; zero Mass defaults to 1.
type MaterialSpringAnim struct {
	From      float64
	To        float64
	Mass      float64
	Stiffness float64
	Damping   float64
	Velocity  float64
}

// MaterialOscillatorAnim drives a per-component sinusoidal pulse on a material
// uniform: value[i] = Base[i] + Amplitude[i]*sin(t*Freq[i]*2π + Phase[i]).
// Each slice is indexed per component; length should equal the uniform arity
// (1/3/4). Missing components default to 0. Lowers to motion.GenOscillator at
// the uniform's arity.
type MaterialOscillatorAnim struct {
	Base      []float64 // per-component rest value
	Amplitude []float64 // per-component amplitude
	Freq      []float64 // per-component frequency (Hz)
	Phase     []float64 // per-component phase offset (radians)
}

// LODLevel describes one level inside a discrete LODGroup. Distance is the
// minimum camera distance at which Node becomes active; the next level's
// Distance becomes this level's maximum distance.
type LODLevel struct {
	// Distance is how far the camera is from the level's object, where it stands
	// in the world, when this level starts. Less than 0 means 0, the default.
	Distance float64
	Node     Node
}

// LODGroup lowers conventional distance-threshold level-of-detail groups. It
// complements Compression.LOD: discrete groups swap authored meshes/models,
// while compression LOD swaps compressed vertex payload quality.
// LODGroup switches child nodes by camera distance to Position.
type LODGroup struct {
	ID       string
	Position Vector3
	Rotation Euler
	// LODHysteresis adds a symmetric distance margin (in meters) around band
	// boundaries before switching away from the previously drawn level. Zero
	// disables hysteresis.
	LODHysteresis float64
	Levels        []LODLevel
}

// SpreadProps serializes a Mesh into the attribute map that the composable
// <Mesh {...props} /> element accepts. This lets typed Mesh values generated
// in Go flow into gsx templates via <Each> without round-tripping through
// the full scene IR.
func (m Mesh) SpreadProps() map[string]any {
	l := &graphLowerer{anchors: make(map[string]worldTransform)}
	l.lowerMesh(m, identityTransform())
	if len(l.objects) == 0 {
		return nil
	}
	return withMaterialAnims(l.objects[0].legacyProps(), m.MaterialAnims)
}

// Points renders a particle system using GL_POINTS.
type Points struct {
	ID    string
	Count int // number of particles; 0 takes the length of Positions
	// Generator replaces Positions/Sizes with a procedural recipe. When set
	// and Positions is empty, the scene ships the descriptor instead of the
	// arrays and the client expands it at mount into bit-identical values —
	// see scene/points_generator.go. Explicit Positions always win, so a
	// layer with no Generator serialises exactly as it always has.
	Generator    *PointsGenerator
	Positions    []Vector3 // per-particle positions
	Sizes        []float64 // per-particle sizes (optional, default 1.0)
	Colors       []string  // per-particle hex colors (optional)
	Color        string    // uniform color if no per-vertex colors
	Style        PointStyle
	Size         float64 // uniform size if no per-vertex sizes
	MinPixelSize float64 // optional screen-space floor for point sprites
	MaxPixelSize float64 // optional screen-space cap for attenuated points
	Opacity      float64 // 0-1
	BlendMode    MaterialBlendMode
	DepthWrite   bool    // whether to write to depth buffer
	Attenuation  bool    // size scales with distance
	Position     Vector3 // transform position
	Rotation     Euler   // transform rotation
	Spin         Euler   // procedural rotation animation
	Transition   Transition
	InState      *PointsProps
	OutState     *PointsProps
	Live         []string
	// Material is an optional authored shader override for this points layer.
	// When nil the builtin billboard pipeline is used. When non-nil the WGSL/GLSL
	// sources are compiled into a per-layer pipeline with the SAME vertex buffer
	// and bind group layout as the builtin instanced path:
	//   WGSL: @group(0) @binding(0) FrameUniforms,
	//         @group(1) @binding(0) user uniforms (customUniforms),
	//         @group(2) @binding(0) PointsUniforms, @group(2) @binding(1) particles storage.
	//   GLSL: attributes a_position/a_size/a_color; uniforms u_viewMatrix/
	//         u_projectionMatrix/u_modelMatrix/u_defaultSize/u_defaultColor/
	//         u_hasPerVertexColor/u_hasPerVertexSize/u_sizeAttenuation/
	//         u_viewportHeight/u_minPixelSize/u_maxPixelSize/u_hasFog/
	//         u_fogDensity/u_fogColor/u_opacity plus author-defined uniforms.
	Material *CustomMaterial
	// QualityGroup optionally tags this points layer as an author-defined
	// visibility layer that a Props.QualityLadder rung can admit or withhold
	// — see QualityRung.LayerGroups (scene/quality_ladder.go). Empty (the
	// default) means the points layer is unconditionally visible at every
	// rung; a ladder only gates layers that opt in. Toggling is instant (no
	// transition) — the app choreographs any visual blending itself.
	QualityGroup string
	// MaterialAnims animates this points layer's material uniforms over time.
	// See Mesh.MaterialAnims.
	MaterialAnims []MaterialUniformAnim
}

// InstancedMesh renders N copies of one geometry with per-instance transforms.
type InstancedMesh struct {
	ID string
	// Count is the number of instances. 0 takes the length of Positions.
	Count    int
	Geometry Geometry
	// Material may be any material. A custom or Selena mesh material draws with
	// its own shaders, once per instance.
	Material  Material
	Positions []Vector3
	Rotations []Euler
	Scales    []Vector3
	// Colors gives instance i the colour Colors[i], in any CSS colour. A
	// standard material multiplies it in, lines and wireframes draw in it, and a
	// full custom shader reads it as the instance attribute instanceColor.
	Colors []string
	// Attributes holds named per-instance numbers for a custom shader: Count
	// values times 1 to 4 components each. A shader reads the stream as the
	// instance attribute of the same name.
	Attributes    map[string][]float64
	Pickable      *bool
	CastShadow    bool
	ReceiveShadow bool
	// Overlay draws every instance after the opaque, alpha and additive
	// passes so the batch stays visible through nearer geometry.
	Overlay OverlayMode
	// OverlayOrder sorts overlay batches; lower values draw first.
	OverlayOrder int
	// OverlayBias overrides the depth bias when Overlay is OverlayBias. Nil uses
	// the engine default ({Slope: -2, Units: -2000}). Omitted when nil or when
	// Overlay is not OverlayBias.
	OverlayBias *OverlayDepthBias
	Transition  Transition
	InState     *InstancedMeshProps
	OutState    *InstancedMeshProps
	Live        []string

	// ParentNode names a retained Group ID, Model ID, Vessel.NodeID or object ID
	// whose world transform carries the whole batch. Positions, rotations and
	// scales are then relative to that node, and the renderer applies the
	// node's current world matrix each frame, so a ship that heaves, pitches
	// and rolls under pose frames carries its windows, rails and lifeboats.
	// The node must exist in the same scene; while it is absent the batch
	// draws in world space. An object whose ID equals ParentNode wins over
	// one whose ID starts with ParentNode + "/".
	ParentNode string

	// Optional Elio GPU cull kernel. When set, the browser runtime (slice 2)
	// will run a compute pass to cull instances before drawing. Absent here
	// ⇒ byte-identical payload (pure additive).
	CullKernelWGSL  string
	CullKernelEntry string
	// CullRadius is the radius of one instance, before its scale, that culling
	// tests against the view. 0 takes it from the geometry.
	CullRadius float64
	// CullBackend chooses where instances are culled: "webgpu" or "elio" (the default: a
	// compute pass on WebGPU; WebGL2 culls on the CPU only a batch with a
	// CullKernelWGSL), "cpu" (on the CPU on both; the authored kernel does not
	// run) or "none" (every instance is drawn). Validation reports any other
	// name. Props.GPUDriven batches are culled by the GPU-driven path.
	CullBackend string
	// MaterialAnims animates this instanced mesh's material uniforms over
	// time. See Mesh.MaterialAnims.
	MaterialAnims []MaterialUniformAnim
}

// SpreadProps serializes an InstancedMesh into the attribute map that the
// composable <InstancedMesh {...props} /> element accepts. This lets typed
// InstancedMesh values generated in Go flow into gsx templates via <Each>
// without round-tripping through the full scene IR. Cull fields
// (CullKernelWGSL, CullKernelEntry, CullRadius, CullBackend) are included
// when set, keeping the method additive — absent fields produce a
// byte-identical payload to today's baseline.
func (im InstancedMesh) SpreadProps() map[string]any {
	l := &graphLowerer{anchors: make(map[string]worldTransform)}
	l.lowerInstancedMesh(im, identityTransform())
	if len(l.instancedMeshes) == 0 {
		return nil
	}
	return withMaterialAnims(l.instancedMeshes[0].legacyProps(), im.MaterialAnims)
}

// InstancedGLBMesh renders N copies of a GLB model via a single instanced draw
// call. Each instance has its own position, scale, and rotation; all instances
// share the same GLB source and optional material override.
//
// The JS runtime loads the GLB once (via the existing GLTF loader), extracts
// the geometry, and renders all instances using the instanced draw path — one
// draw call per geometry/material pair instead of one per instance.
type InstancedGLBMesh struct {
	ID        string
	Src       string // GLB file URL
	Material  Material
	Instances []MeshInstance
	Pickable  *bool
	Visible   *bool
	Static    *bool
	// SharedAppearance allows compatible rigid primitives to share one renderer
	// record across instances. Corresponding primitives keep their authored GLB
	// materials, but per-instance scene-node CSS appearance overrides are not
	// supported for an opted-in batch.
	SharedAppearance bool
	// ParentNode names a retained Group ID, Model ID, Vessel.NodeID or object ID
	// whose world transform carries the whole batch. Instance positions,
	// rotations and motion frames are then relative to that node, and the
	// renderer applies the node's current world matrix once per frame instead
	// of every agent being re-sent in world space. Use it for crowds that ride
	// a moving ship. The node must exist in the same scene; while it is absent
	// the batch draws in world space. Only the crowd path (animated agents
	// sharing one primitive, on WebGL and WebGPU) follows the parent; a batch
	// of static instances ignores it, so use InstancedMesh.ParentNode for
	// those. Leave it empty elsewhere.
	ParentNode string
	// CastShadow makes every instance of the batch cast a shadow. It is off by
	// default. Turning it on adds one instanced skinned draw per batch primitive
	// to each shadow pass, so enable it only for crowds near the camera that
	// need to ground themselves in the light.
	CastShadow bool
}

// MeshInstance describes the transform for a single instance within an
// InstancedGLBMesh batch.
type MeshInstance struct {
	Animation     string
	AnimationTime float64
	AnimationLoop bool
	ID            string
	Position      Vector3
	Scale         Vector3
	Rotation      Euler
	// Color tints this instance (a CSS hex or rgb() colour). It multiplies the
	// colours and textures of the model's materials in linear light, so a white
	// model shows the instance colour as written. Empty leaves the instance
	// untinted. An opaque animated crowd draws all its colours together, one
	// batch per body part. Other instances get a material per colour, so with
	// SharedAppearance each colour is a batch of its own on WebGL. The model's
	// points, lines and sprites and the batch's attachments keep their colours.
	Color string
}

// ComputeParticles declares a GPU-computed particle system.
type ComputeParticles struct {
	ID string
	// Count is the number of particles. WebGPU simulates them on the GPU. The
	// other backends simulate on the CPU and stop at 10000.
	Count    int
	Emitter  ParticleEmitter
	Forces   []ParticleForce
	Material ParticleMaterial
	// Bounds is the farthest a particle may travel from the emitter, in world
	// units. A particle that leaves it ends (Emitter.Once) or starts again.
	// Zero, the default, sets no limit.
	Bounds     float64
	Transition Transition
	InState    *ComputeParticlesProps
	OutState   *ComputeParticlesProps
	Live       []string

	// ComputeWGSL is an optional override WGSL kernel for this particle system.
	// When non-empty it is forwarded through the IR/JSON payload to the browser
	// backend, which compiles and uses it instead of the built-in compute shader.
	// The kernel must satisfy the same 4-binding contract as the built-in:
	// @binding(0) particles (storage rw), @binding(1) renderData (storage rw),
	// @binding(2) params (uniform), @binding(3) forces (read-only storage).
	ComputeWGSL string
	// ComputeEntry is the entry-point name for ComputeWGSL.
	// Ignored when ComputeWGSL is empty. Defaults to "simulate" in the browser
	// when ComputeWGSL is set but this field is left empty.
	ComputeEntry string
	// ComputeBackend names the kernel authoring back-end (e.g. "elio").
	// Informational only; the browser backend does not gate on this value.
	ComputeBackend string
	// RenderMaterial is an optional authored shader override for the render
	// (draw) pass of this compute particle system. When nil the builtin
	// billboard pipeline (particleRenderWGSL) is used. The authored pipeline
	// must use the SAME bind group layout as the builtin render pass:
	//   @group(0) @binding(0) ParticleSceneUniforms (uniform),
	//   @group(0) @binding(1) particles array<Particle> (storage read).
	// Native render: pipeline label is always "bundle.particles.render";
	// the headless rasterizer twin dispatches by that label — do not change it.
	RenderMaterial *CustomMaterial
	// MaterialAnims animates this compute particle system's material
	// uniforms over time. See Mesh.MaterialAnims.
	MaterialAnims []MaterialUniformAnim
}

// WaterSystem declares a GPU heightfield water simulation with the pool and
// optics knobs needed by the jeantimex water pipeline. Rendering support is
// WebGPU-first; the Scene3D backend capability verdict treats it as a
// fidelity-gated feature.
type WaterSystem struct {
	ID                 string
	InteractionProfile string
	InteractionTarget  string
	InteractionObject  string
	Resolution         int
	// SurfaceResolution is the water boundary topology along one axis. It is
	// independent from the simulation grid so authors can match a reference
	// mesh budget without paying for the same density in compute state.
	SurfaceResolution int
	// SurfaceMeshResolution is the previous public name for SurfaceResolution.
	// It remains accepted so existing authored scenes keep their mesh budget.
	SurfaceMeshResolution int
	PoolShape             string
	PoolWidth             float64
	PoolHeight            float64
	PoolLength            float64
	// RenderPool controls the visible basin. A coastal water volume can use
	// the live surface without drawing the tank walls over surrounding meshes.
	RenderPool        *bool
	CornerRadius      float64
	WaveSpeed         float64
	Damping           float64
	NormalScale       float64
	SeedDrops         int
	DropRadius        float64
	DropStrength      float64
	DropEventID       int
	DropX             float64
	DropZ             float64
	DropEventRadius   float64
	DropEventStrength float64
	TileTexture       string
	CubeMap           string
	ShallowColor      string
	DeepColor         string
	// AboveWaterColor is a linear HDR absorption tint. Components may exceed
	// one, unlike the display-referred ShallowColor fallback.
	AboveWaterColor             Vector3
	CausticsResolution          int
	ObjectTextureResolution     int
	ObjectTextureResolutionMode string
	ObjectTexturePixelBudget    int
	ObjectShadowResolution      int
	Caustics                    bool
	Reflection                  bool
	Refraction                  bool
	Paused                      bool
	FollowCamera                bool
	// LightDirection points from the water toward the light. The zero vector
	// means (2, 3, -1).
	LightDirection            Vector3
	ActiveObject              string
	ObjectKind                string
	ObjectX                   float64
	ObjectY                   float64
	ObjectZ                   float64
	ObjectPreviousSet         bool
	ObjectPreviousX           float64
	ObjectPreviousY           float64
	ObjectPreviousZ           float64
	ObjectRadius              float64
	ObjectHalfSizeX           float64
	ObjectHalfSizeY           float64
	ObjectHalfSizeZ           float64
	ObjectDriftX              float64
	ObjectDriftY              float64
	ObjectDriftZ              float64
	ObjectBobAmplitude        float64
	ObjectBobSpeed            float64
	ObjectDisplacementScale   float64
	ObjectDisplacementSpheres []WaterDisplacementSphere
	ObjectDisplacementEvents  []WaterObjectDisplacementEvent
	ComputeBackend            string
	MaterialBackend           string
	ComputeSource             string
	MaterialSource            string
	ComputeSourceFiles        map[string]string
	MaterialSourceFiles       map[string]string
	SeedWGSL                  string
	DropWGSL                  string
	DisplacementWGSL          string
	SimulationWGSL            string
	NormalWGSL                string
	CausticsWGSL              string
	PoolVertexWGSL            string
	PoolFragmentWGSL          string
	// PoolSelenaWGSL is the Selena-emitted combined vertex+fragment WGSL module
	// for the pool render pass, compiled from the .selena source and consumed
	// by the generic descriptor-driven Selena WebGPU render path. It is the
	// sole primary WGSL source for this pass; PoolVertexWGSL/PoolFragmentWGSL
	// above are legacy JSON fields kept for wire-format compatibility but are
	// never populated (the hand-written WGSL trees they once carried have
	// been deleted) and are ignored by the WebGPU path. See
	// WaterSystemIR.PoolSelenaWGSL (scene_ir.go).
	PoolSelenaWGSL               string
	SurfaceVertexWGSL            string
	SurfaceFragmentWGSL          string
	SurfaceBelowFragmentWGSL     string
	ObjectShadowWGSL             string
	ObjectMeshShadowVertexWGSL   string
	ObjectMeshShadowFragmentWGSL string
	// SurfaceSelenaWGSL/SurfaceBelowSelenaWGSL/CausticsSelenaWGSL/
	// ObjectShadowSelenaWGSL/CompoundShadowSelenaWGSL/ObjectMeshShadowSelenaWGSL
	// are the Selena-emitted combined vertex+fragment WGSL modules for their
	// respective render passes, generalizing PoolSelenaWGSL above to the
	// remaining render passes and consumed the same way by the generic
	// descriptor-driven Selena WebGPU render path; the corresponding
	// hand-written *WGSL slots above are legacy/unpopulated (see
	// PoolSelenaWGSL).
	SurfaceSelenaWGSL          string
	SurfaceBelowSelenaWGSL     string
	CausticsSelenaWGSL         string
	ObjectShadowSelenaWGSL     string
	CompoundShadowSelenaWGSL   string
	ObjectMeshShadowSelenaWGSL string
	// SeedSelenaWGSL..NormalSelenaWGSL are the Selena-emitted single @compute
	// WGSL modules for the five feedback simulation kernels, compiled from the
	// .selena source and consumed by the generic descriptor-driven Selena
	// feedback-compute WebGPU path. They are the sole primary WGSL source for
	// these kernels; SeedWGSL/DropWGSL/DisplacementWGSL/SimulationWGSL/
	// NormalWGSL above are legacy/unpopulated (see PoolSelenaWGSL). See
	// WaterSystemIR.SeedSelenaWGSL (scene_ir.go).
	SeedSelenaWGSL         string
	DropSelenaWGSL         string
	DisplacementSelenaWGSL string
	SimulationSelenaWGSL   string
	NormalSelenaWGSL       string

	// Selena-compiled GLSL/GLES + descriptor slots. Each authored .selena
	// material/kernel compiles to GLSL (WebGL1) + GLES (WebGL2) + WGSL
	// (WebGPU, the *SelenaWGSL slots above) plus a backend-agnostic host
	// binding descriptor; the GLSL/GLES pair here feeds the WebGL/WebGL2
	// water fallback, while the WebGPU path consumes the *SelenaWGSL slots
	// instead. The legacy hand-written *WGSL slots above are retired/
	// unpopulated; if a *SelenaWGSL module is unexpectedly missing at
	// runtime, the JS client falls back to its builtin SCENE_WATER_*_SOURCE
	// constants (see 16a-scene-webgpu.js), not these GLSL slots.
	SeedVertexGLSL           string
	SeedFragmentGLSL         string
	SeedVertexGLES           string
	SeedFragmentGLES         string
	DropVertexGLSL           string
	DropFragmentGLSL         string
	DropVertexGLES           string
	DropFragmentGLES         string
	DisplacementVertexGLSL   string
	DisplacementFragmentGLSL string
	DisplacementVertexGLES   string
	DisplacementFragmentGLES string
	SimulationVertexGLSL     string
	SimulationFragmentGLSL   string
	SimulationVertexGLES     string
	SimulationFragmentGLES   string
	NormalVertexGLSL         string
	NormalFragmentGLSL       string
	NormalVertexGLES         string
	NormalFragmentGLES       string
	CausticsVertexGLSL       string
	CausticsFragmentGLSL     string
	CausticsVertexGLES       string
	CausticsFragmentGLES     string
	PoolVertexGLSL           string
	PoolFragmentGLSL         string
	PoolVertexGLES           string
	PoolFragmentGLES         string
	SurfaceVertexGLSL        string
	SurfaceFragmentGLSL      string
	SurfaceVertexGLES        string
	SurfaceFragmentGLES      string
	SurfaceBelowVertexGLSL   string
	SurfaceBelowFragmentGLSL string
	SurfaceBelowVertexGLES   string
	SurfaceBelowFragmentGLES string
	ObjectShadowVertexGLSL   string
	ObjectShadowFragmentGLSL string
	ObjectShadowVertexGLES   string
	ObjectShadowFragmentGLES string
	// CompoundShadow* are the WebGL2-only compound-object (TorusKnot/Duck)
	// footprint shadow pass (compound-shadow.sel), an additive parallel that
	// handles the objectKind >= 2.5 case ObjectShadow* cannot express (a
	// fullscreen pass over up to 32 proxy displacement spheres). The WebGPU
	// path renders compound shadows via its own mesh-shadow RTT and ignores
	// these.
	CompoundShadowVertexGLSL     string
	CompoundShadowFragmentGLSL   string
	CompoundShadowVertexGLES     string
	CompoundShadowFragmentGLES   string
	ObjectMeshShadowVertexGLSL   string
	ObjectMeshShadowFragmentGLSL string
	ObjectMeshShadowVertexGLES   string
	ObjectMeshShadowFragmentGLES string
	// ObjectMaterial* are the analytic floating-object render-pass selena slots
	// (object-material.sel), additive parallels for the WebGL2 water fallback's
	// object draw. The WebGPU path renders the object via its own <Object>
	// custom material and ignores these.
	ObjectMaterialVertexGLSL   string
	ObjectMaterialFragmentGLSL string
	ObjectMaterialVertexGLES   string
	ObjectMaterialFragmentGLES string
	// DuckMaterial* are the textured mesh-object (glTF duck) render-pass selena
	// slots (duck-material.sel), additive parallels for the WebGL2 water fallback's
	// direct duck draw + its object-texture passes. The WebGPU path renders the
	// duck via its own <Model> custom material and ignores these.
	DuckMaterialVertexGLSL   string
	DuckMaterialFragmentGLSL string
	DuckMaterialVertexGLES   string
	DuckMaterialFragmentGLES string

	ShaderDescriptors map[string]json.RawMessage
}

// WaterDisplacementSphere approximates one component of a compound object
// volume for the water displacement kernel.
type WaterDisplacementSphere struct {
	Offset Vector3
	Radius float64
}

// WaterObjectDisplacementEvent describes a one-shot object motion segment for
// the water displacement kernel.
type WaterObjectDisplacementEvent struct {
	ID                        int
	ActiveObject              string
	ObjectKind                string
	ObjectSubtype             string
	ObjectX                   float64
	ObjectY                   float64
	ObjectZ                   float64
	ObjectPreviousSet         bool
	ObjectPreviousX           float64
	ObjectPreviousY           float64
	ObjectPreviousZ           float64
	ObjectRadius              float64
	ObjectHalfSizeX           float64
	ObjectHalfSizeY           float64
	ObjectHalfSizeZ           float64
	ObjectDisplacementScale   float64
	ObjectDisplacementSpheres []WaterDisplacementSphere
}

type ParticleEmitter struct {
	// Kind is "point" (the default), "sphere", "disc" or "spiral". The browser
	// treats another word as "point" and logs a warning.
	Kind     string
	Position Vector3
	Rotation Euler
	Spin     Euler // procedural rotation (radians per second)
	Radius   float64
	Rate     float64
	Lifetime float64
	// Arms is the number of spiral arms.
	Arms int
	// Wind twists the arms of a "spiral" emitter, in radians from centre to rim.
	Wind float64
	// Scatter jitters each birth position by up to half of Scatter times Radius
	// on every axis (times 1 when Radius is zero). A "spiral" scales the jitter
	// by the particle's own distance from the centre. Zero, the default, adds none.
	Scatter float64
	// Once lets each particle live a single time instead of starting again.
	Once bool
}

type ParticleForce struct {
	// Kind is "gravity" (also the empty string), "wind", "turbulence", "orbit",
	// "drag" or "radial"/"eject", or a kind registered in the browser. Another
	// word acts as gravity and logs a warning.
	Kind     string
	Strength float64
	// Direction of the force, scaled by Strength. A "gravity" force without a
	// direction pulls toward -Y.
	Direction Vector3
	// Frequency sets how fine the "turbulence" pattern is. Zero means 1.
	Frequency float64
}

type ParticleMaterial struct {
	Color    string
	ColorEnd string
	Style    PointStyle
	Size     float64
	// SizeEnd and OpacityEnd are the values at the end of a particle's life.
	// Unset (0) keeps Size and Opacity; scene.Zero fades to 0.
	SizeEnd     float64
	Opacity     float64
	OpacityEnd  float64
	BlendMode   MaterialBlendMode
	Attenuation bool
	// MinPixelSize is a screen-space floor for particle sprites, matching
	// Points.MinPixelSize. Attenuation scales a sprite by distance, so a
	// moving system sweeps each sprite's projected size every frame; any
	// sprite that dips below one pixel stops covering a pixel and winks on
	// and off against the pixel grid. That scintillation reads as flicker,
	// and until this field existed the only workaround was to disable
	// Attenuation entirely and lose the depth cue with it.
	MinPixelSize float64
	// MaxPixelSize caps sprite growth as particles approach the camera,
	// matching Points.MaxPixelSize. Zero leaves the size uncapped.
	MaxPixelSize float64
	// SoftDistance fades a sprite over this many world units as it nears
	// the opaque surface behind it, so spray and smoke meet the ground or a
	// shoreline without a hard rectangle. Zero keeps hard sprites. Only
	// blended ("alpha" or "additive") builtin sprites soften; authored render
	// shaders and depth-writing sprites draw unchanged. WebGPU always reads
	// scene depth; WebGL2 softens only when the scene renders through the
	// post chain, and draws hard sprites otherwise.
	SoftDistance float64
}

// Label lowers into one legacy scene label.
type Label struct {
	ID         string
	Target     string
	Text       string
	ClassName  string
	Position   Vector3
	Priority   float64
	Shift      Vector3
	DriftSpeed float64
	DriftPhase float64
	// MaxWidth wraps the text, in CSS pixels, at least 48. Unset (0) means 180.
	MaxWidth float64
	MaxLines int
	Overflow string
	Font     string
	// LineHeight is in CSS pixels, at least 12. Unset (0) means 18.
	LineHeight  float64
	Color       string
	Background  string
	BorderColor string
	OffsetX     float64
	// OffsetY moves the label down, in CSS pixels. Unset (0) means -14, just
	// above the point; scene.Zero is no offset.
	OffsetY float64
	// AnchorX and AnchorY choose the point of the label that sits on Position,
	// from 0 (left, top) to 1 (right, bottom). Unset (0) means 0.5 and 1;
	// scene.Zero asks for 0.
	AnchorX   float64
	AnchorY   float64
	Collision string
	// Occlude hides the label while an opaque mesh covers its point, as seen
	// from the camera. In the browser, animated characters that are drawn
	// together as a crowd and an InstancedMesh hide nothing.
	Occlude    bool
	WhiteSpace string
	TextAlign  string
	Transition Transition
	InState    *LabelProps
	OutState   *LabelProps
	Live       []string
}

// Sprite lowers into one projected image billboard overlay.
type Sprite struct {
	ID         string
	Target     string
	Src        string
	ClassName  string
	Position   Vector3
	Priority   float64
	Shift      Vector3
	DriftSpeed float64
	DriftPhase float64
	Width      float64
	Height     float64
	Scale      float64
	// Opacity runs from 0 to 1. Unset (0) means 1; scene.Zero hides it.
	Opacity float64
	OffsetX float64
	OffsetY float64
	// AnchorX and AnchorY choose the point of the box that sits on Position,
	// from 0 (left, top) to 1 (right, bottom). Unset (0) means 0.5;
	// scene.Zero asks for 0.
	AnchorX float64
	AnchorY float64
	// Occlude hides the sprite when Label.Occlude would hide a label.
	Occlude    bool
	Fit        string
	Transition Transition
	InState    *SpriteProps
	OutState   *SpriteProps
	Live       []string
}

type HTMLMode string

const (
	HTMLDOM     HTMLMode = "dom"
	HTMLTexture HTMLMode = "texture"
	HTMLPortal  HTMLMode = "portal"
)

// HTML lowers into a DOM-backed Scene3D overlay projected from world space.
//
// Texture-mode HTML draws inside the scene's post-processing chain, so it
// receives the same tonemap, bloom, and grade as the geometry it is mounted
// on. UI chrome that must remain outside post-processing should use HTMLDOM.
type HTML struct {
	ID               string
	Target           string
	Mode             HTMLMode
	Markup           string
	ClassName        string
	Fallback         string
	FallbackReason   string
	TextureKey       string
	TextureWidth     int
	TextureHeight    int
	MaxTexturePixels int
	SurfaceWidth     float64
	SurfaceHeight    float64
	Position         Vector3
	// Perspective renders a DOM-mode overlay as a flat plane of SurfaceWidth by
	// SurfaceHeight world units in the local XY plane, positioned and rotated in
	// world space and drawn with a CSS matrix3d, so real focusable HTML sits on
	// a 3D plane. Both surface dimensions must be positive when it is set.
	Perspective bool
	// Rotation orients a texture surface in world space, in radians, applied
	// X then Y then Z. The quad starts in the XZ plane; Rotation.X = -math.Pi/2
	// stands it upright. DOM-mode overlays use it only when Perspective is true,
	// and then the plane starts in the XY plane facing +Z.
	Rotation Euler
	// Spin adds constant angular velocity in radians per second.
	Spin       Euler
	Priority   float64
	Shift      Vector3
	DriftSpeed float64
	DriftPhase float64
	Width      float64
	Height     float64
	Scale      float64
	// Opacity runs from 0 to 1. Unset (0) means 1; scene.Zero hides it.
	Opacity float64
	OffsetX float64
	OffsetY float64
	// AnchorX and AnchorY choose the point of the box that sits on Position,
	// from 0 (left, top) to 1 (right, bottom). Unset (0) means 0.5;
	// scene.Zero asks for 0.
	AnchorX float64
	AnchorY float64
	// Occlude hides the element when Label.Occlude would hide a label.
	Occlude       bool
	PointerEvents string
	Transition    Transition
	Live          []string
}

// HTMLSurface declares a texture-mode HTML surface. Until the native texture
// manager lands, it lowers as an explicit DOM overlay fallback with mode kept
// in SceneIR so runtimes and tooling can diagnose the degradation.
type HTMLSurface struct {
	ID             string
	Target         string
	Markup         string
	ClassName      string
	Fallback       string
	FallbackReason string
	Position       Vector3
	// Rotation orients the surface in world space. The quad starts in the XZ
	// plane, so Rotation.X = -math.Pi/2 makes an upright wall panel.
	Rotation Euler
	// Spin adds constant angular velocity in radians per second.
	Spin             Euler
	SurfaceWidth     float64
	SurfaceHeight    float64
	Width            float64
	Height           float64
	TextureKey       string
	TextureWidth     int
	TextureHeight    int
	MaxTexturePixels int
	Scale            float64
	Priority         float64
	Opacity          float64
	AnchorX          float64
	AnchorY          float64
	Occlude          bool
	PointerEvents    string
	Interactive      bool
	WheelScroll      bool
	DoubleSided      bool
	RenderMode       string
	TextQuad         *HTMLTextQuad
	Transition       Transition
	Live             []string
}

// Model instances a framework-owned scene model asset with a transform and
// optional material/static overrides.
type Model struct {
	// Detail augments every imported primitive without replacing its material.
	Detail             *Detail
	ID                 string
	Src                string
	PreviewSrc         string
	FullSrc            string
	Progressive        bool
	Position           Vector3
	Rotation           Euler
	Scale              Vector3
	Bounds             float64
	Fit                string
	FitAlign           string
	Material           Material
	CastShadow         bool
	ReceiveShadow      bool
	Pickable           *bool
	Interactive        bool
	Label              string
	Visible            *bool
	Static             *bool
	Animation          string
	AnimationSeq       string
	AnimationSpeed     *float64
	AnimationWeight    *float64
	AnimationFadeInMS  *int
	AnimationFadeOutMS *int
	Loop               *bool
	// PlanarReflection applies to every mesh of the model. See
	// Mesh.PlanarReflection.
	PlanarReflection *bool
	// StaticShadow applies to every mesh of the model. See Mesh.StaticShadow.
	StaticShadow bool
	// ClipSampled opts this model into sampled animation. The model needs an
	// ID. A sampled model has no client animation clock: it holds its bind
	// pose until a ClipFrame poses it, and the Animation, Loop and speed
	// fields above do not drive it. ClipFrame documents the sampling rules.
	ClipSampled bool
	// RootMotion applies clip root motion to a ClipSampled model. By default
	// it is false and the simulation owns position: the horizontal (X and Z)
	// translation of each root node is replaced by its authored value, so a
	// walk or lunge clip does not slide the model away from the position the
	// app sets. A root node is a glTF scene root or the topmost joint of a
	// skin. Vertical (Y) translation is kept, so crouches and hip height still
	// animate. Rotation and scale are never altered.
	RootMotion bool
	// MorphWeights sets morph-target weights for this model alone, so models
	// that share one GLB can have different shapes (a heavier or a slimmer
	// body, say). Each key is a morph target name from the mesh's
	// extras.targetNames, the usual glTF convention. If a mesh has no
	// targetNames, a key that is a whole number ("0", "1") picks the target
	// by index instead. A listed target takes the given weight in place of
	// the weight the GLB authors; targets that are not listed keep the
	// authored weight. Names that match no target are ignored. A clip that
	// animates a target's weight wins over this value.
	//
	// Every model with MorphWeights and the same Src shares one loaded copy
	// that keeps the morph targets; each model folds its own weights into
	// its own vertices, before skinning. PatchModelsCommand changes them
	// later without loading the model again. Models with no MorphWeights
	// share the GLB's authored shape, as before. Instanced crowds
	// (InstancedGLBMesh) do not read this field.
	MorphWeights map[string]float64
	// Attachments fix gear meshes to joints of this model's skin (Attachment).
	Attachments []Attachment
	// JointScales scales joints of this model's skin alone, by joint (node)
	// name, so models that share one GLB and one rig can differ in the size
	// of a part: a larger head on a heavier body, say. Each factor scales the
	// joint's local frame evenly on all three axes, on top of the pose, so it
	// scales the vertices the joint moves, the gear fixed to it
	// (Attachments) and every joint below it. Names that match no node and
	// factors that are not positive are ignored. PatchModelsCommand changes
	// them later.
	JointScales map[string]float64
	Transition  Transition
	InState     *ModelProps
	OutState    *ModelProps
	Live        []string
	// MaterialAnims animates this model's material uniforms over time.
	// See Mesh.MaterialAnims.
	MaterialAnims []MaterialUniformAnim
}

// Decal projects a planar texture or color marker into the scene. The initial
// renderer surface is a thin alpha-blended plane so decals work across WebGL
// and canvas fallbacks without introducing a geometry clipping pass.
type Decal struct {
	ID       string
	Src      string
	Color    string
	Position Vector3
	Rotation Euler
	Width    float64
	Height   float64
	// Opacity is 0..1; zero means 1. scene.Zero hides the decal.
	Opacity    float64
	Pickable   *bool
	DepthWrite *bool
}

// AmbientLight adds untargeted scene illumination.
type AmbientLight struct {
	ID    string
	Color string
	// Intensity is the light's strength, with no upper limit. Unset (0) means
	// 0.28; scene.Zero switches the light off.
	Intensity  float64
	Transition Transition
	InState    *LightProps
	OutState   *LightProps
	Live       []string
}

// DirectionalLight adds a directional scene light.
type DirectionalLight struct {
	ID    string
	Color string
	// Intensity is the light's strength, with no upper limit. Unset (0) means
	// 1; scene.Zero switches the light off.
	Intensity  float64
	Direction  Vector3
	CastShadow bool
	// ShadowBias is the depth offset against self-shadowing. Unset (0) means
	// 0.005; scene.Zero turns the offset off.
	ShadowBias float64
	// ShadowSize is the side of the shadow map in texels, 256 to 4096. Unset
	// (0) means 256, or 1024 in the shadow atlas (see Props.Shadows).
	ShadowSize     int
	ShadowCascades int
	ShadowSoftness float64
	// ShadowDistance limits how far from the camera the shadow cascades
	// reach, in world units. Zero uses the camera far plane. A shorter
	// distance spends every cascade's texels on the visible play area.
	ShadowDistance float64
	Transition     Transition
	InState        *LightProps
	OutState       *LightProps
	Live           []string
}

// PointLight adds a positioned scene light with optional range falloff.
type PointLight struct {
	ID    string
	Color string
	// Intensity is the light's strength, with no upper limit. Unset (0) means
	// 1.1; scene.Zero switches the light off.
	Intensity float64
	Position  Vector3
	// Range is the distance at which the light fades out; 0 (the default) means
	// no limit.
	Range float64
	// Decay is the exponent of the falloff with distance; 0 means 2, the inverse
	// square law, and Zero keeps the light constant up to Range.
	Decay float64
	// CastShadow draws the casters around the light into six shadow atlas
	// tiles. Default false.
	CastShadow bool
	// ShadowBias is the fraction of the distance to the light by which a
	// point is moved toward it before the depth test. Zero means the
	// renderer default, 0.005.
	ShadowBias float64
	// ShadowSize is the side of each of the six tiles in pixels. Zero means
	// 256.
	ShadowSize int
	// ShadowSoftness widens the shadow edge, from 0 (hard, the default) to 1.
	ShadowSoftness float64
	Transition     Transition
	InState        *LightProps
	OutState       *LightProps
	Live           []string
}

// SpotLight adds a positioned cone light with falloff.
type SpotLight struct {
	ID    string
	Color string
	// Intensity is the light's strength, with no upper limit. Unset (0) means
	// 1; scene.Zero switches the light off.
	Intensity float64
	Position  Vector3
	Direction Vector3
	// Angle is the angle in radians between the axis and the edge of the cone; 0
	// means pi/6 (30 degrees).
	Angle    float64
	Penumbra float64 // 0 = hard edge, 1 = fully soft
	// Range is the distance at which the light fades out; 0 (the default) means
	// no limit.
	Range float64
	// Decay is the exponent of the falloff with distance; 0 means 2, the inverse
	// square law, and Zero keeps the light constant up to Range.
	Decay      float64
	CastShadow bool
	// ShadowBias is the depth offset against self-shadowing. Unset (0) means
	// 0.00002; scene.Zero turns the offset off. This light's shadow depth is
	// perspective, so an offset that suits a DirectionalLight loses the shadow.
	ShadowBias float64
	// ShadowSize is the side of the shadow map in texels, 256 to 4096. Unset (0)
	// means 256, or 512 in the shadow atlas (see Props.Shadows).
	ShadowSize     int
	ShadowSoftness float64
	Transition     Transition
	InState        *LightProps
	OutState       *LightProps
	Live           []string
}

// HemisphereLight adds sky/ground ambient lighting.
type HemisphereLight struct {
	ID          string
	SkyColor    string
	GroundColor string
	// Intensity is the light's strength, with no upper limit. Unset (0) means
	// 1; scene.Zero switches the light off.
	Intensity  float64
	Transition Transition
	InState    *LightProps
	OutState   *LightProps
	Live       []string
}

// RectAreaLight emits from one side, along Direction. WebGPU, WebGL2 and the
// native renderer integrate the rectangle for diffuse light and use fitted GGX
// tables for isotropic highlights.
type RectAreaLight struct {
	ID    string
	Color string
	// Intensity is the light's strength, with no upper limit. Unset (0) means
	// 1.4; scene.Zero switches the light off.
	Intensity float64
	Position  Vector3
	Direction Vector3
	Width     float64
	Height    float64
	// Range is the distance from the centre at which the light fades out; 0 (the
	// default) means no limit.
	Range float64
	// Decay is the exponent of the falloff beyond 1 unit from the centre; 0 means
	// 2, the falloff of the panel itself, and Zero keeps it from fading.
	Decay      float64
	Transition Transition
	InState    *LightProps
	OutState   *LightProps
	Live       []string
}

// LightProbe supplies diffuse light from up to nine real spherical harmonic
// coefficients. Each Vector3 holds linear RGB. The basis order is constant,
// Y, Z, X, XY, YZ, 3Z²-1, XZ and X²-Y². Omitted bands contribute zero.
// Without coefficients, Color and Intensity supply a flat ambient term.
type LightProbe struct {
	ID    string
	Color string
	// Intensity is the light's strength, with no upper limit. Unset (0) means
	// 0.25; scene.Zero switches the light off.
	Intensity    float64
	Coefficients []Vector3
	Transition   Transition
	InState      *LightProps
	OutState     *LightProps
	Live         []string
}

// AnimationClip defines a procedural animation clip with keyframe channels.
// Animation keyframes are high-dimensional vectors: a 64-joint skeleton with
// 60 keyframes produces 64 * 60 * 7 floats (pos xyz + quat xyzw) = 26,880
// floats. Scalar quantization at 2-bit reduces this from ~107KB to ~6.7KB.
type AnimationClip struct {
	Name     string             // clip name (e.g. "idle", "walk")
	Duration float64            // clip duration in seconds
	Channels []AnimationChannel // per-target keyframe tracks
}

// AnimationChannel describes one keyframe track targeting a single node property.
// TargetNode indexes the AUTHORED node list (which interleaves lights, points,
// clips, and other node kinds) — never a flattened renderable-array position;
// lowering resolves it to a stable TargetID for consumers. Translation values
// are composed by the shared runtime bundle path as offsets from the target
// node's authored pose (rotation replaces orientation; scale replaces scale),
// so authoring keys relative to each node's authored pose keeps the opening
// frame stable.
type AnimationChannel struct {
	TargetNode    int       // index of the target node in the scene node list
	Property      string    // "translation", "rotation", "scale"
	Interpolation string    // "LINEAR", "STEP" (default: "LINEAR")
	Times         []float64 // keyframe timestamps in seconds
	Values        []float64 // interleaved keyframe values (3 per time for translation/scale, 4 for rotation quaternions)
}

// Geometry describes one supported legacy primitive.
type Geometry interface {
	sceneGeometry()
	legacyGeometry() (string, map[string]any)
}

// AxesHelper renders colored XYZ axes as line geometry.
type AxesHelper struct {
	ID       string
	Size     float64
	Position Vector3
	Rotation Euler
	Width    float64
}

// GridHelper renders an XZ-plane reference grid as line geometry.
type GridHelper struct {
	ID        string
	Size      float64
	Divisions int
	Color     string
	Position  Vector3
	Rotation  Euler
	Width     float64
}

// BoxHelper renders a wire box using Width/Height/Depth extents.
type BoxHelper struct {
	ID       string
	Width    float64
	Height   float64
	Depth    float64
	Color    string
	Position Vector3
	Rotation Euler
	WidthPx  float64
}

// BoundingBoxHelper renders a wire bounding box from min/max corners.
type BoundingBoxHelper struct {
	ID      string
	Min     Vector3
	Max     Vector3
	Color   string
	WidthPx float64
}

// SkeletonHelper renders a bone graph as line segments between joints.
type SkeletonHelper struct {
	ID       string
	Joints   []Vector3
	Bones    [][2]int
	Color    string
	Position Vector3
	Rotation Euler
	Width    float64
}

// TransformControls renders editor-style translate/rotate/scale handles.
// The first implementation is a visual helper surface; interactive pointer
// mutation is handled by the browser controls layer.
type TransformControls struct {
	ID       string
	Target   string
	Mode     string // "translate", "rotate", "scale"
	Size     float64
	Position Vector3
	Rotation Euler
	Width    float64
}

// Material describes one supported legacy material adapter.
type Material interface {
	sceneMaterial()
	legacyMaterial() map[string]any
}

type MaterialKind string

const (
	MaterialFlat  MaterialKind = "flat"
	MaterialGhost MaterialKind = "ghost"
	MaterialGlass MaterialKind = "glass"
	MaterialGlow  MaterialKind = "glow"
	MaterialMatte MaterialKind = "matte"
)

type MaterialBlendMode string

const (
	BlendOpaque   MaterialBlendMode = "opaque"
	BlendAlpha    MaterialBlendMode = "alpha"
	BlendAdditive MaterialBlendMode = "additive"
)

type PointStyle string

const (
	PointStyleSquare PointStyle = "square"
	PointStyleFocus  PointStyle = "focus"
	PointStyleGlow   PointStyle = "glow"
)

// OverlayMode chooses how an object is drawn over the rest of the scene.
// The zero value draws the object in its normal pass. Overlay objects draw
// after the opaque, alpha and additive passes and before post-processing, so
// tone mapping and bloom treat them like the rest of the scene. They never
// write depth. Blending still follows the object's material.
type OverlayMode string

const (
	// OverlayNone draws the object in its normal pass.
	OverlayNone OverlayMode = ""
	// OverlayAlways draws with the depth test off: the object is never hidden.
	OverlayAlways OverlayMode = "always"
	// OverlayBias keeps the depth test on and pulls the object toward the
	// camera by a fixed depth bias, so it wins against near-coplanar and
	// slightly occluding geometry but still hides behind distant walls.
	OverlayBias OverlayMode = "bias"
)

// normalizeOverlay returns the wire form of mode, or "" for an unknown mode.
func normalizeOverlay(mode OverlayMode) string {
	switch OverlayMode(strings.ToLower(strings.TrimSpace(string(mode)))) {
	case OverlayAlways:
		return string(OverlayAlways)
	case OverlayBias:
		return string(OverlayBias)
	}
	return ""
}

// OverlayDepthBias configures the depth offset applied when Overlay is
// OverlayBias. Slope is clamped to [-64, 64] (zero defaults to -2) and Units
// is clamped to [-65536, 65536] (zero defaults to -2000).
type OverlayDepthBias struct {
	Slope float64 `json:"slope,omitempty"`
	Units int     `json:"units,omitempty"`
}

const (
	defaultOverlayBiasSlope = -2.0
	defaultOverlayBiasUnits = -2000
)

// normalizeOverlayBias returns a clamped copy when overlay is "bias" and bias
// is non-nil; otherwise it returns nil so the default stays off the wire.
func normalizeOverlayBias(overlay string, bias *OverlayDepthBias) *OverlayDepthBias {
	if overlay != string(OverlayBias) || bias == nil {
		return nil
	}
	slope := bias.Slope
	if math.IsNaN(slope) || math.IsInf(slope, 0) || slope == 0 {
		slope = defaultOverlayBiasSlope
	} else if slope < -64 {
		slope = -64
	} else if slope > 64 {
		slope = 64
	}
	units := bias.Units
	if units == 0 {
		units = defaultOverlayBiasUnits
	} else if units < -65536 {
		units = -65536
	} else if units > 65536 {
		units = 65536
	}
	return &OverlayDepthBias{Slope: slope, Units: units}
}

func overlayBiasMap(bias *OverlayDepthBias) map[string]any {
	if bias == nil {
		return nil
	}
	return map[string]any{"slope": bias.Slope, "units": bias.Units}
}

func normalizeLODHysteresis(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
		return 0
	}
	return v
}

// overlayOrderFor drops the order of an object that is not an overlay.
func overlayOrderFor(overlay string, order int) int {
	if overlay == "" {
		return 0
	}
	return order
}

type MaterialRenderPass string

const (
	RenderOpaque   MaterialRenderPass = "opaque"
	RenderAlpha    MaterialRenderPass = "alpha"
	RenderAdditive MaterialRenderPass = "additive"
)

type MaterialStyle struct {
	Color      string
	Texture    string
	Opacity    *float64
	Emissive   *float64
	BlendMode  MaterialBlendMode
	RenderPass MaterialRenderPass
	Wireframe  *bool
	// DoubleSided draws the back of a surface too, such as the far side of a
	// glass ball. Nil draws the front only. Lines have no back. It has no
	// effect on Model.Material and InstancedGLBMesh.Material.
	DoubleSided *bool
}

// LineBasicMaterial styles line and helper geometry.
type LineBasicMaterial struct {
	MaterialStyle
	Width float64
}

// LineDashedMaterial styles line geometry with a repeating dash pattern.
// DashSize and GapSize are CSS pixels measured on screen along each segment,
// and the pattern starts anew at every segment. A zero DashSize is 2.5 times
// the line width; a zero GapSize equals the dash.
type LineDashedMaterial struct {
	MaterialStyle
	Width    float64
	DashSize float64
	GapSize  float64
}

// CustomMaterial is a StandardMaterial with authored shaders on top: compiled
// Selena programs (ShaderBackend "selena" with a ShaderLayout), or hand-written
// hooks, GLSL for WebGL2 and WGSL for WebGPU. A hook is a function body or the
// whole function:
//
//	void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv)
//	void gosxApplyCustomFragment(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv)
//	fn gosxApplyCustomVertex(position: ptr<function, vec3f>, normal: ptr<function, vec3f>, uv: ptr<function, vec2f>)
//	fn gosxApplyCustomFragment(color: ptr<function, vec3f>, opacity: ptr<function, f32>, normal: vec3f, worldPosition: vec3f, uv: vec2f)
//
// Hooks read each entry of Uniforms by its name and draw on meshes. A nil
// Wireframe means solid. Without shaders it draws as its StandardMaterial.
type CustomMaterial struct {
	StandardMaterial
	ShaderBackend     string
	ShaderLayout      map[string]any
	ShaderSource      string
	ShaderSourceFiles map[string]string
	VertexGLSL        string
	FragmentGLSL      string
	VertexWGSL        string
	FragmentWGSL      string
	// SpecularFragment variants preserve coverage while writing color0/specular1.
	// The WGSL one names its entry point fragmentMainSpecular.
	SpecularFragmentGLSL string
	SpecularFragmentWGSL string
	Uniforms             map[string]any
}

type CubeGeometry struct {
	Size float64
}

type BoxGeometry struct {
	Width  float64
	Height float64
	Depth  float64
}

type PlaneGeometry struct {
	Width  float64
	Height float64
}

type PyramidGeometry struct {
	Width  float64
	Height float64
	Depth  float64
}

// SphereGeometry is a UV sphere.
type SphereGeometry struct {
	Radius float64
	// Segments is the number of steps around the sphere, with half as many from
	// pole to pole: 3 to 256, clamped. 0 means 32.
	Segments int
}

type LinesGeometry struct {
	Points   []Vector3
	Segments [][2]int
	// Width is the stroke width in CSS pixels for line segments. Zero means
	// the renderer's default: hairline on WebGPU and WebGL2, 1.8px on the
	// Canvas 2D fallback.
	Width float64
}

// CylinderGeometry is a cylinder around the Y axis. When neither radius is set,
// both take the renderer's default of half the size. When one is set, the other
// is taken as given, so RadiusTop 0 with a RadiusBottom makes a cone.
type CylinderGeometry struct {
	RadiusTop    float64
	RadiusBottom float64
	Height       float64
	Segments     int
}

type TorusGeometry struct {
	Radius          float64
	Tube            float64
	RadialSegments  int
	TubularSegments int
}

// TorusKnotGeometry is a (p=2, q=3) trefoil torus knot rendered as a swept
// tube along the parametric center curve used by the water shader SDF.
// TubularSegments controls path smoothness; RadialSegments controls cross-section.
type TorusKnotGeometry struct {
	Radius float64
	Tube   float64
	// RadialSegments is 3 to 64, clamped; 0 means 16.
	RadialSegments int
	// TubularSegments is 8 to 512, clamped; 0 means 128.
	TubularSegments int
}

type FlatMaterial MaterialStyle
type GhostMaterial MaterialStyle
type GlassMaterial MaterialStyle
type GlowMaterial MaterialStyle
type MatteMaterial MaterialStyle

// StandardMaterial is a PBR material using the roughness/metalness workflow.
type StandardMaterial struct {
	Detail  *Detail
	Color   string
	Texture string
	// Roughness runs from 0, a mirror, to 1, matte. Unset (0) means 0.5, or the
	// imported value on Model.Material; scene.Zero asks for 0. Metalness,
	// Clearcoat: unset is 0, or the imported value; scene.Zero asks for 0.
	Roughness             float64
	Metalness             float64
	Clearcoat             float64
	ClearcoatRoughness    float64
	ClearcoatRoughnessMap string
	ClearcoatNormalMap    string
	ClearcoatNormalScale  *float64
	Sheen                 float64
	SheenColor            *[3]float64
	SheenRoughness        *float64
	SheenColorMap         string
	SheenRoughnessMap     string
	Transmission          float64
	TransmissionMap       string
	Dispersion            float64
	// Subsurface is the WebGPU screen-space scattering weight in [0, 1].
	Subsurface float64
	// Thickness is the refraction path length in world units. Zero is a thin sheet.
	Thickness float64
	// ThicknessMap multiplies Thickness by its linear green channel (KHR volume).
	ThicknessMap string
	// SpecularAA filters geometric normal variance into GGX roughness. Nil disables it.
	SpecularAA *GeometricSpecularAA
	// AttenuationDistance is the Beer-Lambert reference distance; zero means no absorption.
	AttenuationDistance float64
	// AttenuationColor is linear RGB transmittance at AttenuationDistance; nil is white.
	AttenuationColor         *[3]float64
	Iridescence              float64
	IridescenceIOR           *float64
	IridescenceThicknessMin  *float64
	IridescenceThicknessMax  *float64
	IridescenceThicknessMap  string
	Anisotropy               float64
	AnisotropyRotation       float64
	AnisotropyMap            string
	SpecularIntensity        *float64
	SpecularColor            *[3]float64
	DiffuseTransmission      float64
	DiffuseTransmissionColor *[3]float64
	IOR                      *float64
	// EmissiveColor is the optional glTF emissiveFactor linear RGB triple.
	// Nil keeps the legacy scalar-emission shader behavior; an explicit black
	// value stays present and disables that fallback.
	EmissiveColor     *[3]float64
	NormalScale       *float64
	OcclusionStrength *float64
	NormalMap         string
	RoughnessMap      string
	MetalnessMap      string
	OcclusionMap      string
	// ORMMap is a linear texture. Red supplies occlusion, green roughness and
	// blue metalness. When set, it takes precedence over those three maps.
	ORMMap string
	// HeightMap stores height in the red channel, with white at the surface.
	// With no HeightMap, parallax reads the alpha channel of ORMMap.
	HeightMap string
	// SpecularIntensityMap scales dielectric highlights by linear alpha.
	SpecularIntensityMap string
	// SpecularColorMap tints dielectric highlights with sRGB color.
	SpecularColorMap            string
	DiffuseTransmissionMap      string
	DiffuseTransmissionColorMap string
	// NeuralBRDF is a URL for a 6 → 32 → 32 → 3 .mll reflectance model.
	// WebGPU bakes a shared lookup table. Other backends retain the standard lobe.
	NeuralBRDF string
	// ParallaxScale sets relief depth in UV units. Zero disables parallax.
	// Positive values are capped at 0.15 to bound the offset at grazing angles.
	ParallaxScale float64
	EmissiveMap   string
	Emissive      float64
	Opacity       *float64
	BlendMode     MaterialBlendMode
	// Wireframe opts a standard PBR surface into edge-only rendering. A nil
	// value is solid; use Bool(true) to request the compatibility wireframe
	// presentation explicitly.
	Wireframe *bool
	// DoubleSided renders both faces of the surface. Nil is the default
	// (front faces only); use Bool(true) to request double-sided rendering.
	DoubleSided *bool
	AlphaCutoff AlphaCutoff `json:"alphaCutoff,omitzero"`
	// RimColor, RimPower and RimStrength add an optional fresnel-style
	// glancing-angle highlight, additive on top of the lit surface. The term
	// is off by default: RimStrength 0 (the zero value) disables it entirely,
	// so existing materials render unchanged. RimColor defaults to white
	// [1,1,1] when nil. RimPower controls the falloff exponent (higher values
	// narrow the highlight toward the silhouette); the renderer floors it at
	// 0.0001 to avoid a pow() domain error, so RimPower 0 (the zero value)
	// still renders a very wide, nearly full-hemisphere highlight rather than
	// a divide-by-zero — set an explicit RimPower (2 is a common choice) when
	// enabling the term.
	RimColor    *[3]float64
	RimPower    float64
	RimStrength float64
}

type quaternion struct {
	X float64
	Y float64
	Z float64
	W float64
}

type worldTransform struct {
	Position   Vector3
	Rotation   quaternion
	Matrix     affineMatrix
	HasMatrix  bool
	ParentNode string
}

type pendingLabel struct {
	path   *graphPath
	label  Label
	parent worldTransform
	band   LODBandIR
}

type pendingSprite struct {
	path   *graphPath
	sprite Sprite
	parent worldTransform
	band   LODBandIR
}

type pendingHTML struct {
	path   *graphPath
	html   HTML
	parent worldTransform
	band   LODBandIR
}

type graphLowerer struct {
	// Only Compile supplies validation. path is the current occurrence
	// in the same depth-first order used by the validation/counting walk.
	validation         *graphValidation
	path               *graphPath
	groups             []GroupIR
	retained           map[string]bool // the IDs of the retained groups
	followed           map[string]followBoundary
	nextGroupID        int
	objects            []ObjectIR
	models             []ModelIR
	points             []PointsIR
	instancedMeshes    []InstancedMeshIR
	instancedGLBMeshes []InstancedGLBMeshIR
	computeParticles   []ComputeParticlesIR
	waterSystems       []WaterSystemIR
	animations         []AnimationClipIR
	// rootNodes is the AUTHORED top-level node list being lowered. Animation
	// channels address targets by index into this list (the index space authors
	// write, which interleaves lights, points, clips, and other node kinds), so
	// lowerAnimationClip resolves each TargetNode back to its stable node ID
	// here instead of letting consumers guess from flattened renderable arrays.
	rootNodes []Node
	// targeted holds the node IDs that animation clips move.
	targeted             map[string]bool
	pending              []pendingLabel
	pendingSprites       []pendingSprite
	ribbons              []RibbonIR
	pendingHTML          []pendingHTML
	lights               []LightIR
	anchors              map[string]worldTransform
	nextObjectID         int
	nextLabelID          int
	nextRibbonID         int
	nextSpriteID         int
	nextInteractiveOrder int
	nextHTMLID           int
	nextLightID          int
	nextModelID          int
	nextPointsID         int
	nextInstancedID      int
	nextInstancedGLBID   int
	nextParticlesID      int
	// spinTracks accumulates one GenSpin MotionIR Track per spinning node;
	// surfaced via SceneIR.SpinTracks (json:"-") as an in-memory facade.
	spinTracks []motion.Track
	// materialTracks accumulates one keyframe MotionIR Track per mesh
	// material-uniform animation (Target.Kind == TargetMaterial). These are
	// serialized into a SEPARATE wire program (SceneIR.MaterialMotionProgram)
	// so material packets route independently of transform motion.
	materialTracks []motion.Track
}

func (Group) sceneNode()             {}
func (Mesh) sceneNode()              {}
func (LODGroup) sceneNode()          {}
func (Decal) sceneNode()             {}
func (Points) sceneNode()            {}
func (InstancedMesh) sceneNode()     {}
func (InstancedGLBMesh) sceneNode()  {}
func (ComputeParticles) sceneNode()  {}
func (WaterSystem) sceneNode()       {}
func (Label) sceneNode()             {}
func (Sprite) sceneNode()            {}
func (HTML) sceneNode()              {}
func (HTMLSurface) sceneNode()       {}
func (Model) sceneNode()             {}
func (AmbientLight) sceneNode()      {}
func (DirectionalLight) sceneNode()  {}
func (PointLight) sceneNode()        {}
func (SpotLight) sceneNode()         {}
func (HemisphereLight) sceneNode()   {}
func (RectAreaLight) sceneNode()     {}
func (LightProbe) sceneNode()        {}
func (AnimationClip) sceneNode()     {}
func (AxesHelper) sceneNode()        {}
func (GridHelper) sceneNode()        {}
func (BoxHelper) sceneNode()         {}
func (BoundingBoxHelper) sceneNode() {}
func (SkeletonHelper) sceneNode()    {}
func (TransformControls) sceneNode() {}

func (CubeGeometry) sceneGeometry()      {}
func (BoxGeometry) sceneGeometry()       {}
func (PlaneGeometry) sceneGeometry()     {}
func (PyramidGeometry) sceneGeometry()   {}
func (SphereGeometry) sceneGeometry()    {}
func (LinesGeometry) sceneGeometry()     {}
func (CylinderGeometry) sceneGeometry()  {}
func (TorusGeometry) sceneGeometry()     {}
func (TorusKnotGeometry) sceneGeometry() {}

func (FlatMaterial) sceneMaterial()       {}
func (GhostMaterial) sceneMaterial()      {}
func (GlassMaterial) sceneMaterial()      {}
func (GlowMaterial) sceneMaterial()       {}
func (MatteMaterial) sceneMaterial()      {}
func (StandardMaterial) sceneMaterial()   {}
func (LineBasicMaterial) sceneMaterial()  {}
func (LineDashedMaterial) sceneMaterial() {}
func (CustomMaterial) sceneMaterial()     {}

// Bool allocates a bool for opt-in Scene3D flags.
func Bool(value bool) *bool {
	return &value
}

// Float allocates a float64 for optional Scene3D numeric fields.
func Float(value float64) *float64 {
	return &value
}

// RequireWebGPU builds Scene3D requiredCapabilities for a WebGPU-only surface.
func RequireWebGPU(capabilities ...engine.Capability) []string {
	required := engine.RequireWebGPU(capabilities...)
	out := make([]string, 0, len(required))
	for _, capability := range required {
		out = append(out, string(capability))
	}
	return out
}

func cloneSceneAnyMap(values map[string]any) map[string]any {
	if len(values) == 0 {
		return nil
	}
	out := make(map[string]any, len(values))
	//gosx:allow map-range copies each entry independently; order does not matter
	for key, value := range values {
		out[key] = value
	}
	return out
}

func cloneSceneStringMap(values map[string]string) map[string]string {
	if len(values) == 0 {
		return nil
	}
	out := make(map[string]string, len(values))
	//gosx:allow map-range copies each entry independently; order does not matter
	for key, value := range values {
		out[key] = value
	}
	return out
}

func mapStringMapValue(value any) (map[string]string, bool) {
	switch typed := value.(type) {
	case map[string]string:
		return cloneSceneStringMap(typed), len(typed) > 0
	case map[string]any:
		out := make(map[string]string, len(typed))
		// Sorted so that two keys that trim to one name resolve the same way every run.
		for _, key := range slices.Sorted(maps.Keys(typed)) {
			raw := typed[key]
			stringValue, ok := mapStringValue(raw)
			if !ok {
				continue
			}
			out[strings.TrimSpace(key)] = stringValue
		}
		if len(out) == 0 {
			return nil, false
		}
		return out, true
	default:
		return nil, false
	}
}

func cloneFloat64Slices(values map[string][]float64) map[string][]float64 {
	if len(values) == 0 {
		return nil
	}
	out := make(map[string][]float64, len(values))
	// Sorted so that two keys that trim to one name resolve the same way every run.
	for _, rawKey := range slices.Sorted(maps.Keys(values)) {
		value := values[rawKey]
		key := strings.TrimSpace(rawKey)
		if key == "" {
			continue
		}
		out[key] = append([]float64(nil), value...)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// Vec3 builds a Vector3 without forcing struct literals at callsites.
func Vec3(x, y, z float64) Vector3 {
	return Vector3{X: x, Y: y, Z: z}
}

// Rotate builds an Euler rotation in radians.
func Rotate(x, y, z float64) Euler {
	return Euler{X: x, Y: y, Z: z}
}

// NewGraph builds a scene graph from typed nodes.
func NewGraph(nodes ...Node) Graph {
	return Graph{Nodes: append([]Node(nil), nodes...)}
}

// GoSXSpreadProps allows file-route spreads to lower typed scene props into
// the current Scene3D component contract.
//
// Uses the fast spread path (same SceneIR → json.RawMessage trick MarshalJSON
// uses) so the hot SSR rendering path that spreads galaxy-sized scenes into
// a <Scene3D> component doesn't pay for the deep legacyProps() map tree.
// On a 20-mesh mixed scene the fast path is ~128 allocs where the legacy
// path is 378.
//
// The downstream consumer chain (route/fileprogram.go::renderEngineComponent
// → canonicalizeEnginePropsMap → json.Marshal) treats the json.RawMessage
// "scene" value as pre-serialized bytes and splices it into the final
// engine.Config.Props without re-marshaling — as long as
// canonicalizeEnginePropValue recognizes json.RawMessage and passes it
// through (see fileprogram.go for the pass-through).
func (p Props) GoSXSpreadProps() map[string]any {
	values := p.spreadPropsFast()
	if ref := strings.TrimSpace(p.ProgramRef); ref != "" {
		values["programRef"] = ref
	}
	values["capabilities"] = p.EngineCapabilities()
	if required := p.EngineRequiredCapabilities(); len(required) > 0 {
		values["requiredCapabilities"] = required
	}
	return values
}

// LegacyProps lowers typed scene props into the current Scene3D prop bag.
//
// Preserved as-is because exported tests and any external consumers assert
// that legacy["scene"] is a map[string]any tree they can inspect. The fast
// SSR path (GoSXSpreadProps, MarshalJSON, RawPropsJSON) uses spreadPropsFast
// instead — see that method for the optimized flow.
func (p Props) LegacyProps() map[string]any {
	out := p.legacyBaseProps()
	if scene := p.SceneIR().legacyProps(); len(scene) > 0 {
		out["scene"] = scene
	}
	return out
}

// spreadPropsFast builds the same map shape as LegacyProps but uses the
// direct SceneIR marshal path for the "scene" key — the result is a
// json.RawMessage wrapped as a map value instead of a deep map tree.
//
// This is the shared hot-path helper for GoSXSpreadProps, MarshalJSON,
// and RawPropsJSON. Collapsing those three methods onto one internal
// spread builder means:
//
//  1. Only one code path to optimize as the scene prop shape evolves.
//  2. The expensive SceneIR lowering + json marshal runs exactly once per
//     Props → SSR output regardless of which entry point is used.
//  3. Tests that drive Props through the public MarshalJSON API pick up
//     the same fast path as callers using GoSXSpreadProps.
func (p Props) spreadPropsFast() map[string]any {
	base := p.legacyBaseProps()
	sceneIR := p.SceneIR()
	if p.GeometryAssets != nil {
		sceneIR = p.GeometryAssets.externalize(sceneIR)
	}
	if !sceneIR.isZero() {
		// marshalWire, not json.Marshal(sceneIR): both produce the same
		// bytes, but json.Marshal would re-scan every one of them through
		// appendCompact first. See SceneIR.marshalWire.
		sceneBytes, err := sceneIR.marshalWire()
		if err == nil {
			base["scene"] = json.RawMessage(sceneBytes)
		}
	}
	return base
}

func (p Props) legacyBaseProps() map[string]any {
	out := map[string]any{}
	if p.Audio != nil {
		if audio := p.Audio.Props(); len(audio) > 0 {
			out["audio"] = audio
		}
	}
	setInt(out, "width", p.Width)
	setInt(out, "height", p.Height)
	setString(out, "label", p.Label)
	setString(out, "ariaLabel", p.AriaLabel)
	setString(out, "background", p.Background)
	setString(out, "controls", p.Controls)
	setBool(out, "timelines", p.Timelines)
	if p.Walk != nil {
		out["walk"] = p.Walk
	}
	if p.Vessel != nil {
		out["vessel"] = p.Vessel
	}
	setBool(out, "autoRotate", p.AutoRotate)
	setBool(out, "particleBursts", p.ParticleBursts)
	setBool(out, "responsive", p.Responsive)
	setBool(out, "fillHeight", p.FillHeight)
	setBool(out, "preferWebGPU", p.PreferWebGPU)
	setBool(out, "preferWebGL", p.PreferWebGL)
	setBool(out, "forceWebGL", p.ForceWebGL)
	setBool(out, "requireWebGL", p.RequireWebGL)
	setBool(out, "preferCanvas", p.PreferCanvas)
	setBool(out, "offscreenWorker", p.OffscreenWorker)
	setString(out, "unsupportedMessage", p.UnsupportedMessage)
	setBool(out, "canvasAlpha", p.CanvasAlpha)
	setBool(out, "dragToRotate", p.DragToRotate)
	setBool(out, "pointerLock", p.PointerLock)
	setBool(out, "deferPostFX", p.DeferPostFX)
	setInt(out, "deferPostFXDelayMS", p.DeferPostFXDelayMS)
	setString(out, "dragSignalNamespace", p.DragSignalNamespace)
	setString(out, "pickSignalNamespace", p.PickSignalNamespace)
	setString(out, "eventSignalNamespace", p.EventSignalNamespace)
	setString(out, "cameraInputSignal", p.CameraInputSignal)
	setString(out, "selectionInputSignal", p.SelectionInputSignal)
	setString(out, "cameraOutputSignal", p.CameraOutputSignal)
	setString(out, "cursorOutputSignal", p.CursorOutputSignal)
	setString(out, "gizmoInputSignal", p.GizmoInputSignal)
	setString(out, "gizmoOutputSignal", p.GizmoOutputSignal)
	setString(out, "capabilityTier", p.CapabilityTier)
	if p.ControlTarget != (Vector3{}) {
		out["controlTarget"] = map[string]any{
			"x": p.ControlTarget.X,
			"y": p.ControlTarget.Y,
			"z": p.ControlTarget.Z,
		}
	}
	setString(out, "controlRotateMode", p.ControlRotateMode)
	setString(out, "controlRotateDirection", p.ControlRotateDirection)
	setNumeric(out, "controlRotateSpeed", p.ControlRotateSpeed)
	if p.ControlZoom != nil {
		out["controlZoom"] = *p.ControlZoom
	}
	if p.Optics != nil {
		out["optics"] = p.Optics
	}
	if p.Presentation != nil {
		out["presentation"] = p.Presentation
	}
	if p.DayCycle != nil {
		out["dayCycle"] = p.DayCycle
	}
	if p.Exploration != nil {
		out["exploration"] = p.Exploration.GoSXProps()
	}
	setString(out, "metricsSignal", p.MetricsSignal)
	setString(out, "experienceRef", p.ExperienceRef)
	if p.ControlPan != nil {
		out["controlPan"] = *p.ControlPan
	}
	setString(out, "controlPanHandle", p.ControlPanHandle)
	setNumeric(out, "controlZoomMinFOV", p.ControlZoomMinFOV)
	setNumeric(out, "controlZoomMaxFOV", p.ControlZoomMaxFOV)
	setNumeric(out, "controlZoomSpeed", p.ControlZoomSpeed)
	setNumeric(out, "controlLookSpeed", p.ControlLookSpeed)
	setNumeric(out, "controlMoveSpeed", p.ControlMoveSpeed)
	setNumeric(out, "controlMinDistance", p.ControlMinDistance)
	setNumeric(out, "controlMaxDistance", p.ControlMaxDistance)
	setNumeric(out, "controlPitchLimit", p.ControlPitchLimit)
	setNumeric(out, "scrollCameraStart", p.ScrollCameraStart)
	setNumeric(out, "scrollCameraEnd", p.ScrollCameraEnd)
	if p.ScrollCameraOffset != (Vector3{}) {
		out["scrollCameraOffset"] = map[string]any{
			"x": p.ScrollCameraOffset.X,
			"y": p.ScrollCameraOffset.Y,
			"z": p.ScrollCameraOffset.Z,
		}
	}
	setNumeric(out, "scrollFrameRate", p.ScrollFrameRate)
	setNumeric(out, "maxFrameRate", p.MaxFrameRate)
	setNumeric(out, "maxFPS", p.MaxFPS)
	setNumeric(out, "frameIntervalMS", p.FrameIntervalMS)
	setBool(out, "renderBeforeModels", p.RenderBeforeModels)
	setBool(out, "modelPreparation", p.ModelPreparation)
	if warmup := p.ShaderWarmup.legacyProps(); warmup != nil {
		out["shaderWarmup"] = warmup
	}
	if xr := p.XR.xrProps(); xr != nil {
		out["xr"] = xr
	}
	if len(p.PipelineWarmup) > 0 {
		out["pipelineWarmup"] = p.PipelineWarmup
	}
	if atlases := textAtlasProps(p.TextAtlases); atlases != nil {
		out["textAtlases"] = atlases
	}
	setString(out, "textureDeliveryProfile", string(p.TextureDeliveryProfile))
	setString(out, "framePacing", p.FramePacing)
	setNumeric(out, "maxDevicePixelRatio", p.MaxDevicePixelRatio)
	if p.MaxPixels > 0 || p.MaxPixels == MaxPixelsUnbounded {
		out["maxPixels"] = p.MaxPixels
	}
	setNumeric(out, "minDevicePixelRatio", p.MinDevicePixelRatio)
	setBool(out, "adaptiveQuality", p.AdaptiveQuality)
	setNumeric(out, "adaptiveTargetFrameMS", p.AdaptiveTargetFrameMS)
	setInt(out, "adaptiveWarmupFrames", p.AdaptiveWarmupFrames)
	setBool(out, "adaptivePostFX", p.AdaptivePostFX)
	setString(out, "adaptiveBudget", p.AdaptiveBudget)
	if p.autoQualityGovernorAuthored() {
		gov := autoQualityGovernorSceneIR(p.autoQualityGovernorConfig())
		setNumeric(out, "adaptiveCooldownMS", gov.CooldownMS)
		setNumeric(out, "adaptiveSevereCooldownMS", gov.SevereCooldownMS)
		setNumeric(out, "autoQualityTargetFrameMS", gov.TargetFrameMS)
		out["autoQualityGovernor"] = gov.legacyProps()
	}
	setInt(out, "msaaSamples", p.MSAASamples)
	setString(out, "webgpuAlphaMode", p.WebGPUAlphaMode)
	setString(out, "webgpuColorSpace", p.WebGPUColorSpace)
	setString(out, "webgpuToneMapping", p.WebGPUToneMapping)
	setString(out, "webgpuPowerPreference", p.WebGPUPowerPreference)
	setBool(out, "stats", p.Stats)
	setBool(out, "inspector", p.Inspector)
	if p.Compression != nil {
		comp := map[string]any{"bitWidth": p.Compression.BitWidth}
		if p.Compression.Progressive {
			comp["progressive"] = true
			bw := p.Compression.PreviewBitWidth
			if bw <= 0 {
				bw = 2
			}
			comp["previewBitWidth"] = bw
			if p.Compression.ProgressiveDelayMS > 0 {
				comp["progressiveDelayMS"] = p.Compression.ProgressiveDelayMS
			}
		}
		if p.Compression.LOD {
			comp["lod"] = true
			thresh := p.Compression.LODThreshold
			if thresh <= 0 {
				thresh = 20
			}
			comp["lodThreshold"] = thresh
		}
		out["compression"] = comp
	}
	if camera := p.cameraLegacyProps(); len(camera) > 0 {
		out["camera"] = camera
	}
	return out
}

// MarshalJSON encodes only runtime props. Engine transport fields such as
// ProgramRef and Capabilities stay outside the JSON payload.
//
// The hot path builds the base props map (width/height/camera/compression/
// capabilities/etc. — Props has too many optional fields to express
// reliably via struct tags) and marshals SceneIR directly via reflection
// over its tagged struct fields, wiring the result in as a json.RawMessage
// under the "scene" key. This skips the big sceneIR.legacyProps()
// map tree that used to dominate Props allocations on every render —
// hundreds of interface{} boxings for numeric setters, nested
// map[string]any allocations per object/light/etc.
func (p Props) MarshalJSON() ([]byte, error) {
	base := p.spreadPropsFast()
	if len(base) == 0 {
		return []byte("{}"), nil
	}
	return json.Marshal(base)
}

// RawPropsJSON returns engine.Config-compatible runtime props as bytes
// suitable for embedding directly in an engine manifest. Uses the fast
// spread path (same as MarshalJSON) so Scene3D engine serialization
// during SSR pays ~128 allocs instead of the legacy 378.
func (p Props) RawPropsJSON() json.RawMessage {
	data, err := p.MarshalJSON()
	if err != nil || len(data) == 0 || string(data) == "{}" {
		return nil
	}
	return data
}

// EngineCapabilities returns the Scene3D capability set with built-in defaults.
func (p Props) EngineCapabilities() []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, len(defaultCapabilities)+len(p.Capabilities))
	appendCapability := func(raw string) {
		raw = strings.TrimSpace(strings.ToLower(raw))
		if raw == "" {
			return
		}
		if _, exists := seen[raw]; exists {
			return
		}
		seen[raw] = struct{}{}
		out = append(out, raw)
	}
	for _, capability := range defaultCapabilities {
		appendCapability(capability)
	}
	if p.Graph.requiresComputeCapability() {
		appendCapability("webgpu")
	}
	if p.PointerLock != nil && *p.PointerLock {
		appendCapability("pointer-lock")
	}
	for _, capability := range p.Capabilities {
		appendCapability(capability)
	}
	return out
}

// EngineRequiredCapabilities returns hard browser gates declared by the scene.
func (p Props) EngineRequiredCapabilities() []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, len(p.RequiredCapabilities)+2)
	appendCapability := func(raw string) {
		value := strings.TrimSpace(raw)
		key := strings.ToLower(value)
		if key == "" {
			return
		}
		if _, exists := seen[key]; exists {
			return
		}
		seen[key] = struct{}{}
		out = append(out, value)
	}
	for _, capability := range p.RequiredCapabilities {
		appendCapability(capability)
	}
	if p.RequireWebGL != nil && *p.RequireWebGL {
		appendCapability("canvas")
		appendCapability("webgl")
	}
	return out
}

func (g Graph) requiresComputeCapability() bool {
	return sceneNodesRequireComputeCapability(g.Nodes)
}

func sceneNodesRequireComputeCapability(nodes []Node) bool {
	for _, node := range nodes {
		if sceneNodeRequiresComputeCapability(node) {
			return true
		}
	}
	return false
}

func sceneNodeRequiresComputeCapability(node Node) bool {
	switch current := node.(type) {
	case ComputeParticles:
		return true
	case *ComputeParticles:
		return current != nil
	case WaterSystem:
		return true
	case *WaterSystem:
		return current != nil
	case LODGroup:
		for _, level := range current.Levels {
			if sceneNodeRequiresComputeCapability(level.Node) {
				return true
			}
		}
		return false
	case *LODGroup:
		if current == nil {
			return false
		}
		for _, level := range current.Levels {
			if sceneNodeRequiresComputeCapability(level.Node) {
				return true
			}
		}
		return false
	case Group:
		return sceneNodesRequireComputeCapability(current.Children)
	case *Group:
		return current != nil && sceneNodesRequireComputeCapability(current.Children)
	default:
		return false
	}
}

// EngineConfig builds the built-in Scene3D engine.Config for pure Go callsites.
func (p Props) EngineConfig() engine.Config {
	capabilities := p.EngineCapabilities()
	cfg := engine.Config{
		Name:       DefaultEngineName,
		Kind:       engine.KindSurface,
		WASMPath:   strings.TrimSpace(p.ProgramRef),
		Props:      p.RawPropsJSON(),
		MountAttrs: map[string]any{"data-gosx-scene3d": true},
	}
	if len(capabilities) > 0 {
		cfg.Capabilities = make([]engine.Capability, 0, len(capabilities))
		for _, capability := range capabilities {
			cfg.Capabilities = append(cfg.Capabilities, engine.Capability(capability))
		}
	}
	if required := p.EngineRequiredCapabilities(); len(required) > 0 {
		cfg.RequiredCapabilities = make([]engine.Capability, 0, len(required))
		for _, capability := range required {
			cfg.RequiredCapabilities = append(cfg.RequiredCapabilities, engine.Capability(capability))
		}
	}
	if cfg.WASMPath != "" {
		cfg.Runtime = engine.RuntimeShared
	}
	return cfg
}

func (c PerspectiveCamera) legacyProps() map[string]any {
	out := map[string]any{}
	setCameraPosition(out, c.Position)
	if c.Rotation.X != 0 {
		out["rotationX"] = c.Rotation.X
	}
	if c.Rotation.Y != 0 {
		out["rotationY"] = c.Rotation.Y
	}
	if c.Rotation.Z != 0 {
		out["rotationZ"] = c.Rotation.Z
	}
	if c.FOV != 0 {
		out["fov"] = c.FOV
	}
	if c.PortraitFOV != 0 {
		out["portraitFOV"] = c.PortraitFOV
	}
	if c.Near != 0 {
		out["near"] = c.Near
	}
	if c.Far != 0 {
		out["far"] = c.Far
	}
	if c.TransitionMS > 0 {
		out["transitionMS"] = c.TransitionMS
	}
	return out
}

func (c PerspectiveCamera) isZero() bool {
	return c.Position == (Vector3{}) && c.Rotation == (Euler{}) && c.FOV == 0 && c.PortraitFOV == 0 && c.Near == 0 && c.Far == 0 && c.TransitionMS == 0
}

func (c OrthographicCamera) legacyProps() map[string]any {
	out := map[string]any{"kind": "orthographic"}
	setCameraPosition(out, c.Position)
	if c.Rotation.X != 0 {
		out["rotationX"] = c.Rotation.X
	}
	if c.Rotation.Y != 0 {
		out["rotationY"] = c.Rotation.Y
	}
	if c.Rotation.Z != 0 {
		out["rotationZ"] = c.Rotation.Z
	}
	if c.Left != 0 {
		out["left"] = c.Left
	}
	if c.Right != 0 {
		out["right"] = c.Right
	}
	if c.Top != 0 {
		out["top"] = c.Top
	}
	if c.Bottom != 0 {
		out["bottom"] = c.Bottom
	}
	if c.Zoom != 0 {
		out["zoom"] = c.Zoom
	}
	if c.Near != 0 {
		out["near"] = c.Near
	}
	if c.Far != 0 {
		out["far"] = c.Far
	}
	if c.TransitionMS > 0 {
		out["transitionMS"] = c.TransitionMS
	}
	return out
}

// setCameraPosition writes all three coordinates once one is set: a 0 beside
// them is a place, not a gap for the browser to fill with its default distance.
func setCameraPosition(out map[string]any, position Vector3) {
	if position != (Vector3{}) {
		out["x"], out["y"], out["z"] = position.X, position.Y, position.Z
	}
}

func (p Props) cameraLegacyProps() map[string]any {
	if p.OrthographicCamera != nil {
		return p.OrthographicCamera.legacyProps()
	}
	if !p.Camera.isZero() {
		return p.Camera.legacyProps()
	}
	return nil
}

func (l *graphLowerer) lowerNode(node Node, parent worldTransform) {
	if v := l.validation; v != nil {
		if v.err != nil || nilNode(node) {
			return
		}
		if len(v.paths) == 0 {
			v.err = fmt.Errorf("scene: graph changed during lowering")
			return
		}
		l.path, v.paths = v.paths[0], v.paths[1:]
	}
	l.lowerNodeValue(node, parent)
}

func (l *graphLowerer) lowerNodeValue(node Node, parent worldTransform) {
	switch current := node.(type) {
	case Group:
		l.lowerGroup(current, parent)
	case *Group:
		if current != nil {
			l.lowerGroup(*current, parent)
		}
	case Mesh:
		l.lowerMesh(current, parent)
	case *Mesh:
		if current != nil {
			l.lowerMesh(*current, parent)
		}
	case LODGroup:
		l.lowerLODGroup(current, parent)
	case *LODGroup:
		if current != nil {
			l.lowerLODGroup(*current, parent)
		}
	case Decal:
		l.lowerDecal(current, parent)
	case *Decal:
		if current != nil {
			l.lowerDecal(*current, parent)
		}
	case Points:
		l.lowerPoints(current, parent)
	case *Points:
		if current != nil {
			l.lowerPoints(*current, parent)
		}
	case InstancedMesh:
		l.lowerInstancedMesh(current, parent)
	case *InstancedMesh:
		if current != nil {
			l.lowerInstancedMesh(*current, parent)
		}
	case InstancedGLBMesh:
		l.lowerInstancedGLBMesh(current, parent)
	case *InstancedGLBMesh:
		if current != nil {
			l.lowerInstancedGLBMesh(*current, parent)
		}
	case ComputeParticles:
		l.lowerComputeParticles(current, parent)
	case *ComputeParticles:
		if current != nil {
			l.lowerComputeParticles(*current, parent)
		}
	case Scatter:
		l.lowerScatter(current)
	case *Scatter:
		if current != nil {
			l.lowerScatter(*current)
		}
	case WaterSystem:
		l.lowerWaterSystem(current)
	case *WaterSystem:
		if current != nil {
			l.lowerWaterSystem(*current)
		}
	case Label:
		l.pending = append(l.pending, pendingLabel{path: l.path, label: current, parent: parent})
	case *Label:
		if current != nil {
			l.pending = append(l.pending, pendingLabel{path: l.path, label: *current, parent: parent})
		}
	case Ribbon:
		l.lowerRibbon(current)
	case *Ribbon:
		if current != nil {
			l.lowerRibbon(*current)
		}
	case Sprite:
		l.pendingSprites = append(l.pendingSprites, pendingSprite{path: l.path, sprite: current, parent: parent})
	case *Sprite:
		if current != nil {
			l.pendingSprites = append(l.pendingSprites, pendingSprite{path: l.path, sprite: *current, parent: parent})
		}
	case HTML:
		l.pendingHTML = append(l.pendingHTML, pendingHTML{path: l.path, html: current, parent: parent})
	case Text3D:
		if surface, err := current.Surface(); err == nil {
			if parent.Rotation != (quaternion{W: 1}) {
				surface.Rotation = eulerFromQuaternion(parent.Rotation.mul(quaternionFromEuler(surface.Rotation)).normalized())
			}
			l.pendingHTML = append(l.pendingHTML, pendingHTML{path: l.path, html: surface, parent: parent})
		}
	case *Text3D:
		if current != nil {
			l.lowerNodeValue(*current, parent)
		}
	case *HTML:
		if current != nil {
			l.pendingHTML = append(l.pendingHTML, pendingHTML{path: l.path, html: *current, parent: parent})
		}
	case HTMLSurface:
		l.pendingHTML = append(l.pendingHTML, pendingHTML{path: l.path, html: htmlSurfaceFallback(current), parent: parent})
	case *HTMLSurface:
		if current != nil {
			l.pendingHTML = append(l.pendingHTML, pendingHTML{path: l.path, html: htmlSurfaceFallback(*current), parent: parent})
		}
	case Model:
		l.lowerModel(current, parent)
	case *Model:
		if current != nil {
			l.lowerModel(*current, parent)
		}
	case AmbientLight:
		l.lowerAmbientLight(current)
	case *AmbientLight:
		if current != nil {
			l.lowerAmbientLight(*current)
		}
	case DirectionalLight:
		l.lowerDirectionalLight(current, parent)
	case *DirectionalLight:
		if current != nil {
			l.lowerDirectionalLight(*current, parent)
		}
	case PointLight:
		l.lowerPointLight(current, parent)
	case *PointLight:
		if current != nil {
			l.lowerPointLight(*current, parent)
		}
	case SpotLight:
		l.lowerSpotLight(current, parent)
	case *SpotLight:
		if current != nil {
			l.lowerSpotLight(*current, parent)
		}
	case HemisphereLight:
		l.lowerHemisphereLight(current)
	case *HemisphereLight:
		if current != nil {
			l.lowerHemisphereLight(*current)
		}
	case RectAreaLight:
		l.lowerRectAreaLight(current, parent)
	case *RectAreaLight:
		if current != nil {
			l.lowerRectAreaLight(*current, parent)
		}
	case LightProbe:
		l.lowerLightProbe(current)
	case *LightProbe:
		if current != nil {
			l.lowerLightProbe(*current)
		}
	case AnimationClip:
		l.lowerAnimationClip(current)
	case *AnimationClip:
		if current != nil {
			l.lowerAnimationClip(*current)
		}
	case AxesHelper:
		l.lowerAxesHelper(current, parent)
	case *AxesHelper:
		if current != nil {
			l.lowerAxesHelper(*current, parent)
		}
	case GridHelper:
		l.lowerGridHelper(current, parent)
	case *GridHelper:
		if current != nil {
			l.lowerGridHelper(*current, parent)
		}
	case BoxHelper:
		l.lowerBoxHelper(current, parent)
	case *BoxHelper:
		if current != nil {
			l.lowerBoxHelper(*current, parent)
		}
	case BoundingBoxHelper:
		l.lowerBoundingBoxHelper(current, parent)
	case *BoundingBoxHelper:
		if current != nil {
			l.lowerBoundingBoxHelper(*current, parent)
		}
	case SkeletonHelper:
		l.lowerSkeletonHelper(current, parent)
	case *SkeletonHelper:
		if current != nil {
			l.lowerSkeletonHelper(*current, parent)
		}
	case TransformControls:
		l.lowerTransformControls(current, parent)
	case *TransformControls:
		if current != nil {
			l.lowerTransformControls(*current, parent)
		}
	}
}

func htmlSurfaceFallback(surface HTMLSurface) HTML {
	return lowerHTMLSurface(surface)
}

func htmlSurfaceFallbackValue(surface HTMLSurface) string {
	if fallback := strings.TrimSpace(surface.Fallback); fallback != "" {
		return fallback
	}
	return "dom-overlay"
}

func htmlSurfaceFallbackReason(surface HTMLSurface) string {
	if reason := strings.TrimSpace(surface.FallbackReason); reason != "" {
		return reason
	}
	return "html-texture-manager-unavailable"
}

func htmlSurfaceTextureSize(surface HTMLSurface) (int, int) {
	width := surface.TextureWidth
	if width <= 0 && surface.Width > 0 {
		width = int(math.Round(surface.Width))
	}
	if width <= 0 {
		width = 512
	}
	height := surface.TextureHeight
	if height <= 0 && surface.Height > 0 {
		height = int(math.Round(surface.Height))
	}
	if height <= 0 {
		height = 320
	}
	return width, height
}

func htmlSurfaceWorldSize(surface HTMLSurface, textureWidth, textureHeight int) (float64, float64) {
	width := surface.SurfaceWidth
	if width <= 0 && surface.Width > 0 && surface.Width <= 16 {
		width = surface.Width
	}
	if width <= 0 {
		width = 1.8
	}
	height := surface.SurfaceHeight
	if height <= 0 && surface.Height > 0 && surface.Height <= 16 {
		height = surface.Height
	}
	if height <= 0 && textureWidth > 0 && textureHeight > 0 {
		height = width * float64(textureHeight) / float64(textureWidth)
	}
	if height <= 0 {
		height = 0.72
	}
	return width, height
}

func retainedGroupID(raw string, next *int) string {
	if id := strings.TrimSpace(raw); id != "" {
		return id
	}
	*next++
	return "scene-group-" + intString(*next)
}

func (l *graphLowerer) lowerGroup(group Group, parent worldTransform) {
	if group.Spin != (Euler{}) || parent.ParentNode != "" || l.targeted[strings.TrimSpace(group.ID)] {
		group.ID = retainedGroupID(group.ID, &l.nextGroupID)
		l.validation.record(l.path, group.ID, true)
		l.lowerRetainedGroup(group, parent)
		return
	}
	world := combineTransforms(parent, localScaledTransform(group.Position, group.Rotation, group.Scale))
	if id := strings.TrimSpace(group.ID); id != "" {
		l.anchors[id] = world
	}
	for _, child := range group.Children {
		l.lowerNode(child, world)
	}
}

// Sort indices instead of moving the authored levels. Both walks use
// this order and can still report the original level in diagnostics.
func lodOrder(levels []LODLevel) []int {
	order := make([]int, len(levels))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(i, j int) bool { return levels[order[i]].Distance < levels[order[j]].Distance })
	return order
}

func (l *graphLowerer) lowerLODGroup(group LODGroup, parent worldTransform) {
	if len(group.Levels) == 0 {
		return
	}
	world := combineTransforms(parent, localTransform(group.Position, group.Rotation))
	id := strings.TrimSpace(group.ID)
	if id == "" {
		l.nextObjectID++
		id = "scene-lod-group-" + intString(l.nextObjectID)
	}
	l.validation.record(l.path, id, false)
	l.anchors[id] = world
	order := lodOrder(group.Levels)
	for index, authored := range order {
		level := group.Levels[authored]
		if level.Node == nil {
			continue
		}
		start := l.lodStarts()
		l.lowerNode(level.Node, world)
		minDistance := level.Distance
		if minDistance < 0 {
			minDistance = 0
		}
		maxDistance := 0.0
		if index+1 < len(order) {
			maxDistance = group.Levels[order[index+1]].Distance
			if maxDistance < minDistance {
				maxDistance = 0
			}
		}
		center := l.worldPoint(world)
		l.annotateLODRecords(start, LODBandIR{
			LODGroup: id, LODLevel: index, LODMinDistance: minDistance, LODMaxDistance: maxDistance,
			LODHysteresis: normalizeLODHysteresis(group.LODHysteresis),
			LODCenter:     &[3]float64{center.X, center.Y, center.Z},
		})
	}
}

// worldPoint is where an anchor sits in the world as the scene is authored.
// Under a retained boundary its own position is relative to that boundary.
func (l *graphLowerer) worldPoint(anchor worldTransform) Vector3 {
	if anchor.ParentNode != "" {
		if matrices, err := GroupWorldMatrices(l.groups, 0); err == nil {
			return affinePoint(matrices[anchor.ParentNode], anchor.Position)
		}
	}
	return anchor.Position
}

func (l *graphLowerer) lowerDecal(decal Decal, parent worldTransform) {
	width := decal.Width
	if width <= 0 {
		width = 1
	}
	height := decal.Height
	if height <= 0 {
		height = width
	}
	opacity := decal.Opacity
	if opacity <= 0 {
		opacity = 1
	}
	color := strings.TrimSpace(decal.Color)
	if color == "" {
		color = "#ffffff"
	}
	depthWrite := decal.DepthWrite
	if depthWrite == nil {
		depthWrite = Bool(false)
	}
	material := FlatMaterial{
		Color:      color,
		Texture:    strings.TrimSpace(decal.Src),
		Opacity:    Float(opacity),
		BlendMode:  BlendAlpha,
		RenderPass: RenderAlpha,
	}
	l.lowerMesh(Mesh{
		ID:         decal.ID,
		Geometry:   PlaneGeometry{Width: width, Height: height},
		Material:   material,
		Position:   decal.Position,
		Rotation:   decal.Rotation,
		Pickable:   decal.Pickable,
		DepthWrite: depthWrite,
	}, parent)
}

func (l *graphLowerer) lowerAxesHelper(helper AxesHelper, parent worldTransform) {
	size := helper.Size
	if size <= 0 {
		size = 1
	}
	width := helper.Width
	if width <= 0 {
		width = 1.5
	}
	base := strings.TrimSpace(helper.ID)
	if base == "" {
		l.nextObjectID++
		base = "scene-axes-helper-" + intString(l.nextObjectID)
	}
	lowerLineHelper := func(suffix, color string, points []Vector3) {
		l.lowerMesh(Mesh{
			ID:       base + "-" + suffix,
			Geometry: LinesGeometry{Points: points, Segments: [][2]int{{0, 1}}, Width: width},
			Material: LineBasicMaterial{MaterialStyle: MaterialStyle{Color: color}, Width: width},
			Position: helper.Position,
			Rotation: helper.Rotation,
		}, parent)
	}
	lowerLineHelper("x", "#ef4444", []Vector3{{}, {X: size}})
	lowerLineHelper("y", "#22c55e", []Vector3{{}, {Y: size}})
	lowerLineHelper("z", "#3b82f6", []Vector3{{}, {Z: size}})
}

func (l *graphLowerer) lowerGridHelper(helper GridHelper, parent worldTransform) {
	size := helper.Size
	if size <= 0 {
		size = 10
	}
	divisions := helper.Divisions
	if divisions <= 0 {
		divisions = 10
	}
	half := size / 2
	step := size / float64(divisions)
	points := make([]Vector3, 0, (divisions+1)*4)
	segments := make([][2]int, 0, (divisions+1)*2)
	for i := 0; i <= divisions; i++ {
		offset := -half + float64(float64(i)*step)
		base := len(points)
		points = append(points,
			Vector3{X: -half, Z: offset},
			Vector3{X: half, Z: offset},
			Vector3{X: offset, Z: -half},
			Vector3{X: offset, Z: half},
		)
		segments = append(segments, [2]int{base, base + 1}, [2]int{base + 2, base + 3})
	}
	color := strings.TrimSpace(helper.Color)
	if color == "" {
		color = "#9ca3af"
	}
	width := helper.Width
	if width <= 0 {
		width = 1
	}
	id := l.nextSceneHelperID("scene-grid-helper", helper.ID)
	l.lowerMesh(Mesh{
		ID:       id,
		Geometry: LinesGeometry{Points: points, Segments: segments, Width: width},
		Material: LineBasicMaterial{MaterialStyle: MaterialStyle{Color: color, Opacity: Float(0.72), BlendMode: BlendAlpha}, Width: width},
		Position: helper.Position,
		Rotation: helper.Rotation,
	}, parent)
}

func (l *graphLowerer) lowerBoxHelper(helper BoxHelper, parent worldTransform) {
	width := helper.Width
	if width <= 0 {
		width = 1
	}
	height := helper.Height
	if height <= 0 {
		height = width
	}
	depth := helper.Depth
	if depth <= 0 {
		depth = width
	}
	id := l.nextSceneHelperID("scene-box-helper", helper.ID)
	l.lowerMesh(Mesh{
		ID:       id,
		Geometry: boxHelperGeometry(width, height, depth, helper.WidthPx),
		Material: LineBasicMaterial{MaterialStyle: MaterialStyle{Color: firstNonEmptySceneString(helper.Color, "#f59e0b")}, Width: helper.WidthPx},
		Position: helper.Position,
		Rotation: helper.Rotation,
	}, parent)
}

func (l *graphLowerer) lowerBoundingBoxHelper(helper BoundingBoxHelper, parent worldTransform) {
	min := helper.Min
	max := helper.Max
	center := Vector3{
		X: (min.X + max.X) / 2,
		Y: (min.Y + max.Y) / 2,
		Z: (min.Z + max.Z) / 2,
	}
	id := l.nextSceneHelperID("scene-bounds-helper", helper.ID)
	l.lowerMesh(Mesh{
		ID:       id,
		Geometry: boxHelperGeometry(math.Abs(max.X-min.X), math.Abs(max.Y-min.Y), math.Abs(max.Z-min.Z), helper.WidthPx),
		Material: LineBasicMaterial{MaterialStyle: MaterialStyle{Color: firstNonEmptySceneString(helper.Color, "#f59e0b")}, Width: helper.WidthPx},
		Position: center,
	}, parent)
}

func (l *graphLowerer) lowerSkeletonHelper(helper SkeletonHelper, parent worldTransform) {
	width := helper.Width
	if width <= 0 {
		width = 1.25
	}
	id := l.nextSceneHelperID("scene-skeleton-helper", helper.ID)
	l.lowerMesh(Mesh{
		ID:       id,
		Geometry: LinesGeometry{Points: append([]Vector3(nil), helper.Joints...), Segments: append([][2]int(nil), helper.Bones...), Width: width},
		Material: LineBasicMaterial{MaterialStyle: MaterialStyle{Color: firstNonEmptySceneString(helper.Color, "#e879f9")}, Width: width},
		Position: helper.Position,
		Rotation: helper.Rotation,
	}, parent)
}

// lowerTransformControls lowers all three TransformControls forms — the
// translate-mode axes triad, the rotate-mode ring, and the scale-mode handle
// cubes — every time, regardless of the initial control.Mode, and tags each
// piece GizmoHelper + GizmoFormMode (scene.Mesh). This lets the client (see
// syncMountedSceneGizmoHelpers in gosx's 20-scene-mount.js) drive the whole
// group live off Props.SelectionInputSignal + Props.GizmoInputSignal with no
// page navigation: hidden while nothing is selected, repositioned onto
// whatever object the selection signal names, and switched to the one form
// matching the active gizmo-mode signal.
//
// An empty control.Mode (used by callers with no initial selection, e.g.
// kiln's click-driven workspace before any object is picked) bakes every
// form hidden for the first frame — control.Target empty likewise skips the
// anchor lookup, leaving Position as given (typically the zero vector).
func (l *graphLowerer) lowerTransformControls(control TransformControls, parent worldTransform) {
	size := control.Size
	if size <= 0 {
		size = 1.25
	}
	width := control.Width
	if width <= 0 {
		width = 2
	}
	position := control.Position
	if target := strings.TrimSpace(control.Target); target != "" {
		if anchor, ok := l.anchors[target]; ok {
			position = l.worldPoint(anchor)
		} else if l.validation != nil {
			l.validation.err = fmt.Errorf("scene: unresolved reference %q at %s: target must name an anchored node that appears before the controls", target, l.path)
			return
		}
	}
	id := l.nextSceneHelperID("scene-transform-controls", control.ID)
	mode := strings.ToLower(strings.TrimSpace(control.Mode))

	l.lowerGizmoAxesHelper(id, position, control.Rotation, size, width, mode == "translate", parent)

	rotateMode := mode == "rotate"
	l.lowerMesh(Mesh{
		ID:            id + "-ring",
		Geometry:      helperRingGeometry(size, 48, width),
		Material:      LineBasicMaterial{MaterialStyle: MaterialStyle{Color: "#facc15"}, Width: width},
		Position:      position,
		Rotation:      control.Rotation,
		Visible:       Bool(rotateMode),
		GizmoRing:     true,
		GizmoHelper:   true,
		GizmoFormMode: "rotate",
	}, parent)

	l.lowerGizmoScaleHandles(id, position, control.Rotation, size, width, mode == "scale", parent)
}

// lowerGizmoAxesHelper lowers the XYZ axes triad used as the
// TransformControls translate-mode form, tagging each line mesh GizmoHelper
// + GizmoFormMode "translate" so client signal sinks can reposition and
// toggle it live (see lowerTransformControls). Deliberately separate from
// lowerAxesHelper/AxesHelper so the public standalone axes-helper node type
// (e.g. a static scene-origin reference triad) never carries gizmo tagging.
func (l *graphLowerer) lowerGizmoAxesHelper(id string, position Vector3, rotation Euler, size, width float64, visible bool, parent worldTransform) {
	v := Bool(visible)
	lowerLineHelper := func(suffix, color string, points []Vector3) {
		l.lowerMesh(Mesh{
			ID:            id + "-" + suffix,
			Geometry:      LinesGeometry{Points: points, Segments: [][2]int{{0, 1}}, Width: width},
			Material:      LineBasicMaterial{MaterialStyle: MaterialStyle{Color: color}, Width: width},
			Position:      position,
			Rotation:      rotation,
			Visible:       v,
			GizmoHelper:   true,
			GizmoFormMode: "translate",
		}, parent)
	}
	lowerLineHelper("x", "#ef4444", []Vector3{{}, {X: size}})
	lowerLineHelper("y", "#22c55e", []Vector3{{}, {Y: size}})
	lowerLineHelper("z", "#3b82f6", []Vector3{{}, {Z: size}})
}

// lowerGizmoScaleHandles lowers three small wire-cube handles, one at the tip
// of each axis, as the TransformControls scale-mode form — visually distinct
// from the translate axes (thin lines) and the rotate ring. Tags each cube
// GizmoHelper + GizmoFormMode "scale". The per-axis offset is applied in the
// control's local (unrotated) frame, matching how the axes triad's own line
// endpoints are defined — a deliberate simplification for non-identity
// control.Rotation, consistent with this being an overlay helper rather than
// a physically-accurate handle.
func (l *graphLowerer) lowerGizmoScaleHandles(id string, position Vector3, rotation Euler, size, width float64, visible bool, parent worldTransform) {
	handle := float64(size * 0.16)
	if handle <= 0 {
		handle = 0.2
	}
	v := Bool(visible)
	lowerHandle := func(suffix, color string, offset Vector3) {
		l.lowerMesh(Mesh{
			ID:            id + "-scale-" + suffix,
			Geometry:      boxHelperGeometry(handle, handle, handle, width),
			Material:      LineBasicMaterial{MaterialStyle: MaterialStyle{Color: color}, Width: width},
			Position:      Vector3{X: position.X + offset.X, Y: position.Y + offset.Y, Z: position.Z + offset.Z},
			Rotation:      rotation,
			Visible:       v,
			GizmoHelper:   true,
			GizmoFormMode: "scale",
		}, parent)
	}
	lowerHandle("x", "#ef4444", Vector3{X: size})
	lowerHandle("y", "#22c55e", Vector3{Y: size})
	lowerHandle("z", "#3b82f6", Vector3{Z: size})
}

func applyLoweredObjectTransform(record *ObjectIR, parent, world worldTransform, localPosition Vector3, localRotation Euler, moves bool) {
	if parent.ParentNode != "" {
		record.ParentNode = parent.ParentNode
		record.X, record.Y, record.Z = localPosition.X, localPosition.Y, localPosition.Z
		record.RotationX, record.RotationY, record.RotationZ = localRotation.X, localRotation.Y, localRotation.Z
		if parent.HasMatrix || parent.Position != (Vector3{}) || parent.Rotation != (quaternion{W: 1}) {
			record.ParentMatrix = affineSlice(worldAffine(parent))
		}
		return
	}
	// A spin adds to the angles and a drift to the position, so an object that
	// moves by itself has both of them in the frame of a parent that turns it.
	if parent.HasMatrix || moves && parent.Rotation != (quaternion{W: 1}) {
		record.X, record.Y, record.Z = localPosition.X, localPosition.Y, localPosition.Z
		record.RotationX, record.RotationY, record.RotationZ = localRotation.X, localRotation.Y, localRotation.Z
		record.ParentMatrix = affineSlice(worldAffine(parent))
		return
	}
	record.X, record.Y, record.Z = world.Position.X, world.Position.Y, world.Position.Z
	rotation := flattenedAngles(parent, world, localRotation)
	record.RotationX, record.RotationY, record.RotationZ = rotation.X, rotation.Y, rotation.Z
}

// flattenedAngles returns the angles of a node in the world. Spins, clips and
// commands work on them, and other angles for the same rotation can turn another
// way, so the authored ones stay when no parent turns the node.
func flattenedAngles(parent, world worldTransform, authored Euler) Euler {
	if parent.Rotation == (quaternion{W: 1}) {
		return authored
	}
	return eulerFromQuaternion(world.Rotation)
}

func applyLoweredPointsTransform(record *PointsIR, parent, world worldTransform, localPosition Vector3, localRotation Euler) {
	if parent.ParentNode != "" {
		record.ParentNode = parent.ParentNode
		record.X, record.Y, record.Z = localPosition.X, localPosition.Y, localPosition.Z
		record.RotationX, record.RotationY, record.RotationZ = localRotation.X, localRotation.Y, localRotation.Z
		if parent.HasMatrix || parent.Position != (Vector3{}) || parent.Rotation != (quaternion{W: 1}) {
			record.ParentMatrix = affineSlice(worldAffine(parent))
		}
		return
	}
	if parent.HasMatrix {
		record.X, record.Y, record.Z = localPosition.X, localPosition.Y, localPosition.Z
		record.RotationX, record.RotationY, record.RotationZ = localRotation.X, localRotation.Y, localRotation.Z
		record.ParentMatrix = affineSlice(parent.Matrix)
		return
	}
	record.X, record.Y, record.Z = world.Position.X, world.Position.Y, world.Position.Z
	rotation := flattenedAngles(parent, world, localRotation)
	record.RotationX, record.RotationY, record.RotationZ = rotation.X, rotation.Y, rotation.Z
}

func (l *graphLowerer) lowerMesh(mesh Mesh, parent worldTransform) {
	world := combineTransforms(parent, localTransform(mesh.Position, mesh.Rotation))
	id := strings.TrimSpace(mesh.ID)
	if id == "" {
		l.nextObjectID += 1
		id = "scene-object-" + intString(l.nextObjectID)
	}
	record := ObjectIR{
		ID: id,
	}
	record.Kind = applyGeometryToObjectIR(&record, mesh.Geometry)
	applyMaterialToObjectIR(&record, mesh.Material)
	applyLoweredObjectTransform(&record, parent, world, mesh.Position, mesh.Rotation, mesh.Spin != (Euler{}) || mesh.Drift != (Vector3{}))
	if mesh.Scale != (Vector3{}) && mesh.Scale != (Vector3{X: 1, Y: 1, Z: 1}) {
		record.ScaleX = mesh.Scale.X
		record.ScaleY = mesh.Scale.Y
		record.ScaleZ = mesh.Scale.Z
	}
	record.SpinX = mesh.Spin.X
	record.SpinY = mesh.Spin.Y
	record.SpinZ = mesh.Spin.Z
	// Facade: also accumulate a GenSpin MotionIR Track for non-zero spins.
	if mesh.Spin.X != 0 || mesh.Spin.Y != 0 || mesh.Spin.Z != 0 {
		l.spinTracks = append(l.spinTracks, spinMotionTrack(mesh.Spin, id))
	}
	// Material-uniform animations lower to TargetMaterial keyframe tracks keyed
	// by this mesh's id (per-mesh material). Malformed specs are skipped.
	l.materialTracks = append(l.materialTracks, materialMotionTracks(mesh.MaterialAnims, id)...)
	record.Pickable = mesh.Pickable
	if mesh.Interactive {
		record.Pickable = Bool(true)
	}
	record.Interactive = mesh.Interactive
	if mesh.Interactive {
		l.nextInteractiveOrder++
		record.InteractiveOrder = l.nextInteractiveOrder
	}
	record.Label = strings.TrimSpace(mesh.Label)
	record.Visible = mesh.Visible
	record.Selected = mesh.Selected
	record.GizmoRing = mesh.GizmoRing
	record.GizmoHelper = mesh.GizmoHelper
	record.GizmoFormMode = strings.TrimSpace(mesh.GizmoFormMode)
	record.OutlineColor = strings.TrimSpace(mesh.OutlineColor)
	record.OutlineWidth = mesh.OutlineWidth
	record.CastShadow = mesh.CastShadow
	record.ReceiveShadow = mesh.ReceiveShadow
	record.PlanarReflection = mesh.PlanarReflection
	record.StaticShadow = mesh.StaticShadow
	record.DepthWrite = mesh.DepthWrite
	record.Overlay = normalizeOverlay(mesh.Overlay)
	record.OverlayOrder = overlayOrderFor(record.Overlay, mesh.OverlayOrder)
	record.OverlayBias = normalizeOverlayBias(record.Overlay, mesh.OverlayBias)
	record.ShiftX = mesh.Drift.X
	record.ShiftY = mesh.Drift.Y
	record.ShiftZ = mesh.Drift.Z
	record.DriftSpeed = mesh.DriftSpeed
	record.DriftPhase = mesh.DriftPhase
	record.Transition = lowerTransition(mesh.Transition)
	record.InState = mesh.InState.legacyProps()
	record.OutState = mesh.OutState.legacyProps()
	record.Live = normalizeLive(mesh.Live)
	record.QualityGroup = strings.TrimSpace(mesh.QualityGroup)
	l.validation.record(l.path, id, true)
	l.objects = append(l.objects, record)
	l.anchors[id] = world
	// A command or a tween can move any mesh that has an ID, at any time.
	moves := strings.TrimSpace(mesh.ID) != "" || mesh.Spin != (Euler{}) || mesh.Drift != (Vector3{}) || mesh.RigidBody != nil ||
		len(record.Live) > 0 || record.InState != nil || mesh.Transition != (Transition{}) || l.targeted[id]
	if moves && len(mesh.Children) > 0 {
		l.followChildren(mesh, id, parent, world)
		return
	}
	for _, child := range mesh.Children {
		l.lowerNode(child, world)
	}
}

func (l *graphLowerer) lowerPoints(pts Points, parent worldTransform) {
	world := combineTransforms(parent, localTransform(pts.Position, pts.Rotation))
	id := strings.TrimSpace(pts.ID)
	if id == "" {
		l.nextPointsID += 1
		id = "scene-points-" + intString(l.nextPointsID)
	}
	if pts.Count == 0 {
		pts.Count = len(pts.Positions)
	}
	record := PointsIR{
		ID:           id,
		Count:        pts.Count,
		Color:        strings.TrimSpace(pts.Color),
		Style:        strings.TrimSpace(string(pts.Style)),
		Size:         pts.Size,
		MinPixelSize: pts.MinPixelSize,
		MaxPixelSize: pts.MaxPixelSize,
		Opacity:      pts.Opacity,
		BlendMode:    strings.TrimSpace(string(pts.BlendMode)),
		DepthWrite:   Bool(pts.DepthWrite),
		Attenuation:  pts.Attenuation,
		Transition:   lowerTransition(pts.Transition),
		InState:      pts.InState.legacyProps(),
		OutState:     pts.OutState.legacyProps(),
		Live:         normalizeLive(pts.Live),
		QualityGroup: strings.TrimSpace(pts.QualityGroup),
	}
	applyLoweredPointsTransform(&record, parent, world, pts.Position, pts.Rotation)
	record.SpinX = pts.Spin.X
	record.SpinY = pts.Spin.Y
	record.SpinZ = pts.Spin.Z
	// Facade: also accumulate a GenSpin MotionIR Track for non-zero spins.
	if pts.Spin.X != 0 || pts.Spin.Y != 0 || pts.Spin.Z != 0 {
		l.spinTracks = append(l.spinTracks, spinMotionTrack(pts.Spin, id))
	}
	// A procedural layer ships its recipe and nothing else. Explicit arrays
	// take precedence: an author who supplies Positions gets exactly the
	// bytes they always got, and the descriptor is dropped so the payload
	// never carries both.
	useGenerator := pts.Generator != nil && len(pts.Positions) == 0
	if useGenerator {
		record.Generator = pts.Generator.lowerIR()
	}
	// Flatten positions to [x,y,z, x,y,z, ...].
	if len(pts.Positions) > 0 {
		flat := make([]float64, 0, len(pts.Positions)*3)
		for _, p := range pts.Positions {
			flat = append(flat, p.X, p.Y, p.Z)
		}
		record.Positions = flat
	}
	if len(pts.Sizes) > 0 && !useGenerator {
		record.Sizes = append([]float64(nil), pts.Sizes...)
	}
	if len(pts.Colors) > 0 {
		record.Colors = append([]string(nil), pts.Colors...)
	}
	if pts.Material != nil {
		applyMaterialToPointsIR(&record, *pts.Material)
	}
	l.materialTracks = append(l.materialTracks, materialMotionTracks(pts.MaterialAnims, "points:"+id)...)
	l.validation.record(l.path, id, true)
	l.points = append(l.points, record)
}

func (l *graphLowerer) lowerInstancedMesh(im InstancedMesh, parent worldTransform) {
	if im.Count == 0 {
		im.Count = len(im.Positions)
	}
	if im.Count < 0 || im.Count > (int(^uint(0)>>1))/16 {
		return // Rejected geometry fails closed; SpreadProps returns nil.
	}
	// An explicit parent owns the batch coordinate space. Structural groups
	// are already part of that node's world pose and must not be baked twice.
	if strings.TrimSpace(im.ParentNode) != "" {
		parent = identityTransform()
	}
	world := combineTransforms(parent, localTransform(Vector3{}, Euler{}))
	id := strings.TrimSpace(im.ID)
	if id == "" {
		l.nextInstancedID += 1
		id = "scene-instanced-" + intString(l.nextInstancedID)
	}
	kind, geometryProps := legacyGeometry(im.Geometry)
	materialProps := legacyMaterial(im.Material)

	record := InstancedMeshIR{
		ID:              id,
		Count:           im.Count,
		Kind:            kind,
		Pickable:        im.Pickable,
		CastShadow:      im.CastShadow,
		ReceiveShadow:   im.ReceiveShadow,
		Overlay:         normalizeOverlay(im.Overlay),
		OverlayOrder:    overlayOrderFor(normalizeOverlay(im.Overlay), im.OverlayOrder),
		OverlayBias:     normalizeOverlayBias(normalizeOverlay(im.Overlay), im.OverlayBias),
		Transition:      lowerTransition(im.Transition),
		InState:         im.InState.legacyProps(),
		OutState:        im.OutState.legacyProps(),
		Live:            normalizeLive(im.Live),
		Colors:          append([]string(nil), im.Colors...),
		Attributes:      cloneFloat64Slices(im.Attributes),
		CullKernelWGSL:  im.CullKernelWGSL,
		CullKernelEntry: im.CullKernelEntry,
		CullRadius:      im.CullRadius,
		CullBackend:     im.CullBackend,
		ParentNode:      strings.TrimSpace(im.ParentNode),
	}
	switch g := im.Geometry.(type) {
	case BufferGeometry:
		record.Vertices = bufferGeometryVertices(g)
		if record.Vertices == nil {
			// Rejected geometry fails closed: the renderer would otherwise draw
			// its default box for a "gltf-mesh" batch that has no vertices.
			return
		}
	case *BufferGeometry:
		if g != nil {
			record.Vertices = bufferGeometryVertices(*g)
		}
		if record.Vertices == nil {
			return
		}
	}
	// Apply geometry dimensions.
	if geometryProps != nil {
		record.Size = mapFloat64(geometryProps["size"])
		record.Width = mapFloat64(geometryProps["width"])
		record.Height = mapFloat64(geometryProps["height"])
		record.Depth = mapFloat64(geometryProps["depth"])
		record.Radius = mapFloat64(geometryProps["radius"])
		record.RadiusTop = mapFloat64(geometryProps["radiusTop"])
		record.RadiusBottom = mapFloat64(geometryProps["radiusBottom"])
		record.Tube = mapFloat64(geometryProps["tube"])
		record.Segments = mapInt(geometryProps["segments"])
		record.RadialSegments = mapInt(geometryProps["radialSegments"])
		record.TubularSegments = mapInt(geometryProps["tubularSegments"])
	}
	if g, ok := im.Geometry.(LinesGeometry); ok {
		record.Points = slices.Clone(g.Points)
		record.LineSegments = slices.Clone(g.Segments)
		record.LineWidth = max(g.Width, 0)
	}
	// Apply material kind.
	if materialProps != nil {
		if width := mapFloat64(materialProps["lineWidth"]); width > 0 {
			record.LineWidth = width
		}
		if dashed, ok := mapBool(materialProps["lineDash"]); ok {
			record.LineDash = Bool(dashed)
		}
		record.DashSize = mapFloat64(materialProps["dashSize"])
		record.GapSize = mapFloat64(materialProps["gapSize"])
		if mk, ok := mapStringValue(materialProps["materialKind"]); ok {
			record.MaterialKind = mk
		}
		if detail, ok := materialProps["detail"].(*Detail); ok {
			record.Detail = cloneDetail(detail)
		}
		if c, ok := materialProps["color"].(string); ok {
			record.Color = strings.TrimSpace(c)
		}
		if texture, ok := mapStringValue(materialProps["texture"]); ok {
			record.Texture = texture
		}
		if opacity, ok := mapFloat64OK(materialProps["opacity"]); ok {
			record.Opacity = Float(opacity)
		}
		if emissive, ok := mapFloat64OK(materialProps["emissive"]); ok {
			record.Emissive = Float(emissive)
		}
		if blendMode, ok := mapStringValue(materialProps["blendMode"]); ok {
			record.BlendMode = blendMode
		}
		if renderPass, ok := mapStringValue(materialProps["renderPass"]); ok {
			record.RenderPass = renderPass
		}
		if wireframe, ok := mapBool(materialProps["wireframe"]); ok {
			record.Wireframe = Bool(wireframe)
		}
		if doubleSided, ok := mapBool(materialProps["doubleSided"]); ok {
			record.DoubleSided = Bool(doubleSided)
		}
		if v, ok := materialProps["alphaCutoff"]; ok {
			record.AlphaCutoff = alphaCutoffFromAny(v, true)
		}
		record.Roughness = mapFloat64(materialProps["roughness"])
		record.Metalness = mapFloat64(materialProps["metalness"])
		record.Clearcoat = mapFloat64(materialProps["clearcoat"])
		record.ClearcoatRoughness = mapFloat64(materialProps["clearcoatRoughness"])
		record.ClearcoatRoughnessMap, _ = mapStringValue(materialProps["clearcoatRoughnessMap"])
		record.ClearcoatNormalMap, _ = mapStringValue(materialProps["clearcoatNormalMap"])
		if v, ok := mapFloat64OK(materialProps["clearcoatNormalScale"]); ok {
			record.ClearcoatNormalScale = Float(v)
		}
		record.Sheen = mapFloat64(materialProps["sheen"])
		if sc, ok := specularColorFromAny(materialProps["sheenColor"]); ok {
			record.SheenColor = &sc
		}
		if sr, ok := mapFloat64OK(materialProps["sheenRoughness"]); ok {
			record.SheenRoughness = Float(sr)
		}
		record.SheenColorMap, _ = mapStringValue(materialProps["sheenColorMap"])
		record.SheenRoughnessMap, _ = mapStringValue(materialProps["sheenRoughnessMap"])
		record.Transmission = mapFloat64(materialProps["transmission"])
		record.TransmissionMap, _ = mapStringValue(materialProps["transmissionMap"])
		record.Dispersion = mapFloat64(materialProps["dispersion"])
		record.Subsurface = mapFloat64(materialProps["subsurface"])
		record.Thickness = mapFloat64(materialProps["thickness"])
		record.ThicknessMap, _ = mapStringValue(materialProps["thicknessMap"])
		record.SpecularAA = specularAAFromValue(materialProps["specularAA"])
		record.AttenuationDistance = mapFloat64(materialProps["attenuationDistance"])
		if color, ok := specularColorFromAny(materialProps["attenuationColor"]); ok {
			record.AttenuationColor = &color
		}
		record.Iridescence = mapFloat64(materialProps["iridescence"])
		if v, ok := mapFloat64OK(materialProps["iridescenceIOR"]); ok {
			record.IridescenceIOR = Float(v)
		}
		if v, ok := mapFloat64OK(materialProps["iridescenceThicknessMin"]); ok {
			record.IridescenceThicknessMin = Float(v)
		}
		if v, ok := mapFloat64OK(materialProps["iridescenceThicknessMax"]); ok {
			record.IridescenceThicknessMax = Float(v)
		}
		record.IridescenceThicknessMap, _ = mapStringValue(materialProps["iridescenceThicknessMap"])
		record.Anisotropy = mapFloat64(materialProps["anisotropy"])
		record.AnisotropyRotation = mapFloat64(materialProps["anisotropyRotation"])
		record.AnisotropyMap, _ = mapStringValue(materialProps["anisotropyMap"])
		if ior, ok := mapFloat64OK(materialProps["ior"]); ok {
			record.IOR = Float(ior)
		}
		if si, ok := mapFloat64OK(materialProps["specularIntensity"]); ok {
			record.SpecularIntensity = Float(si)
		}
		if sc, ok := specularColorFromAny(materialProps["specularColor"]); ok {
			record.SpecularColor = &sc
		}
		if ec, ok := specularColorFromAny(materialProps["emissiveColor"]); ok {
			record.EmissiveColor = &ec
		}
		if normalScale, ok := mapFloat64OK(materialProps["normalScale"]); ok {
			record.NormalScale = Float(normalScale)
		}
		if occlusionStrength, ok := mapFloat64OK(materialProps["occlusionStrength"]); ok {
			record.OcclusionStrength = Float(occlusionStrength)
		}
		if normalMap, ok := mapStringValue(materialProps["normalMap"]); ok {
			record.NormalMap = normalMap
		}
		if roughnessMap, ok := mapStringValue(materialProps["roughnessMap"]); ok {
			record.RoughnessMap = roughnessMap
		}
		if metalnessMap, ok := mapStringValue(materialProps["metalnessMap"]); ok {
			record.MetalnessMap = metalnessMap
		}
		if occlusionMap, ok := mapStringValue(materialProps["occlusionMap"]); ok {
			record.OcclusionMap = occlusionMap
		}
		record.ORMMap, _ = mapStringValue(materialProps["ormMap"])
		record.HeightMap, _ = mapStringValue(materialProps["heightMap"])
		record.SpecularIntensityMap, _ = mapStringValue(materialProps["specularIntensityMap"])
		record.SpecularColorMap, _ = mapStringValue(materialProps["specularColorMap"])
		if dt, ok := mapFloat64OK(materialProps["diffuseTransmission"]); ok {
			record.DiffuseTransmission = clamp01(dt)
		}
		if dc, ok := specularColorFromAny(materialProps["diffuseTransmissionColor"]); ok {
			record.DiffuseTransmissionColor = &dc
		}
		record.DiffuseTransmissionMap, _ = mapStringValue(materialProps["diffuseTransmissionMap"])
		record.DiffuseTransmissionColorMap, _ = mapStringValue(materialProps["diffuseTransmissionColorMap"])
		record.NeuralBRDF, _ = mapStringValue(materialProps["neuralBRDF"])
		if scale, ok := mapFloat64OK(materialProps["parallaxScale"]); ok {
			record.ParallaxScale = materialParallaxScale(scale)
		}
		if emissiveMap, ok := mapStringValue(materialProps["emissiveMap"]); ok {
			record.EmissiveMap = emissiveMap
		}
		if customVertex, ok := mapStringValue(materialProps["customVertex"]); ok {
			record.CustomVertex = customVertex
		}
		if customFragment, ok := mapStringValue(materialProps["customFragment"]); ok {
			record.CustomFragment = customFragment
		}
		if customVertexWGSL, ok := mapStringValue(materialProps["customVertexWGSL"]); ok {
			record.CustomVertexWGSL = customVertexWGSL
		}
		if customFragmentWGSL, ok := mapStringValue(materialProps["customFragmentWGSL"]); ok {
			record.CustomFragmentWGSL = customFragmentWGSL
		}
		if specularFragmentGLSL, ok := mapStringValue(materialProps["specularFragmentGLSL"]); ok {
			record.SpecularFragmentGLSL = specularFragmentGLSL
		}
		if specularFragmentWGSL, ok := mapStringValue(materialProps["specularFragmentWGSL"]); ok {
			record.SpecularFragmentWGSL = specularFragmentWGSL
		}
		if uniforms, ok := materialProps["customUniforms"].(map[string]any); ok {
			record.CustomUniforms = cloneSceneAnyMap(uniforms)
		}
		if backend, ok := mapStringValue(materialProps["shaderBackend"]); ok {
			record.ShaderBackend = backend
		}
		if layout, ok := materialProps["shaderLayout"].(map[string]any); ok {
			record.ShaderLayout = cloneSceneAnyMap(layout)
		}
		if source, ok := mapStringValue(materialProps["shaderSource"]); ok {
			record.ShaderSource = source
		}
		if files, ok := materialProps["shaderSourceFiles"].(map[string]string); ok {
			record.ShaderSourceFiles = cloneSceneStringMap(files)
		}
	}

	// Pre-compute per-instance column-major 4x4 transforms.
	count := im.Count
	transforms := make([]float64, 0, count*16)
	for i := 0; i < count; i++ {
		var pos Vector3
		if i < len(im.Positions) {
			pos = im.Positions[i]
		}
		var rot Euler
		if i < len(im.Rotations) {
			rot = im.Rotations[i]
		}
		var scl Vector3
		if i < len(im.Scales) {
			scl = resolvedSceneScale(im.Scales[i])
		} else {
			scl = Vector3{X: 1, Y: 1, Z: 1}
		}
		if parent.HasMatrix {
			matrix := multiplyAffine(parent.Matrix, affineFromTRS(pos, quaternionFromEuler(rot), scl))
			transforms = append(transforms, matrix[:]...)
			continue
		}
		// Preserve the legacy flattened matrix when no scaled group is present.
		worldPos := addVectors(world.Position, world.Rotation.rotate(pos))
		instanceRot := world.Rotation.mul(quaternionFromEuler(rot)).normalized()
		transforms = append(transforms, mat4FromTRS(worldPos, instanceRot, scl)...)
	}
	record.Transforms = transforms
	l.materialTracks = append(l.materialTracks, materialMotionTracks(im.MaterialAnims, "instanced:"+id)...)
	l.validation.record(l.path, id, true)
	l.instancedMeshes = append(l.instancedMeshes, record)
}

func (l *graphLowerer) lowerComputeParticles(cp ComputeParticles, parent worldTransform) {
	world := combineTransforms(parent, localTransform(cp.Emitter.Position, cp.Emitter.Rotation))
	id := strings.TrimSpace(cp.ID)
	if id == "" {
		l.nextParticlesID += 1
		id = "scene-particles-" + intString(l.nextParticlesID)
	}

	forces := make([]ParticleForceIR, 0, len(cp.Forces))
	for _, f := range cp.Forces {
		forces = append(forces, ParticleForceIR{
			Kind:      strings.TrimSpace(f.Kind),
			Strength:  f.Strength,
			X:         f.Direction.X,
			Y:         f.Direction.Y,
			Z:         f.Direction.Z,
			Frequency: f.Frequency,
		})
	}

	record := ComputeParticlesIR{
		ID:    id,
		Count: cp.Count,
		Emitter: ParticleEmitterIR{
			Kind:      strings.TrimSpace(cp.Emitter.Kind),
			X:         world.Position.X,
			Y:         world.Position.Y,
			Z:         world.Position.Z,
			RotationX: eulerFromQuaternion(world.Rotation).X,
			RotationY: eulerFromQuaternion(world.Rotation).Y,
			RotationZ: eulerFromQuaternion(world.Rotation).Z,
			SpinX:     cp.Emitter.Spin.X,
			SpinY:     cp.Emitter.Spin.Y,
			SpinZ:     cp.Emitter.Spin.Z,
			Radius:    cp.Emitter.Radius,
			Rate:      cp.Emitter.Rate,
			Lifetime:  cp.Emitter.Lifetime,
			Arms:      cp.Emitter.Arms,
			Wind:      cp.Emitter.Wind,
			Scatter:   cp.Emitter.Scatter,
			Once:      cp.Emitter.Once,
		},
		Forces: forces,
		Material: ParticleMaterialIR{
			Color:        strings.TrimSpace(cp.Material.Color),
			ColorEnd:     strings.TrimSpace(cp.Material.ColorEnd),
			Style:        strings.TrimSpace(string(cp.Material.Style)),
			Size:         cp.Material.Size,
			SizeEnd:      cp.Material.SizeEnd,
			Opacity:      cp.Material.Opacity,
			OpacityEnd:   cp.Material.OpacityEnd,
			BlendMode:    strings.TrimSpace(string(cp.Material.BlendMode)),
			Attenuation:  cp.Material.Attenuation,
			MinPixelSize: cp.Material.MinPixelSize,
			MaxPixelSize: cp.Material.MaxPixelSize,
			SoftDistance: cp.Material.SoftDistance,
		},
		Bounds:         cp.Bounds,
		Transition:     lowerTransition(cp.Transition),
		InState:        cp.InState.legacyProps(),
		OutState:       cp.OutState.legacyProps(),
		Live:           normalizeLive(cp.Live),
		ComputeWGSL:    cp.ComputeWGSL,
		ComputeEntry:   strings.TrimSpace(cp.ComputeEntry),
		ComputeBackend: strings.TrimSpace(cp.ComputeBackend),
	}
	if cp.RenderMaterial != nil {
		applyMaterialToComputeParticlesIR(&record, *cp.RenderMaterial)
	}
	l.materialTracks = append(l.materialTracks, materialMotionTracks(cp.MaterialAnims, "particles:"+id)...)
	l.validation.record(l.path, id, false)
	l.computeParticles = append(l.computeParticles, record)
}

func waterDisplacementSphereIRs(spheres []WaterDisplacementSphere) []WaterDisplacementSphereIR {
	items := make([]WaterDisplacementSphereIR, 0, len(spheres))
	for _, sphere := range spheres {
		items = append(items, WaterDisplacementSphereIR{
			OffsetX: sphere.Offset.X,
			OffsetY: sphere.Offset.Y,
			OffsetZ: sphere.Offset.Z,
			Radius:  sphere.Radius,
		})
	}
	return items
}

func (l *graphLowerer) lowerWaterSystem(w WaterSystem) {
	id := strings.TrimSpace(w.ID)
	if id == "" {
		id = "scene-water-" + intString(len(l.waterSystems)+1)
	}
	resolution := w.Resolution
	if resolution <= 0 {
		resolution = 256
	}
	surfaceResolution := w.SurfaceResolution
	if surfaceResolution <= 0 {
		surfaceResolution = w.SurfaceMeshResolution
	}
	if surfaceResolution <= 0 {
		surfaceResolution = resolution
	}
	poolShape := strings.TrimSpace(w.PoolShape)
	if poolShape == "" {
		poolShape = "Box"
	}
	poolWidth := w.PoolWidth
	if poolWidth == 0 {
		poolWidth = 1
	}
	poolHeight := w.PoolHeight
	if poolHeight == 0 {
		poolHeight = 1
	}
	poolLength := w.PoolLength
	if poolLength == 0 {
		poolLength = 1
	}
	waveSpeed := w.WaveSpeed
	if waveSpeed == 0 {
		waveSpeed = 1
	}
	damping := w.Damping
	if damping == 0 {
		damping = 0.995
	}
	normalScale := w.NormalScale
	if normalScale == 0 {
		normalScale = 1
	}
	dropRadius := w.DropRadius
	if dropRadius == 0 {
		dropRadius = 0.03
	}
	dropStrength := w.DropStrength
	if dropStrength == 0 {
		dropStrength = 0.01
	}
	computeBackend := strings.TrimSpace(w.ComputeBackend)
	if computeBackend == "" {
		computeBackend = "elio"
	}
	materialBackend := strings.TrimSpace(w.MaterialBackend)
	if materialBackend == "" {
		materialBackend = "selena"
	}
	computeSource := strings.TrimSpace(w.ComputeSource)
	materialSource := strings.TrimSpace(w.MaterialSource)
	displacementSpheres := waterDisplacementSphereIRs(w.ObjectDisplacementSpheres)
	displacementEvents := make([]WaterObjectDisplacementEventIR, 0, len(w.ObjectDisplacementEvents))
	for _, event := range w.ObjectDisplacementEvents {
		displacementEvents = append(displacementEvents, WaterObjectDisplacementEventIR{
			ID:                        event.ID,
			ActiveObject:              strings.TrimSpace(event.ActiveObject),
			ObjectKind:                strings.TrimSpace(event.ObjectKind),
			ObjectSubtype:             strings.TrimSpace(event.ObjectSubtype),
			ObjectX:                   event.ObjectX,
			ObjectY:                   event.ObjectY,
			ObjectZ:                   event.ObjectZ,
			ObjectPreviousSet:         event.ObjectPreviousSet,
			ObjectPreviousX:           event.ObjectPreviousX,
			ObjectPreviousY:           event.ObjectPreviousY,
			ObjectPreviousZ:           event.ObjectPreviousZ,
			ObjectRadius:              event.ObjectRadius,
			ObjectHalfSizeX:           event.ObjectHalfSizeX,
			ObjectHalfSizeY:           event.ObjectHalfSizeY,
			ObjectHalfSizeZ:           event.ObjectHalfSizeZ,
			ObjectDisplacementScale:   event.ObjectDisplacementScale,
			ObjectDisplacementSpheres: waterDisplacementSphereIRs(event.ObjectDisplacementSpheres),
		})
	}
	l.validation.record(l.path, id, false)
	l.waterSystems = append(l.waterSystems, WaterSystemIR{
		ID:                           id,
		InteractionProfile:           strings.TrimSpace(w.InteractionProfile),
		InteractionTarget:            strings.TrimSpace(w.InteractionTarget),
		InteractionObject:            strings.TrimSpace(w.InteractionObject),
		Resolution:                   resolution,
		SurfaceResolution:            surfaceResolution,
		SurfaceMeshResolution:        surfaceResolution,
		PoolShape:                    poolShape,
		PoolWidth:                    poolWidth,
		PoolHeight:                   poolHeight,
		PoolLength:                   poolLength,
		RenderPool:                   w.RenderPool,
		CornerRadius:                 w.CornerRadius,
		WaveSpeed:                    waveSpeed,
		Damping:                      damping,
		NormalScale:                  normalScale,
		SeedDrops:                    w.SeedDrops,
		DropRadius:                   dropRadius,
		DropStrength:                 dropStrength,
		DropEventID:                  w.DropEventID,
		DropX:                        w.DropX,
		DropZ:                        w.DropZ,
		DropEventRadius:              w.DropEventRadius,
		DropEventStrength:            w.DropEventStrength,
		TileTexture:                  strings.TrimSpace(w.TileTexture),
		CubeMap:                      strings.TrimSpace(w.CubeMap),
		ShallowColor:                 strings.TrimSpace(w.ShallowColor),
		DeepColor:                    strings.TrimSpace(w.DeepColor),
		AboveWaterColorR:             w.AboveWaterColor.X,
		AboveWaterColorG:             w.AboveWaterColor.Y,
		AboveWaterColorB:             w.AboveWaterColor.Z,
		CausticsResolution:           w.CausticsResolution,
		ObjectTextureResolution:      w.ObjectTextureResolution,
		ObjectTextureResolutionMode:  strings.TrimSpace(w.ObjectTextureResolutionMode),
		ObjectTexturePixelBudget:     w.ObjectTexturePixelBudget,
		ObjectShadowResolution:       w.ObjectShadowResolution,
		Caustics:                     w.Caustics,
		Reflection:                   w.Reflection,
		Refraction:                   w.Refraction,
		Paused:                       w.Paused,
		FollowCamera:                 w.FollowCamera,
		LightDirectionX:              w.LightDirection.X,
		LightDirectionY:              w.LightDirection.Y,
		LightDirectionZ:              w.LightDirection.Z,
		ActiveObject:                 strings.TrimSpace(w.ActiveObject),
		ObjectKind:                   strings.TrimSpace(w.ObjectKind),
		ObjectX:                      w.ObjectX,
		ObjectY:                      w.ObjectY,
		ObjectZ:                      w.ObjectZ,
		ObjectPreviousSet:            w.ObjectPreviousSet,
		ObjectPreviousX:              w.ObjectPreviousX,
		ObjectPreviousY:              w.ObjectPreviousY,
		ObjectPreviousZ:              w.ObjectPreviousZ,
		ObjectRadius:                 w.ObjectRadius,
		ObjectHalfSizeX:              w.ObjectHalfSizeX,
		ObjectHalfSizeY:              w.ObjectHalfSizeY,
		ObjectHalfSizeZ:              w.ObjectHalfSizeZ,
		ObjectDriftX:                 w.ObjectDriftX,
		ObjectDriftY:                 w.ObjectDriftY,
		ObjectDriftZ:                 w.ObjectDriftZ,
		ObjectBobAmplitude:           w.ObjectBobAmplitude,
		ObjectBobSpeed:               w.ObjectBobSpeed,
		ObjectDisplacementScale:      w.ObjectDisplacementScale,
		ObjectDisplacementSpheres:    displacementSpheres,
		ObjectDisplacementEvents:     displacementEvents,
		ComputeBackend:               computeBackend,
		MaterialBackend:              materialBackend,
		ComputeSource:                computeSource,
		MaterialSource:               materialSource,
		ComputeSourceFiles:           cloneSceneStringMap(w.ComputeSourceFiles),
		MaterialSourceFiles:          cloneSceneStringMap(w.MaterialSourceFiles),
		SeedWGSL:                     w.SeedWGSL,
		DropWGSL:                     w.DropWGSL,
		DisplacementWGSL:             w.DisplacementWGSL,
		SimulationWGSL:               w.SimulationWGSL,
		NormalWGSL:                   w.NormalWGSL,
		CausticsWGSL:                 w.CausticsWGSL,
		PoolVertexWGSL:               w.PoolVertexWGSL,
		PoolFragmentWGSL:             w.PoolFragmentWGSL,
		PoolSelenaWGSL:               w.PoolSelenaWGSL,
		SurfaceVertexWGSL:            w.SurfaceVertexWGSL,
		SurfaceFragmentWGSL:          w.SurfaceFragmentWGSL,
		SurfaceBelowFragmentWGSL:     w.SurfaceBelowFragmentWGSL,
		ObjectShadowWGSL:             w.ObjectShadowWGSL,
		ObjectMeshShadowVertexWGSL:   w.ObjectMeshShadowVertexWGSL,
		ObjectMeshShadowFragmentWGSL: w.ObjectMeshShadowFragmentWGSL,
		SurfaceSelenaWGSL:            w.SurfaceSelenaWGSL,
		SurfaceBelowSelenaWGSL:       w.SurfaceBelowSelenaWGSL,
		CausticsSelenaWGSL:           w.CausticsSelenaWGSL,
		ObjectShadowSelenaWGSL:       w.ObjectShadowSelenaWGSL,
		CompoundShadowSelenaWGSL:     w.CompoundShadowSelenaWGSL,
		ObjectMeshShadowSelenaWGSL:   w.ObjectMeshShadowSelenaWGSL,
		SeedSelenaWGSL:               w.SeedSelenaWGSL,
		DropSelenaWGSL:               w.DropSelenaWGSL,
		DisplacementSelenaWGSL:       w.DisplacementSelenaWGSL,
		SimulationSelenaWGSL:         w.SimulationSelenaWGSL,
		NormalSelenaWGSL:             w.NormalSelenaWGSL,

		SeedVertexGLSL:               w.SeedVertexGLSL,
		SeedFragmentGLSL:             w.SeedFragmentGLSL,
		SeedVertexGLES:               w.SeedVertexGLES,
		SeedFragmentGLES:             w.SeedFragmentGLES,
		DropVertexGLSL:               w.DropVertexGLSL,
		DropFragmentGLSL:             w.DropFragmentGLSL,
		DropVertexGLES:               w.DropVertexGLES,
		DropFragmentGLES:             w.DropFragmentGLES,
		DisplacementVertexGLSL:       w.DisplacementVertexGLSL,
		DisplacementFragmentGLSL:     w.DisplacementFragmentGLSL,
		DisplacementVertexGLES:       w.DisplacementVertexGLES,
		DisplacementFragmentGLES:     w.DisplacementFragmentGLES,
		SimulationVertexGLSL:         w.SimulationVertexGLSL,
		SimulationFragmentGLSL:       w.SimulationFragmentGLSL,
		SimulationVertexGLES:         w.SimulationVertexGLES,
		SimulationFragmentGLES:       w.SimulationFragmentGLES,
		NormalVertexGLSL:             w.NormalVertexGLSL,
		NormalFragmentGLSL:           w.NormalFragmentGLSL,
		NormalVertexGLES:             w.NormalVertexGLES,
		NormalFragmentGLES:           w.NormalFragmentGLES,
		CausticsVertexGLSL:           w.CausticsVertexGLSL,
		CausticsFragmentGLSL:         w.CausticsFragmentGLSL,
		CausticsVertexGLES:           w.CausticsVertexGLES,
		CausticsFragmentGLES:         w.CausticsFragmentGLES,
		PoolVertexGLSL:               w.PoolVertexGLSL,
		PoolFragmentGLSL:             w.PoolFragmentGLSL,
		PoolVertexGLES:               w.PoolVertexGLES,
		PoolFragmentGLES:             w.PoolFragmentGLES,
		SurfaceVertexGLSL:            w.SurfaceVertexGLSL,
		SurfaceFragmentGLSL:          w.SurfaceFragmentGLSL,
		SurfaceVertexGLES:            w.SurfaceVertexGLES,
		SurfaceFragmentGLES:          w.SurfaceFragmentGLES,
		SurfaceBelowVertexGLSL:       w.SurfaceBelowVertexGLSL,
		SurfaceBelowFragmentGLSL:     w.SurfaceBelowFragmentGLSL,
		SurfaceBelowVertexGLES:       w.SurfaceBelowVertexGLES,
		SurfaceBelowFragmentGLES:     w.SurfaceBelowFragmentGLES,
		ObjectShadowVertexGLSL:       w.ObjectShadowVertexGLSL,
		ObjectShadowFragmentGLSL:     w.ObjectShadowFragmentGLSL,
		ObjectShadowVertexGLES:       w.ObjectShadowVertexGLES,
		ObjectShadowFragmentGLES:     w.ObjectShadowFragmentGLES,
		CompoundShadowVertexGLSL:     w.CompoundShadowVertexGLSL,
		CompoundShadowFragmentGLSL:   w.CompoundShadowFragmentGLSL,
		CompoundShadowVertexGLES:     w.CompoundShadowVertexGLES,
		CompoundShadowFragmentGLES:   w.CompoundShadowFragmentGLES,
		ObjectMeshShadowVertexGLSL:   w.ObjectMeshShadowVertexGLSL,
		ObjectMeshShadowFragmentGLSL: w.ObjectMeshShadowFragmentGLSL,
		ObjectMeshShadowVertexGLES:   w.ObjectMeshShadowVertexGLES,
		ObjectMeshShadowFragmentGLES: w.ObjectMeshShadowFragmentGLES,
		ObjectMaterialVertexGLSL:     w.ObjectMaterialVertexGLSL,
		ObjectMaterialFragmentGLSL:   w.ObjectMaterialFragmentGLSL,
		ObjectMaterialVertexGLES:     w.ObjectMaterialVertexGLES,
		ObjectMaterialFragmentGLES:   w.ObjectMaterialFragmentGLES,
		DuckMaterialVertexGLSL:       w.DuckMaterialVertexGLSL,
		DuckMaterialFragmentGLSL:     w.DuckMaterialFragmentGLSL,
		DuckMaterialVertexGLES:       w.DuckMaterialVertexGLES,
		DuckMaterialFragmentGLES:     w.DuckMaterialFragmentGLES,

		ShaderDescriptors: cloneWaterShaderDescriptors(w.ShaderDescriptors),
	})
}

// cloneWaterShaderDescriptors deep-copies the per-shader Selena descriptor map
// so the lowered WaterSystemIR does not alias the caller's input.
func cloneWaterShaderDescriptors(in map[string]json.RawMessage) map[string]json.RawMessage {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]json.RawMessage, len(in))
	//gosx:allow map-range copies each entry independently; order does not matter
	for k, v := range in {
		clone := make(json.RawMessage, len(v))
		copy(clone, v)
		out[k] = clone
	}
	return out
}

// mat4FromTRS builds a column-major 4x4 matrix from translation, rotation (quaternion), and scale.
func mat4FromTRS(t Vector3, q quaternion, s Vector3) []float64 {
	return affineSlice(affineFromTRS(t, q, s))
}

func (l *graphLowerer) lowerModel(model Model, parent worldTransform) {
	previewSrc := strings.TrimSpace(model.PreviewSrc)
	fullSrc := strings.TrimSpace(model.FullSrc)
	src := strings.TrimSpace(model.Src)
	if src == "" {
		src = fullSrc
	}
	if src == "" {
		src = previewSrc
	}
	if src == "" {
		return
	}
	world := combineTransforms(parent, localTransform(model.Position, model.Rotation))
	id := l.nextSceneModelID(model.ID)
	record := ModelIR{
		ObjectIR: ObjectIR{
			ID:         id,
			Transition: lowerTransition(model.Transition),
			InState:    model.InState.legacyProps(),
			OutState:   model.OutState.legacyProps(),
			Live:       normalizeLive(model.Live),
		},
		Src:         src,
		PreviewSrc:  previewSrc,
		FullSrc:     fullSrc,
		Progressive: model.Progressive,
		ScaleX:      model.Scale.X,
		ScaleY:      model.Scale.Y,
		ScaleZ:      model.Scale.Z,
		Bounds:      model.Bounds,
		Fit:         strings.TrimSpace(model.Fit),
		FitAlign:    strings.TrimSpace(model.FitAlign),
	}
	applyLoweredObjectTransform(&record.ObjectIR, parent, world, model.Position, model.Rotation, false)
	applyMaterialProps(&record.ObjectIR, legacyMaterial(model.Material))
	if model.Detail != nil {
		record.Detail = cloneDetail(model.Detail)
	}
	record.CastShadow = model.CastShadow
	record.ReceiveShadow = model.ReceiveShadow
	record.PlanarReflection = model.PlanarReflection
	record.StaticShadow = model.StaticShadow
	record.Static = model.Static
	record.Pickable = model.Pickable
	if model.Interactive {
		record.Pickable = Bool(true)
	}
	record.Interactive = model.Interactive
	record.Label = strings.TrimSpace(model.Label)
	record.Visible = model.Visible
	record.Animation = strings.TrimSpace(model.Animation)
	if model.Interactive {
		l.nextInteractiveOrder++
		record.InteractiveOrder = l.nextInteractiveOrder
	}
	record.AnimationSeq = strings.TrimSpace(model.AnimationSeq)
	record.AnimationSpeed = nonNegativeFloatPtr(model.AnimationSpeed)
	record.AnimationWeight = nonNegativeFloatPtr(model.AnimationWeight)
	record.AnimationFadeInMS = nonNegativeIntPtr(model.AnimationFadeInMS)
	record.AnimationFadeOutMS = nonNegativeIntPtr(model.AnimationFadeOutMS)
	record.Loop = model.Loop
	record.ClipSampled = model.ClipSampled
	record.RootMotion = model.ClipSampled && model.RootMotion
	record.MorphWeights = finiteMorphWeights(model.MorphWeights)
	record.Attachments = lowerAttachments(model.Attachments)
	record.JointScales = positiveJointScales(model.JointScales)
	l.materialTracks = append(l.materialTracks, materialMotionTracks(model.MaterialAnims, "model:"+id)...)
	l.validation.record(l.path, id, true)
	l.models = append(l.models, record)
	l.anchors[id] = world
}

func (l *graphLowerer) lowerInstancedGLBMesh(igm InstancedGLBMesh, parent worldTransform) {
	src := strings.TrimSpace(igm.Src)
	if src == "" || len(igm.Instances) == 0 {
		return
	}
	id := strings.TrimSpace(igm.ID)
	if id == "" {
		l.nextInstancedGLBID += 1
		id = "scene-instanced-glb-" + intString(l.nextInstancedGLBID)
	}
	instances := make([]MeshInstanceIR, 0, len(igm.Instances))
	// Colours ship once per batch as a palette; each instance carries a
	// 1-based index (0, omitted on the wire, means untinted).
	var palette []string
	paletteIndex := map[string]int{}
	for _, inst := range igm.Instances {
		world := combineTransforms(parent, localTransform(inst.Position, inst.Rotation))
		tint := 0
		if color := strings.TrimSpace(inst.Color); color != "" {
			tint = paletteIndex[color]
			if tint == 0 {
				palette = append(palette, color)
				tint = len(palette)
				paletteIndex[color] = tint
			}
		}
		record := MeshInstanceIR{
			Animation: inst.Animation, AnimationTime: inst.AnimationTime, AnimationLoop: inst.AnimationLoop,
			Tint:   tint,
			ID:     strings.TrimSpace(inst.ID),
			ScaleX: inst.Scale.X,
			ScaleY: inst.Scale.Y,
			ScaleZ: inst.Scale.Z,
		}
		if parent.HasMatrix {
			record.X, record.Y, record.Z = inst.Position.X, inst.Position.Y, inst.Position.Z
			record.RotationX, record.RotationY, record.RotationZ = inst.Rotation.X, inst.Rotation.Y, inst.Rotation.Z
			record.ParentMatrix = affineSlice(parent.Matrix)
		} else {
			rotation := eulerFromQuaternion(world.Rotation)
			record.X, record.Y, record.Z = world.Position.X, world.Position.Y, world.Position.Z
			record.RotationX, record.RotationY, record.RotationZ = rotation.X, rotation.Y, rotation.Z
		}
		instances = append(instances, record)
	}
	record := InstancedGLBMeshIR{
		ID:               id,
		Src:              src,
		Pickable:         igm.Pickable,
		Visible:          igm.Visible,
		Static:           igm.Static,
		SharedAppearance: igm.SharedAppearance,
		ParentNode:       strings.TrimSpace(igm.ParentNode),
		CastShadow:       igm.CastShadow,
		Palette:          palette,
		Instances:        instances,
	}
	applyMaterialToInstancedGLBIR(&record, igm.Material)
	l.validation.record(l.path, id, true)
	l.instancedGLBMeshes = append(l.instancedGLBMeshes, record)
}

func applyMaterialToInstancedGLBIR(record *InstancedGLBMeshIR, material Material) {
	if record == nil || material == nil {
		return
	}
	var object ObjectIR
	applyMaterialToObjectIR(&object, material)
	record.Detail = cloneDetail(object.Detail)
	record.MaterialKind = object.MaterialKind
	record.Color = object.Color
	record.Texture = object.Texture
	record.NormalMap = object.NormalMap
	record.MetalnessMap = object.MetalnessMap
	record.RoughnessMap = object.RoughnessMap
	record.OcclusionMap = object.OcclusionMap
	record.EmissiveMap = object.EmissiveMap
	record.ORMMap = object.ORMMap
	record.HeightMap = object.HeightMap
	record.SpecularIntensityMap = object.SpecularIntensityMap
	record.SpecularColorMap = object.SpecularColorMap
	record.DiffuseTransmission = object.DiffuseTransmission
	record.DiffuseTransmissionColor = copySpecularColor(object.DiffuseTransmissionColor)
	record.DiffuseTransmissionMap = object.DiffuseTransmissionMap
	record.DiffuseTransmissionColorMap = object.DiffuseTransmissionColorMap
	record.NeuralBRDF = object.NeuralBRDF
	record.ParallaxScale = object.ParallaxScale
	record.Opacity = object.Opacity
	record.Emissive = object.Emissive
	record.EmissiveColor = object.EmissiveColor
	record.NormalScale = object.NormalScale
	record.OcclusionStrength = object.OcclusionStrength
	record.AlphaCutoff = object.AlphaCutoff
	record.BlendMode = object.BlendMode
	record.Roughness = object.Roughness
	record.Metalness = object.Metalness
	record.SpecularIntensity = object.SpecularIntensity
	record.SpecularColor = object.SpecularColor
	record.IOR = object.IOR
	record.CustomVertex = object.CustomVertex
	record.CustomFragment = object.CustomFragment
	record.CustomVertexWGSL = object.CustomVertexWGSL
	record.CustomFragmentWGSL = object.CustomFragmentWGSL
	record.SpecularFragmentGLSL = object.SpecularFragmentGLSL
	record.SpecularFragmentWGSL = object.SpecularFragmentWGSL
	record.CustomUniforms = object.CustomUniforms
	record.ShaderBackend = object.ShaderBackend
	record.ShaderLayout = object.ShaderLayout
	record.ShaderSource = object.ShaderSource
	record.ShaderSourceFiles = object.ShaderSourceFiles
}

func toFloat64(v any) (float64, bool) {
	switch f := v.(type) {
	case float64:
		return f, true
	case float32:
		return float64(f), true
	case int:
		return float64(f), true
	default:
		return 0, false
	}
}

func (l *graphLowerer) resolveLabels() []LabelIR {
	if len(l.pending) == 0 {
		return nil
	}
	out := make([]LabelIR, 0, len(l.pending))
	for _, item := range l.pending {
		if record, ok := l.resolveLabel(item); ok {
			record.LODBandIR = item.band
			l.validation.record(item.path, record.ID, false)
			out = append(out, record)
		}
	}
	return out
}

func (l *graphLowerer) resolveSprites() []SpriteIR {
	if len(l.pendingSprites) == 0 {
		return nil
	}
	out := make([]SpriteIR, 0, len(l.pendingSprites))
	for _, item := range l.pendingSprites {
		if record, ok := l.resolveSprite(item); ok {
			record.LODBandIR = item.band
			l.validation.record(item.path, record.ID, false)
			out = append(out, record)
		}
	}
	return out
}

func (l *graphLowerer) resolveHTML() []HTMLIR {
	if len(l.pendingHTML) == 0 {
		return nil
	}
	out := make([]HTMLIR, 0, len(l.pendingHTML))
	for _, item := range l.pendingHTML {
		if record, ok := l.resolveHTMLNode(item); ok {
			record.LODBandIR = item.band
			l.validation.record(item.path, record.ID, false)
			out = append(out, record)
		}
	}
	return out
}

func (l *graphLowerer) lowerAmbientLight(light AmbientLight) {
	l.lights = append(l.lights, LightIR{
		ID:         l.nextSceneLightID("ambient-light", light.ID),
		Kind:       "ambient",
		Color:      strings.TrimSpace(light.Color),
		Intensity:  light.Intensity,
		Transition: lowerTransition(light.Transition),
		InState:    light.InState.legacyProps(),
		OutState:   light.OutState.legacyProps(),
		Live:       normalizeLive(light.Live),
	})
}

func (l *graphLowerer) lowerDirectionalLight(light DirectionalLight, parent worldTransform) {
	direction := parentDirection(parent, light.Direction)
	l.lights = append(l.lights, LightIR{
		ID:             l.nextSceneLightID("directional-light", light.ID),
		Kind:           "directional",
		Color:          strings.TrimSpace(light.Color),
		Intensity:      light.Intensity,
		DirectionX:     direction.X,
		DirectionY:     direction.Y,
		DirectionZ:     direction.Z,
		CastShadow:     light.CastShadow,
		ShadowBias:     light.ShadowBias,
		ShadowSize:     light.ShadowSize,
		ShadowCascades: normalizeShadowCascades(light.ShadowCascades),
		ShadowSoftness: normalizeShadowSoftness(light.ShadowSoftness),
		ShadowDistance: light.ShadowDistance,
		Transition:     lowerTransition(light.Transition),
		InState:        light.InState.legacyProps(),
		OutState:       light.OutState.legacyProps(),
		Live:           normalizeLive(light.Live),
	})
}

func (l *graphLowerer) lowerPointLight(light PointLight, parent worldTransform) {
	world := combineTransforms(parent, localTransform(light.Position, Euler{}))
	l.lights = append(l.lights, LightIR{
		ID:             l.nextSceneLightID("point-light", light.ID),
		Kind:           "point",
		Color:          strings.TrimSpace(light.Color),
		Intensity:      light.Intensity,
		X:              world.Position.X,
		Y:              world.Position.Y,
		Z:              world.Position.Z,
		Range:          light.Range,
		Decay:          light.Decay,
		CastShadow:     light.CastShadow,
		ShadowBias:     light.ShadowBias,
		ShadowSize:     light.ShadowSize,
		ShadowSoftness: normalizeShadowSoftness(light.ShadowSoftness),
		Transition:     lowerTransition(light.Transition),
		InState:        light.InState.legacyProps(),
		OutState:       light.OutState.legacyProps(),
		Live:           normalizeLive(light.Live),
	})
}

func (l *graphLowerer) lowerSpotLight(light SpotLight, parent worldTransform) {
	world := combineTransforms(parent, localTransform(light.Position, Euler{}))
	direction := parentDirection(parent, light.Direction)
	l.lights = append(l.lights, LightIR{
		ID:             l.nextSceneLightID("spot-light", light.ID),
		Kind:           "spot",
		Color:          strings.TrimSpace(light.Color),
		Intensity:      light.Intensity,
		X:              world.Position.X,
		Y:              world.Position.Y,
		Z:              world.Position.Z,
		DirectionX:     direction.X,
		DirectionY:     direction.Y,
		DirectionZ:     direction.Z,
		Angle:          light.Angle,
		Penumbra:       light.Penumbra,
		Range:          light.Range,
		Decay:          light.Decay,
		CastShadow:     light.CastShadow,
		ShadowBias:     light.ShadowBias,
		ShadowSize:     light.ShadowSize,
		ShadowSoftness: normalizeShadowSoftness(light.ShadowSoftness),
		Transition:     lowerTransition(light.Transition),
		InState:        light.InState.legacyProps(),
		OutState:       light.OutState.legacyProps(),
		Live:           normalizeLive(light.Live),
	})
}

func (l *graphLowerer) lowerHemisphereLight(light HemisphereLight) {
	l.lights = append(l.lights, LightIR{
		ID:          l.nextSceneLightID("hemisphere-light", light.ID),
		Kind:        "hemisphere",
		Color:       strings.TrimSpace(light.SkyColor),
		GroundColor: strings.TrimSpace(light.GroundColor),
		Intensity:   light.Intensity,
		Transition:  lowerTransition(light.Transition),
		InState:     light.InState.legacyProps(),
		OutState:    light.OutState.legacyProps(),
		Live:        normalizeLive(light.Live),
	})
}

func (l *graphLowerer) lowerRectAreaLight(light RectAreaLight, parent worldTransform) {
	world := combineTransforms(parent, localTransform(light.Position, Euler{}))
	direction := parentDirection(parent, light.Direction)
	l.lights = append(l.lights, LightIR{
		ID:         l.nextSceneLightID("rect-area-light", light.ID),
		Kind:       "rect-area",
		Color:      strings.TrimSpace(light.Color),
		Intensity:  light.Intensity,
		X:          world.Position.X,
		Y:          world.Position.Y,
		Z:          world.Position.Z,
		DirectionX: direction.X,
		DirectionY: direction.Y,
		DirectionZ: direction.Z,
		Width:      light.Width,
		Height:     light.Height,
		Range:      light.Range,
		Decay:      light.Decay,
		Transition: lowerTransition(light.Transition),
		InState:    light.InState.legacyProps(),
		OutState:   light.OutState.legacyProps(),
		Live:       normalizeLive(light.Live),
	})
}

func (l *graphLowerer) lowerLightProbe(light LightProbe) {
	l.lights = append(l.lights, LightIR{
		ID:           l.nextSceneLightID("light-probe", light.ID),
		Kind:         "light-probe",
		Color:        strings.TrimSpace(light.Color),
		Intensity:    light.Intensity,
		Coefficients: append([]Vector3(nil), light.Coefficients...),
		Transition:   lowerTransition(light.Transition),
		InState:      light.InState.legacyProps(),
		OutState:     light.OutState.legacyProps(),
		Live:         normalizeLive(light.Live),
	})
}

func (l *graphLowerer) lowerAnimationClip(clip AnimationClip) {
	name := strings.TrimSpace(clip.Name)
	if name == "" || len(clip.Channels) == 0 {
		return
	}
	channels := make([]AnimationChannelIR, 0, len(clip.Channels))
	for index, ch := range clip.Channels {
		prop := strings.TrimSpace(ch.Property)
		if prop == "" || len(ch.Times) == 0 || len(ch.Values) == 0 {
			continue
		}
		interp := strings.TrimSpace(ch.Interpolation)
		if interp == "" {
			interp = "LINEAR"
		}
		target := animationTargetIDFor(l.rootNodes, ch.TargetNode)
		if v := l.validation; v != nil {
			v.animations = append(v.animations, animationReference{
				sceneReference: sceneReference{target, l.path}, channel: index, root: ch.TargetNode,
			})
		}
		channels = append(channels, AnimationChannelIR{
			TargetNode:    ch.TargetNode,
			TargetID:      target,
			Property:      prop,
			Interpolation: interp,
			Times:         append([]float64(nil), ch.Times...),
			Values:        append([]float64(nil), ch.Values...),
		})
	}
	if len(channels) == 0 {
		return
	}
	l.animations = append(l.animations, AnimationClipIR{
		Name:     name,
		Duration: clip.Duration,
		Channels: channels,
	})
}

func (l *graphLowerer) resolveLabel(item pendingLabel) (LabelIR, bool) {
	text := strings.TrimSpace(item.label.Text)
	if text == "" {
		return LabelIR{}, false
	}
	position := l.resolveLabelPosition(item)
	return LabelIR{
		ParentNode:  l.anchoredParent(item.parent, item.label.Target),
		ID:          l.nextSceneLabelID(item.label.ID),
		Text:        text,
		ClassName:   strings.TrimSpace(item.label.ClassName),
		X:           position.X,
		Y:           position.Y,
		Z:           position.Z,
		Priority:    item.label.Priority,
		ShiftX:      item.label.Shift.X,
		ShiftY:      item.label.Shift.Y,
		ShiftZ:      item.label.Shift.Z,
		DriftSpeed:  item.label.DriftSpeed,
		DriftPhase:  item.label.DriftPhase,
		MaxWidth:    item.label.MaxWidth,
		MaxLines:    item.label.MaxLines,
		Overflow:    strings.TrimSpace(item.label.Overflow),
		Font:        strings.TrimSpace(item.label.Font),
		LineHeight:  item.label.LineHeight,
		Color:       strings.TrimSpace(item.label.Color),
		Background:  strings.TrimSpace(item.label.Background),
		BorderColor: strings.TrimSpace(item.label.BorderColor),
		OffsetX:     item.label.OffsetX,
		OffsetY:     item.label.OffsetY,
		AnchorX:     item.label.AnchorX,
		AnchorY:     item.label.AnchorY,
		Collision:   strings.TrimSpace(item.label.Collision),
		Occlude:     item.label.Occlude,
		WhiteSpace:  strings.TrimSpace(item.label.WhiteSpace),
		TextAlign:   strings.TrimSpace(item.label.TextAlign),
		Transition:  lowerTransition(item.label.Transition),
		InState:     item.label.InState.legacyProps(),
		OutState:    item.label.OutState.legacyProps(),
		Live:        normalizeLive(item.label.Live),
	}, true
}

func (l *graphLowerer) resolveSprite(item pendingSprite) (SpriteIR, bool) {
	src := strings.TrimSpace(item.sprite.Src)
	if src == "" {
		return SpriteIR{}, false
	}
	position := l.resolveAnchoredPosition(item.parent, item.sprite.Target, item.sprite.Position)
	return SpriteIR{
		ParentNode: l.anchoredParent(item.parent, item.sprite.Target),
		ID:         l.nextSceneSpriteID(item.sprite.ID),
		Src:        src,
		ClassName:  strings.TrimSpace(item.sprite.ClassName),
		X:          position.X,
		Y:          position.Y,
		Z:          position.Z,
		Priority:   item.sprite.Priority,
		ShiftX:     item.sprite.Shift.X,
		ShiftY:     item.sprite.Shift.Y,
		ShiftZ:     item.sprite.Shift.Z,
		DriftSpeed: item.sprite.DriftSpeed,
		DriftPhase: item.sprite.DriftPhase,
		Width:      item.sprite.Width,
		Height:     item.sprite.Height,
		Scale:      item.sprite.Scale,
		Opacity:    item.sprite.Opacity,
		OffsetX:    item.sprite.OffsetX,
		OffsetY:    item.sprite.OffsetY,
		AnchorX:    item.sprite.AnchorX,
		AnchorY:    item.sprite.AnchorY,
		Occlude:    item.sprite.Occlude,
		Fit:        strings.TrimSpace(item.sprite.Fit),
		Transition: lowerTransition(item.sprite.Transition),
		InState:    item.sprite.InState.legacyProps(),
		OutState:   item.sprite.OutState.legacyProps(),
		Live:       normalizeLive(item.sprite.Live),
	}, true
}

func (l *graphLowerer) resolveHTMLNode(item pendingHTML) (HTMLIR, bool) {
	markup := strings.TrimSpace(item.html.Markup)
	if markup == "" {
		return HTMLIR{}, false
	}
	position := l.resolveAnchoredPosition(item.parent, item.html.Target, item.html.Position)
	mode := strings.TrimSpace(string(item.html.Mode))
	if mode == "" {
		mode = string(HTMLDOM)
	}
	return HTMLIR{
		ParentNode:       l.anchoredParent(item.parent, item.html.Target),
		ID:               l.nextSceneHTMLID(item.html.ID),
		Target:           strings.TrimSpace(item.html.Target),
		Mode:             mode,
		HTML:             markup,
		ClassName:        strings.TrimSpace(item.html.ClassName),
		Fallback:         strings.TrimSpace(item.html.Fallback),
		FallbackReason:   strings.TrimSpace(item.html.FallbackReason),
		TextureKey:       strings.TrimSpace(item.html.TextureKey),
		TextureWidth:     item.html.TextureWidth,
		TextureHeight:    item.html.TextureHeight,
		MaxTexturePixels: item.html.MaxTexturePixels,
		SurfaceWidth:     item.html.SurfaceWidth,
		SurfaceHeight:    item.html.SurfaceHeight,
		Perspective:      item.html.Perspective,
		X:                position.X,
		Y:                position.Y,
		Z:                position.Z,
		RotationX:        item.html.Rotation.X,
		RotationY:        item.html.Rotation.Y,
		RotationZ:        item.html.Rotation.Z,
		SpinX:            item.html.Spin.X,
		SpinY:            item.html.Spin.Y,
		SpinZ:            item.html.Spin.Z,
		Priority:         item.html.Priority,
		ShiftX:           item.html.Shift.X,
		ShiftY:           item.html.Shift.Y,
		ShiftZ:           item.html.Shift.Z,
		DriftSpeed:       item.html.DriftSpeed,
		DriftPhase:       item.html.DriftPhase,
		Width:            item.html.Width,
		Height:           item.html.Height,
		Scale:            item.html.Scale,
		Opacity:          item.html.Opacity,
		OffsetX:          item.html.OffsetX,
		OffsetY:          item.html.OffsetY,
		AnchorX:          item.html.AnchorX,
		AnchorY:          item.html.AnchorY,
		Occlude:          item.html.Occlude,
		PointerEvents:    strings.TrimSpace(item.html.PointerEvents),
		Transition:       lowerTransition(item.html.Transition),
		Live:             normalizeLive(item.html.Live),
	}, true
}

func (l *graphLowerer) resolveLabelPosition(item pendingLabel) Vector3 {
	return l.resolveAnchoredPosition(item.parent, item.label.Target, item.label.Position)
}

func (l *graphLowerer) anchoredParent(parent worldTransform, target string) string {
	if anchor, ok := l.anchors[strings.TrimSpace(target)]; ok {
		return anchor.ParentNode
	}
	return parent.ParentNode
}

func (l *graphLowerer) resolveAnchoredPosition(parent worldTransform, rawTarget string, localPosition Vector3) Vector3 {
	position := combineTransforms(parent, localTransform(localPosition, Euler{})).Position
	target := strings.TrimSpace(rawTarget)
	if target == "" {
		return position
	}
	anchor, ok := l.anchors[target]
	if !ok {
		return position
	}
	if anchor.HasMatrix {
		return affinePoint(anchor.Matrix, localPosition)
	}
	return addVectors(anchor.Position, anchor.Rotation.rotate(localPosition))
}

func (l *graphLowerer) nextSceneLabelID(raw string) string {
	id := strings.TrimSpace(raw)
	if id != "" {
		return id
	}
	l.nextLabelID += 1
	return "scene-label-" + intString(l.nextLabelID)
}

func (l *graphLowerer) nextSceneSpriteID(raw string) string {
	id := strings.TrimSpace(raw)
	if id != "" {
		return id
	}
	l.nextSpriteID += 1
	return "scene-sprite-" + intString(l.nextSpriteID)
}

func (l *graphLowerer) nextSceneHTMLID(raw string) string {
	id := strings.TrimSpace(raw)
	if id != "" {
		return id
	}
	l.nextHTMLID += 1
	return "scene-html-" + intString(l.nextHTMLID)
}

func (l *graphLowerer) nextSceneLightID(prefix, raw string) string {
	id := strings.TrimSpace(raw)
	if id == "" {
		l.nextLightID++
		id = prefix + "-" + intString(l.nextLightID)
	}
	l.validation.record(l.path, id, false)
	return id
}

func (l *graphLowerer) nextSceneModelID(raw string) string {
	id := strings.TrimSpace(raw)
	if id != "" {
		return id
	}
	l.nextModelID += 1
	return "scene-model-" + intString(l.nextModelID)
}

func (l *graphLowerer) nextSceneHelperID(prefix, raw string) string {
	id := strings.TrimSpace(raw)
	if id != "" {
		return id
	}
	l.nextObjectID += 1
	return prefix + "-" + intString(l.nextObjectID)
}

func applyGeometryProps(record *ObjectIR, props map[string]any) {
	if record == nil || len(props) == 0 {
		return
	}
	record.Size = mapFloat64(props["size"])
	record.Width = mapFloat64(props["width"])
	record.Height = mapFloat64(props["height"])
	record.Depth = mapFloat64(props["depth"])
	record.Radius = mapFloat64(props["radius"])
	record.Segments = mapInt(props["segments"])
	record.Points = mapVector3List(props["points"])
	record.LineSegments = mapSegmentPairs(props["segments"])
	record.LineWidth = mapFloat64(props["lineWidth"])
	record.RadiusTop = mapFloat64(props["radiusTop"])
	record.RadiusBottom = mapFloat64(props["radiusBottom"])
	record.Tube = mapFloat64(props["tube"])
	record.RadialSegments = mapInt(props["radialSegments"])
	record.TubularSegments = mapInt(props["tubularSegments"])
}

func applyMaterialProps(record *ObjectIR, props map[string]any) {
	if record == nil || len(props) == 0 {
		return
	}
	if detail, ok := props["detail"].(*Detail); ok {
		record.Detail = cloneDetail(detail)
	}
	if kind, ok := mapStringValue(props["materialKind"]); ok {
		record.MaterialKind = kind
	}
	if color, ok := props["color"].(string); ok {
		record.Color = strings.TrimSpace(color)
	}
	if texture, ok := props["texture"].(string); ok {
		record.Texture = strings.TrimSpace(texture)
	}
	if opacity, ok := mapFloat64OK(props["opacity"]); ok {
		record.Opacity = Float(opacity)
	}
	if emissive, ok := mapFloat64OK(props["emissive"]); ok {
		record.Emissive = Float(emissive)
	}
	if blendMode, ok := mapStringValue(props["blendMode"]); ok {
		record.BlendMode = blendMode
	}
	if renderPass, ok := mapStringValue(props["renderPass"]); ok {
		record.RenderPass = renderPass
	}
	if wireframe, ok := mapBool(props["wireframe"]); ok {
		record.Wireframe = Bool(wireframe)
	}
	if doubleSided, ok := mapBool(props["doubleSided"]); ok {
		record.DoubleSided = Bool(doubleSided)
	}
	if v, ok := props["alphaCutoff"]; ok {
		record.AlphaCutoff = alphaCutoffFromAny(v, true)
	}
	if lineDash, ok := mapBool(props["lineDash"]); ok {
		record.LineDash = Bool(lineDash)
	}
	if lineWidth, ok := mapFloat64OK(props["lineWidth"]); ok {
		record.LineWidth = lineWidth
	}
	record.DashSize = mapFloat64(props["dashSize"])
	record.GapSize = mapFloat64(props["gapSize"])
	if customVertex, ok := mapStringValue(props["customVertex"]); ok {
		record.CustomVertex = customVertex
	}
	if customFragment, ok := mapStringValue(props["customFragment"]); ok {
		record.CustomFragment = customFragment
	}
	if customVertexWGSL, ok := mapStringValue(props["customVertexWGSL"]); ok {
		record.CustomVertexWGSL = customVertexWGSL
	}
	if customFragmentWGSL, ok := mapStringValue(props["customFragmentWGSL"]); ok {
		record.CustomFragmentWGSL = customFragmentWGSL
	}
	if specularFragmentGLSL, ok := mapStringValue(props["specularFragmentGLSL"]); ok {
		record.SpecularFragmentGLSL = specularFragmentGLSL
	}
	if specularFragmentWGSL, ok := mapStringValue(props["specularFragmentWGSL"]); ok {
		record.SpecularFragmentWGSL = specularFragmentWGSL
	}
	if uniforms, ok := props["customUniforms"].(map[string]any); ok {
		record.CustomUniforms = cloneSceneAnyMap(uniforms)
	}
	if shaderBackend, ok := mapStringValue(props["shaderBackend"]); ok {
		record.ShaderBackend = shaderBackend
	}
	if shaderLayout, ok := props["shaderLayout"].(map[string]any); ok {
		record.ShaderLayout = cloneSceneAnyMap(shaderLayout)
	}
	if shaderSource, ok := mapStringValue(props["shaderSource"]); ok {
		record.ShaderSource = shaderSource
	}
	if shaderSourceFiles, ok := mapStringMapValue(props["shaderSourceFiles"]); ok {
		record.ShaderSourceFiles = shaderSourceFiles
	}
	record.Roughness = mapFloat64(props["roughness"])
	record.Metalness = mapFloat64(props["metalness"])
	record.Clearcoat = mapFloat64(props["clearcoat"])
	record.ClearcoatRoughness = mapFloat64(props["clearcoatRoughness"])
	record.ClearcoatRoughnessMap, _ = mapStringValue(props["clearcoatRoughnessMap"])
	record.ClearcoatNormalMap, _ = mapStringValue(props["clearcoatNormalMap"])
	if v, ok := mapFloat64OK(props["clearcoatNormalScale"]); ok {
		record.ClearcoatNormalScale = Float(v)
	}
	record.Sheen = mapFloat64(props["sheen"])
	if sc, ok := specularColorFromAny(props["sheenColor"]); ok {
		record.SheenColor = &sc
	}
	if sr, ok := mapFloat64OK(props["sheenRoughness"]); ok {
		record.SheenRoughness = Float(sr)
	}
	record.SheenColorMap, _ = mapStringValue(props["sheenColorMap"])
	record.SheenRoughnessMap, _ = mapStringValue(props["sheenRoughnessMap"])
	record.Transmission = mapFloat64(props["transmission"])
	record.TransmissionMap, _ = mapStringValue(props["transmissionMap"])
	record.Dispersion = mapFloat64(props["dispersion"])
	record.Subsurface = mapFloat64(props["subsurface"])
	record.Thickness = mapFloat64(props["thickness"])
	record.ThicknessMap, _ = mapStringValue(props["thicknessMap"])
	record.SpecularAA = specularAAFromValue(props["specularAA"])
	record.AttenuationDistance = mapFloat64(props["attenuationDistance"])
	if color, ok := specularColorFromAny(props["attenuationColor"]); ok {
		record.AttenuationColor = &color
	}
	record.Iridescence = mapFloat64(props["iridescence"])
	if v, ok := mapFloat64OK(props["iridescenceIOR"]); ok {
		record.IridescenceIOR = Float(v)
	}
	if v, ok := mapFloat64OK(props["iridescenceThicknessMin"]); ok {
		record.IridescenceThicknessMin = Float(v)
	}
	if v, ok := mapFloat64OK(props["iridescenceThicknessMax"]); ok {
		record.IridescenceThicknessMax = Float(v)
	}
	record.IridescenceThicknessMap, _ = mapStringValue(props["iridescenceThicknessMap"])
	record.Anisotropy = mapFloat64(props["anisotropy"])
	record.AnisotropyRotation = mapFloat64(props["anisotropyRotation"])
	record.AnisotropyMap, _ = mapStringValue(props["anisotropyMap"])
	if ior, ok := mapFloat64OK(props["ior"]); ok {
		record.IOR = Float(ior)
	}
	if si, ok := mapFloat64OK(props["specularIntensity"]); ok {
		record.SpecularIntensity = Float(si)
	}
	if sc, ok := specularColorFromAny(props["specularColor"]); ok {
		record.SpecularColor = &sc
	}
	if ec, ok := specularColorFromAny(props["emissiveColor"]); ok {
		record.EmissiveColor = &ec
	}
	if normalScale, ok := mapFloat64OK(props["normalScale"]); ok {
		record.NormalScale = Float(normalScale)
	}
	if occlusionStrength, ok := mapFloat64OK(props["occlusionStrength"]); ok {
		record.OcclusionStrength = Float(occlusionStrength)
	}
	if normalMap, ok := mapStringValue(props["normalMap"]); ok {
		record.NormalMap = normalMap
	}
	if roughnessMap, ok := mapStringValue(props["roughnessMap"]); ok {
		record.RoughnessMap = roughnessMap
	}
	if metalnessMap, ok := mapStringValue(props["metalnessMap"]); ok {
		record.MetalnessMap = metalnessMap
	}
	if occlusionMap, ok := mapStringValue(props["occlusionMap"]); ok {
		record.OcclusionMap = occlusionMap
	}
	record.ORMMap, _ = mapStringValue(props["ormMap"])
	record.HeightMap, _ = mapStringValue(props["heightMap"])
	record.SpecularIntensityMap, _ = mapStringValue(props["specularIntensityMap"])
	record.SpecularColorMap, _ = mapStringValue(props["specularColorMap"])
	if dt, ok := mapFloat64OK(props["diffuseTransmission"]); ok {
		record.DiffuseTransmission = clamp01(dt)
	}
	if dc, ok := specularColorFromAny(props["diffuseTransmissionColor"]); ok {
		record.DiffuseTransmissionColor = &dc
	}
	record.DiffuseTransmissionMap, _ = mapStringValue(props["diffuseTransmissionMap"])
	record.DiffuseTransmissionColorMap, _ = mapStringValue(props["diffuseTransmissionColorMap"])
	record.NeuralBRDF, _ = mapStringValue(props["neuralBRDF"])
	if scale, ok := mapFloat64OK(props["parallaxScale"]); ok {
		record.ParallaxScale = materialParallaxScale(scale)
	}
	if emissiveMap, ok := mapStringValue(props["emissiveMap"]); ok {
		record.EmissiveMap = emissiveMap
	}
}

func legacyGeometry(geometry Geometry) (string, map[string]any) {
	if geometry == nil {
		return "cube", nil
	}
	return geometry.legacyGeometry()
}

// applyGeometryToObjectIR writes typed geometry fields directly onto the
// given ObjectIR record, returning the kind string. Replaces the older
// legacyGeometry + applyGeometryProps round-trip (typed Geometry → fresh
// map[string]any → read-back-into-record) which allocated one map per
// mesh even when a type switch could do the same work with zero
// allocations. Kept in parallel with legacyGeometry for the few
// non-hot-path callers that still want the map form.
//
// Adding a new concrete Geometry type? Add a case here with direct
// field assignments matching its legacyGeometry() implementation. If
// you forget, the fallback round-trips through the old map path.
func applyGeometryToObjectIR(record *ObjectIR, geometry Geometry) string {
	if geometry == nil {
		return "cube"
	}
	switch g := geometry.(type) {
	case CubeGeometry:
		if g.Size > 0 {
			record.Size = g.Size
		}
		return "cube"
	case BoxGeometry:
		record.Width = g.Width
		record.Height = g.Height
		record.Depth = g.Depth
		return "box"
	case PlaneGeometry:
		record.Width = g.Width
		record.Height = g.Height
		return "plane"
	case PyramidGeometry:
		record.Width = g.Width
		record.Height = g.Height
		record.Depth = g.Depth
		return "pyramid"
	case SphereGeometry:
		record.Radius = g.Radius
		if g.Segments > 0 {
			record.Segments = g.Segments
		}
		return "sphere"
	case LinesGeometry:
		record.Points = g.Points
		record.LineSegments = g.Segments
		if g.Width > 0 {
			record.LineWidth = g.Width
		}
		return "lines"
	case CylinderGeometry:
		record.RadiusTop, record.RadiusBottom = g.wireRadii()
		record.Height = g.Height
		if g.Segments > 0 {
			record.Segments = g.Segments
		}
		return "cylinder"
	case TorusGeometry:
		record.Radius = g.Radius
		record.Tube = g.Tube
		if g.RadialSegments > 0 {
			record.RadialSegments = g.RadialSegments
		}
		if g.TubularSegments > 0 {
			record.TubularSegments = g.TubularSegments
		}
		return "torus"
	case TorusKnotGeometry:
		record.Radius = g.Radius
		record.Tube = g.Tube
		if g.RadialSegments > 0 {
			record.RadialSegments = g.RadialSegments
		}
		if g.TubularSegments > 0 {
			record.TubularSegments = g.TubularSegments
		}
		return "torusknot"
	case BufferGeometry:
		record.Vertices = bufferGeometryVertices(g)
		return "gltf-mesh"
	case *BufferGeometry:
		if g != nil {
			record.Vertices = bufferGeometryVertices(*g)
		}
		return "gltf-mesh"
	}
	// Fallback for any future geometry type that hasn't been type-switched
	// above yet — use the legacy map round-trip so correctness is
	// preserved even if perf isn't.
	kind, props := geometry.legacyGeometry()
	applyGeometryProps(record, props)
	return kind
}

func boxHelperGeometry(width, height, depth, lineWidth float64) LinesGeometry {
	if width <= 0 {
		width = 1
	}
	if height <= 0 {
		height = 1
	}
	if depth <= 0 {
		depth = 1
	}
	x := width / 2
	y := height / 2
	z := depth / 2
	return LinesGeometry{
		Points: []Vector3{
			{X: -x, Y: -y, Z: -z}, {X: x, Y: -y, Z: -z}, {X: x, Y: y, Z: -z}, {X: -x, Y: y, Z: -z},
			{X: -x, Y: -y, Z: z}, {X: x, Y: -y, Z: z}, {X: x, Y: y, Z: z}, {X: -x, Y: y, Z: z},
		},
		Segments: [][2]int{
			{0, 1}, {1, 2}, {2, 3}, {3, 0},
			{4, 5}, {5, 6}, {6, 7}, {7, 4},
			{0, 4}, {1, 5}, {2, 6}, {3, 7},
		},
		Width: lineWidth,
	}
}

func helperRingGeometry(radius float64, segments int, lineWidth float64) LinesGeometry {
	if radius <= 0 {
		radius = 1
	}
	if segments < 8 {
		segments = 32
	}
	points := make([]Vector3, 0, segments)
	links := make([][2]int, 0, segments)
	for i := 0; i < segments; i++ {
		angle := (float64(i) / float64(segments)) * math.Pi * 2
		points = append(points, Vector3{X: float64(det.Cos(angle) * radius), Y: float64(det.Sin(angle) * radius)})
		links = append(links, [2]int{i, (i + 1) % segments})
	}
	return LinesGeometry{Points: points, Segments: links, Width: lineWidth}
}

func (g CubeGeometry) legacyGeometry() (string, map[string]any) {
	if g.Size <= 0 {
		return "cube", nil
	}
	return "cube", map[string]any{"size": g.Size}
}

func (g BoxGeometry) legacyGeometry() (string, map[string]any) {
	out := map[string]any{}
	setNumeric(out, "width", g.Width)
	setNumeric(out, "height", g.Height)
	setNumeric(out, "depth", g.Depth)
	if len(out) == 0 {
		return "box", nil
	}
	return "box", out
}

func (g PlaneGeometry) legacyGeometry() (string, map[string]any) {
	out := map[string]any{}
	setNumeric(out, "width", g.Width)
	setNumeric(out, "height", g.Height)
	if len(out) == 0 {
		return "plane", nil
	}
	return "plane", out
}

func (g PyramidGeometry) legacyGeometry() (string, map[string]any) {
	out := map[string]any{}
	setNumeric(out, "width", g.Width)
	setNumeric(out, "height", g.Height)
	setNumeric(out, "depth", g.Depth)
	if len(out) == 0 {
		return "pyramid", nil
	}
	return "pyramid", out
}

func (g SphereGeometry) legacyGeometry() (string, map[string]any) {
	out := map[string]any{}
	setNumeric(out, "radius", g.Radius)
	if g.Segments > 0 {
		out["segments"] = g.Segments
	}
	if len(out) == 0 {
		return "sphere", nil
	}
	return "sphere", out
}

func (g LinesGeometry) legacyGeometry() (string, map[string]any) {
	out := map[string]any{}
	if points := legacyLinePoints(g.Points); len(points) > 0 {
		out["points"] = points
	}
	if segments := legacyLineSegments(g.Segments); len(segments) > 0 {
		out["segments"] = segments
	}
	if g.Width > 0 {
		out["lineWidth"] = g.Width
	}
	if len(out) == 0 {
		return "lines", nil
	}
	return "lines", out
}

func (g CylinderGeometry) legacyGeometry() (string, map[string]any) {
	out := map[string]any{}
	top, bottom := g.wireRadii()
	setNumeric(out, "radiusTop", top)
	setNumeric(out, "radiusBottom", bottom)
	setNumeric(out, "height", g.Height)
	if g.Segments > 0 {
		out["segments"] = g.Segments
	}
	if len(out) == 0 {
		return "cylinder", nil
	}
	return "cylinder", out
}

// wireRadii sends the 0 of a pointed end as Zero: the browser fills in its
// default radius for a missing one.
func (g CylinderGeometry) wireRadii() (top, bottom float64) {
	top, bottom = g.RadiusTop, g.RadiusBottom
	if top == 0 && bottom > 0 {
		top = Zero
	}
	if bottom == 0 && top > 0 {
		bottom = Zero
	}
	return top, bottom
}

func (g TorusGeometry) legacyGeometry() (string, map[string]any) {
	out := map[string]any{}
	setNumeric(out, "radius", g.Radius)
	setNumeric(out, "tube", g.Tube)
	if g.RadialSegments > 0 {
		out["radialSegments"] = g.RadialSegments
	}
	if g.TubularSegments > 0 {
		out["tubularSegments"] = g.TubularSegments
	}
	if len(out) == 0 {
		return "torus", nil
	}
	return "torus", out
}

func (g TorusKnotGeometry) legacyGeometry() (string, map[string]any) {
	out := map[string]any{}
	setNumeric(out, "radius", g.Radius)
	setNumeric(out, "tube", g.Tube)
	if g.RadialSegments > 0 {
		out["radialSegments"] = g.RadialSegments
	}
	if g.TubularSegments > 0 {
		out["tubularSegments"] = g.TubularSegments
	}
	if len(out) == 0 {
		return "torusknot", nil
	}
	return "torusknot", out
}

func legacyMaterial(material Material) map[string]any {
	if material == nil {
		return nil
	}
	if standard, ok := material.(*StandardMaterial); ok && standard == nil {
		return nil
	}
	standard, ok := typedStandardMaterial(material)
	if !ok {
		return material.legacyMaterial()
	}
	props := standard.legacyMaterial()
	if props == nil {
		props = map[string]any{}
	}
	setBool(props, "wireframe", standardMaterialWireframe(standard.Wireframe))
	setBool(props, "doubleSided", standard.DoubleSided)
	return props
}

func typedStandardMaterial(material Material) (StandardMaterial, bool) {
	switch standard := material.(type) {
	case StandardMaterial:
		return standard, true
	case *StandardMaterial:
		if standard != nil {
			return *standard, true
		}
	}
	return StandardMaterial{}, false
}

// standardMaterialWireframe makes the typed StandardMaterial contract
// explicit on the wire. The browser runtime keeps its historical default for
// raw SceneIR records that omit wireframe, but a typed PBR material is a solid
// surface unless the author deliberately opts into edge-only rendering.
func standardMaterialWireframe(value *bool) *bool {
	if value != nil {
		return value
	}
	return Bool(false)
}

// shaderBackend is the backend the shaders were written for. Compiled Selena
// shaders come with a layout; without one they are hand-written hooks, whatever
// the field says, and the renderers must compose them as hooks.
func (m CustomMaterial) shaderBackend() string {
	backend := strings.TrimSpace(m.ShaderBackend)
	if backend == "selena" && len(m.ShaderLayout) == 0 {
		return ""
	}
	return backend
}

// applyMaterialToObjectIR writes typed material fields directly onto
// the given ObjectIR record. Parallel to applyGeometryToObjectIR —
// replaces the legacyMaterial → applyMaterialProps map round-trip
// with a zero-allocation type switch.
func applyMaterialToObjectIR(record *ObjectIR, material Material) {
	if material == nil {
		return
	}
	switch m := material.(type) {
	case FlatMaterial:
		applyMaterialStyleToObjectIR(record, MaterialFlat, MaterialStyle(m))
	case GhostMaterial:
		applyMaterialStyleToObjectIR(record, MaterialGhost, MaterialStyle(m))
	case GlassMaterial:
		applyMaterialStyleToObjectIR(record, MaterialGlass, MaterialStyle(m))
	case GlowMaterial:
		applyMaterialStyleToObjectIR(record, MaterialGlow, MaterialStyle(m))
	case MatteMaterial:
		applyMaterialStyleToObjectIR(record, MaterialMatte, MaterialStyle(m))
	case StandardMaterial:
		applyStandardMaterialToObjectIR(record, m)
	case *StandardMaterial:
		if m != nil {
			applyStandardMaterialToObjectIR(record, *m)
		}
	case LineBasicMaterial:
		applyMaterialStyleToObjectIR(record, "line-basic", m.MaterialStyle)
		if m.Width > 0 {
			record.LineWidth = m.Width
		}
	case LineDashedMaterial:
		applyMaterialStyleToObjectIR(record, "line-dashed", m.MaterialStyle)
		record.LineDash = Bool(true)
		if m.Width > 0 {
			record.LineWidth = m.Width
		}
		record.DashSize = m.DashSize
		record.GapSize = m.GapSize
	case CustomMaterial:
		applyStandardMaterialToObjectIR(record, m.StandardMaterial)
		record.MaterialKind = "custom"
		record.CustomVertex = strings.TrimSpace(m.VertexGLSL)
		record.CustomFragment = strings.TrimSpace(m.FragmentGLSL)
		record.CustomVertexWGSL = strings.TrimSpace(m.VertexWGSL)
		record.CustomFragmentWGSL = strings.TrimSpace(m.FragmentWGSL)
		record.SpecularFragmentGLSL = strings.TrimSpace(m.SpecularFragmentGLSL)
		record.SpecularFragmentWGSL = strings.TrimSpace(m.SpecularFragmentWGSL)
		record.CustomUniforms = cloneSceneAnyMap(m.Uniforms)
		record.ShaderBackend = m.shaderBackend()
		record.ShaderLayout = cloneSceneAnyMap(m.ShaderLayout)
		record.ShaderSource = strings.TrimSpace(m.ShaderSource)
		record.ShaderSourceFiles = cloneSceneStringMap(m.ShaderSourceFiles)
	default:
		// Fallback for any Material implementation not enumerated above —
		// use the legacy map round-trip so correctness is preserved.
		applyMaterialProps(record, material.legacyMaterial())
	}
}

func applyStandardLobesToObjectIR(record *ObjectIR, material StandardMaterial) {
	record.Clearcoat = material.Clearcoat
	record.ClearcoatRoughness = material.ClearcoatRoughness
	record.ClearcoatRoughnessMap = strings.TrimSpace(material.ClearcoatRoughnessMap)
	record.ClearcoatNormalMap = strings.TrimSpace(material.ClearcoatNormalMap)
	record.ClearcoatNormalScale = material.ClearcoatNormalScale
	record.Sheen = material.Sheen
	record.SheenColor = copySpecularColor(material.SheenColor)
	record.SheenRoughness = material.SheenRoughness
	record.SheenColorMap = strings.TrimSpace(material.SheenColorMap)
	record.SheenRoughnessMap = strings.TrimSpace(material.SheenRoughnessMap)
	record.Transmission = material.Transmission
	record.TransmissionMap = strings.TrimSpace(material.TransmissionMap)
	record.Dispersion = material.Dispersion
	record.Subsurface = material.Subsurface
	record.Thickness = material.Thickness
	record.ThicknessMap = material.ThicknessMap
	record.SpecularAA = copySpecularAA(material.SpecularAA)
	record.AttenuationDistance = material.AttenuationDistance
	record.AttenuationColor = copySpecularColor(material.AttenuationColor)
	record.Iridescence = material.Iridescence
	record.IridescenceIOR = material.IridescenceIOR
	record.IridescenceThicknessMin = material.IridescenceThicknessMin
	record.IridescenceThicknessMax = material.IridescenceThicknessMax
	record.IridescenceThicknessMap = strings.TrimSpace(material.IridescenceThicknessMap)
	record.Anisotropy = material.Anisotropy
	record.AnisotropyRotation = material.AnisotropyRotation
	record.AnisotropyMap = strings.TrimSpace(material.AnisotropyMap)
}

func applyStandardMaterialToObjectIR(record *ObjectIR, material StandardMaterial) {
	record.Detail = cloneDetail(material.Detail)
	record.MaterialKind = "standard"
	record.Color = strings.TrimSpace(material.Color)
	record.Texture = strings.TrimSpace(material.Texture)
	record.Roughness = material.Roughness
	record.Metalness = material.Metalness
	applyStandardLobesToObjectIR(record, material)
	if material.IOR != nil {
		record.IOR = material.IOR
	}
	if material.SpecularIntensity != nil {
		record.SpecularIntensity = Float(*material.SpecularIntensity)
	}
	if material.SpecularColor != nil {
		record.SpecularColor = copySpecularColor(material.SpecularColor)
	}
	if material.EmissiveColor != nil {
		record.EmissiveColor = copySpecularColor(material.EmissiveColor)
	}
	record.NormalScale = material.NormalScale
	record.OcclusionStrength = material.OcclusionStrength
	record.NormalMap = strings.TrimSpace(material.NormalMap)
	record.RoughnessMap = strings.TrimSpace(material.RoughnessMap)
	record.MetalnessMap = strings.TrimSpace(material.MetalnessMap)
	record.OcclusionMap = strings.TrimSpace(material.OcclusionMap)
	record.ORMMap = strings.TrimSpace(material.ORMMap)
	record.HeightMap = strings.TrimSpace(material.HeightMap)
	record.SpecularIntensityMap = strings.TrimSpace(material.SpecularIntensityMap)
	record.SpecularColorMap = strings.TrimSpace(material.SpecularColorMap)
	record.DiffuseTransmission = clamp01(material.DiffuseTransmission)
	record.DiffuseTransmissionColor = copySpecularColor(material.DiffuseTransmissionColor)
	record.DiffuseTransmissionMap = strings.TrimSpace(material.DiffuseTransmissionMap)
	record.DiffuseTransmissionColorMap = strings.TrimSpace(material.DiffuseTransmissionColorMap)

	record.NeuralBRDF = strings.TrimSpace(material.NeuralBRDF)
	record.ParallaxScale = materialParallaxScale(material.ParallaxScale)
	record.EmissiveMap = strings.TrimSpace(material.EmissiveMap)
	if material.Emissive != 0 {
		record.Emissive = Float(material.Emissive)
	}
	if material.Opacity != nil {
		record.Opacity = material.Opacity
	}
	if material.BlendMode != "" {
		record.BlendMode = string(material.BlendMode)
	}
	record.Wireframe = standardMaterialWireframe(material.Wireframe)
	record.DoubleSided = material.DoubleSided
	record.AlphaCutoff = material.AlphaCutoff
	if material.RimColor != nil {
		record.RimColor = copySpecularColor(material.RimColor)
	}
	record.RimPower = material.RimPower
	record.RimStrength = material.RimStrength
}

func applyMaterialStyleToObjectIR(record *ObjectIR, kind MaterialKind, style MaterialStyle) {
	record.MaterialKind = string(kind)
	if style.Color != "" {
		record.Color = strings.TrimSpace(style.Color)
	}
	if style.Texture != "" {
		record.Texture = strings.TrimSpace(style.Texture)
	}
	if style.Opacity != nil {
		record.Opacity = style.Opacity
	}
	if style.Emissive != nil {
		record.Emissive = style.Emissive
	}
	if style.BlendMode != "" {
		record.BlendMode = string(style.BlendMode)
	}
	if style.RenderPass != "" {
		record.RenderPass = string(style.RenderPass)
	}
	record.Wireframe = styleWireframe(kind, style.Wireframe, record.Wireframe)
	if style.DoubleSided != nil {
		record.DoubleSided = style.DoubleSided
	}
}

// styleWireframe makes the surface presets solid unless the author asks for
// edges. Without the key the browser draws an untextured non-standard material
// as edges, which is right only for the line materials.
func styleWireframe(kind MaterialKind, asked, current *bool) *bool {
	switch {
	case asked != nil:
		return asked
	case kind == "line-basic" || kind == "line-dashed":
		return current
	}
	return Bool(false)
}

// applyMaterialToPointsIR copies authored shader fields from a CustomMaterial
// into a PointsIR record, reusing the identical envelope as ObjectIR custom
// materials. Only CustomMaterial is accepted (points authored shaders have no
// standard PBR fields). The caller is responsible for nil-checking.
func applyMaterialToPointsIR(record *PointsIR, m CustomMaterial) {
	record.CustomVertex = strings.TrimSpace(m.VertexGLSL)
	record.CustomFragment = strings.TrimSpace(m.FragmentGLSL)
	record.CustomVertexWGSL = strings.TrimSpace(m.VertexWGSL)
	record.CustomFragmentWGSL = strings.TrimSpace(m.FragmentWGSL)
	record.SpecularFragmentGLSL = strings.TrimSpace(m.SpecularFragmentGLSL)
	record.SpecularFragmentWGSL = strings.TrimSpace(m.SpecularFragmentWGSL)
	record.CustomUniforms = cloneSceneAnyMap(m.Uniforms)
	record.ShaderBackend = strings.TrimSpace(m.ShaderBackend)
	record.ShaderLayout = cloneSceneAnyMap(m.ShaderLayout)
	record.ShaderSource = strings.TrimSpace(m.ShaderSource)
	record.ShaderSourceFiles = cloneSceneStringMap(m.ShaderSourceFiles)
}

// applyMaterialToComputeParticlesIR copies authored render-pass shader fields
// from a CustomMaterial into a ComputeParticlesIR record. Uses a distinct field
// prefix ("render*") so the compute kernel fields remain unambiguous.
func applyMaterialToComputeParticlesIR(record *ComputeParticlesIR, m CustomMaterial) {
	record.RenderVertex = strings.TrimSpace(m.VertexGLSL)
	record.RenderFragment = strings.TrimSpace(m.FragmentGLSL)
	record.RenderVertexWGSL = strings.TrimSpace(m.VertexWGSL)
	record.RenderFragmentWGSL = strings.TrimSpace(m.FragmentWGSL)
	record.RenderSpecularFragment = strings.TrimSpace(m.SpecularFragmentGLSL)
	record.RenderSpecularFragmentWGSL = strings.TrimSpace(m.SpecularFragmentWGSL)
	record.RenderUniforms = cloneSceneAnyMap(m.Uniforms)
	record.RenderShaderBackend = strings.TrimSpace(m.ShaderBackend)
	record.RenderShaderLayout = cloneSceneAnyMap(m.ShaderLayout)
	record.RenderShaderSource = strings.TrimSpace(m.ShaderSource)
	record.RenderShaderSourceFiles = cloneSceneStringMap(m.ShaderSourceFiles)
}

func (m FlatMaterial) legacyMaterial() map[string]any {
	return legacySceneMaterial(MaterialFlat, MaterialStyle(m))
}

func (m GhostMaterial) legacyMaterial() map[string]any {
	return legacySceneMaterial(MaterialGhost, MaterialStyle(m))
}

func (m GlassMaterial) legacyMaterial() map[string]any {
	return legacySceneMaterial(MaterialGlass, MaterialStyle(m))
}

func (m GlowMaterial) legacyMaterial() map[string]any {
	return legacySceneMaterial(MaterialGlow, MaterialStyle(m))
}

func (m MatteMaterial) legacyMaterial() map[string]any {
	return legacySceneMaterial(MaterialMatte, MaterialStyle(m))
}

func materialParallaxScale(scale float64) float64 {
	if scale <= 0 || math.IsNaN(scale) || math.IsInf(scale, 0) {
		return 0
	}
	return min(scale, 0.15)
}

func (m StandardMaterial) legacyMaterial() map[string]any {
	out := map[string]any{}
	if m.Detail != nil {
		out["detail"] = cloneDetail(m.Detail)
	}
	setString(out, "materialKind", "standard")
	setString(out, "color", m.Color)
	setString(out, "texture", m.Texture)
	setNumeric(out, "roughness", m.Roughness)
	setNumeric(out, "metalness", m.Metalness)
	setNumeric(out, "clearcoat", m.Clearcoat)
	setNumeric(out, "clearcoatRoughness", m.ClearcoatRoughness)
	setString(out, "clearcoatRoughnessMap", m.ClearcoatRoughnessMap)
	setString(out, "clearcoatNormalMap", m.ClearcoatNormalMap)
	setNumericPtr(out, "clearcoatNormalScale", m.ClearcoatNormalScale)
	setNumeric(out, "sheen", m.Sheen)
	setColor3Ptr(out, "sheenColor", m.SheenColor)
	setNumericPtr(out, "sheenRoughness", m.SheenRoughness)
	setString(out, "sheenColorMap", m.SheenColorMap)
	setString(out, "sheenRoughnessMap", m.SheenRoughnessMap)
	setNumeric(out, "transmission", m.Transmission)
	setString(out, "transmissionMap", m.TransmissionMap)
	setNumeric(out, "dispersion", m.Dispersion)
	setNumeric(out, "subsurface", m.Subsurface)
	setNumeric(out, "thickness", m.Thickness)
	setString(out, "thicknessMap", m.ThicknessMap)
	if m.SpecularAA != nil {
		out["specularAA"] = copySpecularAA(m.SpecularAA)
	}
	setNumeric(out, "attenuationDistance", m.AttenuationDistance)
	if m.AttenuationColor != nil {
		out["attenuationColor"] = *m.AttenuationColor
	}
	setNumeric(out, "iridescence", m.Iridescence)
	setNumericPtr(out, "iridescenceIOR", m.IridescenceIOR)
	setNumericPtr(out, "iridescenceThicknessMin", m.IridescenceThicknessMin)
	setNumericPtr(out, "iridescenceThicknessMax", m.IridescenceThicknessMax)
	setString(out, "iridescenceThicknessMap", m.IridescenceThicknessMap)
	setNumeric(out, "anisotropy", m.Anisotropy)
	setNumeric(out, "anisotropyRotation", m.AnisotropyRotation)
	setString(out, "anisotropyMap", m.AnisotropyMap)
	setNumericPtr(out, "ior", m.IOR)
	setNumericPtr(out, "specularIntensity", m.SpecularIntensity)
	setColor3Ptr(out, "specularColor", m.SpecularColor)
	setColor3Ptr(out, "emissiveColor", m.EmissiveColor)
	setNumericPtr(out, "normalScale", m.NormalScale)
	setNumericPtr(out, "occlusionStrength", m.OcclusionStrength)
	setString(out, "normalMap", m.NormalMap)
	setString(out, "roughnessMap", m.RoughnessMap)
	setString(out, "metalnessMap", m.MetalnessMap)
	setString(out, "occlusionMap", m.OcclusionMap)
	setString(out, "ormMap", m.ORMMap)
	setString(out, "heightMap", m.HeightMap)
	setString(out, "specularIntensityMap", m.SpecularIntensityMap)
	setString(out, "specularColorMap", m.SpecularColorMap)
	setNumeric(out, "diffuseTransmission", clamp01(m.DiffuseTransmission))
	setColor3Ptr(out, "diffuseTransmissionColor", m.DiffuseTransmissionColor)
	setString(out, "diffuseTransmissionMap", m.DiffuseTransmissionMap)
	setString(out, "diffuseTransmissionColorMap", m.DiffuseTransmissionColorMap)
	setString(out, "neuralBRDF", m.NeuralBRDF)
	setNumeric(out, "parallaxScale", materialParallaxScale(m.ParallaxScale))
	setString(out, "emissiveMap", m.EmissiveMap)
	setNumeric(out, "emissive", m.Emissive)
	setNumericPtr(out, "opacity", m.Opacity)
	setString(out, "blendMode", string(m.BlendMode))
	setBool(out, "wireframe", m.Wireframe)
	setAlphaCutoff(out, "alphaCutoff", m.AlphaCutoff)
	if len(out) == 0 {
		return nil
	}
	return out
}

func (m LineBasicMaterial) legacyMaterial() map[string]any {
	out := legacySceneMaterial("line-basic", m.MaterialStyle)
	if out == nil {
		out = map[string]any{}
	}
	setNumeric(out, "lineWidth", m.Width)
	if len(out) == 0 {
		return nil
	}
	return out
}

func (m LineDashedMaterial) legacyMaterial() map[string]any {
	out := legacySceneMaterial("line-dashed", m.MaterialStyle)
	if out == nil {
		out = map[string]any{}
	}
	out["lineDash"] = true
	setNumeric(out, "lineWidth", m.Width)
	setNumeric(out, "dashSize", m.DashSize)
	setNumeric(out, "gapSize", m.GapSize)
	return out
}

func (m CustomMaterial) legacyMaterial() map[string]any {
	out := StandardMaterial(m.StandardMaterial).legacyMaterial()
	if out == nil {
		out = map[string]any{}
	}
	out["materialKind"] = "custom"
	setBool(out, "wireframe", standardMaterialWireframe(m.Wireframe))
	setBool(out, "doubleSided", m.DoubleSided)
	setString(out, "customVertex", m.VertexGLSL)
	setString(out, "customFragment", m.FragmentGLSL)
	setString(out, "customVertexWGSL", m.VertexWGSL)
	setString(out, "customFragmentWGSL", m.FragmentWGSL)
	setString(out, "specularFragmentGLSL", m.SpecularFragmentGLSL)
	setString(out, "specularFragmentWGSL", m.SpecularFragmentWGSL)
	if len(m.Uniforms) > 0 {
		out["customUniforms"] = cloneSceneAnyMap(m.Uniforms)
	}
	setString(out, "shaderBackend", m.shaderBackend())
	if len(m.ShaderLayout) > 0 {
		out["shaderLayout"] = cloneSceneAnyMap(m.ShaderLayout)
	}
	setString(out, "shaderSource", m.ShaderSource)
	if len(m.ShaderSourceFiles) > 0 {
		out["shaderSourceFiles"] = cloneSceneStringMap(m.ShaderSourceFiles)
	}
	return out
}

func legacySceneMaterial(kind MaterialKind, style MaterialStyle) map[string]any {
	out := map[string]any{}
	setString(out, "materialKind", string(kind))
	setString(out, "color", style.Color)
	setString(out, "texture", style.Texture)
	setNumericPtr(out, "opacity", style.Opacity)
	setNumericPtr(out, "emissive", style.Emissive)
	setString(out, "blendMode", string(style.BlendMode))
	setString(out, "renderPass", string(style.RenderPass))
	setBool(out, "wireframe", styleWireframe(kind, style.Wireframe, nil))
	setBool(out, "doubleSided", style.DoubleSided)
	if len(out) == 0 {
		return nil
	}
	return out
}

func localTransform(position Vector3, rotation Euler) worldTransform {
	return worldTransform{
		Position: position,
		Rotation: quaternionFromEuler(rotation),
	}
}

func localScaledTransform(position Vector3, rotation Euler, scale Vector3) worldTransform {
	local := localTransform(position, rotation)
	if !isUnitSceneScale(scale) {
		local.Matrix = affineFromTRS(position, local.Rotation, scale)
		local.HasMatrix = true
	}
	return local
}

func identityTransform() worldTransform {
	return worldTransform{
		Rotation: quaternion{W: 1},
	}
}

func combineTransforms(parent, local worldTransform) worldTransform {
	combined := worldTransform{
		Position:   addVectors(parent.Position, parent.Rotation.rotate(local.Position)),
		Rotation:   parent.Rotation.mul(local.Rotation).normalized(),
		ParentNode: parent.ParentNode,
	}
	if parent.HasMatrix || local.HasMatrix {
		combined.Matrix = multiplyAffine(worldAffine(parent), worldAffine(local))
		combined.HasMatrix = true
		combined.Position = affinePoint(combined.Matrix, Vector3{})
	}
	return combined
}

func parentDirection(parent worldTransform, direction Vector3) Vector3 {
	if parent.HasMatrix {
		return normalizeVector(affineVector(parent.Matrix, direction))
	}
	return parent.Rotation.rotate(direction)
}

func addVectors(left, right Vector3) Vector3 {
	return Vector3{
		X: left.X + right.X,
		Y: left.Y + right.Y,
		Z: left.Z + right.Z,
	}
}

func quaternionFromEuler(rotation Euler) quaternion {
	qx := axisAngleQuaternion(Vector3{X: 1}, rotation.X)
	qy := axisAngleQuaternion(Vector3{Y: 1}, rotation.Y)
	qz := axisAngleQuaternion(Vector3{Z: 1}, rotation.Z)
	return qz.mul(qy).mul(qx).normalized()
}

func axisAngleQuaternion(axis Vector3, angle float64) quaternion {
	if angle == 0 {
		return quaternion{W: 1}
	}
	half := angle / 2
	sine := det.Sin(half)
	return quaternion{
		X: float64(axis.X * sine),
		Y: float64(axis.Y * sine),
		Z: float64(axis.Z * sine),
		W: det.Cos(half),
	}
}

func (q quaternion) normalized() quaternion {
	length := math.Sqrt((float64(q.X * q.X)) + (float64(q.Y * q.Y)) + (float64(q.Z * q.Z)) + (float64(q.W * q.W)))
	if length == 0 {
		return quaternion{W: 1}
	}
	return quaternion{
		X: q.X / length,
		Y: q.Y / length,
		Z: q.Z / length,
		W: q.W / length,
	}
}

func (q quaternion) conjugate() quaternion {
	return quaternion{X: -q.X, Y: -q.Y, Z: -q.Z, W: q.W}
}

func (q quaternion) mul(other quaternion) quaternion {
	return quaternion{
		X: (float64(q.W * other.X)) + (float64(q.X * other.W)) + (float64(q.Y * other.Z)) - (float64(q.Z * other.Y)),
		Y: (float64(q.W * other.Y)) - (float64(q.X * other.Z)) + (float64(q.Y * other.W)) + (float64(q.Z * other.X)),
		Z: (float64(q.W * other.Z)) + (float64(q.X * other.Y)) - (float64(q.Y * other.X)) + (float64(q.Z * other.W)),
		W: (float64(q.W * other.W)) - (float64(q.X * other.X)) - (float64(q.Y * other.Y)) - (float64(q.Z * other.Z)),
	}
}

func (q quaternion) rotate(vector Vector3) Vector3 {
	point := quaternion{X: vector.X, Y: vector.Y, Z: vector.Z}
	result := q.mul(point).mul(q.conjugate())
	return Vector3{X: result.X, Y: result.Y, Z: result.Z}
}

func eulerFromQuaternion(q quaternion) Euler {
	q = q.normalized()
	m00 := 1 - (2 * ((float64(q.Y * q.Y)) + (float64(q.Z * q.Z))))
	m10 := 2 * ((float64(q.X * q.Y)) + (float64(q.Z * q.W)))
	m20 := 2 * ((float64(q.X * q.Z)) - (float64(q.Y * q.W)))
	m21 := 2 * ((float64(q.Y * q.Z)) + (float64(q.X * q.W)))
	m22 := 1 - (2 * ((float64(q.X * q.X)) + (float64(q.Y * q.Y))))
	m01 := 2 * ((float64(q.X * q.Y)) - (float64(q.Z * q.W)))
	m11 := 1 - (2 * ((float64(q.X * q.X)) + (float64(q.Z * q.Z))))

	y := det.Asin(clamp(-m20, -1, 1))
	cosY := det.Cos(y)
	if math.Abs(cosY) > 1e-9 {
		return Euler{
			X: det.Atan2(m21, m22),
			Y: y,
			Z: det.Atan2(m10, m00),
		}
	}
	return Euler{
		X: 0,
		Y: y,
		Z: det.Atan2(-m01, m11),
	}
}

func clamp(value, min, max float64) float64 {
	if value < min {
		return min
	}
	if value > max {
		return max
	}
	return value
}

func setString(target map[string]any, name, value string) {
	value = strings.TrimSpace(value)
	if target == nil || name == "" || value == "" {
		return
	}
	target[name] = value
}

func setInt(target map[string]any, name string, value int) {
	if target == nil || name == "" || value == 0 {
		return
	}
	target[name] = value
}

func setBool(target map[string]any, name string, value *bool) {
	if target == nil || name == "" || value == nil {
		return
	}
	target[name] = *value
}

func setNumeric(target map[string]any, name string, value float64) {
	if target == nil || name == "" || value == 0 {
		return
	}
	target[name] = value
}

func setNumericPtr(target map[string]any, name string, value *float64) {
	if target == nil || name == "" || value == nil {
		return
	}
	target[name] = *value
}

func nonNegativeFloatPtr(value *float64) *float64 {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) {
		return nil
	}
	next := *value
	if next < 0 {
		next = 0
	}
	return &next
}

func nonNegativeIntPtr(value *int) *int {
	if value == nil {
		return nil
	}
	next := *value
	if next < 0 {
		next = 0
	}
	return &next
}

func mapFloat64(value any) float64 {
	switch current := value.(type) {
	case float64:
		return current
	case float32:
		return float64(current)
	case int:
		return float64(current)
	case int64:
		return float64(current)
	case int32:
		return float64(current)
	default:
		return 0
	}
}

func mapFloat64OK(value any) (float64, bool) {
	switch current := value.(type) {
	case float64:
		return current, true
	case float32:
		return float64(current), true
	case int:
		return float64(current), true
	case int64:
		return float64(current), true
	case int32:
		return float64(current), true
	default:
		return 0, false
	}
}

func mapStringValue(value any) (string, bool) {
	text, ok := value.(string)
	if !ok {
		return "", false
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return "", false
	}
	return text, true
}

func mapBool(value any) (bool, bool) {
	current, ok := value.(bool)
	if !ok {
		return false, false
	}
	return current, true
}

func mapInt(value any) int {
	switch current := value.(type) {
	case int:
		return current
	case int64:
		return int(current)
	case int32:
		return int(current)
	case float64:
		return int(current)
	case float32:
		return int(current)
	default:
		return 0
	}
}

func legacyLinePoints(points []Vector3) []map[string]any {
	if len(points) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(points))
	for _, point := range points {
		out = append(out, map[string]any{
			"x": point.X,
			"y": point.Y,
			"z": point.Z,
		})
	}
	return out
}

func legacyLineSegments(segments [][2]int) [][2]int {
	if len(segments) == 0 {
		return nil
	}
	out := make([][2]int, 0, len(segments))
	for _, segment := range segments {
		if segment[0] < 0 || segment[1] < 0 || segment[0] == segment[1] {
			continue
		}
		out = append(out, segment)
	}
	return out
}

func mapVector3List(value any) []Vector3 {
	switch current := value.(type) {
	case []Vector3:
		if len(current) == 0 {
			return nil
		}
		return append([]Vector3(nil), current...)
	case []map[string]any:
		out := make([]Vector3, 0, len(current))
		for _, item := range current {
			out = append(out, Vector3{
				X: mapFloat64(item["x"]),
				Y: mapFloat64(item["y"]),
				Z: mapFloat64(item["z"]),
			})
		}
		if len(out) == 0 {
			return nil
		}
		return out
	case []any:
		out := make([]Vector3, 0, len(current))
		for _, item := range current {
			entry, ok := item.(map[string]any)
			if !ok {
				continue
			}
			out = append(out, Vector3{
				X: mapFloat64(entry["x"]),
				Y: mapFloat64(entry["y"]),
				Z: mapFloat64(entry["z"]),
			})
		}
		if len(out) == 0 {
			return nil
		}
		return out
	default:
		return nil
	}
}

func mapSegmentPairs(value any) [][2]int {
	switch current := value.(type) {
	case [][2]int:
		if len(current) == 0 {
			return nil
		}
		return append([][2]int(nil), current...)
	case []any:
		out := make([][2]int, 0, len(current))
		for _, item := range current {
			pair, ok := item.([]any)
			if ok && len(pair) >= 2 {
				left := mapInt(pair[0])
				right := mapInt(pair[1])
				if left >= 0 && right >= 0 && left != right {
					out = append(out, [2]int{left, right})
				}
				continue
			}
			typed, ok := item.([2]int)
			if ok && typed[0] >= 0 && typed[1] >= 0 && typed[0] != typed[1] {
				out = append(out, typed)
			}
		}
		if len(out) == 0 {
			return nil
		}
		return out
	default:
		return nil
	}
}

func intString(value int) string {
	// Delegate to strconv.Itoa: the hand-rolled digit builder this used
	// to be allocated a new []byte per digit (via `append([]byte{...},
	// digits...)` which is a fresh slice header + grow each iteration).
	// strconv.Itoa uses a stack-allocated 20-byte scratch buffer and
	// returns a single string — zero heap allocations for non-negative
	// values.
	return strconv.Itoa(value)
}

// resolveMaxPixels normalizes the shadow cap for IR emission. Zero or
// negative values become the default 1024×1024 cap; positive values pass
// through.
func (s Shadows) resolveMaxPixels() int {
	if s.MaxPixels <= 0 {
		return ShadowMaxPixels1024
	}
	return s.MaxPixels
}

func normalizeShadowCascades(cascades int) int {
	if cascades == 0 {
		return 0
	}
	if cascades < 1 {
		return 1
	}
	if cascades > 4 {
		return 4
	}
	return cascades
}

func normalizeShadowSoftness(softness float64) float64 {
	if softness <= 0 || math.IsNaN(softness) || math.IsInf(softness, 0) {
		return 0
	}
	return softness
}
