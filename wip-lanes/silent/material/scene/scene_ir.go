package scene

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"m31labs.dev/gosx/motion"
	"m31labs.dev/gosx/scene/capability"
)

// SceneIRSchema identifies the compatibility SceneIR payload shape when it is
// emitted outside a same-version GoSX server/runtime bundle.
const SceneIRSchema = "gosx.scene3d.ir.v1"

// CompressedArray holds a TurboQuant-compressed float array.
// The client checks for compressed fields first and falls back to raw arrays.
type CompressedArray struct {
	Packed   []byte  `json:"packed"`
	Norm     float32 `json:"norm"`   // min value (scalar quantization floor)
	MaxVal   float32 `json:"maxVal"` // max value (scalar quantization ceiling); MUST NOT be omitempty — an all-zero lane (e.g. a mat4 off-diagonal lane) has maxVal=0, and omitting it makes the JS dequantizer read undefined → step=NaN → NaN transforms.
	Dim      int     `json:"dim"`
	BitWidth int     `json:"bitWidth"`
	Count    int     `json:"count"` // number of original float64 values
}

// SceneIR is the typed lowered scene payload emitted from a Graph before it is
// serialized into the current Scene3D compatibility contract.
//
// SceneIR carries no MarshalJSON method. Every field has a json tag.
// Every PostEffects concrete type also implements json.Marshaler. So
// plain reflection over json.Marshal(ir) emits the wire shape directly.
// This path builds no map[string]any intermediate. The old legacyProps()
// map path cost ~900 interface-boxing allocations per scene marshal.
// See scene.go's Props.LegacyProps for the one remaining caller of that
// map-tree path. It stays, because its exported contract returns a
// map[string]any.
//
// ShaderLib carries deduplicated large shader strings. The hoist covers
// computeParticles[].computeWGSL, objects[].custom*WGSL/customVertex/
// customFragment, points[], instancedMeshes[].cullKernelWGSL, and
// waterSystems[] fields, whenever the same source string appears at
// least twice in the scene. hoistShaderLib runs this pass inside
// MarshalJSON, on a private copy of the struct, right before the
// reflection marshal. It writes the source id directly into the
// struct's *Ref field (for example, ComputeWGSLRef = "sl:...") and
// clears the inline field, so the reflection marshal sees the hoisted
// shape. The JS hydrate path, and
// SceneIR.UnmarshalJSON on the Go side, restore the inline fields
// before any renderer sees them.
type SceneIR struct {
	Schema               string               `json:"schema,omitempty"`
	Groups               []GroupIR            `json:"groups,omitempty"`
	Objects              []ObjectIR           `json:"objects,omitempty"`
	Models               []ModelIR            `json:"models,omitempty"`
	Points               []PointsIR           `json:"points,omitempty"`
	InstancedMeshes      []InstancedMeshIR    `json:"instancedMeshes,omitempty"`
	InstancedGLBMeshes   []InstancedGLBMeshIR `json:"instancedGLBMeshes,omitempty"`
	ComputeParticles     []ComputeParticlesIR `json:"computeParticles,omitempty"`
	ComputeGraphs        []ComputeGraphIR     `json:"computeGraphs,omitempty"`
	Deformables          []DeformableIR       `json:"deformables,omitempty"`
	WaterSystems         []WaterSystemIR      `json:"waterSystems,omitempty"`
	Animations           []AnimationClipIR    `json:"animations,omitempty"`
	Labels               []LabelIR            `json:"labels,omitempty"`
	Sprites              []SpriteIR           `json:"sprites,omitempty"`
	Splats               []SplatIR            `json:"splats,omitempty"`
	Ribbons              []RibbonIR           `json:"ribbons,omitempty"`
	HTML                 []HTMLIR             `json:"html,omitempty"`
	Lights               []LightIR            `json:"lights,omitempty"`
	Environment          EnvironmentIR        `json:"environment,omitzero"`
	PostEffects          []PostEffectIR       `json:"postEffects,omitempty"`
	PostFXMaxPixels      int                  `json:"postFXMaxPixels,omitempty"`
	ShadowMaxPixels      int                  `json:"shadowMaxPixels,omitempty"`
	ShadowAtlas          bool                 `json:"shadowAtlas,omitempty"`
	ShadowAtlasSize      int                  `json:"shadowAtlasSize,omitempty"`
	ShadowAtlasMaxPixels int                  `json:"shadowAtlasMaxPixels,omitempty"`
	// GPUDriven: see Props.GPUDriven (scene/gpu_driven.go). Nil when the scene
	// does not opt in, so the wire carries nothing.
	GPUDriven *GPUDrivenIR `json:"gpuDriven,omitempty"`
	// QualityLadder / QualityStartRung: see Props.QualityLadder and
	// Props.QualityStartRung (scene/quality_ladder.go). Omitted (nil/zero)
	// when no ladder is authored — the client governor's legacy dprCap-tier
	// adaptiveQuality behavior is unchanged in that case.
	QualityLadder    []QualityRungIR `json:"qualityLadder,omitempty"`
	QualityStartRung int             `json:"qualityStartRung,omitempty"`
	// PointQualityGroups: see Props.PointQualityGroups (scene/quality_ladder.go
	// doc / scene.go). Maps a runtime-extracted points-layer name (e.g. a
	// GLB-baked layer) to a QualityRung.LayerGroups tag, for point layers
	// that cannot carry PointsIR.QualityGroup directly.
	PointQualityGroups map[string]string `json:"pointQualityGroups,omitempty"`
	// AdaptiveCooldownMS / AdaptiveSevereCooldownMS / AutoQualityGovernor:
	// see Props.AdaptiveCooldownMS et al. (scene/quality_ladder.go). Set
	// only when the author tuned a governor knob; omitted otherwise so the
	// wire stays byte-identical for unauthored scenes.
	AdaptiveCooldownMS       float64                `json:"adaptiveCooldownMS,omitempty"`
	AdaptiveSevereCooldownMS float64                `json:"adaptiveSevereCooldownMS,omitempty"`
	AutoQualityGovernor      *AutoQualityGovernorIR `json:"autoQualityGovernor,omitempty"`
	// BackendCaps is the honesty-gate verdict: which rendering backends can
	// faithfully render this scene, plus per-backend feature degradations. It
	// is computed once during Props.SceneIR() and ships to the JS runtime.
	BackendCaps *capability.BackendCaps `json:"backendCaps,omitempty"`
	// ShaderLib holds deduplicated shader sources hoisted from inline node
	// fields (computeWGSL, customVertex, customFragment, etc.) when the same
	// source appears ≥2 times. Keys are "sl:<16hex>" content hashes.
	// The JS hydrate path inflates refs back to inline fields before any
	// downstream renderer sees them. Native renderers receive kernels via
	// Config override and may ignore this field.
	ShaderLib map[string]string `json:"shaderLib,omitempty"`
	// ModelTemplates holds the CustomUniforms, ShaderLayout and Attachments
	// that two or more models share, hoisted by marshalWire so a scene of many
	// identical athletes writes them once. Keys are "mt:<16hex>" content hashes;
	// a model names its entry in ModelIR.Template. UnmarshalJSON and the
	// browser's manifest loader restore the fields before any consumer reads
	// the scene. See model_template.go.
	ModelTemplates map[string]ModelTemplateIR `json:"modelTemplates,omitempty"`
	// SpinTracks holds one GenSpin MotionIR Track for every mesh/points node
	// that has a non-zero Spin. This field is populated at lowering time as an
	// in-memory facade over motion core; it is NOT serialised to the wire (JSON
	// serialisation of MotionIR tracks is deferred to Task 1.15+).
	SpinTracks []motion.Track `json:"-"`
	// MotionProgram carries the binary-encoded motion.Timeline for all spin
	// tracks in the scene. It is produced by Graph.SceneIR() from SpinTracks and
	// serialised as base64 in JSON (Go []byte → base64 automatically). Omitted
	// when there is no motion. The JS runtime can call motionLoad() with this
	// payload to drive object rotations.
	MotionProgram []byte `json:"motionProgram,omitempty"`
	// MaterialTracks holds one keyframe MotionIR Track per mesh material-uniform
	// animation (Target.Kind == TargetMaterial, Ref == mesh id). Populated at
	// lowering time as an in-memory facade; NOT serialised to the wire (the
	// encoded form ships via MaterialMotionProgram).
	MaterialTracks []motion.Track `json:"-"`
	// MaterialMotionProgram carries the binary-encoded motion.Timeline for all
	// material-uniform animation tracks in the scene. It is produced by
	// Graph.SceneIR() from MaterialTracks and serialised as base64 in JSON.
	// Omitted when there are no material animations. This is SEPARATE from
	// MotionProgram (transforms) so material packets route independently in the
	// JS runtime.
	MaterialMotionProgram []byte `json:"materialMotionProgram,omitempty"`
}

// InteractionProfileIR declares a named client-side Scene3D interaction
// contract for runtime controls that need to coordinate picking, dragging,
// camera controls, and scene commands.
type InteractionProfileIR struct {
	Profile string `json:"profile,omitempty"`
	Target  string `json:"target,omitempty"`
	Object  string `json:"object,omitempty"`
}

// InstancedGLBMeshIR is the typed compatibility record for one GLB-backed
// instanced mesh batch — one wire node per (src, material) pair.
type InstancedGLBMeshIR struct {
	Detail                      *Detail     `json:"detail,omitempty"`
	ID                          string      `json:"id"`
	Src                         string      `json:"src"`
	MaterialKind                string      `json:"materialKind,omitempty"`
	Color                       string      `json:"color,omitempty"`
	Texture                     string      `json:"texture,omitempty"`
	NormalMap                   string      `json:"normalMap,omitempty"`
	MetalnessMap                string      `json:"metalnessMap,omitempty"`
	RoughnessMap                string      `json:"roughnessMap,omitempty"`
	OcclusionMap                string      `json:"occlusionMap,omitempty"`
	EmissiveMap                 string      `json:"emissiveMap,omitempty"`
	ORMMap                      string      `json:"ormMap,omitempty"`
	HeightMap                   string      `json:"heightMap,omitempty"`
	SpecularIntensityMap        string      `json:"specularIntensityMap,omitempty"`
	SpecularColorMap            string      `json:"specularColorMap,omitempty"`
	DiffuseTransmission         float64     `json:"diffuseTransmission,omitempty"`
	DiffuseTransmissionColor    *[3]float64 `json:"diffuseTransmissionColor,omitempty"`
	DiffuseTransmissionMap      string      `json:"diffuseTransmissionMap,omitempty"`
	DiffuseTransmissionColorMap string      `json:"diffuseTransmissionColorMap,omitempty"`
	NeuralBRDF                  string      `json:"neuralBRDF,omitempty"`
	ParallaxScale               float64     `json:"parallaxScale,omitempty"`
	Opacity                     *float64    `json:"opacity,omitempty"`
	Emissive                    *float64    `json:"emissive,omitempty"`
	EmissiveColor               *[3]float64 `json:"emissiveColor,omitempty"`
	NormalScale                 *float64    `json:"normalScale,omitempty"`
	OcclusionStrength           *float64    `json:"occlusionStrength,omitempty"`
	AlphaCutoff                 AlphaCutoff `json:"alphaCutoff,omitzero"`
	BlendMode                   string      `json:"blendMode,omitempty"`
	Roughness                   float64     `json:"roughness,omitempty"`
	Metalness                   float64     `json:"metalness,omitempty"`
	SpecularIntensity           *float64    `json:"specularIntensity,omitempty"`
	SpecularColor               *[3]float64 `json:"specularColor,omitempty"`
	IOR                         *float64    `json:"ior,omitempty"`
	CustomVertex                string      `json:"customVertex,omitempty"`
	CustomFragment              string      `json:"customFragment,omitempty"`
	CustomVertexWGSL            string      `json:"customVertexWGSL,omitempty"`
	CustomFragmentWGSL          string      `json:"customFragmentWGSL,omitempty"`
	SpecularFragmentGLSL        string      `json:"specularFragmentGLSL,omitempty"`
	SpecularFragmentWGSL        string      `json:"specularFragmentWGSL,omitempty"`
	// *Ref fields replace their inline source when SceneIR hoists repeated shaders.
	CustomVertexRef         string               `json:"customVertexRef,omitempty"`
	CustomFragmentRef       string               `json:"customFragmentRef,omitempty"`
	CustomVertexWGSLRef     string               `json:"customVertexWGSLRef,omitempty"`
	CustomFragmentWGSLRef   string               `json:"customFragmentWGSLRef,omitempty"`
	SpecularFragmentGLSLRef string               `json:"specularFragmentGLSLRef,omitempty"`
	SpecularFragmentWGSLRef string               `json:"specularFragmentWGSLRef,omitempty"`
	CustomUniforms          map[string]any       `json:"customUniforms,omitempty"`
	ShaderBackend           string               `json:"shaderBackend,omitempty"`
	ShaderLayout            map[string]any       `json:"shaderLayout,omitempty"`
	ShaderSource            string               `json:"shaderSource,omitempty"`
	ShaderSourceFiles       map[string]string    `json:"shaderSourceFiles,omitempty"`
	Clearcoat               float64              `json:"clearcoat,omitempty"`
	ClearcoatRoughness      float64              `json:"clearcoatRoughness,omitempty"`
	ClearcoatMap            string               `json:"clearcoatMap,omitempty"`
	ClearcoatRoughnessMap   string               `json:"clearcoatRoughnessMap,omitempty"`
	ClearcoatNormalMap      string               `json:"clearcoatNormalMap,omitempty"`
	ClearcoatNormalScale    *float64             `json:"clearcoatNormalScale,omitempty"`
	Sheen                   float64              `json:"sheen,omitempty"`
	SheenColor              *[3]float64          `json:"sheenColor,omitempty"`
	SheenRoughness          *float64             `json:"sheenRoughness,omitempty"`
	SheenColorMap           string               `json:"sheenColorMap,omitempty"`
	SheenRoughnessMap       string               `json:"sheenRoughnessMap,omitempty"`
	Transmission            float64              `json:"transmission,omitempty"`
	TransmissionMap         string               `json:"transmissionMap,omitempty"`
	Dispersion              float64              `json:"dispersion,omitempty"`
	Subsurface              float64              `json:"subsurface,omitempty"`
	Thickness               float64              `json:"thickness,omitempty"`
	ThicknessMap            string               `json:"thicknessMap,omitempty"`
	SpecularAA              *GeometricSpecularAA `json:"specularAA,omitempty"`
	AttenuationDistance     float64              `json:"attenuationDistance,omitempty"`
	AttenuationColor        *[3]float64          `json:"attenuationColor,omitempty"`
	Iridescence             float64              `json:"iridescence,omitempty"`
	IridescenceIOR          *float64             `json:"iridescenceIOR,omitempty"`
	IridescenceThicknessMin *float64             `json:"iridescenceThicknessMin,omitempty"`
	IridescenceThicknessMax *float64             `json:"iridescenceThicknessMax,omitempty"`
	IridescenceThicknessMap string               `json:"iridescenceThicknessMap,omitempty"`
	IridescenceMap          string               `json:"iridescenceMap,omitempty"`
	Anisotropy              float64              `json:"anisotropy,omitempty"`
	AnisotropyRotation      float64              `json:"anisotropyRotation,omitempty"`
	AnisotropyMap           string               `json:"anisotropyMap,omitempty"`
	RenderPass              string               `json:"renderPass,omitempty"`
	Wireframe               *bool                `json:"wireframe,omitempty"`
	DoubleSided             *bool                `json:"doubleSided,omitempty"`
	RimColor                *[3]float64          `json:"rimColor,omitempty"`
	RimPower                float64              `json:"rimPower,omitempty"`
	RimStrength             float64              `json:"rimStrength,omitempty"`
	Instances               []MeshInstanceIR     `json:"instances"`
	Pickable                *bool                `json:"pickable,omitempty"`
	Visible                 *bool                `json:"visible,omitempty"`
	Static                  *bool                `json:"static,omitempty"`
	// SharedAppearance opts corresponding primitives into one shared renderer
	// appearance across instances. It does not merge different GLB primitives.
	SharedAppearance bool `json:"sharedAppearance,omitempty"`
	// ParentNode names the scene node whose world matrix carries the batch;
	// see InstancedGLBMesh.ParentNode.
	ParentNode string `json:"parentNode,omitempty"`
	// CastShadow asks the renderer to draw the batch into shadow passes; see
	// InstancedGLBMesh.CastShadow.
	CastShadow bool `json:"castShadow,omitempty"`
	// Palette lists the distinct instance colours of the batch, in first-use
	// order. MeshInstanceIR.Tint indexes it, 1-based.
	Palette []string `json:"palette,omitempty"`
}

// MeshInstanceIR holds the per-instance transform data for InstancedGLBMeshIR.
type MeshInstanceIR struct {
	Animation     string    `json:"animation,omitempty"`
	AnimationTime float64   `json:"animationTime,omitempty"`
	AnimationLoop bool      `json:"animationLoop,omitempty"`
	ID            string    `json:"id,omitempty"`
	X             float64   `json:"x,omitempty"`
	Y             float64   `json:"y,omitempty"`
	Z             float64   `json:"z,omitempty"`
	ScaleX        float64   `json:"scaleX,omitempty"`
	ScaleY        float64   `json:"scaleY,omitempty"`
	ScaleZ        float64   `json:"scaleZ,omitempty"`
	RotationX     float64   `json:"rotationX,omitempty"`
	RotationY     float64   `json:"rotationY,omitempty"`
	RotationZ     float64   `json:"rotationZ,omitempty"`
	ParentMatrix  []float64 `json:"parentMatrix,omitempty"`
	// Tint is a 1-based index into the batch's Palette; 0 means untinted.
	Tint int `json:"tint,omitempty"`
}

// ObjectIR is the typed compatibility record for one lowered scene object.
type ObjectIR struct {
	ParentNode string `json:"parentNode,omitempty"`
	// VerticesURL references immutable MeshVertices JSON served by GeometryAssets.
	VerticesURL          string      `json:"verticesURL,omitempty"`
	Detail               *Detail     `json:"detail,omitempty"`
	ID                   string      `json:"id"`
	Kind                 string      `json:"kind"`
	Size                 float64     `json:"size,omitempty"`
	Width                float64     `json:"width,omitempty"`
	Height               float64     `json:"height,omitempty"`
	Depth                float64     `json:"depth,omitempty"`
	Radius               float64     `json:"radius,omitempty"`
	Segments             int         `json:"segments,omitempty"`
	LineSegments         [][2]int    `json:"lineSegments,omitempty"`
	LineWidth            float64     `json:"lineWidth,omitempty"`
	RadiusTop            float64     `json:"radiusTop,omitempty"`
	RadiusBottom         float64     `json:"radiusBottom,omitempty"`
	Tube                 float64     `json:"tube,omitempty"`
	RadialSegments       int         `json:"radialSegments,omitempty"`
	TubularSegments      int         `json:"tubularSegments,omitempty"`
	MaterialKind         string      `json:"materialKind,omitempty"`
	Color                string      `json:"color,omitempty"`
	Texture              string      `json:"texture,omitempty"`
	Opacity              *float64    `json:"opacity,omitempty"`
	Emissive             *float64    `json:"emissive,omitempty"`
	EmissiveColor        *[3]float64 `json:"emissiveColor,omitempty"`
	NormalScale          *float64    `json:"normalScale,omitempty"`
	OcclusionStrength    *float64    `json:"occlusionStrength,omitempty"`
	BlendMode            string      `json:"blendMode,omitempty"`
	RenderPass           string      `json:"renderPass,omitempty"`
	Wireframe            *bool       `json:"wireframe,omitempty"`
	DoubleSided          *bool       `json:"doubleSided,omitempty"`
	LineDash             *bool       `json:"lineDash,omitempty"`
	DashSize             float64     `json:"dashSize,omitempty"`
	GapSize              float64     `json:"gapSize,omitempty"`
	CustomVertex         string      `json:"customVertex,omitempty"`
	CustomFragment       string      `json:"customFragment,omitempty"`
	CustomVertexWGSL     string      `json:"customVertexWGSL,omitempty"`
	CustomFragmentWGSL   string      `json:"customFragmentWGSL,omitempty"`
	SpecularFragmentGLSL string      `json:"specularFragmentGLSL,omitempty"`
	SpecularFragmentWGSL string      `json:"specularFragmentWGSL,omitempty"`
	// *Ref fields replace their counterparts when hoisted into SceneIR.ShaderLib.
	CustomVertexRef         string            `json:"customVertexRef,omitempty"`
	CustomFragmentRef       string            `json:"customFragmentRef,omitempty"`
	CustomVertexWGSLRef     string            `json:"customVertexWGSLRef,omitempty"`
	CustomFragmentWGSLRef   string            `json:"customFragmentWGSLRef,omitempty"`
	SpecularFragmentGLSLRef string            `json:"specularFragmentGLSLRef,omitempty"`
	SpecularFragmentWGSLRef string            `json:"specularFragmentWGSLRef,omitempty"`
	CustomUniforms          map[string]any    `json:"customUniforms,omitempty"`
	ShaderBackend           string            `json:"shaderBackend,omitempty"`
	ShaderLayout            map[string]any    `json:"shaderLayout,omitempty"`
	ShaderSource            string            `json:"shaderSource,omitempty"`
	ShaderSourceFiles       map[string]string `json:"shaderSourceFiles,omitempty"`
	Pickable                *bool             `json:"pickable,omitempty"`
	Interactive             bool              `json:"interactive,omitempty"`
	Label                   string            `json:"label,omitempty"`
	InteractiveOrder        int               `json:"interactiveOrder,omitempty"`
	Visible                 *bool             `json:"visible,omitempty"`
	Selected                bool              `json:"selected,omitempty"`
	// GizmoRing marks a TransformControls rotate-mode ring helper mesh; see
	// scene.Mesh.GizmoRing and Props.GizmoInputSignal.
	GizmoRing bool `json:"gizmoRing,omitempty"`
	// GizmoHelper / GizmoFormMode: see scene.Mesh.GizmoHelper and
	// scene.Mesh.GizmoFormMode.
	GizmoHelper   bool   `json:"gizmoHelper,omitempty"`
	GizmoFormMode string `json:"gizmoFormMode,omitempty"`
	// QualityGroup: see scene.Mesh.QualityGroup and QualityRung.LayerGroups
	// (scene/quality_ladder.go). Empty means unconditionally visible.
	QualityGroup                string               `json:"qualityGroup,omitempty"`
	OutlineColor                string               `json:"outlineColor,omitempty"`
	OutlineWidth                float64              `json:"outlineWidth,omitempty"`
	CastShadow                  bool                 `json:"castShadow,omitempty"`
	ReceiveShadow               bool                 `json:"receiveShadow,omitempty"`
	PlanarReflection            *bool                `json:"planarReflection,omitempty"`
	StaticShadow                bool                 `json:"staticShadow,omitempty"`
	DepthWrite                  *bool                `json:"depthWrite,omitempty"`
	Overlay                     string               `json:"overlay,omitempty"`
	OverlayOrder                int                  `json:"overlayOrder,omitempty"`
	Roughness                   float64              `json:"roughness,omitempty"`
	Metalness                   float64              `json:"metalness,omitempty"`
	Clearcoat                   float64              `json:"clearcoat,omitempty"`
	ClearcoatRoughness          float64              `json:"clearcoatRoughness,omitempty"`
	ClearcoatMap                string               `json:"clearcoatMap,omitempty"`
	ClearcoatRoughnessMap       string               `json:"clearcoatRoughnessMap,omitempty"`
	ClearcoatNormalMap          string               `json:"clearcoatNormalMap,omitempty"`
	ClearcoatNormalScale        *float64             `json:"clearcoatNormalScale,omitempty"`
	Sheen                       float64              `json:"sheen,omitempty"`
	SheenColor                  *[3]float64          `json:"sheenColor,omitempty"`
	SheenRoughness              *float64             `json:"sheenRoughness,omitempty"`
	SheenColorMap               string               `json:"sheenColorMap,omitempty"`
	SheenRoughnessMap           string               `json:"sheenRoughnessMap,omitempty"`
	Transmission                float64              `json:"transmission,omitempty"`
	TransmissionMap             string               `json:"transmissionMap,omitempty"`
	Dispersion                  float64              `json:"dispersion,omitempty"`
	Subsurface                  float64              `json:"subsurface,omitempty"`
	Thickness                   float64              `json:"thickness,omitempty"`
	ThicknessMap                string               `json:"thicknessMap,omitempty"`
	SpecularAA                  *GeometricSpecularAA `json:"specularAA,omitempty"`
	AttenuationDistance         float64              `json:"attenuationDistance,omitempty"`
	AttenuationColor            *[3]float64          `json:"attenuationColor,omitempty"`
	Iridescence                 float64              `json:"iridescence,omitempty"`
	IridescenceIOR              *float64             `json:"iridescenceIOR,omitempty"`
	IridescenceThicknessMin     *float64             `json:"iridescenceThicknessMin,omitempty"`
	IridescenceThicknessMax     *float64             `json:"iridescenceThicknessMax,omitempty"`
	IridescenceThicknessMap     string               `json:"iridescenceThicknessMap,omitempty"`
	IridescenceMap              string               `json:"iridescenceMap,omitempty"`
	Anisotropy                  float64              `json:"anisotropy,omitempty"`
	AnisotropyRotation          float64              `json:"anisotropyRotation,omitempty"`
	AnisotropyMap               string               `json:"anisotropyMap,omitempty"`
	SpecularIntensity           *float64             `json:"specularIntensity,omitempty"`
	SpecularColor               *[3]float64          `json:"specularColor,omitempty"`
	IOR                         *float64             `json:"ior,omitempty"`
	NormalMap                   string               `json:"normalMap,omitempty"`
	RoughnessMap                string               `json:"roughnessMap,omitempty"`
	MetalnessMap                string               `json:"metalnessMap,omitempty"`
	OcclusionMap                string               `json:"occlusionMap,omitempty"`
	ORMMap                      string               `json:"ormMap,omitempty"`
	HeightMap                   string               `json:"heightMap,omitempty"`
	SpecularIntensityMap        string               `json:"specularIntensityMap,omitempty"`
	SpecularColorMap            string               `json:"specularColorMap,omitempty"`
	DiffuseTransmission         float64              `json:"diffuseTransmission,omitempty"`
	DiffuseTransmissionColor    *[3]float64          `json:"diffuseTransmissionColor,omitempty"`
	DiffuseTransmissionMap      string               `json:"diffuseTransmissionMap,omitempty"`
	DiffuseTransmissionColorMap string               `json:"diffuseTransmissionColorMap,omitempty"`
	NeuralBRDF                  string               `json:"neuralBRDF,omitempty"`
	ParallaxScale               float64              `json:"parallaxScale,omitempty"`
	EmissiveMap                 string               `json:"emissiveMap,omitempty"`
	AlphaCutoff                 AlphaCutoff          `json:"alphaCutoff,omitzero"`
	// RimColor/RimPower/RimStrength: see StandardMaterial. Off by default.
	RimColor           *[3]float64                `json:"rimColor,omitempty"`
	RimPower           float64                    `json:"rimPower,omitempty"`
	RimStrength        float64                    `json:"rimStrength,omitempty"`
	TextureDescriptors MaterialTextureDescriptors `json:"textureDescriptors,omitzero"`
	LODGroup           string                     `json:"lodGroup,omitempty"`
	LODLevel           int                        `json:"lodLevel,omitempty"`
	LODMinDistance     float64                    `json:"lodMinDistance,omitempty"`
	LODMaxDistance     float64                    `json:"lodMaxDistance,omitempty"`
	X                  float64                    `json:"x,omitempty"`
	Y                  float64                    `json:"y,omitempty"`
	Z                  float64                    `json:"z,omitempty"`
	RotationX          float64                    `json:"rotationX,omitempty"`
	RotationY          float64                    `json:"rotationY,omitempty"`
	RotationZ          float64                    `json:"rotationZ,omitempty"`
	ScaleX             float64                    `json:"scaleX,omitempty"`
	ScaleY             float64                    `json:"scaleY,omitempty"`
	ScaleZ             float64                    `json:"scaleZ,omitempty"`
	ParentMatrix       []float64                  `json:"parentMatrix,omitempty"`
	SpinX              float64                    `json:"spinX,omitempty"`
	SpinY              float64                    `json:"spinY,omitempty"`
	SpinZ              float64                    `json:"spinZ,omitempty"`
	ShiftX             float64                    `json:"shiftX,omitempty"`
	ShiftY             float64                    `json:"shiftY,omitempty"`
	ShiftZ             float64                    `json:"shiftZ,omitempty"`
	DriftSpeed         float64                    `json:"driftSpeed,omitempty"`
	DriftPhase         float64                    `json:"driftPhase,omitempty"`
	Transition         TransitionIR               `json:"transition,omitzero"`
	InState            map[string]any             `json:"inState,omitempty"`
	OutState           map[string]any             `json:"outState,omitempty"`
	Live               []string                   `json:"live,omitempty"`
	Vertices           *MeshVertices              `json:"vertices,omitempty"`

	// Points holds the polyline vertices of a line object. It sits last
	// on purpose: a wrapper struct used to shadow it, which pushed
	// "points" to the end of the object record. Keeping the field last
	// keeps the wire bytes byte-identical without the wrapper.
	//
	// LinePoints, not []Vector3, because a polyline vertex must keep a
	// zero coordinate on the wire and Vector3 drops it. See LinePoints.
	Points LinePoints `json:"points,omitempty"`
}

// ModelIR is the typed compatibility record for one scene model instance.
type ModelIR struct {
	ObjectIR
	Src                string             `json:"src,omitempty"`
	PreviewSrc         string             `json:"previewSrc,omitempty"`
	FullSrc            string             `json:"fullSrc,omitempty"`
	Progressive        bool               `json:"progressive,omitempty"`
	ScaleX             float64            `json:"scaleX,omitempty"`
	ScaleY             float64            `json:"scaleY,omitempty"`
	ScaleZ             float64            `json:"scaleZ,omitempty"`
	Bounds             float64            `json:"bounds,omitempty"`
	Fit                string             `json:"fit,omitempty"`
	FitAlign           string             `json:"fitAlign,omitempty"`
	Static             *bool              `json:"static,omitempty"`
	Animation          string             `json:"animation,omitempty"`
	AnimationSeq       string             `json:"animationSeq,omitempty"`
	AnimationSpeed     *float64           `json:"animationSpeed,omitempty"`
	AnimationWeight    *float64           `json:"animationWeight,omitempty"`
	AnimationFadeInMS  *int               `json:"animationFadeInMS,omitempty"`
	AnimationFadeOutMS *int               `json:"animationFadeOutMS,omitempty"`
	Loop               *bool              `json:"loop,omitempty"`
	ClipSampled        bool               `json:"clipSampled,omitempty"`
	RootMotion         bool               `json:"rootMotion,omitempty"`
	MorphWeights       map[string]float64 `json:"morphWeights,omitempty"`
	Attachments        []AttachmentIR     `json:"attachments,omitempty"`
	JointScales        map[string]float64 `json:"jointScales,omitempty"`
	// Template names an entry in SceneIR.ModelTemplates whose CustomUniforms,
	// ShaderLayout and Attachments this model shares. It is a wire form only:
	// marshalWire sets it on a private copy and UnmarshalJSON clears it after
	// restoring the fields, so no consumer of a decoded SceneIR sees it.
	Template string `json:"template,omitempty"`
}

// MarshalJSON emits both the embedded ObjectIR fields AND the ModelIR
// local fields. Without this method, Go's method promotion would dispatch
// json.Marshal(modelIR) to ObjectIR.MarshalJSON — which only emits the
// ObjectIR half and silently drops src/scale/static/model animation fields.
// The symptom is a Scene3D typed-spread test that
// expects "src" in the runtime head missing it entirely.
//
// It keeps the type-alias trick: alias ObjectIR to shed any method set,
// then flatten both halves into one struct literal. ObjectIR.Points is
// last within ObjectIR and marshals itself through LinePoints, so the
// wire keeps "points" between the object fields and "src" without a
// shadow field here.
//
// The method also normalizes: it trims the fit strings and clamps the
// animation numbers to non-negative. Callers can build a ModelIR by
// hand, so the normalization has to stay at the marshal boundary.
func (m ModelIR) MarshalJSON() ([]byte, error) {
	type objectAlias ObjectIR
	type modelWire struct {
		objectAlias
		Src                string             `json:"src,omitempty"`
		PreviewSrc         string             `json:"previewSrc,omitempty"`
		FullSrc            string             `json:"fullSrc,omitempty"`
		Progressive        bool               `json:"progressive,omitempty"`
		ScaleX             float64            `json:"scaleX,omitempty"`
		ScaleY             float64            `json:"scaleY,omitempty"`
		ScaleZ             float64            `json:"scaleZ,omitempty"`
		Bounds             float64            `json:"bounds,omitempty"`
		Fit                string             `json:"fit,omitempty"`
		FitAlign           string             `json:"fitAlign,omitempty"`
		Static             *bool              `json:"static,omitempty"`
		Animation          string             `json:"animation,omitempty"`
		AnimationSeq       string             `json:"animationSeq,omitempty"`
		AnimationSpeed     *float64           `json:"animationSpeed,omitempty"`
		AnimationWeight    *float64           `json:"animationWeight,omitempty"`
		AnimationFadeInMS  *int               `json:"animationFadeInMS,omitempty"`
		AnimationFadeOutMS *int               `json:"animationFadeOutMS,omitempty"`
		Loop               *bool              `json:"loop,omitempty"`
		ClipSampled        bool               `json:"clipSampled,omitempty"`
		RootMotion         bool               `json:"rootMotion,omitempty"`
		MorphWeights       map[string]float64 `json:"morphWeights,omitempty"`
		Attachments        []AttachmentIR     `json:"attachments,omitempty"`
		JointScales        map[string]float64 `json:"jointScales,omitempty"`
		Template           string             `json:"template,omitempty"`
	}
	return json.Marshal(modelWire{
		objectAlias:        objectAlias(m.ObjectIR),
		Src:                m.Src,
		PreviewSrc:         strings.TrimSpace(m.PreviewSrc),
		FullSrc:            strings.TrimSpace(m.FullSrc),
		Progressive:        m.Progressive,
		ScaleX:             m.ScaleX,
		ScaleY:             m.ScaleY,
		ScaleZ:             m.ScaleZ,
		Bounds:             m.Bounds,
		Fit:                strings.TrimSpace(m.Fit),
		FitAlign:           strings.TrimSpace(m.FitAlign),
		Static:             m.Static,
		Animation:          m.Animation,
		AnimationSeq:       m.AnimationSeq,
		AnimationSpeed:     nonNegativeFloatPtr(m.AnimationSpeed),
		AnimationWeight:    nonNegativeFloatPtr(m.AnimationWeight),
		AnimationFadeInMS:  nonNegativeIntPtr(m.AnimationFadeInMS),
		AnimationFadeOutMS: nonNegativeIntPtr(m.AnimationFadeOutMS),
		Loop:               m.Loop,
		ClipSampled:        m.ClipSampled,
		RootMotion:         m.RootMotion,
		MorphWeights:       finiteMorphWeights(m.MorphWeights),
		Attachments:        m.Attachments,
		JointScales:        positiveJointScales(m.JointScales),
		Template:           m.Template,
	})
}

// LabelIR is the typed compatibility record for one lowered scene label.
type LabelIR struct {
	ParentNode  string         `json:"parentNode,omitempty"`
	ID          string         `json:"id"`
	Text        string         `json:"text"`
	ClassName   string         `json:"className,omitempty"`
	X           float64        `json:"x,omitempty"`
	Y           float64        `json:"y,omitempty"`
	Z           float64        `json:"z,omitempty"`
	Priority    float64        `json:"priority,omitempty"`
	ShiftX      float64        `json:"shiftX,omitempty"`
	ShiftY      float64        `json:"shiftY,omitempty"`
	ShiftZ      float64        `json:"shiftZ,omitempty"`
	DriftSpeed  float64        `json:"driftSpeed,omitempty"`
	DriftPhase  float64        `json:"driftPhase,omitempty"`
	MaxWidth    float64        `json:"maxWidth,omitempty"`
	MaxLines    int            `json:"maxLines,omitempty"`
	Overflow    string         `json:"overflow,omitempty"`
	Font        string         `json:"font,omitempty"`
	LineHeight  float64        `json:"lineHeight,omitempty"`
	Color       string         `json:"color,omitempty"`
	Background  string         `json:"background,omitempty"`
	BorderColor string         `json:"borderColor,omitempty"`
	OffsetX     float64        `json:"offsetX,omitempty"`
	OffsetY     float64        `json:"offsetY,omitempty"`
	AnchorX     float64        `json:"anchorX,omitempty"`
	AnchorY     float64        `json:"anchorY,omitempty"`
	Collision   string         `json:"collision,omitempty"`
	Occlude     bool           `json:"occlude,omitempty"`
	WhiteSpace  string         `json:"whiteSpace,omitempty"`
	TextAlign   string         `json:"textAlign,omitempty"`
	Transition  TransitionIR   `json:"transition,omitzero"`
	InState     map[string]any `json:"inState,omitempty"`
	OutState    map[string]any `json:"outState,omitempty"`
	Live        []string       `json:"live,omitempty"`
}

// SpriteIR is the typed compatibility record for one projected sprite overlay.
type SpriteIR struct {
	ParentNode string         `json:"parentNode,omitempty"`
	ID         string         `json:"id"`
	Src        string         `json:"src"`
	ClassName  string         `json:"className,omitempty"`
	X          float64        `json:"x,omitempty"`
	Y          float64        `json:"y,omitempty"`
	Z          float64        `json:"z,omitempty"`
	Priority   float64        `json:"priority,omitempty"`
	ShiftX     float64        `json:"shiftX,omitempty"`
	ShiftY     float64        `json:"shiftY,omitempty"`
	ShiftZ     float64        `json:"shiftZ,omitempty"`
	DriftSpeed float64        `json:"driftSpeed,omitempty"`
	DriftPhase float64        `json:"driftPhase,omitempty"`
	Width      float64        `json:"width,omitempty"`
	Height     float64        `json:"height,omitempty"`
	Scale      float64        `json:"scale,omitempty"`
	Opacity    float64        `json:"opacity,omitempty"`
	OffsetX    float64        `json:"offsetX,omitempty"`
	OffsetY    float64        `json:"offsetY,omitempty"`
	AnchorX    float64        `json:"anchorX,omitempty"`
	AnchorY    float64        `json:"anchorY,omitempty"`
	Occlude    bool           `json:"occlude,omitempty"`
	Fit        string         `json:"fit,omitempty"`
	Transition TransitionIR   `json:"transition,omitzero"`
	InState    map[string]any `json:"inState,omitempty"`
	OutState   map[string]any `json:"outState,omitempty"`
	Live       []string       `json:"live,omitempty"`
}

// HTMLIR is the typed compatibility record for one DOM-backed scene overlay.
type HTMLIR struct {
	ParentNode       string       `json:"parentNode,omitempty"`
	ID               string       `json:"id"`
	Target           string       `json:"target,omitempty"`
	Mode             string       `json:"mode,omitempty"`
	Perspective      bool         `json:"perspective,omitempty"`
	HTML             string       `json:"html"`
	ClassName        string       `json:"className,omitempty"`
	Fallback         string       `json:"fallback,omitempty"`
	FallbackReason   string       `json:"fallbackReason,omitempty"`
	TextureKey       string       `json:"textureKey,omitempty"`
	TextureWidth     int          `json:"textureWidth,omitempty"`
	TextureHeight    int          `json:"textureHeight,omitempty"`
	MaxTexturePixels int          `json:"maxTexturePixels,omitempty"`
	SurfaceWidth     float64      `json:"surfaceWidth,omitempty"`
	SurfaceHeight    float64      `json:"surfaceHeight,omitempty"`
	X                float64      `json:"x,omitempty"`
	Y                float64      `json:"y,omitempty"`
	Z                float64      `json:"z,omitempty"`
	RotationX        float64      `json:"rotationX,omitempty"`
	RotationY        float64      `json:"rotationY,omitempty"`
	RotationZ        float64      `json:"rotationZ,omitempty"`
	SpinX            float64      `json:"spinX,omitempty"`
	SpinY            float64      `json:"spinY,omitempty"`
	SpinZ            float64      `json:"spinZ,omitempty"`
	Priority         float64      `json:"priority,omitempty"`
	ShiftX           float64      `json:"shiftX,omitempty"`
	ShiftY           float64      `json:"shiftY,omitempty"`
	ShiftZ           float64      `json:"shiftZ,omitempty"`
	DriftSpeed       float64      `json:"driftSpeed,omitempty"`
	DriftPhase       float64      `json:"driftPhase,omitempty"`
	Width            float64      `json:"width,omitempty"`
	Height           float64      `json:"height,omitempty"`
	Scale            float64      `json:"scale,omitempty"`
	Opacity          float64      `json:"opacity,omitempty"`
	OffsetX          float64      `json:"offsetX,omitempty"`
	OffsetY          float64      `json:"offsetY,omitempty"`
	AnchorX          float64      `json:"anchorX,omitempty"`
	AnchorY          float64      `json:"anchorY,omitempty"`
	Occlude          bool         `json:"occlude,omitempty"`
	PointerEvents    string       `json:"pointerEvents,omitempty"`
	Transition       TransitionIR `json:"transition,omitzero"`
	Live             []string     `json:"live,omitempty"`
}

// LightIR is the typed compatibility record for one lowered scene light.
type LightIR struct {
	ParentNode     string         `json:"parentNode,omitempty"`
	ID             string         `json:"id"`
	Kind           string         `json:"kind"`
	Color          string         `json:"color,omitempty"`
	GroundColor    string         `json:"groundColor,omitempty"`
	Intensity      float64        `json:"intensity,omitempty"`
	X              float64        `json:"x,omitempty"`
	Y              float64        `json:"y,omitempty"`
	Z              float64        `json:"z,omitempty"`
	DirectionX     float64        `json:"directionX,omitempty"`
	DirectionY     float64        `json:"directionY,omitempty"`
	DirectionZ     float64        `json:"directionZ,omitempty"`
	Angle          float64        `json:"angle,omitempty"`
	Penumbra       float64        `json:"penumbra,omitempty"`
	Range          float64        `json:"range,omitempty"`
	Decay          float64        `json:"decay,omitempty"`
	Width          float64        `json:"width,omitempty"`
	Height         float64        `json:"height,omitempty"`
	Coefficients   []Vector3      `json:"coefficients,omitempty"`
	CastShadow     bool           `json:"castShadow,omitempty"`
	ShadowBias     float64        `json:"shadowBias,omitempty"`
	ShadowSize     int            `json:"shadowSize,omitempty"`
	ShadowCascades int            `json:"shadowCascades,omitempty"`
	ShadowSoftness float64        `json:"shadowSoftness,omitempty"`
	ShadowDistance float64        `json:"shadowDistance,omitempty"`
	Transition     TransitionIR   `json:"transition,omitzero"`
	InState        map[string]any `json:"inState,omitempty"`
	OutState       map[string]any `json:"outState,omitempty"`
	Live           []string       `json:"live,omitempty"`
}

// PointsGeneratorIR is the wire form of scene.PointsGenerator: a procedural
// recipe that replaces the expanded positions and sizes arrays on the wire.
//
// Centre and extent are flattened to scalars rather than nested vectors to
// keep the descriptor a single small object. Values are emitted already
// normalised (kind, stride and size exponent resolved), so the payload is
// self-describing and does not depend on the client agreeing about defaults.
//
// See client/js/bootstrap-src/11b-scene-points-generate.ts for the expander
// and scene/points_generator.go for the determinism contract.
type PointsGeneratorIR struct {
	Kind       string  `json:"kind"`
	Seed       int     `json:"seed,omitempty"`
	Stride     int     `json:"stride,omitempty"`
	OffsetX    int     `json:"offsetX,omitempty"`
	OffsetY    int     `json:"offsetY,omitempty"`
	OffsetZ    int     `json:"offsetZ,omitempty"`
	OffsetSize int     `json:"offsetSize,omitempty"`
	CenterX    float64 `json:"centerX,omitempty"`
	CenterY    float64 `json:"centerY,omitempty"`
	CenterZ    float64 `json:"centerZ,omitempty"`
	ExtentX    float64 `json:"extentX,omitempty"`
	ExtentY    float64 `json:"extentY,omitempty"`
	ExtentZ    float64 `json:"extentZ,omitempty"`
	SizeMin    float64 `json:"sizeMin,omitempty"`
	SizeMax    float64 `json:"sizeMax,omitempty"`
	SizeExp    float64 `json:"sizeExp,omitempty"`
}

// PointsIR is the typed compatibility record for one lowered particle system.
type PointsIR struct {
	ParentNode          string            `json:"parentNode,omitempty"`
	ID                  string            `json:"id"`
	Count               int               `json:"count"`
	Positions           []float64         `json:"positions,omitempty"`
	Sizes               []float64         `json:"sizes,omitempty"`
	Colors              []string          `json:"colors,omitempty"`
	Color               string            `json:"color,omitempty"`
	Style               string            `json:"style,omitempty"`
	Size                float64           `json:"size,omitempty"`
	MinPixelSize        float64           `json:"minPixelSize,omitempty"`
	MaxPixelSize        float64           `json:"maxPixelSize,omitempty"`
	Opacity             float64           `json:"opacity,omitempty"`
	BlendMode           string            `json:"blendMode,omitempty"`
	DepthWrite          *bool             `json:"depthWrite,omitempty"`
	Attenuation         bool              `json:"attenuation,omitempty"`
	X                   float64           `json:"x,omitempty"`
	Y                   float64           `json:"y,omitempty"`
	Z                   float64           `json:"z,omitempty"`
	RotationX           float64           `json:"rotationX,omitempty"`
	RotationY           float64           `json:"rotationY,omitempty"`
	RotationZ           float64           `json:"rotationZ,omitempty"`
	ParentMatrix        []float64         `json:"parentMatrix,omitempty"`
	SpinX               float64           `json:"spinX,omitempty"`
	SpinY               float64           `json:"spinY,omitempty"`
	SpinZ               float64           `json:"spinZ,omitempty"`
	CompressedPositions []CompressedArray `json:"compressedPositions,omitempty"`
	CompressedSizes     []CompressedArray `json:"compressedSizes,omitempty"`
	PreviewPositions    []CompressedArray `json:"previewPositions,omitempty"`
	PreviewSizes        []CompressedArray `json:"previewSizes,omitempty"`
	PositionStride      int               `json:"positionStride,omitempty"`
	// Generator carries a procedural recipe in place of Positions/Sizes. The
	// client expands it at mount into the identical arrays. Nil means the
	// layer ships explicit arrays, exactly as before.
	Generator *PointsGeneratorIR `json:"generator,omitempty"`
	// Authored shader material fields — same envelope as ObjectIR.
	CustomVertex            string            `json:"customVertex,omitempty"`
	CustomFragment          string            `json:"customFragment,omitempty"`
	CustomVertexWGSL        string            `json:"customVertexWGSL,omitempty"`
	CustomFragmentWGSL      string            `json:"customFragmentWGSL,omitempty"`
	SpecularFragmentGLSL    string            `json:"specularFragmentGLSL,omitempty"`
	SpecularFragmentWGSL    string            `json:"specularFragmentWGSL,omitempty"`
	CustomVertexRef         string            `json:"customVertexRef,omitempty"`
	CustomFragmentRef       string            `json:"customFragmentRef,omitempty"`
	CustomVertexWGSLRef     string            `json:"customVertexWGSLRef,omitempty"`
	CustomFragmentWGSLRef   string            `json:"customFragmentWGSLRef,omitempty"`
	SpecularFragmentGLSLRef string            `json:"specularFragmentGLSLRef,omitempty"`
	SpecularFragmentWGSLRef string            `json:"specularFragmentWGSLRef,omitempty"`
	CustomUniforms          map[string]any    `json:"customUniforms,omitempty"`
	ShaderBackend           string            `json:"shaderBackend,omitempty"`
	ShaderLayout            map[string]any    `json:"shaderLayout,omitempty"`
	ShaderSource            string            `json:"shaderSource,omitempty"`
	ShaderSourceFiles       map[string]string `json:"shaderSourceFiles,omitempty"`
	Transition              TransitionIR      `json:"transition,omitzero"`
	InState                 map[string]any    `json:"inState,omitempty"`
	OutState                map[string]any    `json:"outState,omitempty"`
	Live                    []string          `json:"live,omitempty"`
	// QualityGroup: see scene.Points.QualityGroup and QualityRung.LayerGroups
	// (scene/quality_ladder.go). Empty means unconditionally visible.
	QualityGroup string `json:"qualityGroup,omitempty"`
}

// InstancedMeshIR is the typed compatibility record for one instanced mesh.
type InstancedMeshIR struct {
	// ParentNode names a retained group or scene node carrying this batch.
	ParentNode      string        `json:"parentNode,omitempty"`
	Detail          *Detail       `json:"detail,omitempty"`
	ID              string        `json:"id"`
	Count           int           `json:"count"`
	Kind            string        `json:"kind"`
	Size            float64       `json:"size,omitempty"`
	Width           float64       `json:"width,omitempty"`
	Height          float64       `json:"height,omitempty"`
	Depth           float64       `json:"depth,omitempty"`
	Radius          float64       `json:"radius,omitempty"`
	RadiusTop       float64       `json:"radiusTop,omitempty"`
	RadiusBottom    float64       `json:"radiusBottom,omitempty"`
	Tube            float64       `json:"tube,omitempty"`
	Segments        int           `json:"segments,omitempty"`
	RadialSegments  int           `json:"radialSegments,omitempty"`
	TubularSegments int           `json:"tubularSegments,omitempty"`
	Vertices        *MeshVertices `json:"vertices,omitempty"`
	// VerticesURL references immutable MeshVertices JSON served by
	// GeometryAssets, in place of Vertices (see Props.GeometryAssets).
	VerticesURL                 string                     `json:"verticesURL,omitempty"`
	MaterialKind                string                     `json:"materialKind,omitempty"`
	Color                       string                     `json:"color,omitempty"`
	Texture                     string                     `json:"texture,omitempty"`
	Opacity                     *float64                   `json:"opacity,omitempty"`
	Emissive                    *float64                   `json:"emissive,omitempty"`
	EmissiveColor               *[3]float64                `json:"emissiveColor,omitempty"`
	NormalScale                 *float64                   `json:"normalScale,omitempty"`
	OcclusionStrength           *float64                   `json:"occlusionStrength,omitempty"`
	BlendMode                   string                     `json:"blendMode,omitempty"`
	RenderPass                  string                     `json:"renderPass,omitempty"`
	Wireframe                   *bool                      `json:"wireframe,omitempty"`
	DoubleSided                 *bool                      `json:"doubleSided,omitempty"`
	DepthWrite                  *bool                      `json:"depthWrite,omitempty"`
	Roughness                   float64                    `json:"roughness,omitempty"`
	Metalness                   float64                    `json:"metalness,omitempty"`
	Clearcoat                   float64                    `json:"clearcoat,omitempty"`
	ClearcoatRoughness          float64                    `json:"clearcoatRoughness,omitempty"`
	ClearcoatMap                string                     `json:"clearcoatMap,omitempty"`
	ClearcoatRoughnessMap       string                     `json:"clearcoatRoughnessMap,omitempty"`
	ClearcoatNormalMap          string                     `json:"clearcoatNormalMap,omitempty"`
	ClearcoatNormalScale        *float64                   `json:"clearcoatNormalScale,omitempty"`
	Sheen                       float64                    `json:"sheen,omitempty"`
	SheenColor                  *[3]float64                `json:"sheenColor,omitempty"`
	SheenRoughness              *float64                   `json:"sheenRoughness,omitempty"`
	SheenColorMap               string                     `json:"sheenColorMap,omitempty"`
	SheenRoughnessMap           string                     `json:"sheenRoughnessMap,omitempty"`
	Transmission                float64                    `json:"transmission,omitempty"`
	TransmissionMap             string                     `json:"transmissionMap,omitempty"`
	Dispersion                  float64                    `json:"dispersion,omitempty"`
	Subsurface                  float64                    `json:"subsurface,omitempty"`
	Thickness                   float64                    `json:"thickness,omitempty"`
	ThicknessMap                string                     `json:"thicknessMap,omitempty"`
	SpecularAA                  *GeometricSpecularAA       `json:"specularAA,omitempty"`
	AttenuationDistance         float64                    `json:"attenuationDistance,omitempty"`
	AttenuationColor            *[3]float64                `json:"attenuationColor,omitempty"`
	Iridescence                 float64                    `json:"iridescence,omitempty"`
	IridescenceIOR              *float64                   `json:"iridescenceIOR,omitempty"`
	IridescenceThicknessMin     *float64                   `json:"iridescenceThicknessMin,omitempty"`
	IridescenceThicknessMax     *float64                   `json:"iridescenceThicknessMax,omitempty"`
	IridescenceThicknessMap     string                     `json:"iridescenceThicknessMap,omitempty"`
	IridescenceMap              string                     `json:"iridescenceMap,omitempty"`
	RimColor                    *[3]float64                `json:"rimColor,omitempty"`
	RimPower                    float64                    `json:"rimPower,omitempty"`
	RimStrength                 float64                    `json:"rimStrength,omitempty"`
	Anisotropy                  float64                    `json:"anisotropy,omitempty"`
	AnisotropyRotation          float64                    `json:"anisotropyRotation,omitempty"`
	AnisotropyMap               string                     `json:"anisotropyMap,omitempty"`
	SpecularIntensity           *float64                   `json:"specularIntensity,omitempty"`
	SpecularColor               *[3]float64                `json:"specularColor,omitempty"`
	IOR                         *float64                   `json:"ior,omitempty"`
	NormalMap                   string                     `json:"normalMap,omitempty"`
	RoughnessMap                string                     `json:"roughnessMap,omitempty"`
	MetalnessMap                string                     `json:"metalnessMap,omitempty"`
	OcclusionMap                string                     `json:"occlusionMap,omitempty"`
	ORMMap                      string                     `json:"ormMap,omitempty"`
	HeightMap                   string                     `json:"heightMap,omitempty"`
	SpecularIntensityMap        string                     `json:"specularIntensityMap,omitempty"`
	SpecularColorMap            string                     `json:"specularColorMap,omitempty"`
	DiffuseTransmission         float64                    `json:"diffuseTransmission,omitempty"`
	DiffuseTransmissionColor    *[3]float64                `json:"diffuseTransmissionColor,omitempty"`
	DiffuseTransmissionMap      string                     `json:"diffuseTransmissionMap,omitempty"`
	DiffuseTransmissionColorMap string                     `json:"diffuseTransmissionColorMap,omitempty"`
	NeuralBRDF                  string                     `json:"neuralBRDF,omitempty"`
	ParallaxScale               float64                    `json:"parallaxScale,omitempty"`
	EmissiveMap                 string                     `json:"emissiveMap,omitempty"`
	AlphaCutoff                 AlphaCutoff                `json:"alphaCutoff,omitzero"`
	TextureDescriptors          MaterialTextureDescriptors `json:"textureDescriptors,omitzero"`
	CustomVertex                string                     `json:"customVertex,omitempty"`
	CustomFragment              string                     `json:"customFragment,omitempty"`
	CustomVertexWGSL            string                     `json:"customVertexWGSL,omitempty"`
	CustomFragmentWGSL          string                     `json:"customFragmentWGSL,omitempty"`
	SpecularFragmentGLSL        string                     `json:"specularFragmentGLSL,omitempty"`
	SpecularFragmentWGSL        string                     `json:"specularFragmentWGSL,omitempty"`
	CustomUniforms              map[string]any             `json:"customUniforms,omitempty"`
	ShaderBackend               string                     `json:"shaderBackend,omitempty"`
	ShaderLayout                map[string]any             `json:"shaderLayout,omitempty"`
	ShaderSource                string                     `json:"shaderSource,omitempty"`
	ShaderSourceFiles           map[string]string          `json:"shaderSourceFiles,omitempty"`
	Transforms                  []float64                  `json:"transforms"`
	Colors                      []string                   `json:"colors,omitempty"`
	Attributes                  map[string][]float64       `json:"attributes,omitempty"`
	Pickable                    *bool                      `json:"pickable,omitempty"`
	CastShadow                  bool                       `json:"castShadow,omitempty"`
	ReceiveShadow               bool                       `json:"receiveShadow,omitempty"`
	Overlay                     string                     `json:"overlay,omitempty"`
	OverlayOrder                int                        `json:"overlayOrder,omitempty"`
	CompressedTransforms        []CompressedArray          `json:"compressedTransforms,omitempty"`
	PreviewTransforms           []CompressedArray          `json:"previewTransforms,omitempty"`
	TransformStride             int                        `json:"transformStride,omitempty"`
	Transition                  TransitionIR               `json:"transition,omitzero"`
	InState                     map[string]any             `json:"inState,omitempty"`
	OutState                    map[string]any             `json:"outState,omitempty"`
	Live                        []string                   `json:"live,omitempty"`

	// Optional Elio GPU cull kernel carried through the scene payload.
	// CullKernelWGSL is the inline WGSL source; CullKernelWGSLRef replaces it
	// when the kernel has been hoisted into SceneIR.ShaderLib by applyShaderLib.
	// The JS hydrate path inflates CullKernelWGSLRef back to CullKernelWGSL
	// before downstream renderers see it.
	CullKernelWGSL    string  `json:"cullKernelWGSL,omitempty"`
	CullKernelWGSLRef string  `json:"cullKernelWGSLRef,omitempty"`
	CullKernelEntry   string  `json:"cullKernelEntry,omitempty"`
	CullRadius        float64 `json:"cullRadius,omitempty"`
	CullBackend       string  `json:"cullBackend,omitempty"`

	// LOD bands from Scatter (scene/scatter.go). The browser draws a banded
	// record only while the camera distance to (X, Y, Z) lies in
	// [LODMinDistance, LODMaxDistance); a zero maximum has no far limit.
	// Records without LODGroup always draw.
	LODGroup       string  `json:"lodGroup,omitempty"`
	LODLevel       int     `json:"lodLevel,omitempty"`
	LODMinDistance float64 `json:"lodMinDistance,omitempty"`
	LODMaxDistance float64 `json:"lodMaxDistance,omitempty"`
	X              float64 `json:"x,omitempty"`
	Y              float64 `json:"y,omitempty"`
	Z              float64 `json:"z,omitempty"`
	// Wind sways the batch's vertices under Environment.Wind (scene/wind.go).
	Wind *InstancedWindIR `json:"wind,omitempty"`
}

// InstancedWindIR is the per-batch sway: Sway 0..1 scales the shared wind,
// and a vertex's weight grows from 0 at the instance origin to 1 at Height
// meters above it (instance space, before scale).
type InstancedWindIR struct {
	Sway   float64 `json:"sway"`
	Height float64 `json:"height"`
}

// ComputeParticlesIR is the typed compatibility record for one GPU particle system.
type ComputeParticlesIR struct {
	ParentNode string             `json:"parentNode,omitempty"`
	ID         string             `json:"id"`
	Count      int                `json:"count"`
	Emitter    ParticleEmitterIR  `json:"emitter"`
	Forces     []ParticleForceIR  `json:"forces,omitempty"`
	Material   ParticleMaterialIR `json:"material"`
	Bounds     float64            `json:"bounds,omitempty"`
	Transition TransitionIR       `json:"transition,omitzero"`
	InState    map[string]any     `json:"inState,omitempty"`
	OutState   map[string]any     `json:"outState,omitempty"`
	Live       []string           `json:"live,omitempty"`

	// Optional Elio/custom kernel override carried through the scene payload.
	ComputeWGSL    string `json:"computeWGSL,omitempty"`
	ComputeEntry   string `json:"computeEntry,omitempty"`
	ComputeBackend string `json:"computeBackend,omitempty"`
	// ComputeWGSLRef replaces ComputeWGSL when the kernel source has been
	// hoisted into SceneIR.ShaderLib. The JS hydrate path inflates this back
	// to ComputeWGSL before downstream renderers see it.
	ComputeWGSLRef string `json:"computeWGSLRef,omitempty"`

	// Optional authored render-pass shader override — same envelope as ObjectIR.
	RenderVertex            string            `json:"renderVertex,omitempty"`
	RenderFragment          string            `json:"renderFragment,omitempty"`
	RenderVertexWGSL        string            `json:"renderVertexWGSL,omitempty"`
	RenderFragmentWGSL      string            `json:"renderFragmentWGSL,omitempty"`
	RenderVertexRef         string            `json:"renderVertexRef,omitempty"`
	RenderFragmentRef       string            `json:"renderFragmentRef,omitempty"`
	RenderVertexWGSLRef     string            `json:"renderVertexWGSLRef,omitempty"`
	RenderFragmentWGSLRef   string            `json:"renderFragmentWGSLRef,omitempty"`
	RenderUniforms          map[string]any    `json:"renderUniforms,omitempty"`
	RenderShaderBackend     string            `json:"renderShaderBackend,omitempty"`
	RenderShaderLayout      map[string]any    `json:"renderShaderLayout,omitempty"`
	RenderShaderSource      string            `json:"renderShaderSource,omitempty"`
	RenderShaderSourceFiles map[string]string `json:"renderShaderSourceFiles,omitempty"`
}

// WaterSystemIR declares a GPU heightfield water simulation and its optical
// render-pass inputs. It is intentionally shaped after jeantimex/threejs-water:
// a ping-pong heightmap, seeded drops, dynamic pool bounds, and caustic /
// reflection / refraction consumers.
type WaterSystemIR struct {
	ID                          string                           `json:"id"`
	InteractionProfile          string                           `json:"interactionProfile,omitempty"`
	InteractionTarget           string                           `json:"interactionTarget,omitempty"`
	InteractionObject           string                           `json:"interactionObject,omitempty"`
	Resolution                  int                              `json:"resolution,omitempty"`
	SurfaceResolution           int                              `json:"surfaceResolution,omitempty"`
	SurfaceMeshResolution       int                              `json:"surfaceMeshResolution,omitempty"`
	PoolShape                   string                           `json:"poolShape,omitempty"`
	PoolWidth                   float64                          `json:"poolWidth,omitempty"`
	PoolHeight                  float64                          `json:"poolHeight,omitempty"`
	PoolLength                  float64                          `json:"poolLength,omitempty"`
	RenderPool                  *bool                            `json:"renderPool,omitempty"`
	CornerRadius                float64                          `json:"cornerRadius,omitempty"`
	WaveSpeed                   float64                          `json:"waveSpeed,omitempty"`
	Damping                     float64                          `json:"damping,omitempty"`
	NormalScale                 float64                          `json:"normalScale,omitempty"`
	SeedDrops                   int                              `json:"seedDrops,omitempty"`
	DropRadius                  float64                          `json:"dropRadius,omitempty"`
	DropStrength                float64                          `json:"dropStrength,omitempty"`
	DropEventID                 int                              `json:"dropEventID,omitempty"`
	DropX                       float64                          `json:"dropX,omitempty"`
	DropZ                       float64                          `json:"dropZ,omitempty"`
	DropEventRadius             float64                          `json:"dropEventRadius,omitempty"`
	DropEventStrength           float64                          `json:"dropEventStrength,omitempty"`
	TileTexture                 string                           `json:"tileTexture,omitempty"`
	CubeMap                     string                           `json:"cubeMap,omitempty"`
	ShallowColor                string                           `json:"shallowColor,omitempty"`
	DeepColor                   string                           `json:"deepColor,omitempty"`
	AboveWaterColorR            float64                          `json:"aboveWaterColorR,omitempty"`
	AboveWaterColorG            float64                          `json:"aboveWaterColorG,omitempty"`
	AboveWaterColorB            float64                          `json:"aboveWaterColorB,omitempty"`
	CausticsResolution          int                              `json:"causticsResolution,omitempty"`
	ObjectTextureResolution     int                              `json:"objectTextureResolution,omitempty"`
	ObjectTextureResolutionMode string                           `json:"objectTextureResolutionMode,omitempty"`
	ObjectTexturePixelBudget    int                              `json:"objectTexturePixelBudget,omitempty"`
	ObjectShadowResolution      int                              `json:"objectShadowResolution,omitempty"`
	Caustics                    bool                             `json:"caustics,omitempty"`
	Reflection                  bool                             `json:"reflection,omitempty"`
	Refraction                  bool                             `json:"refraction,omitempty"`
	Paused                      bool                             `json:"paused,omitempty"`
	FollowCamera                bool                             `json:"followCamera,omitempty"`
	LightDirectionX             float64                          `json:"lightDirectionX,omitempty"`
	LightDirectionY             float64                          `json:"lightDirectionY,omitempty"`
	LightDirectionZ             float64                          `json:"lightDirectionZ,omitempty"`
	ActiveObject                string                           `json:"activeObject,omitempty"`
	ObjectKind                  string                           `json:"objectKind,omitempty"`
	ObjectX                     float64                          `json:"objectX,omitempty"`
	ObjectY                     float64                          `json:"objectY,omitempty"`
	ObjectZ                     float64                          `json:"objectZ,omitempty"`
	ObjectPreviousSet           bool                             `json:"objectPreviousSet,omitempty"`
	ObjectPreviousX             float64                          `json:"objectPreviousX,omitempty"`
	ObjectPreviousY             float64                          `json:"objectPreviousY,omitempty"`
	ObjectPreviousZ             float64                          `json:"objectPreviousZ,omitempty"`
	ObjectRadius                float64                          `json:"objectRadius,omitempty"`
	ObjectHalfSizeX             float64                          `json:"objectHalfSizeX,omitempty"`
	ObjectHalfSizeY             float64                          `json:"objectHalfSizeY,omitempty"`
	ObjectHalfSizeZ             float64                          `json:"objectHalfSizeZ,omitempty"`
	ObjectDriftX                float64                          `json:"objectDriftX,omitempty"`
	ObjectDriftY                float64                          `json:"objectDriftY,omitempty"`
	ObjectDriftZ                float64                          `json:"objectDriftZ,omitempty"`
	ObjectBobAmplitude          float64                          `json:"objectBobAmplitude,omitempty"`
	ObjectBobSpeed              float64                          `json:"objectBobSpeed,omitempty"`
	ObjectDisplacementScale     float64                          `json:"objectDisplacementScale,omitempty"`
	ObjectDisplacementSpheres   []WaterDisplacementSphereIR      `json:"objectDisplacementSpheres,omitempty"`
	ObjectDisplacementEvents    []WaterObjectDisplacementEventIR `json:"objectDisplacementEvents,omitempty"`
	ComputeBackend              string                           `json:"computeBackend,omitempty"`
	MaterialBackend             string                           `json:"materialBackend,omitempty"`
	ComputeSource               string                           `json:"computeSource,omitempty"`
	MaterialSource              string                           `json:"materialSource,omitempty"`
	ComputeSourceFiles          map[string]string                `json:"computeSourceFiles,omitempty"`
	MaterialSourceFiles         map[string]string                `json:"materialSourceFiles,omitempty"`
	SeedWGSL                    string                           `json:"seedWGSL,omitempty"`
	DropWGSL                    string                           `json:"dropWGSL,omitempty"`
	DisplacementWGSL            string                           `json:"displacementWGSL,omitempty"`
	SimulationWGSL              string                           `json:"simulationWGSL,omitempty"`
	NormalWGSL                  string                           `json:"normalWGSL,omitempty"`
	CausticsWGSL                string                           `json:"causticsWGSL,omitempty"`
	PoolVertexWGSL              string                           `json:"poolVertexWGSL,omitempty"`
	PoolFragmentWGSL            string                           `json:"poolFragmentWGSL,omitempty"`
	// PoolSelenaWGSL is the Selena-emitted, single combined vertex+fragment
	// WGSL module for the pool render pass, compiled from the .selena source
	// and consumed by the generic descriptor-driven Selena WebGPU render path.
	// It is the sole primary WGSL source for this pass; PoolVertexWGSL /
	// PoolFragmentWGSL above are legacy JSON fields kept for wire-format
	// compatibility but are never populated (the hand-written WGSL trees they
	// once carried have been deleted) and are ignored by the WebGPU path. The
	// host binding descriptor for this module is the existing
	// ShaderDescriptors["pool"] entry (Selena's bindings.Layout is
	// backend-agnostic, so the descriptor compiled alongside the GLSL/GLES pool
	// shader already matches this WGSL's @group/@binding layout).
	PoolSelenaWGSL               string `json:"poolSelenaWGSL,omitempty"`
	SurfaceVertexWGSL            string `json:"surfaceVertexWGSL,omitempty"`
	SurfaceFragmentWGSL          string `json:"surfaceFragmentWGSL,omitempty"`
	SurfaceBelowFragmentWGSL     string `json:"surfaceBelowFragmentWGSL,omitempty"`
	ObjectShadowWGSL             string `json:"objectShadowWGSL,omitempty"`
	ObjectMeshShadowVertexWGSL   string `json:"objectMeshShadowVertexWGSL,omitempty"`
	ObjectMeshShadowFragmentWGSL string `json:"objectMeshShadowFragmentWGSL,omitempty"`
	// SurfaceSelenaWGSL..ObjectMeshShadowSelenaWGSL generalize PoolSelenaWGSL
	// above to the remaining migrated render passes (see scene.WaterSystem for
	// the full comment).
	SurfaceSelenaWGSL          string `json:"surfaceSelenaWGSL,omitempty"`
	SurfaceBelowSelenaWGSL     string `json:"surfaceBelowSelenaWGSL,omitempty"`
	CausticsSelenaWGSL         string `json:"causticsSelenaWGSL,omitempty"`
	ObjectShadowSelenaWGSL     string `json:"objectShadowSelenaWGSL,omitempty"`
	CompoundShadowSelenaWGSL   string `json:"compoundShadowSelenaWGSL,omitempty"`
	ObjectMeshShadowSelenaWGSL string `json:"objectMeshShadowSelenaWGSL,omitempty"`
	// SeedSelenaWGSL..NormalSelenaWGSL are the Selena-emitted single @compute
	// WGSL modules for the five feedback simulation kernels, compiled from the
	// .selena source and consumed by the generic descriptor-driven Selena
	// feedback-compute WebGPU path (getSelenaComputePipeline/
	// createSelenaComputeBindGroup in 16a-scene-webgpu.js). They are the sole
	// primary WGSL source for these kernels; SeedWGSL/DropWGSL/
	// DisplacementWGSL/SimulationWGSL/NormalWGSL above are legacy JSON fields
	// kept for wire-format compatibility but are never populated and are
	// ignored by the WebGPU path. The host binding descriptor for each is the
	// existing ShaderDescriptors[<key>] entry (compiled alongside the
	// GLSL/GLES kernel from the same .selena source; Selena's bindings.Layout
	// is backend-agnostic).
	SeedSelenaWGSL                  string `json:"seedSelenaWGSL,omitempty"`
	DropSelenaWGSL                  string `json:"dropSelenaWGSL,omitempty"`
	DisplacementSelenaWGSL          string `json:"displacementSelenaWGSL,omitempty"`
	SimulationSelenaWGSL            string `json:"simulationSelenaWGSL,omitempty"`
	NormalSelenaWGSL                string `json:"normalSelenaWGSL,omitempty"`
	DisplacementWGSLRef             string `json:"displacementWGSLRef,omitempty"`
	SeedWGSLRef                     string `json:"seedWGSLRef,omitempty"`
	DropWGSLRef                     string `json:"dropWGSLRef,omitempty"`
	SimulationWGSLRef               string `json:"simulationWGSLRef,omitempty"`
	NormalWGSLRef                   string `json:"normalWGSLRef,omitempty"`
	CausticsWGSLRef                 string `json:"causticsWGSLRef,omitempty"`
	PoolVertexWGSLRef               string `json:"poolVertexWGSLRef,omitempty"`
	PoolFragmentWGSLRef             string `json:"poolFragmentWGSLRef,omitempty"`
	SurfaceVertexWGSLRef            string `json:"surfaceVertexWGSLRef,omitempty"`
	SurfaceFragmentWGSLRef          string `json:"surfaceFragmentWGSLRef,omitempty"`
	SurfaceBelowFragmentWGSLRef     string `json:"surfaceBelowFragmentWGSLRef,omitempty"`
	ObjectShadowWGSLRef             string `json:"objectShadowWGSLRef,omitempty"`
	ObjectMeshShadowVertexWGSLRef   string `json:"objectMeshShadowVertexWGSLRef,omitempty"`
	ObjectMeshShadowFragmentWGSLRef string `json:"objectMeshShadowFragmentWGSLRef,omitempty"`

	// Selena-compiled GLSL/GLES slots. Each authored .selena material/kernel
	// compiles to GLSL (WebGL1) + GLES (WebGL2) + WGSL (WebGPU, the
	// *SelenaWGSL slots above) plus a backend-agnostic host binding descriptor
	// (ShaderDescriptors); these GLSL/GLES slots feed the WebGL/WebGL2 water
	// fallback and are ignored by the WebGPU path, which consumes the
	// *SelenaWGSL slots instead. The legacy hand-written *WGSL slots above
	// (PoolVertexWGSL, SeedWGSL, etc.) have been retired and are never
	// populated; if a *SelenaWGSL module is unexpectedly missing at runtime,
	// the JS client falls back to its builtin SCENE_WATER_*_SOURCE constants
	// (see 16a-scene-webgpu.js), not these slots.
	//
	// Each authored Selena material compiles to a vertex+fragment pair per
	// backend (unlike WGSL, which carries a single combined module): the GLSL
	// target emits GLSL ES 1.00 (WebGL1: `attribute`/`varying`) and the GLES
	// target emits GLSL ES 3.00 (WebGL2: `#version 300 es`, `in`/`out`). The
	// feedback simulation kernels (seed/drop/displacement/simulation/normal)
	// compile to a fullscreen vertex + a sim fragment for the ping-pong pass.
	SeedVertexGLSL           string `json:"seedVertexGLSL,omitempty"`
	SeedFragmentGLSL         string `json:"seedFragmentGLSL,omitempty"`
	SeedVertexGLES           string `json:"seedVertexGLES,omitempty"`
	SeedFragmentGLES         string `json:"seedFragmentGLES,omitempty"`
	DropVertexGLSL           string `json:"dropVertexGLSL,omitempty"`
	DropFragmentGLSL         string `json:"dropFragmentGLSL,omitempty"`
	DropVertexGLES           string `json:"dropVertexGLES,omitempty"`
	DropFragmentGLES         string `json:"dropFragmentGLES,omitempty"`
	DisplacementVertexGLSL   string `json:"displacementVertexGLSL,omitempty"`
	DisplacementFragmentGLSL string `json:"displacementFragmentGLSL,omitempty"`
	DisplacementVertexGLES   string `json:"displacementVertexGLES,omitempty"`
	DisplacementFragmentGLES string `json:"displacementFragmentGLES,omitempty"`
	SimulationVertexGLSL     string `json:"simulationVertexGLSL,omitempty"`
	SimulationFragmentGLSL   string `json:"simulationFragmentGLSL,omitempty"`
	SimulationVertexGLES     string `json:"simulationVertexGLES,omitempty"`
	SimulationFragmentGLES   string `json:"simulationFragmentGLES,omitempty"`
	NormalVertexGLSL         string `json:"normalVertexGLSL,omitempty"`
	NormalFragmentGLSL       string `json:"normalFragmentGLSL,omitempty"`
	NormalVertexGLES         string `json:"normalVertexGLES,omitempty"`
	NormalFragmentGLES       string `json:"normalFragmentGLES,omitempty"`
	CausticsVertexGLSL       string `json:"causticsVertexGLSL,omitempty"`
	CausticsFragmentGLSL     string `json:"causticsFragmentGLSL,omitempty"`
	CausticsVertexGLES       string `json:"causticsVertexGLES,omitempty"`
	CausticsFragmentGLES     string `json:"causticsFragmentGLES,omitempty"`
	PoolVertexGLSL           string `json:"poolVertexGLSL,omitempty"`
	PoolFragmentGLSL         string `json:"poolFragmentGLSL,omitempty"`
	PoolVertexGLES           string `json:"poolVertexGLES,omitempty"`
	PoolFragmentGLES         string `json:"poolFragmentGLES,omitempty"`
	SurfaceVertexGLSL        string `json:"surfaceVertexGLSL,omitempty"`
	SurfaceFragmentGLSL      string `json:"surfaceFragmentGLSL,omitempty"`
	SurfaceVertexGLES        string `json:"surfaceVertexGLES,omitempty"`
	SurfaceFragmentGLES      string `json:"surfaceFragmentGLES,omitempty"`
	SurfaceBelowVertexGLSL   string `json:"surfaceBelowVertexGLSL,omitempty"`
	SurfaceBelowFragmentGLSL string `json:"surfaceBelowFragmentGLSL,omitempty"`
	SurfaceBelowVertexGLES   string `json:"surfaceBelowVertexGLES,omitempty"`
	SurfaceBelowFragmentGLES string `json:"surfaceBelowFragmentGLES,omitempty"`
	ObjectShadowVertexGLSL   string `json:"objectShadowVertexGLSL,omitempty"`
	ObjectShadowFragmentGLSL string `json:"objectShadowFragmentGLSL,omitempty"`
	ObjectShadowVertexGLES   string `json:"objectShadowVertexGLES,omitempty"`
	ObjectShadowFragmentGLES string `json:"objectShadowFragmentGLES,omitempty"`
	// CompoundShadow* are the WebGL2-only compound-object (TorusKnot/Duck)
	// footprint shadow pass (compound-shadow.sel), an additive parallel that
	// handles the objectKind >= 2.5 case ObjectShadow* cannot express (a
	// fullscreen pass over up to 32 proxy displacement spheres). The WebGPU
	// path renders compound shadows via its own mesh-shadow RTT and ignores
	// these.
	CompoundShadowVertexGLSL     string `json:"compoundShadowVertexGLSL,omitempty"`
	CompoundShadowFragmentGLSL   string `json:"compoundShadowFragmentGLSL,omitempty"`
	CompoundShadowVertexGLES     string `json:"compoundShadowVertexGLES,omitempty"`
	CompoundShadowFragmentGLES   string `json:"compoundShadowFragmentGLES,omitempty"`
	ObjectMeshShadowVertexGLSL   string `json:"objectMeshShadowVertexGLSL,omitempty"`
	ObjectMeshShadowFragmentGLSL string `json:"objectMeshShadowFragmentGLSL,omitempty"`
	ObjectMeshShadowVertexGLES   string `json:"objectMeshShadowVertexGLES,omitempty"`
	ObjectMeshShadowFragmentGLES string `json:"objectMeshShadowFragmentGLES,omitempty"`
	ObjectMaterialVertexGLSL     string `json:"objectMaterialVertexGLSL,omitempty"`
	ObjectMaterialFragmentGLSL   string `json:"objectMaterialFragmentGLSL,omitempty"`
	ObjectMaterialVertexGLES     string `json:"objectMaterialVertexGLES,omitempty"`
	ObjectMaterialFragmentGLES   string `json:"objectMaterialFragmentGLES,omitempty"`
	DuckMaterialVertexGLSL       string `json:"duckMaterialVertexGLSL,omitempty"`
	DuckMaterialFragmentGLSL     string `json:"duckMaterialFragmentGLSL,omitempty"`
	DuckMaterialVertexGLES       string `json:"duckMaterialVertexGLES,omitempty"`
	DuckMaterialFragmentGLES     string `json:"duckMaterialFragmentGLES,omitempty"`

	// ShaderDescriptors carries the per-shader Selena host binding descriptor
	// (uniform block layout incl. std140 array stride, attributes, textures with
	// cube/2d dimension, feedback statefields, and the grid texelSize uniform),
	// keyed by the logical shader name (e.g. "surface", "pool", "seed"). The
	// WebGL2 runtime uses these to wire uniforms/textures/ping-pong state. Values
	// are the raw Selena bindings.Layout JSON.
	ShaderDescriptors map[string]json.RawMessage `json:"shaderDescriptors,omitempty"`
}

// WaterDisplacementSphereIR is one sphere in a compound water displacement
// volume. Offsets are relative to the active object center.
type WaterDisplacementSphereIR struct {
	OffsetX float64 `json:"offsetX,omitempty"`
	OffsetY float64 `json:"offsetY,omitempty"`
	OffsetZ float64 `json:"offsetZ,omitempty"`
	Radius  float64 `json:"radius,omitempty"`
}

// WaterObjectDisplacementEventIR describes a one-shot object displacement that
// should be applied even when the active object is no longer present. It mirrors
// upstream setEnabled moves such as object removal to inactive Y.
type WaterObjectDisplacementEventIR struct {
	ID                        int                         `json:"id,omitempty"`
	ActiveObject              string                      `json:"activeObject,omitempty"`
	ObjectKind                string                      `json:"objectKind,omitempty"`
	ObjectSubtype             string                      `json:"objectSubtype,omitempty"`
	ObjectX                   float64                     `json:"objectX,omitempty"`
	ObjectY                   float64                     `json:"objectY,omitempty"`
	ObjectZ                   float64                     `json:"objectZ,omitempty"`
	ObjectPreviousSet         bool                        `json:"objectPreviousSet,omitempty"`
	ObjectPreviousX           float64                     `json:"objectPreviousX,omitempty"`
	ObjectPreviousY           float64                     `json:"objectPreviousY,omitempty"`
	ObjectPreviousZ           float64                     `json:"objectPreviousZ,omitempty"`
	ObjectRadius              float64                     `json:"objectRadius,omitempty"`
	ObjectHalfSizeX           float64                     `json:"objectHalfSizeX,omitempty"`
	ObjectHalfSizeY           float64                     `json:"objectHalfSizeY,omitempty"`
	ObjectHalfSizeZ           float64                     `json:"objectHalfSizeZ,omitempty"`
	ObjectDisplacementScale   float64                     `json:"objectDisplacementScale,omitempty"`
	ObjectDisplacementSpheres []WaterDisplacementSphereIR `json:"objectDisplacementSpheres,omitempty"`
}

// ParticleEmitterIR describes the emitter configuration for a GPU particle system.
type ParticleEmitterIR struct {
	Kind      string  `json:"kind"`
	X         float64 `json:"x,omitempty"`
	Y         float64 `json:"y,omitempty"`
	Z         float64 `json:"z,omitempty"`
	RotationX float64 `json:"rotationX,omitempty"`
	RotationY float64 `json:"rotationY,omitempty"`
	RotationZ float64 `json:"rotationZ,omitempty"`
	SpinX     float64 `json:"spinX,omitempty"`
	SpinY     float64 `json:"spinY,omitempty"`
	SpinZ     float64 `json:"spinZ,omitempty"`
	Radius    float64 `json:"radius,omitempty"`
	Rate      float64 `json:"rate,omitempty"`
	Lifetime  float64 `json:"lifetime,omitempty"`
	Arms      int     `json:"arms,omitempty"`
	Wind      float64 `json:"wind,omitempty"`
	Scatter   float64 `json:"scatter,omitempty"`
	Once      bool    `json:"once,omitempty"`
}

// ParticleForceIR describes one force acting on a GPU particle system.
type ParticleForceIR struct {
	Kind      string  `json:"kind"`
	Strength  float64 `json:"strength,omitempty"`
	X         float64 `json:"x,omitempty"`
	Y         float64 `json:"y,omitempty"`
	Z         float64 `json:"z,omitempty"`
	Frequency float64 `json:"frequency,omitempty"`
}

// ParticleMaterialIR describes the material for a GPU particle system.
type ParticleMaterialIR struct {
	Color        string  `json:"color,omitempty"`
	ColorEnd     string  `json:"colorEnd,omitempty"`
	Style        string  `json:"style,omitempty"`
	Size         float64 `json:"size,omitempty"`
	SizeEnd      float64 `json:"sizeEnd,omitempty"`
	Opacity      float64 `json:"opacity,omitempty"`
	OpacityEnd   float64 `json:"opacityEnd,omitempty"`
	BlendMode    string  `json:"blendMode,omitempty"`
	Attenuation  bool    `json:"attenuation,omitempty"`
	MinPixelSize float64 `json:"minPixelSize,omitempty"`
	MaxPixelSize float64 `json:"maxPixelSize,omitempty"`
	SoftDistance float64 `json:"softDistance,omitempty"`
}

// AnimationClipIR is the typed compatibility record for one procedural
// animation clip with per-channel keyframe data.
type AnimationClipIR struct {
	Name     string               `json:"name"`
	Duration float64              `json:"duration"`
	Channels []AnimationChannelIR `json:"channels"`
}

// AnimationChannelIR is one keyframe track targeting a single node property.
// Times and Values are the raw float arrays; CompressedTimes/CompressedValues
// replace them when TurboQuant compression is enabled.
type AnimationChannelIR struct {
	TargetNode int `json:"targetNode"`
	// TargetID is the stable node ID the channel targets, resolved at lowering
	// time from the authored node list. TargetNode alone is an index into the
	// AUTHORED node list (which interleaves lights, points, and other node
	// kinds), so consumers must never match it against a flattened renderable
	// array position. TargetID gives every consumer a position-independent
	// handle; it is omitted when the target index is out of range or the node
	// carries no ID. The browser runtime and native bundle consumers prefer
	// TargetID and fall back to TargetNode-as-authored-index.
	TargetID      string `json:"targetID,omitempty"`
	Property      string `json:"property"`
	Interpolation string `json:"interpolation,omitempty"`

	Times  []float64 `json:"times,omitempty"`
	Values []float64 `json:"values,omitempty"`

	CompressedTimes  []CompressedArray `json:"compressedTimes,omitempty"`
	CompressedValues []CompressedArray `json:"compressedValues,omitempty"`
	PreviewTimes     []CompressedArray `json:"previewTimes,omitempty"`
	PreviewValues    []CompressedArray `json:"previewValues,omitempty"`
}

// EnvironmentIR is the typed compatibility record for scene-wide lighting.
type EnvironmentIR struct {
	AmbientColor      string                  `json:"ambientColor,omitempty"`
	AmbientIntensity  float64                 `json:"ambientIntensity,omitempty"`
	SkyColor          string                  `json:"skyColor,omitempty"`
	SkyIntensity      float64                 `json:"skyIntensity,omitempty"`
	GroundColor       string                  `json:"groundColor,omitempty"`
	GroundIntensity   float64                 `json:"groundIntensity,omitempty"`
	EnvMap            string                  `json:"envMap,omitempty"`
	IBL               EnvironmentIBL          `json:"ibl,omitzero"`
	Probes            []EnvironmentProbe      `json:"probes,omitempty"`
	ClusteredLighting bool                    `json:"clusteredLighting,omitempty"`
	Sky               *Sky                    `json:"sky,omitempty"`
	Ocean             *Ocean                  `json:"ocean,omitempty"`
	Haze              *Haze                   `json:"haze,omitempty"`
	VolumetricFog     *VolumetricFogConfig    `json:"volumetricFog,omitempty"`
	AutoExposure      *AutoExposure           `json:"autoExposure,omitempty"`
	Terrain           *TerrainIR              `json:"terrain,omitempty"`
	Wind              *WindIR                 `json:"wind,omitempty"`
	EnvIntensity      float64                 `json:"envIntensity,omitempty"`
	EnvRotation       float64                 `json:"envRotation,omitempty"`
	Exposure          float64                 `json:"exposure,omitempty"`
	ToneMapping       string                  `json:"toneMapping,omitempty"`
	LightModel        string                  `json:"lightModel,omitempty"`
	FogColor          string                  `json:"fogColor,omitempty"`
	FogDensity        float64                 `json:"fogDensity,omitempty"`
	Crowds            []CrowdIR               `json:"crowds,omitempty"`
	VisBuffer         *VisBufferConfig        `json:"visBuffer,omitempty"`
	VSM               *VSMConfig              `json:"vsm,omitempty"`
	GI                *GIConfig               `json:"gi,omitempty"`
	PathTracer        *PathTracerConfig       `json:"pathTracer,omitempty"`
	TAAU              *TAAUConfig             `json:"taau,omitempty"`
	HairSSS           *HairSSSConfig          `json:"hairSSS,omitempty"`
	GPUBVH            *GPUBVHConfig           `json:"gpuBVH,omitempty"`
	ElioVFX           *ElioVFXConfig          `json:"elioVFX,omitempty"`
	ElioSynth         *ElioSynthConfig        `json:"elioSynth,omitempty"`
	FloatingOrigin    *FloatingOriginConfig   `json:"floatingOrigin,omitempty"`
	WorldStream       *WorldStreamConfig      `json:"worldStream,omitempty"`
	PipelineIDBCache  *PipelineIDBCacheConfig `json:"pipelineIDBCache,omitempty"`
	StudioIBL         *StudioIBLConfig        `json:"studioIBL,omitempty"`
	PlanarReflector   *PlanarReflectorConfig  `json:"planarReflector,omitempty"`
	SelenaEffect      *SelenaEffectConfig     `json:"selenaEffect,omitempty"`
	GPUDriven         *GPUDrivenConfig        `json:"gpuDriven,omitempty"`
	Foliage           *FoliageConfig          `json:"foliage,omitempty"`
	WaterWakes        *WaterWakesConfig       `json:"waterWakes,omitempty"`
	SelenaPostChain   *SelenaPostChainConfig  `json:"selenaPostChain,omitempty"`
	FrameGraph        *FrameGraphConfig       `json:"frameGraph,omitempty"`
	AreaLights        []AreaLight             `json:"areaLights,omitempty"`
	Transition        TransitionIR            `json:"transition,omitzero"`
	InState           map[string]any          `json:"inState,omitempty"`
	OutState          map[string]any          `json:"outState,omitempty"`
	Live              []string                `json:"live,omitempty"`
	SWRaster          *SWRasterConfig         `json:"swRaster,omitempty"`
	RadianceCascades  *RadianceCascadesConfig `json:"radianceCascades,omitempty"`
	Optics            *OpticsConfig           `json:"optics,omitempty"`
}

// SceneIR lowers typed scene props into a typed intermediate representation.
func (p Props) SceneIR() SceneIR {
	return p.completeSceneIR(p.Graph.SceneIR(), nil)
}

func (p Props) completeSceneIR(ir SceneIR, composition *Composition) SceneIR {
	ir.Environment = p.Environment.sceneIR()
	applyPropsLazyConfigs(&ir.Environment, p)
	ir.PostEffects = p.PostFX.sceneIR()
	{
		before := len(ir.MaterialTracks)
		for _, eff := range p.PostFX.Effects {
			switch e := eff.(type) {
			case CustomPost:
				if name := strings.TrimSpace(e.Name); name != "" && len(e.MaterialAnims) > 0 {
					ir.MaterialTracks = append(ir.MaterialTracks, materialMotionTracks(e.MaterialAnims, "post:"+name)...)
				}
			case *CustomPost:
				if e != nil {
					if name := strings.TrimSpace(e.Name); name != "" && len(e.MaterialAnims) > 0 {
						ir.MaterialTracks = append(ir.MaterialTracks, materialMotionTracks(e.MaterialAnims, "post:"+name)...)
					}
				}
			}
		}
		if len(ir.MaterialTracks) > before {
			encodeMaterialMotionProgram(&ir)
		}
	}
	if synthesized := migrateEnvironmentTonemap(p.Environment, ir.PostEffects); synthesized != nil {
		// Prepend so user-declared effects still run after the synthesized
		// tonemap. (Order doesn't matter much for tonemap-only chains, but
		// keeping it first matches the order users typically write.)
		ir.PostEffects = append([]PostEffectIR{synthesized}, ir.PostEffects...)
	}
	// PostFXMaxPixels only means something when the scene has a post-FX
	// chain to size a render target for. resolveMaxPixels() always returns
	// a positive default (1080p), so gate the assignment on PostEffects
	// being non-empty; otherwise the wire always carries a stray
	// postFXMaxPixels value even when no post-FX pass runs.
	if len(ir.PostEffects) > 0 {
		ir.PostFXMaxPixels = p.PostFX.resolveMaxPixels()
	}
	ir.ShadowMaxPixels = p.Shadows.resolveMaxPixels()
	ir.ShadowAtlas = p.Shadows.Atlas
	ir.ShadowAtlasSize = p.Shadows.AtlasSize
	ir.ShadowAtlasMaxPixels = p.Shadows.AtlasMaxPixels
	ir.ComputeGraphs = computeGraphsSceneIR(p.ComputeGraphs)
	ir.Deformables = deformablesSceneIR(p.Deformables)
	if len(p.Splats) > 0 {
		ir.Splats = append([]SplatIR(nil), p.Splats...)
	}
	ir.GPUDriven = gpuDrivenMode(p.GPUDriven, ir.Environment.GPUDriven).sceneIR()
	ir.QualityLadder = qualityLadderSceneIR(p.QualityLadder)
	if len(ir.QualityLadder) > 0 {
		ir.QualityStartRung = resolveQualityStartRung(p.QualityLadder, p.QualityStartRung)
	}
	if p.autoQualityGovernorAuthored() {
		gov := p.autoQualityGovernorConfig()
		ir.AdaptiveCooldownMS = gov.CooldownMS
		ir.AdaptiveSevereCooldownMS = gov.SevereCooldownMS
		ir.AutoQualityGovernor = autoQualityGovernorSceneIR(gov)
	}
	if len(p.PointQualityGroups) > 0 {
		groups := make(map[string]string, len(p.PointQualityGroups))
		// Sorted so that two names that trim to one resolve the same way every run.
		for _, rawName := range slices.Sorted(maps.Keys(p.PointQualityGroups)) {
			name := strings.TrimSpace(rawName)
			group := strings.TrimSpace(p.PointQualityGroups[rawName])
			if name == "" || group == "" {
				continue
			}
			groups[name] = group
		}
		if len(groups) > 0 {
			ir.PointQualityGroups = groups
		}
	}
	if p.Compression != nil && p.Compression.BitWidth > 0 {
		previewBW := 0
		if p.Compression.Progressive || p.Compression.LOD {
			previewBW = p.Compression.PreviewBitWidth
			if previewBW <= 0 {
				previewBW = 2 // default preview at 2-bit
			}
		}
		compressSceneIR(&ir, p.Compression.BitWidth, previewBW)
	}
	// Compute the honesty-gate verdict now that the wire records are assembled
	// AND the author-side gates (RequireWebGL / RequiredCapabilities) are in
	// scope. The verdict ships on the SceneIR so the JS runtime can obey it.
	features := collectFeatures(ir)
	required := requiredBackends(p)
	excluded := customShaderUnservedBackends(ir, defaultShaderResolver)
	if composition != nil {
		composition.base = ir
		composition.features, composition.required, composition.excluded = features, required, excluded
	}
	ir.BackendCaps = sceneBackendCaps(features, required, excluded)
	return ir
}

// BackendCaps recomputes the verdict with features added by composable
// children. The serialized verdict alone cannot recover the author's hard
// gates or the features supported on all previously eligible backends.
func (c *Composition) BackendCaps(additional []capability.Feature) *capability.BackendCaps {
	seen := make(map[capability.Feature]bool, len(c.features)+len(additional))
	for _, feature := range c.features {
		seen[feature] = true
	}
	for _, feature := range additional {
		seen[feature] = true
	}
	return sceneBackendCaps(orderedSceneFeatures(seen), c.required, c.excluded)
}

// MergedBackendCaps evaluates additional records with the compiled graph.
// Pass the effective environment after applying child overrides. With a nil
// receiver, records describes the complete scene supplied by a raw override.
func (c *Composition) MergedBackendCaps(records SceneIR) *capability.BackendCaps {
	var required []capability.Backend
	if c != nil {
		required = c.required
		// Keep typed geometry in memory only once. The two aggregate tests
		// (light count and data-texture-only scenes) span both sets of nodes.
		base := c.base
		records.Objects = joinSceneRecords(base.Objects, records.Objects)
		records.Models = joinSceneRecords(base.Models, records.Models)
		records.Points = joinSceneRecords(base.Points, records.Points)
		records.Sprites = joinSceneRecords(base.Sprites, records.Sprites)
		records.InstancedMeshes = joinSceneRecords(base.InstancedMeshes, records.InstancedMeshes)
		records.InstancedGLBMeshes = joinSceneRecords(base.InstancedGLBMeshes, records.InstancedGLBMeshes)
		records.Lights = joinSceneRecords(base.Lights, records.Lights)
		records.ComputeParticles = joinSceneRecords(base.ComputeParticles, records.ComputeParticles)
		records.WaterSystems = joinSceneRecords(base.WaterSystems, records.WaterSystems)
		records.PostEffects = joinSceneRecords(base.PostEffects, records.PostEffects)
	} else if caps := records.BackendCaps; caps != nil {
		// A raw verdict has no separate gate field. A backend omitted
		// without an exclusion reason was outside the candidate set.
		candidates := slices.Clone(caps.Capable)
		for _, reason := range caps.Reasons {
			if reason.Excludes != "" && !slices.Contains(candidates, reason.Excludes) {
				candidates = append(candidates, reason.Excludes)
			}
		}
		for _, backend := range capability.Verdict(nil, nil, capability.DefaultPolicy()).Capable {
			if slices.Contains(candidates, backend) {
				required = append(required, backend)
			}
		}
	}
	return sceneBackendCaps(collectFeatures(records), required, customShaderUnservedBackends(records, defaultShaderResolver))
}

func joinSceneRecords[T any](base, extra []T) []T {
	if len(extra) == 0 {
		return base
	}
	if len(base) == 0 {
		return extra
	}
	return slices.Concat(base, extra)
}

func sceneBackendCaps(features []capability.Feature, required, excluded []capability.Backend) *capability.BackendCaps {
	caps := capability.Verdict(features, required, capability.DefaultPolicy())
	// Custom-shader exclusions are per material, outside the feature matrix.
	for _, b := range excluded {
		caps.Capable = slices.DeleteFunc(caps.Capable, func(candidate capability.Backend) bool { return candidate == b })
		caps.Reasons = append(caps.Reasons, capability.CapReason{
			Feature: capability.FeatureCustomShader, Excludes: b,
		})
	}
	return &caps
}

// defaultShaderResolver is the package-level ShaderResolver used by
// Props.SceneIR(). A future task can swap this to a transpiling resolver
// without changing any callers.
var defaultShaderResolver capability.ShaderResolver = capability.PresenceResolver{}

// SkinLookup is a build-time probe that reports whether a given GLB/glTF asset
// source URL is skinned. collectFeatures consults it so that Model and
// InstancedGLBMesh records whose GLB was probed at build time get
// FeatureSkinning tagged without needing to load the binary at runtime.
// A nil skinLookup means no build-time probe is available; the runtime
// backstop (later JS task) covers that path.
type SkinLookup interface {
	Skinned(src string) bool
}

// skinLookup is the package-level SkinLookup. Nil by default.
var skinLookup SkinLookup

// SetSkinLookup replaces the package-level SkinLookup. Pass nil to disable.
// Intended for use by assetpipe integration and tests.
func SetSkinLookup(l SkinLookup) { skinLookup = l }

// customShaderUnservedBackends returns the de-duped set of backends that are
// unserved by at least one custom-material object in the SceneIR. A backend
// is "unserved" by a material if the resolver says the material cannot serve
// it (i.e. the required shading language is absent).
//
// Each check also accepts the paired *Ref field, such as CustomVertexRef,
// as proof of presence. This function runs inside Props.SceneIR(),
// before hoistShaderLib ever sees the scene (hoistShaderLib runs later,
// inside MarshalJSON), so the Ref check here only matters for an author
// who sets a Ref field directly, without an inline source.
func customShaderUnservedBackends(ir SceneIR, r capability.ShaderResolver) []capability.Backend {
	seen := map[capability.Backend]bool{}
	// Canvas can draw a scene's line and point layers, but it cannot shade
	// a mesh from a streamed texture. A scene consisting only of those
	// surfaces needs the authored fallback if neither GPU backend starts.
	onlyDataSurfaces := len(ir.Objects) > 0 && len(ir.Points) == 0 && len(ir.Sprites) == 0 &&
		len(ir.Models) == 0 && len(ir.InstancedMeshes) == 0 && len(ir.InstancedGLBMeshes) == 0
	for _, obj := range ir.Objects {
		hasGLSL := obj.CustomVertex != "" || obj.CustomFragment != "" ||
			obj.CustomVertexRef != "" || obj.CustomFragmentRef != ""
		hasWGSL := obj.CustomVertexWGSL != "" || obj.CustomFragmentWGSL != "" ||
			obj.CustomVertexWGSLRef != "" || obj.CustomFragmentWGSLRef != ""
		if !hasGLSL && !hasWGSL {
			onlyDataSurfaces = false
			continue
		}
		if onlyDataSurfaces {
			onlyDataSurfaces = len(obj.Points) == 0 && len(obj.LineSegments) == 0 && bindsSceneDataTexture(obj.CustomUniforms)
		}
		src := capability.CustomMaterialSources{GLSL: hasGLSL, WGSL: hasWGSL}
		served := r.Serves(src)
		//gosx:allow map-range copies each entry independently; order does not matter
		for b, ok := range served {
			if !ok {
				seen[b] = true
			}
		}
	}
	if onlyDataSurfaces {
		seen[capability.BackendCanvas2D] = true
	}
	if len(seen) == 0 {
		return nil
	}
	out := slices.Sorted(maps.Keys(seen))
	return out
}

func bindsSceneDataTexture(uniforms map[string]any) bool {
	//gosx:allow map-range presence check is independent of iteration order
	for _, value := range uniforms {
		if ref, ok := value.(string); ok && strings.HasPrefix(ref, DataTextureRefPrefix) {
			return true
		}
	}
	return false
}

// requiredBackends maps a Props' author-declared hard gates onto the backend
// set the verdict must restrict itself to. An empty result means no hard gate
// (PreferWebGPU/PreferWebGL only reorder at runtime — they are not gates).
func requiredBackends(p Props) []capability.Backend {
	if p.RequireWebGL != nil && *p.RequireWebGL {
		return []capability.Backend{capability.BackendWebGL}
	}
	for _, capName := range p.EngineRequiredCapabilities() {
		if strings.EqualFold(strings.TrimSpace(capName), string(capability.BackendWebGPU)) {
			return []capability.Backend{capability.BackendWebGPU}
		}
	}
	return nil
}

// animationTargetIDFor resolves the stable node ID for an index into an
// AUTHORED node list. Channel TargetNode values address this list — the list
// authors write, which interleaves lights, points, clips, and helpers — so
// target resolution must never fall back to a flattened renderable-array
// position. Returns "" when the index is out of range or the node kind carries
// no ID; callers omit TargetID then.
func animationTargetIDFor(nodes []Node, index int) string {
	if index < 0 || index >= len(nodes) {
		return ""
	}
	switch n := nodes[index].(type) {
	case Mesh:
		return strings.TrimSpace(n.ID)
	case *Mesh:
		if n != nil {
			return strings.TrimSpace(n.ID)
		}
	case Points:
		return strings.TrimSpace(n.ID)
	case *Points:
		if n != nil {
			return strings.TrimSpace(n.ID)
		}
	case InstancedMesh:
		return strings.TrimSpace(n.ID)
	case *InstancedMesh:
		if n != nil {
			return strings.TrimSpace(n.ID)
		}
	case InstancedGLBMesh:
		return strings.TrimSpace(n.ID)
	case *InstancedGLBMesh:
		if n != nil {
			return strings.TrimSpace(n.ID)
		}
	case Group:
		return strings.TrimSpace(n.ID)
	case *Group:
		if n != nil {
			return strings.TrimSpace(n.ID)
		}
	}
	return ""
}

// SceneIR lowers a typed graph into a typed intermediate representation.
//
// The returned slices alias the graphLowerer's internal accumulators
// directly — no defensive copy — because callers of Graph.SceneIR() and
// Props.SceneIR() expect every inline shader-source field intact (no
// hoisting) on the value they get back. Skipping the defensive copies
// cuts ~7 allocations and ~7 backing-array copies per page render on any
// non-trivial scene, which on a 20-mesh fixture drops SceneIR() from
// ~22µs / 292 allocs to noticeably less. If a future caller needs to
// mutate, they can take a copy themselves — the cost of the copy belongs
// at the mutation site, not at the lowering site.
//
// Shader-lib hoisting (see hoistShaderLib) runs only inside
// SceneIR.MarshalJSON, not here. Hoisting here would mutate every
// in-memory caller's Objects/Points/etc. slices, not just the JSON
// wire bytes, and break any caller that inspects SceneIR fields
// directly without ever marshaling.
func (g Graph) SceneIR() SceneIR {
	if len(g.Nodes) == 0 {
		return SceneIR{}
	}

	// Size the accumulators from a counting walk, not from len(g.Nodes).
	//
	// len(g.Nodes) counts only the top row. A scene that puts its meshes
	// in groups undercounts, and ObjectIR is about one kilobyte, so a
	// single append doubling on a 5000-mesh scene allocates nine
	// megabytes and copies four more. len(g.Nodes) also oversized the
	// light slice: a 5000-node scene with five lights reserved
	// 5000 x 344 bytes for them.
	//
	// countGraphNodes walks the same tree with no allocation. A wrong
	// count only costs speed: append still grows, and spare capacity is
	// still spare.
	return g.lowerScene(countGraphNodes(g.Nodes), nil)
}

func (g Graph) lowerScene(counts graphNodeCounts, validation *graphValidation) SceneIR {
	if len(g.Nodes) == 0 {
		return SceneIR{}
	}
	lowerer := &graphLowerer{
		validation: validation,
		anchors:    make(map[string]worldTransform, counts.total),
		objects:    make([]ObjectIR, 0, counts.objectLike),
		lights:     make([]LightIR, 0, counts.lights),
		rootNodes:  g.Nodes,
	}
	for _, node := range g.Nodes {
		lowerer.lowerNode(node, identityTransform())
	}
	ir := SceneIR{
		Groups:             lowerer.groups,
		Objects:            lowerer.objects,
		Models:             lowerer.models,
		Points:             lowerer.points,
		InstancedMeshes:    lowerer.instancedMeshes,
		InstancedGLBMeshes: lowerer.instancedGLBMeshes,
		ComputeParticles:   lowerer.computeParticles,
		WaterSystems:       lowerer.waterSystems,
		Animations:         lowerer.animations,
		Labels:             lowerer.resolveLabels(),
		Sprites:            lowerer.resolveSprites(),
		Ribbons:            lowerer.ribbons,
		HTML:               lowerer.resolveHTML(),
		Lights:             lowerer.lights,
		SpinTracks:         lowerer.spinTracks,
		MaterialTracks:     lowerer.materialTracks,
	}
	if validation != nil {
		validation.err = validation.finish(lowerer.anchors)
		if validation.err != nil {
			return SceneIR{}
		}
	}
	populateSceneTextureDescriptors(&ir)

	// Serialize spin tracks into MotionProgram so the browser can motionLoad()
	// them. Build a scene-level Timeline from SpinTracks, intern target/prop
	// refs, then encode to a flat binary blob (base64 on the wire).
	if len(ir.SpinTracks) > 0 {
		tl := ir.SpinMotionTimeline()
		targetIn := motion.NewInterner()
		propIn := motion.NewInterner()
		motion.PrepareTracks(tl, targetIn, propIn)
		ir.MotionProgram = motion.EncodeProgram(tl, targetIn.Refs(), propIn.Refs())
	}

	encodeMaterialMotionProgram(&ir)

	return ir
}

// encodeMaterialMotionProgram serializes ir.MaterialTracks into
// ir.MaterialMotionProgram. It is called both when the graph IR is built
// and again from completeSceneIR when post-FX material tracks appended
// after Graph.SceneIR() grow the track list, so late tracks still end up
// encoded in the wire program.
func encodeMaterialMotionProgram(ir *SceneIR) {
	if len(ir.MaterialTracks) == 0 {
		return
	}
	tl := ir.MaterialMotionTimeline()
	targetIn := motion.NewInterner()
	propIn := motion.NewInterner()
	motion.PrepareTracks(tl, targetIn, propIn)
	ir.MaterialMotionProgram = motion.EncodeProgram(tl, targetIn.Refs(), propIn.Refs())
}

// graphNodeCounts holds the capacities Graph.SceneIR reserves before it
// lowers. Each count is an estimate, never a contract.
type graphNodeCounts struct {
	// total counts every reachable node. It sizes the anchors map.
	total int
	// objectLike counts the nodes that reach the object accumulator. A
	// helper node expands into several object records, so treat this as
	// a floor, not an exact figure.
	objectLike int
	// lights counts the seven light kinds. Each lowers to exactly one
	// LightIR, so this one is exact for a graph of plain lights.
	lights int
}

// countGraphNodes walks the node tree and reports how many records each
// accumulator is likely to hold.
//
// The walk allocates nothing: it reads the interface type of each node
// and recurses into the three node kinds that hold children. A node kind
// that is missing from the switch below still lowers correctly. It only
// loses its capacity hint, so a new node kind cannot break the scene.
func countGraphNodes(nodes []Node) graphNodeCounts {
	var counts graphNodeCounts
	countNodeSlice(nodes, &counts, 0)
	return counts
}

// countNodeDepthLimit stops the counting walk on a cyclic graph. A cycle
// cannot be built with value nodes, but a pointer node can hold itself.
// The lowering walk has no such guard, so keep the depth generous: the
// count is only a hint, and a scene deep enough to hit this limit would
// hang the lowering anyway.
const countNodeDepthLimit = 64

func countNodeSlice(nodes []Node, counts *graphNodeCounts, depth int) {
	for _, node := range nodes {
		countNode(node, counts, depth)
	}
}

func countNode(node Node, counts *graphNodeCounts, depth int) {
	if node == nil || depth > countNodeDepthLimit {
		return
	}
	counts.add(node)
	switch current := node.(type) {
	case Group:
		countNodeSlice(current.Children, counts, depth+1)
	case *Group:
		if current != nil {
			countNodeSlice(current.Children, counts, depth+1)
		}
	case Mesh:
		countNodeSlice(current.Children, counts, depth+1)
	case *Mesh:
		if current != nil {
			countNodeSlice(current.Children, counts, depth+1)
		}
	case LODGroup:
		for _, level := range current.Levels {
			countNode(level.Node, counts, depth+1)
		}
	case *LODGroup:
		if current != nil {
			for _, level := range current.Levels {
				countNode(level.Node, counts, depth+1)
			}
		}
	}
}

// add is shared by the allocation-only walk and Compile's validating walk.
func (counts *graphNodeCounts) add(node Node) {
	counts.total++
	switch node.(type) {
	case Mesh, *Mesh, Decal, *Decal:
		counts.objectLike++
	case AmbientLight, *AmbientLight,
		DirectionalLight, *DirectionalLight,
		PointLight, *PointLight,
		SpotLight, *SpotLight,
		HemisphereLight, *HemisphereLight,
		RectAreaLight, *RectAreaLight,
		LightProbe, *LightProbe:
		counts.lights++
	}
}

// MarshalJSON hoists duplicate shader-source strings into ir.ShaderLib
// (see hoistShaderLib), then encodes the result through plain reflection
// over json tags. There is no map[string]any intermediate on this path.
// The old legacyProps() map path cost ~900 interface-boxing allocations
// per scene marshal; hoistShaderLib itself only walks the small set of
// shader-source field pairs, so this stays cheap even on a large scene.
//
// cloneShaderLibCollections runs first, but only when shaderLibNeedsHoist
// says a hoist will actually change something. Cloning is skipped for
// the common scene that has no duplicated shader source, which is the
// majority case. cloneShaderLibCollections exists so hoistShaderLib's
// field writes land on private backing arrays, not the caller's. ir is
// a value receiver, which copies only the top-level struct; a slice
// field copy still points at the caller's original backing array.
// Without the clone, hoisting would mutate data the caller may still
// hold and reuse — for example, marshaling the same SceneIR value
// twice.
func (ir SceneIR) MarshalJSON() ([]byte, error) {
	return ir.marshalWire()
}

// marshalWire is the body of MarshalJSON, reachable without the
// json.Marshaler dispatch.
//
// encoding/json treats a json.Marshaler's output as untrusted: it runs
// the returned bytes through appendCompact, a byte-at-a-time state
// machine, before it copies them into the outer buffer. On a
// 1000-object scene that re-scan cost about one fifth of the whole
// server-side page. The bytes come from encoding/json itself one frame
// down, so the scan can only ever confirm what it already knows.
//
// A caller inside this package that wants the scene bytes and nothing
// else calls marshalWire and skips the scan. Props.spreadPropsFast is
// that caller. The public MarshalJSON keeps the dispatch, so any
// outside caller still gets the documented json.Marshaler behaviour.
func (ir SceneIR) marshalWire() ([]byte, error) {
	type sceneIRAlias SceneIR
	if shaderLibNeedsHoist(&ir) {
		cloneShaderLibCollections(&ir)
		hoistShaderLib(&ir)
	}
	hoistModelTemplates(&ir)
	return json.Marshal(sceneIRAlias(ir))
}

// shaderLibNeedsHoist reports whether hoistShaderLib would change ir: at
// least one qualifying shader-source string, at least shaderLibThreshold
// bytes long, appears twice or more across ir's shader-bearing
// collections. It only reads ir, so MarshalJSON can call it before it
// decides whether to pay for cloneShaderLibCollections.
//
// It walks the pairs through eachShaderLibPair rather than through
// collectShaderLibPairs. Every marshal runs this predicate, and the slice
// collectShaderLibPairs builds costs 64 bytes per object record for a
// question that needs no slice at all. The counts map is created on the
// first candidate string, so a scene with no authored shader — the
// common one — allocates nothing here.
func shaderLibNeedsHoist(ir *SceneIR) bool {
	var counts map[string]int
	found := false
	eachShaderLibPair(ir, func(p shaderLibPair) bool {
		s := *p.inline
		if len(s) < shaderLibThreshold {
			return true
		}
		if counts == nil {
			counts = make(map[string]int, 4)
		}
		counts[s]++
		if counts[s] >= 2 {
			found = true
			return false
		}
		return true
	})
	return found
}

// cloneShaderLibCollections replaces every SceneIR collection that
// hoistShaderLib may write into with a fresh copy of its backing array.
// Each copy is one allocation, sized to the collection, and is far
// cheaper than the legacyProps() map tree it replaces. See MarshalJSON
// for why the clone must happen before hoistShaderLib runs.
func cloneShaderLibCollections(ir *SceneIR) {
	if len(ir.Objects) > 0 {
		ir.Objects = append([]ObjectIR(nil), ir.Objects...)
	}
	if len(ir.Models) > 0 {
		ir.Models = append([]ModelIR(nil), ir.Models...)
	}
	if len(ir.Points) > 0 {
		ir.Points = append([]PointsIR(nil), ir.Points...)
	}
	if len(ir.InstancedMeshes) > 0 {
		ir.InstancedMeshes = append([]InstancedMeshIR(nil), ir.InstancedMeshes...)
	}
	if len(ir.InstancedGLBMeshes) > 0 {
		ir.InstancedGLBMeshes = append([]InstancedGLBMeshIR(nil), ir.InstancedGLBMeshes...)
	}
	if len(ir.ComputeParticles) > 0 {
		ir.ComputeParticles = append([]ComputeParticlesIR(nil), ir.ComputeParticles...)
	}
	if len(ir.ComputeGraphs) > 0 {
		ir.ComputeGraphs = append([]ComputeGraphIR(nil), ir.ComputeGraphs...)
	}
	if len(ir.Deformables) > 0 {
		ir.Deformables = append([]DeformableIR(nil), ir.Deformables...)
	}
	if len(ir.Splats) > 0 {
		ir.Splats = append([]SplatIR(nil), ir.Splats...)
	}
	if len(ir.WaterSystems) > 0 {
		ir.WaterSystems = append([]WaterSystemIR(nil), ir.WaterSystems...)
	}
	// ShaderLib is a map, a reference type: a struct-field copy still
	// shares the caller's map. hoistShaderLib may merge new entries into
	// it, so clone it too, or a caller-supplied ShaderLib would gain
	// entries the caller never asked for.
	if len(ir.ShaderLib) > 0 {
		cloned := make(map[string]string, len(ir.ShaderLib))
		//gosx:allow map-range copies each entry independently; order does not matter
		for id, src := range ir.ShaderLib {
			cloned[id] = src
		}
		ir.ShaderLib = cloned
	}
}

// UnmarshalJSON deserializes SceneIR from its wire JSON form. It restores
// shaderLib refs back to inline fields, via inflateShaderLibStruct,
// before it returns. This is a single decode pass. It builds no
// intermediate map[string]any.
//
// PostEffects needs a hand-off. Its element type is an interface, and
// encoding/json cannot build a value for an interface field, so a plain decode
// of the alias fails for every scene that carries one post effect. The
// anonymous wrapper below shadows the alias field with a raw-message slice: Go
// field selection prefers the shallower field, so the decoder fills the raw
// slice and never touches the interface slice. DecodePostEffectIR then
// dispatches each entry on its "kind" discriminator.
func (ir *SceneIR) UnmarshalJSON(data []byte) error {
	// Use a type alias to avoid infinite recursion.
	type sceneIRAlias SceneIR
	var wire struct {
		sceneIRAlias
		PostEffects []json.RawMessage `json:"postEffects,omitempty"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	effects, err := decodePostEffectIRList(wire.PostEffects)
	if err != nil {
		return err
	}
	result := SceneIR(wire.sceneIRAlias)
	result.PostEffects = effects
	inflateShaderLibStruct(&result)
	inflateModelTemplates(&result)
	*ir = result
	return nil
}

// shaderLibPair is one inline/Ref shader-source field pair discovered on a
// SceneIR node during lowering-time hoisting. inline points at the field
// that carries the source text (e.g. ObjectIR.CustomVertexWGSL); ref points
// at its sibling *Ref field (e.g. ObjectIR.CustomVertexWGSLRef).
type shaderLibPair struct {
	inline *string
	ref    *string
}

// collectShaderLibPairs walks every SceneIR collection whose IR struct
// declares a *Ref sibling field for a shader-source field. It returns one
// shaderLibPair per field. This covers objects, models (via the embedded
// ObjectIR), points, instancedMeshes, instancedGLBMeshes, computeParticles,
// and waterSystems.
//
// PostEffects shader fields, such as CustomPostIR.FragmentWGSL, are not
// covered. CustomPostIR declares no *Ref sibling field, so a duplicated
// authored post-effect shader stays inline. This is a named gap. See
// hoistShaderLib for the reason.
func collectShaderLibPairs(ir *SceneIR) []shaderLibPair {
	// Pre-size to the exact field-pair count per collection so the common
	// case — a scene with no shader-lib candidates at all — pays for one
	// slice allocation instead of the ~9 grow-and-copy steps a nil-start
	// append chain would trigger once a few hundred pairs accumulate.
	capacity := 6*(len(ir.Objects)+len(ir.Models)+len(ir.Points)+len(ir.InstancedGLBMeshes)) +
		len(ir.InstancedMeshes) + 5*len(ir.ComputeParticles) + 14*len(ir.WaterSystems)
	pairs := make([]shaderLibPair, 0, capacity)
	eachShaderLibPair(ir, func(p shaderLibPair) bool {
		pairs = append(pairs, p)
		return true
	})
	return pairs
}

// eachShaderLibPair holds the single definition of the shader-source
// traversal. It calls visit once per pair, in collection order, and stops
// as soon as visit returns false.
//
// Both callers share it, so a new shader-bearing collection is added in
// one place. hoistShaderLib wants the whole list and takes it through
// collectShaderLibPairs; shaderLibNeedsHoist wants an early answer and
// takes it directly.
// eachShaderLibPair visits pairs inline, one struct literal at a time,
// so traversal allocates no per-record slice. Building a []shaderLibPair
// per record would allocate on every marshal predicate check.
func eachShaderLibPair(ir *SceneIR, visit func(shaderLibPair) bool) {
	for i := range ir.Objects {
		if !visitObjectShaderLibPairs(&ir.Objects[i], visit) {
			return
		}
	}
	for i := range ir.Models {
		if !visitObjectShaderLibPairs(&ir.Models[i].ObjectIR, visit) {
			return
		}
	}
	for i := range ir.Points {
		pt := &ir.Points[i]
		if !visit(shaderLibPair{&pt.CustomVertex, &pt.CustomVertexRef}) {
			return
		}
		if !visit(shaderLibPair{&pt.CustomFragment, &pt.CustomFragmentRef}) {
			return
		}
		if !visit(shaderLibPair{&pt.CustomVertexWGSL, &pt.CustomVertexWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&pt.CustomFragmentWGSL, &pt.CustomFragmentWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&pt.SpecularFragmentGLSL, &pt.SpecularFragmentGLSLRef}) {
			return
		}
		if !visit(shaderLibPair{&pt.SpecularFragmentWGSL, &pt.SpecularFragmentWGSLRef}) {
			return
		}
	}
	for i := range ir.InstancedMeshes {
		m := &ir.InstancedMeshes[i]
		if !visit(shaderLibPair{&m.CullKernelWGSL, &m.CullKernelWGSLRef}) {
			return
		}
	}
	for i := range ir.InstancedGLBMeshes {
		m := &ir.InstancedGLBMeshes[i]
		if !visit(shaderLibPair{&m.CustomVertex, &m.CustomVertexRef}) {
			return
		}
		if !visit(shaderLibPair{&m.CustomFragment, &m.CustomFragmentRef}) {
			return
		}
		if !visit(shaderLibPair{&m.CustomVertexWGSL, &m.CustomVertexWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&m.CustomFragmentWGSL, &m.CustomFragmentWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&m.SpecularFragmentGLSL, &m.SpecularFragmentGLSLRef}) {
			return
		}
		if !visit(shaderLibPair{&m.SpecularFragmentWGSL, &m.SpecularFragmentWGSLRef}) {
			return
		}
	}
	for i := range ir.ComputeParticles {
		c := &ir.ComputeParticles[i]
		if !visit(shaderLibPair{&c.ComputeWGSL, &c.ComputeWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&c.RenderVertex, &c.RenderVertexRef}) {
			return
		}
		if !visit(shaderLibPair{&c.RenderFragment, &c.RenderFragmentRef}) {
			return
		}
		if !visit(shaderLibPair{&c.RenderVertexWGSL, &c.RenderVertexWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&c.RenderFragmentWGSL, &c.RenderFragmentWGSLRef}) {
			return
		}
	}
	for i := range ir.WaterSystems {
		w := &ir.WaterSystems[i]
		if !visit(shaderLibPair{&w.SeedWGSL, &w.SeedWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.DropWGSL, &w.DropWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.DisplacementWGSL, &w.DisplacementWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.SimulationWGSL, &w.SimulationWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.NormalWGSL, &w.NormalWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.CausticsWGSL, &w.CausticsWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.PoolVertexWGSL, &w.PoolVertexWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.PoolFragmentWGSL, &w.PoolFragmentWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.SurfaceVertexWGSL, &w.SurfaceVertexWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.SurfaceFragmentWGSL, &w.SurfaceFragmentWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.SurfaceBelowFragmentWGSL, &w.SurfaceBelowFragmentWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.ObjectShadowWGSL, &w.ObjectShadowWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.ObjectMeshShadowVertexWGSL, &w.ObjectMeshShadowVertexWGSLRef}) {
			return
		}
		if !visit(shaderLibPair{&w.ObjectMeshShadowFragmentWGSL, &w.ObjectMeshShadowFragmentWGSLRef}) {
			return
		}
	}
}

// visitObjectShaderLibPairs visits an ObjectIR's shader pairs inline
// and reports whether traversal should continue: true to keep going,
// false when visit stopped early. It builds no slice, so Models (which
// embed ObjectIR) share the same zero-allocation path as Objects.
func visitObjectShaderLibPairs(o *ObjectIR, visit func(shaderLibPair) bool) bool {
	if !visit(shaderLibPair{&o.CustomVertex, &o.CustomVertexRef}) {
		return false
	}
	if !visit(shaderLibPair{&o.CustomFragment, &o.CustomFragmentRef}) {
		return false
	}
	if !visit(shaderLibPair{&o.CustomVertexWGSL, &o.CustomVertexWGSLRef}) {
		return false
	}
	if !visit(shaderLibPair{&o.CustomFragmentWGSL, &o.CustomFragmentWGSLRef}) {
		return false
	}
	if !visit(shaderLibPair{&o.SpecularFragmentGLSL, &o.SpecularFragmentGLSLRef}) {
		return false
	}
	if !visit(shaderLibPair{&o.SpecularFragmentWGSL, &o.SpecularFragmentWGSLRef}) {
		return false
	}
	return true
}

// hoistShaderLib scans ir's typed collections, via collectShaderLibPairs,
// for duplicate shader-source strings. It hoists each duplicate into
// ir.ShaderLib and replaces the inline field with its sibling Ref field.
// SceneIR.MarshalJSON calls this on a private, cloned copy right before
// the plain reflection JSON marshal, so the marshal emits the hoisted
// wire shape directly. No per-marshal map-tree build is needed.
//
// The policy matches the legacy map-based applyShaderLib. It hoists a
// string only when it appears at least twice, and only when the string
// is at least shaderLibThreshold bytes long. A pre-set Ref field with no
// matching inline field is left untouched, since there is nothing to
// count or replace.
func hoistShaderLib(ir *SceneIR) {
	pairs := collectShaderLibPairs(ir)
	if len(pairs) == 0 {
		return
	}

	counts := make(map[string]int, len(pairs))
	for _, p := range pairs {
		s := *p.inline
		if len(s) < shaderLibThreshold {
			continue
		}
		counts[s]++
	}

	lib := make(map[string]string)
	//gosx:allow map-range keys are content hashes, so each source has one id; order does not matter
	for s, n := range counts {
		if n >= 2 {
			lib[shaderLibID(s)] = s
		}
	}
	if len(lib) == 0 {
		return
	}

	sourceToID := make(map[string]string, len(lib))
	//gosx:allow map-range keys are content hashes, so each source has one id; order does not matter
	for id, s := range lib {
		sourceToID[s] = id
	}
	for _, p := range pairs {
		id, dup := sourceToID[*p.inline]
		if !dup {
			continue
		}
		*p.ref = id
		*p.inline = ""
	}

	if ir.ShaderLib == nil {
		ir.ShaderLib = make(map[string]string, len(lib))
	}
	//gosx:allow map-range copies each entry independently; order does not matter
	for id, s := range lib {
		ir.ShaderLib[id] = s
	}
}

// inflateShaderLibStruct reverses hoistShaderLib directly on the typed
// struct. For every shaderLibPair whose Ref field names an entry in
// ir.ShaderLib, it restores the inline field and clears the Ref field. A
// Ref that names a missing lib entry is cleared, but its inline field
// stays empty. This tolerates a partial or hand-edited payload.
// ir.ShaderLib is cleared afterward. Every SceneIR consumer expects
// inline fields, not the hoisted form, once this function returns.
func inflateShaderLibStruct(ir *SceneIR) {
	if len(ir.ShaderLib) == 0 {
		return
	}
	for _, p := range collectShaderLibPairs(ir) {
		id := *p.ref
		if id == "" {
			continue
		}
		if src, ok := ir.ShaderLib[id]; ok {
			*p.inline = src
		}
		*p.ref = ""
	}
	ir.ShaderLib = nil
}

func (ir SceneIR) isZero() bool {
	return strings.TrimSpace(ir.Schema) == "" && len(ir.Groups) == 0 && len(ir.Objects) == 0 && len(ir.Models) == 0 && len(ir.Points) == 0 && len(ir.InstancedMeshes) == 0 && len(ir.InstancedGLBMeshes) == 0 && len(ir.ComputeParticles) == 0 && len(ir.ComputeGraphs) == 0 && len(ir.Deformables) == 0 && len(ir.WaterSystems) == 0 && len(ir.Animations) == 0 && len(ir.Labels) == 0 && len(ir.Sprites) == 0 && len(ir.Splats) == 0 && len(ir.Ribbons) == 0 && len(ir.HTML) == 0 && len(ir.Lights) == 0 && ir.Environment.IsZero() && len(ir.PostEffects) == 0 && len(ir.QualityLadder) == 0 && len(ir.PointQualityGroups) == 0 && ir.AutoQualityGovernor == nil && ir.AdaptiveCooldownMS == 0 && ir.AdaptiveSevereCooldownMS == 0
}

func (ir SceneIR) legacyProps() map[string]any {
	if ir.isZero() {
		return nil
	}
	// Pre-sized map header — the final scene wire format rarely exceeds
	// 12 top-level keys (objects/models/points/instancedMeshes/
	// computeParticles/animations/labels/sprites/lights/environment/
	// postEffects/shadowMaxPixels/postFXMaxPixels). Starting with that
	// capacity skips the 1-2 bucket grows the default-sized literal path
	// incurred on every marshal.
	out := make(map[string]any, 16)
	if strings.TrimSpace(ir.Schema) != "" {
		out["schema"] = strings.TrimSpace(ir.Schema)
	}
	if len(ir.Groups) > 0 {
		groups := make([]map[string]any, len(ir.Groups))
		for index := range ir.Groups {
			groups[index] = groupLegacyProps(ir.Groups[index])
		}
		out["groups"] = groups
	}
	if objects := legacyObjects(ir.Objects); len(objects) > 0 {
		out["objects"] = objects
	}
	if models := legacyModels(ir.Models); len(models) > 0 {
		out["models"] = models
	}
	if points := legacyPointsList(ir.Points); len(points) > 0 {
		out["points"] = points
	}
	if instancedMeshes := legacyInstancedMeshes(ir.InstancedMeshes); len(instancedMeshes) > 0 {
		out["instancedMeshes"] = instancedMeshes
	}
	if instancedGLBMeshes := legacyInstancedGLBMeshes(ir.InstancedGLBMeshes); len(instancedGLBMeshes) > 0 {
		out["instancedGLBMeshes"] = instancedGLBMeshes
	}
	if computeParticles := legacyComputeParticles(ir.ComputeParticles); len(computeParticles) > 0 {
		out["computeParticles"] = computeParticles
	}
	if computeGraphs := legacyComputeGraphs(ir.ComputeGraphs); len(computeGraphs) > 0 {
		out["computeGraphs"] = computeGraphs
	}
	if deformables := legacyDeformables(ir.Deformables); len(deformables) > 0 {
		out["deformables"] = deformables
	}
	if waterSystems := legacyWaterSystems(ir.WaterSystems); len(waterSystems) > 0 {
		out["waterSystems"] = waterSystems
	}
	if animations := legacyAnimations(ir.Animations); len(animations) > 0 {
		out["animations"] = animations
	}
	if labels := legacyLabels(ir.Labels); len(labels) > 0 {
		out["labels"] = labels
	}
	if sprites := legacySprites(ir.Sprites); len(sprites) > 0 {
		out["sprites"] = sprites
	}
	if len(ir.Splats) > 0 {
		out["splats"] = ir.Splats
	}
	if ribbons := legacyRibbons(ir.Ribbons); len(ribbons) > 0 {
		out["ribbons"] = ribbons
	}
	if html := legacyHTML(ir.HTML); len(html) > 0 {
		out["html"] = html
	}
	if lights := legacyLights(ir.Lights); len(lights) > 0 {
		out["lights"] = lights
	}
	if environment := ir.Environment.legacyProps(); len(environment) > 0 {
		out["environment"] = environment
	}
	if len(ir.PostEffects) > 0 {
		effects := make([]map[string]any, 0, len(ir.PostEffects))
		for _, e := range ir.PostEffects {
			effects = append(effects, e.legacyProps())
		}
		out["postEffects"] = effects
		if ir.PostFXMaxPixels != 0 {
			out["postFXMaxPixels"] = ir.PostFXMaxPixels
		}
	}
	if ir.ShadowMaxPixels != 0 {
		out["shadowMaxPixels"] = ir.ShadowMaxPixels
	}
	if ir.ShadowAtlas {
		out["shadowAtlas"] = true
	}
	if ir.ShadowAtlasSize != 0 {
		out["shadowAtlasSize"] = ir.ShadowAtlasSize
	}
	if ir.ShadowAtlasMaxPixels != 0 {
		out["shadowAtlasMaxPixels"] = ir.ShadowAtlasMaxPixels
	}
	if ir.GPUDriven != nil {
		out["gpuDriven"] = ir.GPUDriven.legacyProps()
	}
	if len(ir.QualityLadder) > 0 {
		rungs := make([]map[string]any, 0, len(ir.QualityLadder))
		for _, r := range ir.QualityLadder {
			rungs = append(rungs, r.legacyProps())
		}
		out["qualityLadder"] = rungs
		if ir.QualityStartRung != 0 {
			out["qualityStartRung"] = ir.QualityStartRung
		}
	}
	if len(ir.PointQualityGroups) > 0 {
		groups := make(map[string]string, len(ir.PointQualityGroups))
		//gosx:allow map-range copies each entry independently; order does not matter
		for name, group := range ir.PointQualityGroups {
			groups[name] = group
		}
		out["pointQualityGroups"] = groups
	}
	if ir.AdaptiveCooldownMS != 0 {
		out["adaptiveCooldownMS"] = ir.AdaptiveCooldownMS
	}
	if ir.AdaptiveSevereCooldownMS != 0 {
		out["adaptiveSevereCooldownMS"] = ir.AdaptiveSevereCooldownMS
	}
	if ir.AutoQualityGovernor != nil {
		out["autoQualityGovernor"] = ir.AutoQualityGovernor.legacyProps()
	}
	if ir.BackendCaps != nil {
		out["backendCaps"] = ir.BackendCaps
	}
	if len(ir.ShaderLib) > 0 {
		lib := make(map[string]string, len(ir.ShaderLib))
		//gosx:allow map-range copies each entry independently; order does not matter
		for key, source := range ir.ShaderLib {
			lib[key] = source
		}
		out["shaderLib"] = lib
	}
	if len(ir.MotionProgram) > 0 {
		out["motionProgram"] = ir.MotionProgram
	}
	if len(ir.MaterialMotionProgram) > 0 {
		out["materialMotionProgram"] = ir.MaterialMotionProgram
	}
	return out
}

func legacyObjects(items []ObjectIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		out = append(out, item.legacyProps())
	}
	return out
}

func legacyMeshVertices(v *MeshVertices) map[string]any {
	if v == nil || len(v.Positions) == 0 {
		return nil
	}
	vert := map[string]any{
		"positions": vertexStream(append([]float64(nil), v.Positions...)),
		"count":     v.Count,
	}
	if len(v.Normals) > 0 {
		vert["normals"] = vertexStream(append([]float64(nil), v.Normals...))
	}
	if len(v.UVs) > 0 {
		vert["uvs"] = vertexStream(append([]float64(nil), v.UVs...))
	}
	if len(v.Tangents) > 0 {
		vert["tangents"] = vertexStream(append([]float64(nil), v.Tangents...))
	}
	// Indexed BufferGeometry keeps UNIQUE vertices in the streams above, so
	// the index list must travel with them. Dropping it made the browser
	// draw only the first count/3 triangles of the unique-vertex stream
	// (a two-triangle quad lost one triangle).
	if len(v.Indices) > 0 {
		vert["indices"] = append([]uint32(nil), v.Indices...)
	}
	if v.Immutable {
		vert["immutable"] = true
	}
	if v.Revision != nil {
		vert["revision"] = *v.Revision
	}
	if v.Dynamic {
		vert["dynamic"] = true
	}
	return vert
}

func (item ObjectIR) legacyProps() map[string]any {
	record := map[string]any{
		"id":   item.ID,
		"kind": item.Kind,
	}
	if item.Detail != nil {
		record["detail"] = cloneDetail(item.Detail)
	}
	setNumeric(record, "size", item.Size)
	setNumeric(record, "width", item.Width)
	setNumeric(record, "height", item.Height)
	setNumeric(record, "depth", item.Depth)
	setNumeric(record, "radius", item.Radius)
	setInt(record, "segments", item.Segments)
	if points := legacyLinePoints(item.Points); len(points) > 0 {
		record["points"] = points
	}
	if segments := legacyLineSegments(item.LineSegments); len(segments) > 0 {
		record["lineSegments"] = segments
	}
	if vert := legacyMeshVertices(item.Vertices); vert != nil {
		record["vertices"] = vert
	}
	setNumeric(record, "lineWidth", item.LineWidth)
	setNumeric(record, "radiusTop", item.RadiusTop)
	setNumeric(record, "radiusBottom", item.RadiusBottom)
	setNumeric(record, "tube", item.Tube)
	setInt(record, "radialSegments", item.RadialSegments)
	setInt(record, "tubularSegments", item.TubularSegments)
	setString(record, "materialKind", item.MaterialKind)
	setString(record, "color", item.Color)
	setString(record, "texture", item.Texture)
	setNumericPtr(record, "opacity", item.Opacity)
	setNumericPtr(record, "emissive", item.Emissive)
	setColor3Ptr(record, "emissiveColor", item.EmissiveColor)
	setNumericPtr(record, "normalScale", item.NormalScale)
	setNumericPtr(record, "occlusionStrength", item.OcclusionStrength)
	setString(record, "blendMode", item.BlendMode)
	setString(record, "renderPass", item.RenderPass)
	if item.Wireframe != nil {
		record["wireframe"] = *item.Wireframe
	}
	if item.DoubleSided != nil {
		record["doubleSided"] = *item.DoubleSided
	}
	if item.LineDash != nil {
		record["lineDash"] = *item.LineDash
	}
	setNumeric(record, "dashSize", item.DashSize)
	setNumeric(record, "gapSize", item.GapSize)
	setString(record, "customVertex", item.CustomVertex)
	setString(record, "customFragment", item.CustomFragment)
	setString(record, "customVertexWGSL", item.CustomVertexWGSL)
	setString(record, "customFragmentWGSL", item.CustomFragmentWGSL)
	setString(record, "specularFragmentGLSL", item.SpecularFragmentGLSL)
	setString(record, "specularFragmentWGSL", item.SpecularFragmentWGSL)
	if len(item.CustomUniforms) > 0 {
		record["customUniforms"] = cloneSceneAnyMap(item.CustomUniforms)
	}
	setString(record, "shaderBackend", item.ShaderBackend)
	if len(item.ShaderLayout) > 0 {
		record["shaderLayout"] = cloneSceneAnyMap(item.ShaderLayout)
	}
	setString(record, "shaderSource", item.ShaderSource)
	if len(item.ShaderSourceFiles) > 0 {
		record["shaderSourceFiles"] = cloneSceneStringMap(item.ShaderSourceFiles)
	}
	if item.Pickable != nil {
		record["pickable"] = *item.Pickable
	}
	if item.Visible != nil {
		record["visible"] = *item.Visible
	}
	if item.Selected {
		record["selected"] = true
	}
	if item.GizmoRing {
		record["gizmoRing"] = true
	}
	if item.GizmoHelper {
		record["gizmoHelper"] = true
	}
	setString(record, "gizmoFormMode", item.GizmoFormMode)
	setString(record, "qualityGroup", item.QualityGroup)
	setString(record, "outlineColor", item.OutlineColor)
	setNumeric(record, "outlineWidth", item.OutlineWidth)
	if item.CastShadow {
		record["castShadow"] = true
	}
	if item.ReceiveShadow {
		record["receiveShadow"] = true
	}
	if item.PlanarReflection != nil {
		record["planarReflection"] = *item.PlanarReflection
	}
	if item.StaticShadow {
		record["staticShadow"] = true
	}
	if item.DepthWrite != nil {
		record["depthWrite"] = *item.DepthWrite
	}
	setString(record, "overlay", item.Overlay)
	setInt(record, "overlayOrder", item.OverlayOrder)
	setNumeric(record, "roughness", item.Roughness)
	setNumeric(record, "metalness", item.Metalness)
	setNumeric(record, "clearcoat", item.Clearcoat)
	setNumeric(record, "clearcoatRoughness", item.ClearcoatRoughness)
	setString(record, "clearcoatMap", item.ClearcoatMap)
	setString(record, "clearcoatRoughnessMap", item.ClearcoatRoughnessMap)
	setString(record, "clearcoatNormalMap", item.ClearcoatNormalMap)
	setNumericPtr(record, "clearcoatNormalScale", item.ClearcoatNormalScale)
	setNumeric(record, "sheen", item.Sheen)
	setColor3Ptr(record, "sheenColor", item.SheenColor)
	setNumericPtr(record, "sheenRoughness", item.SheenRoughness)
	setString(record, "sheenColorMap", item.SheenColorMap)
	setString(record, "sheenRoughnessMap", item.SheenRoughnessMap)
	setNumeric(record, "transmission", item.Transmission)
	setString(record, "transmissionMap", item.TransmissionMap)
	setNumeric(record, "dispersion", item.Dispersion)
	setNumeric(record, "subsurface", item.Subsurface)
	setNumeric(record, "thickness", item.Thickness)
	setString(record, "thicknessMap", item.ThicknessMap)
	if item.SpecularAA != nil {
		record["specularAA"] = copySpecularAA(item.SpecularAA)
	}
	setNumeric(record, "attenuationDistance", item.AttenuationDistance)
	if item.AttenuationColor != nil {
		record["attenuationColor"] = *item.AttenuationColor
	}
	setNumeric(record, "iridescence", item.Iridescence)
	setNumericPtr(record, "iridescenceIOR", item.IridescenceIOR)
	setNumericPtr(record, "iridescenceThicknessMin", item.IridescenceThicknessMin)
	setNumericPtr(record, "iridescenceThicknessMax", item.IridescenceThicknessMax)
	setString(record, "iridescenceThicknessMap", item.IridescenceThicknessMap)
	setString(record, "iridescenceMap", item.IridescenceMap)
	setColor3Ptr(record, "rimColor", item.RimColor)
	setNumeric(record, "rimPower", item.RimPower)
	setNumeric(record, "rimStrength", item.RimStrength)
	setNumeric(record, "anisotropy", item.Anisotropy)
	setNumeric(record, "anisotropyRotation", item.AnisotropyRotation)
	setString(record, "anisotropyMap", item.AnisotropyMap)
	setNumericPtr(record, "ior", item.IOR)
	setNumericPtr(record, "specularIntensity", item.SpecularIntensity)
	setColor3Ptr(record, "specularColor", item.SpecularColor)
	setString(record, "normalMap", item.NormalMap)
	setString(record, "roughnessMap", item.RoughnessMap)
	setString(record, "metalnessMap", item.MetalnessMap)
	setString(record, "occlusionMap", item.OcclusionMap)
	setString(record, "ormMap", item.ORMMap)
	setString(record, "heightMap", item.HeightMap)
	setString(record, "specularIntensityMap", item.SpecularIntensityMap)
	setString(record, "specularColorMap", item.SpecularColorMap)
	setNumeric(record, "diffuseTransmission", item.DiffuseTransmission)
	setColor3Ptr(record, "diffuseTransmissionColor", item.DiffuseTransmissionColor)
	setString(record, "diffuseTransmissionMap", item.DiffuseTransmissionMap)
	setString(record, "diffuseTransmissionColorMap", item.DiffuseTransmissionColorMap)
	setString(record, "neuralBRDF", item.NeuralBRDF)
	setNumeric(record, "parallaxScale", item.ParallaxScale)
	setString(record, "emissiveMap", item.EmissiveMap)
	setAlphaCutoff(record, "alphaCutoff", item.AlphaCutoff)
	if descriptors := legacyTextureDescriptors(item.TextureDescriptors); len(descriptors) > 0 {
		record["textureDescriptors"] = descriptors
	}
	setString(record, "lodGroup", item.LODGroup)
	setInt(record, "lodLevel", item.LODLevel)
	setNumeric(record, "lodMinDistance", item.LODMinDistance)
	setNumeric(record, "lodMaxDistance", item.LODMaxDistance)
	setNumeric(record, "x", item.X)
	setNumeric(record, "y", item.Y)
	setNumeric(record, "z", item.Z)
	setNumeric(record, "rotationX", item.RotationX)
	setNumeric(record, "rotationY", item.RotationY)
	setNumeric(record, "rotationZ", item.RotationZ)
	setNumeric(record, "scaleX", item.ScaleX)
	setNumeric(record, "scaleY", item.ScaleY)
	setNumeric(record, "scaleZ", item.ScaleZ)
	if len(item.ParentMatrix) > 0 {
		record["parentMatrix"] = append([]float64(nil), item.ParentMatrix...)
	}
	setNumeric(record, "spinX", item.SpinX)
	setNumeric(record, "spinY", item.SpinY)
	setNumeric(record, "spinZ", item.SpinZ)
	setNumeric(record, "shiftX", item.ShiftX)
	setNumeric(record, "shiftY", item.ShiftY)
	setNumeric(record, "shiftZ", item.ShiftZ)
	setNumeric(record, "driftSpeed", item.DriftSpeed)
	setNumeric(record, "driftPhase", item.DriftPhase)
	applySceneLifecycleRecord(record, item.Transition, item.InState, item.OutState, item.Live)
	setString(record, "parentNode", item.ParentNode)
	return record
}

func legacyModels(items []ModelIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if record := item.legacyProps(); record != nil {
			out = append(out, record)
		}
	}
	return out
}

func (item ModelIR) legacyProps() map[string]any {
	src := strings.TrimSpace(item.Src)
	if src == "" {
		return nil
	}
	record := map[string]any{
		"id":  item.ID,
		"src": src,
	}
	if item.Detail != nil {
		record["detail"] = cloneDetail(item.Detail)
	}
	setString(record, "previewSrc", item.PreviewSrc)
	setString(record, "fullSrc", item.FullSrc)
	if item.Progressive {
		record["progressive"] = true
	}
	setNumeric(record, "x", item.X)
	setNumeric(record, "y", item.Y)
	setNumeric(record, "z", item.Z)
	setNumeric(record, "rotationX", item.RotationX)
	setNumeric(record, "rotationY", item.RotationY)
	setNumeric(record, "rotationZ", item.RotationZ)
	setNumeric(record, "scaleX", item.ScaleX)
	setNumeric(record, "scaleY", item.ScaleY)
	setNumeric(record, "scaleZ", item.ScaleZ)
	if len(item.ParentMatrix) > 0 {
		record["parentMatrix"] = append([]float64(nil), item.ParentMatrix...)
	}
	setNumeric(record, "bounds", item.Bounds)
	setString(record, "fit", item.Fit)
	setString(record, "fitAlign", item.FitAlign)
	if item.Static != nil {
		record["static"] = *item.Static
	}
	if item.MaterialKind != "" {
		record["materialKind"] = item.MaterialKind
	}
	if item.Color != "" {
		record["color"] = item.Color
	}
	if item.Texture != "" {
		record["texture"] = item.Texture
	}
	if item.Opacity != nil {
		record["opacity"] = *item.Opacity
	}
	if item.Emissive != nil {
		record["emissive"] = *item.Emissive
	}
	setColor3Ptr(record, "emissiveColor", item.EmissiveColor)
	setNumericPtr(record, "normalScale", item.NormalScale)
	setNumericPtr(record, "occlusionStrength", item.OcclusionStrength)
	setNumeric(record, "roughness", item.Roughness)
	setNumeric(record, "metalness", item.Metalness)
	setNumeric(record, "clearcoat", item.Clearcoat)
	setNumeric(record, "clearcoatRoughness", item.ClearcoatRoughness)
	setString(record, "clearcoatMap", item.ClearcoatMap)
	setString(record, "clearcoatRoughnessMap", item.ClearcoatRoughnessMap)
	setString(record, "clearcoatNormalMap", item.ClearcoatNormalMap)
	setNumericPtr(record, "clearcoatNormalScale", item.ClearcoatNormalScale)
	setNumeric(record, "sheen", item.Sheen)
	setColor3Ptr(record, "sheenColor", item.SheenColor)
	setNumericPtr(record, "sheenRoughness", item.SheenRoughness)
	setString(record, "sheenColorMap", item.SheenColorMap)
	setString(record, "sheenRoughnessMap", item.SheenRoughnessMap)
	setNumeric(record, "transmission", item.Transmission)
	setString(record, "transmissionMap", item.TransmissionMap)
	setNumeric(record, "dispersion", item.Dispersion)
	setNumeric(record, "subsurface", item.Subsurface)
	setNumeric(record, "thickness", item.Thickness)
	setString(record, "thicknessMap", item.ThicknessMap)
	if item.SpecularAA != nil {
		record["specularAA"] = copySpecularAA(item.SpecularAA)
	}
	setNumeric(record, "attenuationDistance", item.AttenuationDistance)
	if item.AttenuationColor != nil {
		record["attenuationColor"] = *item.AttenuationColor
	}
	setNumeric(record, "iridescence", item.Iridescence)
	setNumericPtr(record, "iridescenceIOR", item.IridescenceIOR)
	setNumericPtr(record, "iridescenceThicknessMin", item.IridescenceThicknessMin)
	setNumericPtr(record, "iridescenceThicknessMax", item.IridescenceThicknessMax)
	setString(record, "iridescenceThicknessMap", item.IridescenceThicknessMap)
	setString(record, "iridescenceMap", item.IridescenceMap)
	setColor3Ptr(record, "rimColor", item.RimColor)
	setNumeric(record, "rimPower", item.RimPower)
	setNumeric(record, "rimStrength", item.RimStrength)
	setNumeric(record, "anisotropy", item.Anisotropy)
	setNumeric(record, "anisotropyRotation", item.AnisotropyRotation)
	setString(record, "anisotropyMap", item.AnisotropyMap)
	setNumericPtr(record, "ior", item.IOR)
	setNumericPtr(record, "specularIntensity", item.SpecularIntensity)
	setColor3Ptr(record, "specularColor", item.SpecularColor)
	setString(record, "normalMap", item.NormalMap)
	setString(record, "roughnessMap", item.RoughnessMap)
	setString(record, "metalnessMap", item.MetalnessMap)
	setString(record, "occlusionMap", item.OcclusionMap)
	setString(record, "ormMap", item.ORMMap)
	setString(record, "heightMap", item.HeightMap)
	setString(record, "specularIntensityMap", item.SpecularIntensityMap)
	setString(record, "specularColorMap", item.SpecularColorMap)
	setNumeric(record, "diffuseTransmission", item.DiffuseTransmission)
	setColor3Ptr(record, "diffuseTransmissionColor", item.DiffuseTransmissionColor)
	setString(record, "diffuseTransmissionMap", item.DiffuseTransmissionMap)
	setString(record, "diffuseTransmissionColorMap", item.DiffuseTransmissionColorMap)
	setString(record, "neuralBRDF", item.NeuralBRDF)
	setNumeric(record, "parallaxScale", item.ParallaxScale)
	setString(record, "emissiveMap", item.EmissiveMap)
	setAlphaCutoff(record, "alphaCutoff", item.AlphaCutoff)
	if descriptors := legacyTextureDescriptors(item.TextureDescriptors); len(descriptors) > 0 {
		record["textureDescriptors"] = descriptors
	}
	if item.BlendMode != "" {
		record["blendMode"] = item.BlendMode
	}
	if item.RenderPass != "" {
		record["renderPass"] = item.RenderPass
	}
	if item.Wireframe != nil {
		record["wireframe"] = *item.Wireframe
	}
	if item.DoubleSided != nil {
		record["doubleSided"] = *item.DoubleSided
	}
	if item.DepthWrite != nil {
		record["depthWrite"] = *item.DepthWrite
	}
	if item.Pickable != nil {
		record["pickable"] = *item.Pickable
	}
	if item.Visible != nil {
		record["visible"] = *item.Visible
	}
	if item.PlanarReflection != nil {
		record["planarReflection"] = *item.PlanarReflection
	}
	if item.StaticShadow {
		record["staticShadow"] = true
	}
	setString(record, "animation", item.Animation)
	setString(record, "animationSeq", item.AnimationSeq)
	setNumericPtr(record, "animationSpeed", nonNegativeFloatPtr(item.AnimationSpeed))
	setNumericPtr(record, "animationWeight", nonNegativeFloatPtr(item.AnimationWeight))
	setIntPtr(record, "animationFadeInMS", nonNegativeIntPtr(item.AnimationFadeInMS))
	setIntPtr(record, "animationFadeOutMS", nonNegativeIntPtr(item.AnimationFadeOutMS))
	if item.ClipSampled {
		record["clipSampled"] = true
	}
	if item.RootMotion {
		record["rootMotion"] = true
	}
	if weights := finiteMorphWeights(item.MorphWeights); len(weights) > 0 {
		record["morphWeights"] = weights
	}
	if len(item.Attachments) > 0 {
		record["attachments"] = item.Attachments
	}
	if scales := positiveJointScales(item.JointScales); len(scales) > 0 {
		record["jointScales"] = scales
	}
	if item.Loop != nil {
		record["loop"] = *item.Loop
	}
	setString(record, "lodGroup", item.LODGroup)
	setInt(record, "lodLevel", item.LODLevel)
	setNumeric(record, "lodMinDistance", item.LODMinDistance)
	setNumeric(record, "lodMaxDistance", item.LODMaxDistance)
	applySceneLifecycleRecord(record, item.Transition, item.InState, item.OutState, item.Live)
	return record
}

func legacyPointsList(items []PointsIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		out = append(out, item.legacyProps())
	}
	return out
}

func (item PointsIR) legacyProps() map[string]any {
	record := map[string]any{
		"id":    item.ID,
		"count": item.Count,
	}
	if item.Generator != nil {
		record["generator"] = item.Generator.legacyProps()
	}
	if len(item.CompressedPositions) > 0 {
		record["compressedPositions"] = item.CompressedPositions
	} else if len(item.Positions) > 0 {
		record["positions"] = item.Positions
	}
	if len(item.PreviewPositions) > 0 {
		record["previewPositions"] = item.PreviewPositions
	}
	if len(item.CompressedSizes) > 0 {
		record["compressedSizes"] = item.CompressedSizes
	} else if len(item.Sizes) > 0 {
		record["sizes"] = item.Sizes
	}
	if len(item.PreviewSizes) > 0 {
		record["previewSizes"] = item.PreviewSizes
	}
	if len(item.Colors) > 0 {
		record["colors"] = item.Colors
	}
	setString(record, "color", item.Color)
	setString(record, "style", item.Style)
	setNumeric(record, "size", item.Size)
	setNumeric(record, "minPixelSize", item.MinPixelSize)
	setNumeric(record, "maxPixelSize", item.MaxPixelSize)
	setNumeric(record, "opacity", item.Opacity)
	setString(record, "blendMode", item.BlendMode)
	if item.DepthWrite != nil {
		record["depthWrite"] = *item.DepthWrite
	}
	if item.Attenuation {
		record["attenuation"] = true
	}
	setNumeric(record, "x", item.X)
	setNumeric(record, "y", item.Y)
	setNumeric(record, "z", item.Z)
	setNumeric(record, "rotationX", item.RotationX)
	setNumeric(record, "rotationY", item.RotationY)
	setNumeric(record, "rotationZ", item.RotationZ)
	if len(item.ParentMatrix) > 0 {
		record["parentMatrix"] = append([]float64(nil), item.ParentMatrix...)
	}
	setNumeric(record, "spinX", item.SpinX)
	setNumeric(record, "spinY", item.SpinY)
	setNumeric(record, "spinZ", item.SpinZ)
	setInt(record, "positionStride", item.PositionStride)
	// Authored shader fields (nil → absent → builtin pipeline used).
	setString(record, "customVertex", item.CustomVertex)
	setString(record, "customFragment", item.CustomFragment)
	setString(record, "customVertexWGSL", item.CustomVertexWGSL)
	setString(record, "customFragmentWGSL", item.CustomFragmentWGSL)
	setString(record, "specularFragmentGLSL", item.SpecularFragmentGLSL)
	setString(record, "specularFragmentWGSL", item.SpecularFragmentWGSL)
	setString(record, "customVertexRef", item.CustomVertexRef)
	setString(record, "customFragmentRef", item.CustomFragmentRef)
	setString(record, "customVertexWGSLRef", item.CustomVertexWGSLRef)
	setString(record, "customFragmentWGSLRef", item.CustomFragmentWGSLRef)
	setString(record, "specularFragmentGLSLRef", item.SpecularFragmentGLSLRef)
	setString(record, "specularFragmentWGSLRef", item.SpecularFragmentWGSLRef)
	if len(item.CustomUniforms) > 0 {
		record["customUniforms"] = item.CustomUniforms
	}
	setString(record, "shaderBackend", item.ShaderBackend)
	if len(item.ShaderLayout) > 0 {
		record["shaderLayout"] = item.ShaderLayout
	}
	setString(record, "shaderSource", item.ShaderSource)
	if len(item.ShaderSourceFiles) > 0 {
		record["shaderSourceFiles"] = cloneSceneStringMap(item.ShaderSourceFiles)
	}
	setString(record, "qualityGroup", item.QualityGroup)
	applySceneLifecycleRecord(record, item.Transition, item.InState, item.OutState, item.Live)
	setString(record, "parentNode", item.ParentNode)
	return record
}

// legacyProps flattens the generator descriptor into the attribute map the
// client runtime reads. Zero-valued fields are omitted so an unused lane costs
// nothing on the wire.
func (gen PointsGeneratorIR) legacyProps() map[string]any {
	record := map[string]any{"kind": gen.Kind}
	setInt(record, "seed", gen.Seed)
	setInt(record, "stride", gen.Stride)
	setInt(record, "offsetX", gen.OffsetX)
	setInt(record, "offsetY", gen.OffsetY)
	setInt(record, "offsetZ", gen.OffsetZ)
	setInt(record, "offsetSize", gen.OffsetSize)
	setNumeric(record, "centerX", gen.CenterX)
	setNumeric(record, "centerY", gen.CenterY)
	setNumeric(record, "centerZ", gen.CenterZ)
	setNumeric(record, "extentX", gen.ExtentX)
	setNumeric(record, "extentY", gen.ExtentY)
	setNumeric(record, "extentZ", gen.ExtentZ)
	setNumeric(record, "sizeMin", gen.SizeMin)
	setNumeric(record, "sizeMax", gen.SizeMax)
	setNumeric(record, "sizeExp", gen.SizeExp)
	return record
}

func legacyInstancedMeshes(items []InstancedMeshIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		out = append(out, item.legacyProps())
	}
	return out
}

func (item InstancedMeshIR) legacyProps() map[string]any {
	record := map[string]any{
		"id":    item.ID,
		"count": item.Count,
		"kind":  item.Kind,
	}
	if item.Detail != nil {
		record["detail"] = cloneDetail(item.Detail)
	}
	setNumeric(record, "size", item.Size)
	setNumeric(record, "width", item.Width)
	setNumeric(record, "height", item.Height)
	setNumeric(record, "depth", item.Depth)
	setNumeric(record, "radius", item.Radius)
	setNumeric(record, "radiusTop", item.RadiusTop)
	setNumeric(record, "radiusBottom", item.RadiusBottom)
	setNumeric(record, "tube", item.Tube)
	setInt(record, "segments", item.Segments)
	setInt(record, "radialSegments", item.RadialSegments)
	setInt(record, "tubularSegments", item.TubularSegments)
	if vert := legacyMeshVertices(item.Vertices); vert != nil {
		record["vertices"] = vert
	}
	setString(record, "materialKind", item.MaterialKind)
	setString(record, "color", item.Color)
	setString(record, "texture", item.Texture)
	setNumericPtr(record, "opacity", item.Opacity)
	setNumericPtr(record, "emissive", item.Emissive)
	setColor3Ptr(record, "emissiveColor", item.EmissiveColor)
	setNumericPtr(record, "normalScale", item.NormalScale)
	setNumericPtr(record, "occlusionStrength", item.OcclusionStrength)
	setString(record, "blendMode", item.BlendMode)
	setString(record, "renderPass", item.RenderPass)
	setBool(record, "wireframe", item.Wireframe)
	setBool(record, "doubleSided", item.DoubleSided)
	setBool(record, "depthWrite", item.DepthWrite)
	setNumeric(record, "roughness", item.Roughness)
	setNumeric(record, "metalness", item.Metalness)
	setNumeric(record, "clearcoat", item.Clearcoat)
	setNumeric(record, "clearcoatRoughness", item.ClearcoatRoughness)
	setString(record, "clearcoatMap", item.ClearcoatMap)
	setString(record, "clearcoatRoughnessMap", item.ClearcoatRoughnessMap)
	setString(record, "clearcoatNormalMap", item.ClearcoatNormalMap)
	setNumericPtr(record, "clearcoatNormalScale", item.ClearcoatNormalScale)
	setNumeric(record, "sheen", item.Sheen)
	setColor3Ptr(record, "sheenColor", item.SheenColor)
	setNumericPtr(record, "sheenRoughness", item.SheenRoughness)
	setString(record, "sheenColorMap", item.SheenColorMap)
	setString(record, "sheenRoughnessMap", item.SheenRoughnessMap)
	setNumeric(record, "transmission", item.Transmission)
	setString(record, "transmissionMap", item.TransmissionMap)
	setNumeric(record, "dispersion", item.Dispersion)
	setNumeric(record, "subsurface", item.Subsurface)
	setNumeric(record, "thickness", item.Thickness)
	setString(record, "thicknessMap", item.ThicknessMap)
	if item.SpecularAA != nil {
		record["specularAA"] = copySpecularAA(item.SpecularAA)
	}
	setNumeric(record, "attenuationDistance", item.AttenuationDistance)
	if item.AttenuationColor != nil {
		record["attenuationColor"] = *item.AttenuationColor
	}
	setNumeric(record, "iridescence", item.Iridescence)
	setNumericPtr(record, "iridescenceIOR", item.IridescenceIOR)
	setNumericPtr(record, "iridescenceThicknessMin", item.IridescenceThicknessMin)
	setNumericPtr(record, "iridescenceThicknessMax", item.IridescenceThicknessMax)
	setString(record, "iridescenceThicknessMap", item.IridescenceThicknessMap)
	setString(record, "iridescenceMap", item.IridescenceMap)
	setColor3Ptr(record, "rimColor", item.RimColor)
	setNumeric(record, "rimPower", item.RimPower)
	setNumeric(record, "rimStrength", item.RimStrength)
	setNumeric(record, "anisotropy", item.Anisotropy)
	setNumeric(record, "anisotropyRotation", item.AnisotropyRotation)
	setString(record, "anisotropyMap", item.AnisotropyMap)
	setNumericPtr(record, "ior", item.IOR)
	setNumericPtr(record, "specularIntensity", item.SpecularIntensity)
	setColor3Ptr(record, "specularColor", item.SpecularColor)
	setString(record, "normalMap", item.NormalMap)
	setString(record, "roughnessMap", item.RoughnessMap)
	setString(record, "metalnessMap", item.MetalnessMap)
	setString(record, "occlusionMap", item.OcclusionMap)
	setString(record, "ormMap", item.ORMMap)
	setString(record, "heightMap", item.HeightMap)
	setString(record, "specularIntensityMap", item.SpecularIntensityMap)
	setString(record, "specularColorMap", item.SpecularColorMap)
	setNumeric(record, "diffuseTransmission", item.DiffuseTransmission)
	setColor3Ptr(record, "diffuseTransmissionColor", item.DiffuseTransmissionColor)
	setString(record, "diffuseTransmissionMap", item.DiffuseTransmissionMap)
	setString(record, "diffuseTransmissionColorMap", item.DiffuseTransmissionColorMap)
	setString(record, "neuralBRDF", item.NeuralBRDF)
	setNumeric(record, "parallaxScale", item.ParallaxScale)
	setString(record, "emissiveMap", item.EmissiveMap)
	setAlphaCutoff(record, "alphaCutoff", item.AlphaCutoff)
	if descriptors := legacyTextureDescriptors(item.TextureDescriptors); len(descriptors) > 0 {
		record["textureDescriptors"] = descriptors
	}
	if len(item.CompressedTransforms) > 0 {
		record["compressedTransforms"] = item.CompressedTransforms
	} else if len(item.Transforms) > 0 {
		record["transforms"] = item.Transforms
	}
	if len(item.Colors) > 0 {
		record["colors"] = item.Colors
	}
	if len(item.Attributes) > 0 {
		record["attributes"] = item.Attributes
	}
	if len(item.PreviewTransforms) > 0 {
		record["previewTransforms"] = item.PreviewTransforms
	}
	setInt(record, "transformStride", item.TransformStride)
	setBool(record, "pickable", item.Pickable)
	if item.CastShadow {
		record["castShadow"] = true
	}
	if item.ReceiveShadow {
		record["receiveShadow"] = true
	}
	setString(record, "overlay", item.Overlay)
	setInt(record, "overlayOrder", item.OverlayOrder)
	// GPU cull kernel fields (additive — only emitted when set).
	if item.CullKernelWGSL != "" {
		record["cullKernelWGSL"] = item.CullKernelWGSL
	}
	if item.CullKernelWGSLRef != "" {
		record["cullKernelWGSLRef"] = item.CullKernelWGSLRef
	}
	setString(record, "cullKernelEntry", item.CullKernelEntry)
	setNumeric(record, "cullRadius", item.CullRadius)
	setString(record, "cullBackend", item.CullBackend)
	setString(record, "parentNode", item.ParentNode)
	setString(record, "lodGroup", item.LODGroup)
	setInt(record, "lodLevel", item.LODLevel)
	setNumeric(record, "lodMinDistance", item.LODMinDistance)
	setNumeric(record, "lodMaxDistance", item.LODMaxDistance)
	setNumeric(record, "x", item.X)
	setNumeric(record, "y", item.Y)
	setNumeric(record, "z", item.Z)
	if item.Wind != nil {
		record["wind"] = item.Wind
	}
	applySceneLifecycleRecord(record, item.Transition, item.InState, item.OutState, item.Live)
	return record
}

func legacyInstancedGLBMeshes(items []InstancedGLBMeshIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		out = append(out, item.legacyProps())
	}
	return out
}

func (item InstancedGLBMeshIR) legacyProps() map[string]any {
	src := strings.TrimSpace(item.Src)
	if src == "" {
		return nil
	}
	record := map[string]any{
		"id":  item.ID,
		"src": src,
	}
	if item.Detail != nil {
		record["detail"] = cloneDetail(item.Detail)
	}
	setString(record, "materialKind", item.MaterialKind)
	setString(record, "color", item.Color)
	setString(record, "texture", item.Texture)
	setString(record, "normalMap", item.NormalMap)
	setString(record, "metalnessMap", item.MetalnessMap)
	setString(record, "roughnessMap", item.RoughnessMap)
	setString(record, "occlusionMap", item.OcclusionMap)
	setString(record, "emissiveMap", item.EmissiveMap)
	setString(record, "ormMap", item.ORMMap)
	setString(record, "heightMap", item.HeightMap)
	setString(record, "specularIntensityMap", item.SpecularIntensityMap)
	setString(record, "specularColorMap", item.SpecularColorMap)
	setNumeric(record, "diffuseTransmission", item.DiffuseTransmission)
	setColor3Ptr(record, "diffuseTransmissionColor", item.DiffuseTransmissionColor)
	setString(record, "diffuseTransmissionMap", item.DiffuseTransmissionMap)
	setString(record, "diffuseTransmissionColorMap", item.DiffuseTransmissionColorMap)
	setString(record, "neuralBRDF", item.NeuralBRDF)
	if item.ParallaxScale > 0 {
		record["parallaxScale"] = item.ParallaxScale
	}
	setNumericPtr(record, "opacity", item.Opacity)
	setNumericPtr(record, "emissive", item.Emissive)
	setColor3Ptr(record, "emissiveColor", item.EmissiveColor)
	setNumericPtr(record, "normalScale", item.NormalScale)
	setNumericPtr(record, "occlusionStrength", item.OcclusionStrength)
	setString(record, "blendMode", item.BlendMode)
	setNumeric(record, "roughness", item.Roughness)
	setNumeric(record, "metalness", item.Metalness)
	setNumericPtr(record, "ior", item.IOR)
	setNumericPtr(record, "specularIntensity", item.SpecularIntensity)
	setColor3Ptr(record, "specularColor", item.SpecularColor)
	setAlphaCutoff(record, "alphaCutoff", item.AlphaCutoff)
	setNumeric(record, "clearcoat", item.Clearcoat)
	setNumeric(record, "clearcoatRoughness", item.ClearcoatRoughness)
	setString(record, "clearcoatMap", item.ClearcoatMap)
	setString(record, "clearcoatRoughnessMap", item.ClearcoatRoughnessMap)
	setString(record, "clearcoatNormalMap", item.ClearcoatNormalMap)
	setNumericPtr(record, "clearcoatNormalScale", item.ClearcoatNormalScale)
	setNumeric(record, "sheen", item.Sheen)
	setColor3Ptr(record, "sheenColor", item.SheenColor)
	setNumericPtr(record, "sheenRoughness", item.SheenRoughness)
	setString(record, "sheenColorMap", item.SheenColorMap)
	setString(record, "sheenRoughnessMap", item.SheenRoughnessMap)
	setNumeric(record, "transmission", item.Transmission)
	setString(record, "transmissionMap", item.TransmissionMap)
	setNumeric(record, "dispersion", item.Dispersion)
	setNumeric(record, "subsurface", item.Subsurface)
	setNumeric(record, "thickness", item.Thickness)
	setString(record, "thicknessMap", item.ThicknessMap)
	if item.SpecularAA != nil {
		record["specularAA"] = copySpecularAA(item.SpecularAA)
	}
	setNumeric(record, "attenuationDistance", item.AttenuationDistance)
	if item.AttenuationColor != nil {
		record["attenuationColor"] = *item.AttenuationColor
	}
	setNumeric(record, "iridescence", item.Iridescence)
	setNumericPtr(record, "iridescenceIOR", item.IridescenceIOR)
	setNumericPtr(record, "iridescenceThicknessMin", item.IridescenceThicknessMin)
	setNumericPtr(record, "iridescenceThicknessMax", item.IridescenceThicknessMax)
	setString(record, "iridescenceThicknessMap", item.IridescenceThicknessMap)
	setString(record, "iridescenceMap", item.IridescenceMap)
	setNumeric(record, "anisotropy", item.Anisotropy)
	setNumeric(record, "anisotropyRotation", item.AnisotropyRotation)
	setString(record, "anisotropyMap", item.AnisotropyMap)
	setString(record, "renderPass", item.RenderPass)
	setBool(record, "wireframe", item.Wireframe)
	setBool(record, "doubleSided", item.DoubleSided)
	setColor3Ptr(record, "rimColor", item.RimColor)
	setNumeric(record, "rimPower", item.RimPower)
	setNumeric(record, "rimStrength", item.RimStrength)
	setString(record, "customVertex", item.CustomVertex)
	setString(record, "customFragment", item.CustomFragment)
	setString(record, "customVertexWGSL", item.CustomVertexWGSL)
	setString(record, "customFragmentWGSL", item.CustomFragmentWGSL)
	setString(record, "specularFragmentGLSL", item.SpecularFragmentGLSL)
	setString(record, "specularFragmentWGSL", item.SpecularFragmentWGSL)
	setString(record, "customVertexRef", item.CustomVertexRef)
	setString(record, "customFragmentRef", item.CustomFragmentRef)
	setString(record, "customVertexWGSLRef", item.CustomVertexWGSLRef)
	setString(record, "customFragmentWGSLRef", item.CustomFragmentWGSLRef)
	setString(record, "specularFragmentGLSLRef", item.SpecularFragmentGLSLRef)
	setString(record, "specularFragmentWGSLRef", item.SpecularFragmentWGSLRef)
	if len(item.CustomUniforms) > 0 {
		record["customUniforms"] = cloneSceneAnyMap(item.CustomUniforms)
	}
	setString(record, "shaderBackend", item.ShaderBackend)
	if len(item.ShaderLayout) > 0 {
		record["shaderLayout"] = cloneSceneAnyMap(item.ShaderLayout)
	}
	setString(record, "shaderSource", item.ShaderSource)
	if len(item.ShaderSourceFiles) > 0 {
		record["shaderSourceFiles"] = cloneSceneStringMap(item.ShaderSourceFiles)
	}
	if item.Pickable != nil {
		record["pickable"] = *item.Pickable
	}
	if item.Visible != nil {
		record["visible"] = *item.Visible
	}
	if item.Static != nil {
		record["static"] = *item.Static
	}
	if item.SharedAppearance {
		record["sharedAppearance"] = true
	}
	setString(record, "parentNode", item.ParentNode)
	if len(item.Palette) > 0 {
		record["palette"] = append([]string(nil), item.Palette...)
	}
	if len(item.Instances) > 0 {
		instances := make([]map[string]any, 0, len(item.Instances))
		for _, inst := range item.Instances {
			instRecord := map[string]any{}
			setString(instRecord, "animation", inst.Animation)
			setNumeric(instRecord, "animationTime", inst.AnimationTime)
			if inst.AnimationLoop {
				instRecord["animationLoop"] = true
			}
			if inst.ID != "" {
				instRecord["id"] = inst.ID
			}
			setNumeric(instRecord, "x", inst.X)
			setNumeric(instRecord, "y", inst.Y)
			setNumeric(instRecord, "z", inst.Z)
			setNumeric(instRecord, "scaleX", inst.ScaleX)
			setNumeric(instRecord, "scaleY", inst.ScaleY)
			setNumeric(instRecord, "scaleZ", inst.ScaleZ)
			setNumeric(instRecord, "rotationX", inst.RotationX)
			setNumeric(instRecord, "rotationY", inst.RotationY)
			setNumeric(instRecord, "rotationZ", inst.RotationZ)
			if len(inst.ParentMatrix) > 0 {
				instRecord["parentMatrix"] = append([]float64(nil), inst.ParentMatrix...)
			}
			setInt(instRecord, "tint", inst.Tint)
			instances = append(instances, instRecord)
		}
		record["instances"] = instances
	}
	return record
}

func legacyComputeParticles(items []ComputeParticlesIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		out = append(out, item.legacyProps())
	}
	return out
}

func (item ComputeParticlesIR) legacyProps() map[string]any {
	record := map[string]any{
		"id":    item.ID,
		"count": item.Count,
	}
	emitter := map[string]any{}
	setString(emitter, "kind", item.Emitter.Kind)
	setNumeric(emitter, "x", item.Emitter.X)
	setNumeric(emitter, "y", item.Emitter.Y)
	setNumeric(emitter, "z", item.Emitter.Z)
	setNumeric(emitter, "radius", item.Emitter.Radius)
	setNumeric(emitter, "rate", item.Emitter.Rate)
	setNumeric(emitter, "lifetime", item.Emitter.Lifetime)
	setInt(emitter, "arms", item.Emitter.Arms)
	setNumeric(emitter, "wind", item.Emitter.Wind)
	setNumeric(emitter, "scatter", item.Emitter.Scatter)
	setNumeric(emitter, "rotationX", item.Emitter.RotationX)
	setNumeric(emitter, "rotationY", item.Emitter.RotationY)
	setNumeric(emitter, "rotationZ", item.Emitter.RotationZ)
	setNumeric(emitter, "spinX", item.Emitter.SpinX)
	setNumeric(emitter, "spinY", item.Emitter.SpinY)
	setNumeric(emitter, "spinZ", item.Emitter.SpinZ)
	if item.Emitter.Once {
		emitter["once"] = true
	}
	record["emitter"] = emitter
	if len(item.Forces) > 0 {
		forces := make([]map[string]any, 0, len(item.Forces))
		for _, f := range item.Forces {
			force := map[string]any{}
			setString(force, "kind", f.Kind)
			setNumeric(force, "strength", f.Strength)
			setNumeric(force, "x", f.X)
			setNumeric(force, "y", f.Y)
			setNumeric(force, "z", f.Z)
			setNumeric(force, "frequency", f.Frequency)
			forces = append(forces, force)
		}
		record["forces"] = forces
	}
	material := map[string]any{}
	setString(material, "color", item.Material.Color)
	setString(material, "colorEnd", item.Material.ColorEnd)
	setString(material, "style", item.Material.Style)
	setNumeric(material, "size", item.Material.Size)
	setNumeric(material, "sizeEnd", item.Material.SizeEnd)
	setNumeric(material, "opacity", item.Material.Opacity)
	setNumeric(material, "opacityEnd", item.Material.OpacityEnd)
	setString(material, "blendMode", item.Material.BlendMode)
	if item.Material.Attenuation {
		material["attenuation"] = true
	}
	record["material"] = material
	setNumeric(record, "bounds", item.Bounds)
	// computeWGSL is stored verbatim: do not TrimSpace (callers own the source).
	if item.ComputeWGSL != "" {
		record["computeWGSL"] = item.ComputeWGSL
	}
	setString(record, "computeEntry", item.ComputeEntry)
	setString(record, "computeBackend", item.ComputeBackend)
	// Render-pass authored shader fields.
	setString(record, "renderVertex", item.RenderVertex)
	setString(record, "renderFragment", item.RenderFragment)
	setString(record, "renderVertexWGSL", item.RenderVertexWGSL)
	setString(record, "renderFragmentWGSL", item.RenderFragmentWGSL)
	setString(record, "renderVertexRef", item.RenderVertexRef)
	setString(record, "renderFragmentRef", item.RenderFragmentRef)
	setString(record, "renderVertexWGSLRef", item.RenderVertexWGSLRef)
	setString(record, "renderFragmentWGSLRef", item.RenderFragmentWGSLRef)
	if len(item.RenderUniforms) > 0 {
		record["renderUniforms"] = item.RenderUniforms
	}
	setString(record, "renderShaderBackend", item.RenderShaderBackend)
	if len(item.RenderShaderLayout) > 0 {
		record["renderShaderLayout"] = item.RenderShaderLayout
	}
	setString(record, "renderShaderSource", item.RenderShaderSource)
	if len(item.RenderShaderSourceFiles) > 0 {
		record["renderShaderSourceFiles"] = cloneSceneStringMap(item.RenderShaderSourceFiles)
	}
	applySceneLifecycleRecord(record, item.Transition, item.InState, item.OutState, item.Live)
	setString(record, "parentNode", item.ParentNode)
	return record
}

func legacyWaterSystems(items []WaterSystemIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		out = append(out, item.legacyProps())
	}
	return out
}

func (item WaterSystemIR) legacyProps() map[string]any {
	record := map[string]any{
		"id": item.ID,
	}
	setString(record, "interactionProfile", item.InteractionProfile)
	setString(record, "interactionTarget", item.InteractionTarget)
	setString(record, "interactionObject", item.InteractionObject)
	setInt(record, "resolution", item.Resolution)
	setInt(record, "surfaceResolution", item.SurfaceResolution)
	setInt(record, "surfaceMeshResolution", item.SurfaceMeshResolution)
	setString(record, "poolShape", item.PoolShape)
	setNumeric(record, "poolWidth", item.PoolWidth)
	setNumeric(record, "poolHeight", item.PoolHeight)
	setNumeric(record, "poolLength", item.PoolLength)
	setBool(record, "renderPool", item.RenderPool)
	setNumeric(record, "cornerRadius", item.CornerRadius)
	setNumeric(record, "waveSpeed", item.WaveSpeed)
	setNumeric(record, "damping", item.Damping)
	setNumeric(record, "normalScale", item.NormalScale)
	setInt(record, "seedDrops", item.SeedDrops)
	setNumeric(record, "dropRadius", item.DropRadius)
	setNumeric(record, "dropStrength", item.DropStrength)
	setInt(record, "dropEventID", item.DropEventID)
	setNumeric(record, "dropX", item.DropX)
	setNumeric(record, "dropZ", item.DropZ)
	setNumeric(record, "dropEventRadius", item.DropEventRadius)
	setNumeric(record, "dropEventStrength", item.DropEventStrength)
	setString(record, "tileTexture", item.TileTexture)
	setString(record, "cubeMap", item.CubeMap)
	setString(record, "shallowColor", item.ShallowColor)
	setString(record, "deepColor", item.DeepColor)
	setNumeric(record, "aboveWaterColorR", item.AboveWaterColorR)
	setNumeric(record, "aboveWaterColorG", item.AboveWaterColorG)
	setNumeric(record, "aboveWaterColorB", item.AboveWaterColorB)
	setInt(record, "causticsResolution", item.CausticsResolution)
	setInt(record, "objectTextureResolution", item.ObjectTextureResolution)
	setString(record, "objectTextureResolutionMode", item.ObjectTextureResolutionMode)
	setInt(record, "objectTexturePixelBudget", item.ObjectTexturePixelBudget)
	setInt(record, "objectShadowResolution", item.ObjectShadowResolution)
	if item.Caustics {
		record["caustics"] = true
	}
	if item.Reflection {
		record["reflection"] = true
	}
	if item.Refraction {
		record["refraction"] = true
	}
	if item.Paused {
		record["paused"] = true
	}
	if item.FollowCamera {
		record["followCamera"] = true
	}
	setNumeric(record, "lightDirectionX", item.LightDirectionX)
	setNumeric(record, "lightDirectionY", item.LightDirectionY)
	setNumeric(record, "lightDirectionZ", item.LightDirectionZ)
	setString(record, "activeObject", item.ActiveObject)
	setString(record, "objectKind", item.ObjectKind)
	setNumeric(record, "objectX", item.ObjectX)
	setNumeric(record, "objectY", item.ObjectY)
	setNumeric(record, "objectZ", item.ObjectZ)
	if item.ObjectPreviousSet {
		record["objectPreviousSet"] = true
	}
	setNumeric(record, "objectPreviousX", item.ObjectPreviousX)
	setNumeric(record, "objectPreviousY", item.ObjectPreviousY)
	setNumeric(record, "objectPreviousZ", item.ObjectPreviousZ)
	setNumeric(record, "objectRadius", item.ObjectRadius)
	setNumeric(record, "objectHalfSizeX", item.ObjectHalfSizeX)
	setNumeric(record, "objectHalfSizeY", item.ObjectHalfSizeY)
	setNumeric(record, "objectHalfSizeZ", item.ObjectHalfSizeZ)
	setNumeric(record, "objectDriftX", item.ObjectDriftX)
	setNumeric(record, "objectDriftY", item.ObjectDriftY)
	setNumeric(record, "objectDriftZ", item.ObjectDriftZ)
	setNumeric(record, "objectBobAmplitude", item.ObjectBobAmplitude)
	setNumeric(record, "objectBobSpeed", item.ObjectBobSpeed)
	setNumeric(record, "objectDisplacementScale", item.ObjectDisplacementScale)
	if len(item.ObjectDisplacementSpheres) > 0 {
		spheres := make([]map[string]any, 0, len(item.ObjectDisplacementSpheres))
		for _, sphere := range item.ObjectDisplacementSpheres {
			child := make(map[string]any)
			setNumeric(child, "offsetX", sphere.OffsetX)
			setNumeric(child, "offsetY", sphere.OffsetY)
			setNumeric(child, "offsetZ", sphere.OffsetZ)
			setNumeric(child, "radius", sphere.Radius)
			spheres = append(spheres, child)
		}
		record["objectDisplacementSpheres"] = spheres
	}
	if len(item.ObjectDisplacementEvents) > 0 {
		events := make([]map[string]any, 0, len(item.ObjectDisplacementEvents))
		for _, event := range item.ObjectDisplacementEvents {
			child := make(map[string]any)
			if event.ID > 0 {
				child["id"] = event.ID
			}
			setString(child, "activeObject", event.ActiveObject)
			setString(child, "objectKind", event.ObjectKind)
			setString(child, "objectSubtype", event.ObjectSubtype)
			setNumeric(child, "objectX", event.ObjectX)
			setNumeric(child, "objectY", event.ObjectY)
			setNumeric(child, "objectZ", event.ObjectZ)
			if event.ObjectPreviousSet {
				child["objectPreviousSet"] = true
			}
			setNumeric(child, "objectPreviousX", event.ObjectPreviousX)
			setNumeric(child, "objectPreviousY", event.ObjectPreviousY)
			setNumeric(child, "objectPreviousZ", event.ObjectPreviousZ)
			setNumeric(child, "objectRadius", event.ObjectRadius)
			setNumeric(child, "objectHalfSizeX", event.ObjectHalfSizeX)
			setNumeric(child, "objectHalfSizeY", event.ObjectHalfSizeY)
			setNumeric(child, "objectHalfSizeZ", event.ObjectHalfSizeZ)
			setNumeric(child, "objectDisplacementScale", event.ObjectDisplacementScale)
			if len(event.ObjectDisplacementSpheres) > 0 {
				spheres := make([]map[string]any, 0, len(event.ObjectDisplacementSpheres))
				for _, sphere := range event.ObjectDisplacementSpheres {
					grandchild := make(map[string]any)
					setNumeric(grandchild, "offsetX", sphere.OffsetX)
					setNumeric(grandchild, "offsetY", sphere.OffsetY)
					setNumeric(grandchild, "offsetZ", sphere.OffsetZ)
					setNumeric(grandchild, "radius", sphere.Radius)
					spheres = append(spheres, grandchild)
				}
				child["objectDisplacementSpheres"] = spheres
			}
			events = append(events, child)
		}
		record["objectDisplacementEvents"] = events
	}
	setString(record, "computeBackend", item.ComputeBackend)
	setString(record, "materialBackend", item.MaterialBackend)
	setString(record, "computeSource", item.ComputeSource)
	setString(record, "materialSource", item.MaterialSource)
	if len(item.ComputeSourceFiles) > 0 {
		record["computeSourceFiles"] = cloneSceneStringMap(item.ComputeSourceFiles)
	}
	if len(item.MaterialSourceFiles) > 0 {
		record["materialSourceFiles"] = cloneSceneStringMap(item.MaterialSourceFiles)
	}
	setString(record, "seedWGSL", item.SeedWGSL)
	setString(record, "dropWGSL", item.DropWGSL)
	setString(record, "displacementWGSL", item.DisplacementWGSL)
	setString(record, "simulationWGSL", item.SimulationWGSL)
	setString(record, "normalWGSL", item.NormalWGSL)
	setString(record, "causticsWGSL", item.CausticsWGSL)
	setString(record, "poolVertexWGSL", item.PoolVertexWGSL)
	setString(record, "poolFragmentWGSL", item.PoolFragmentWGSL)
	setString(record, "poolSelenaWGSL", item.PoolSelenaWGSL)
	setString(record, "surfaceVertexWGSL", item.SurfaceVertexWGSL)
	setString(record, "surfaceFragmentWGSL", item.SurfaceFragmentWGSL)
	setString(record, "surfaceBelowFragmentWGSL", item.SurfaceBelowFragmentWGSL)
	setString(record, "objectShadowWGSL", item.ObjectShadowWGSL)
	setString(record, "objectMeshShadowVertexWGSL", item.ObjectMeshShadowVertexWGSL)
	setString(record, "objectMeshShadowFragmentWGSL", item.ObjectMeshShadowFragmentWGSL)
	setString(record, "surfaceSelenaWGSL", item.SurfaceSelenaWGSL)
	setString(record, "surfaceBelowSelenaWGSL", item.SurfaceBelowSelenaWGSL)
	setString(record, "causticsSelenaWGSL", item.CausticsSelenaWGSL)
	setString(record, "objectShadowSelenaWGSL", item.ObjectShadowSelenaWGSL)
	setString(record, "compoundShadowSelenaWGSL", item.CompoundShadowSelenaWGSL)
	setString(record, "objectMeshShadowSelenaWGSL", item.ObjectMeshShadowSelenaWGSL)
	setString(record, "seedSelenaWGSL", item.SeedSelenaWGSL)
	setString(record, "dropSelenaWGSL", item.DropSelenaWGSL)
	setString(record, "displacementSelenaWGSL", item.DisplacementSelenaWGSL)
	setString(record, "simulationSelenaWGSL", item.SimulationSelenaWGSL)
	setString(record, "normalSelenaWGSL", item.NormalSelenaWGSL)
	setString(record, "displacementWGSLRef", item.DisplacementWGSLRef)
	setString(record, "seedWGSLRef", item.SeedWGSLRef)
	setString(record, "dropWGSLRef", item.DropWGSLRef)
	setString(record, "simulationWGSLRef", item.SimulationWGSLRef)
	setString(record, "normalWGSLRef", item.NormalWGSLRef)
	setString(record, "causticsWGSLRef", item.CausticsWGSLRef)
	setString(record, "poolVertexWGSLRef", item.PoolVertexWGSLRef)
	setString(record, "poolFragmentWGSLRef", item.PoolFragmentWGSLRef)
	setString(record, "surfaceVertexWGSLRef", item.SurfaceVertexWGSLRef)
	setString(record, "surfaceFragmentWGSLRef", item.SurfaceFragmentWGSLRef)
	setString(record, "surfaceBelowFragmentWGSLRef", item.SurfaceBelowFragmentWGSLRef)
	setString(record, "objectShadowWGSLRef", item.ObjectShadowWGSLRef)
	setString(record, "objectMeshShadowVertexWGSLRef", item.ObjectMeshShadowVertexWGSLRef)
	setString(record, "objectMeshShadowFragmentWGSLRef", item.ObjectMeshShadowFragmentWGSLRef)

	// Selena-compiled GLSL/GLES render + sim slots. They feed the WebGL/WebGL2
	// water fallback (the A1 sim driver + A2 render passes) and are ignored by
	// the WebGPU path, which consumes the *SelenaWGSL slots above instead.
	// Emitted inline (not hoisted into shaderLib) so the runtime reads them
	// directly.
	setString(record, "seedVertexGLSL", item.SeedVertexGLSL)
	setString(record, "seedFragmentGLSL", item.SeedFragmentGLSL)
	setString(record, "seedVertexGLES", item.SeedVertexGLES)
	setString(record, "seedFragmentGLES", item.SeedFragmentGLES)
	setString(record, "dropVertexGLSL", item.DropVertexGLSL)
	setString(record, "dropFragmentGLSL", item.DropFragmentGLSL)
	setString(record, "dropVertexGLES", item.DropVertexGLES)
	setString(record, "dropFragmentGLES", item.DropFragmentGLES)
	setString(record, "displacementVertexGLSL", item.DisplacementVertexGLSL)
	setString(record, "displacementFragmentGLSL", item.DisplacementFragmentGLSL)
	setString(record, "displacementVertexGLES", item.DisplacementVertexGLES)
	setString(record, "displacementFragmentGLES", item.DisplacementFragmentGLES)
	setString(record, "simulationVertexGLSL", item.SimulationVertexGLSL)
	setString(record, "simulationFragmentGLSL", item.SimulationFragmentGLSL)
	setString(record, "simulationVertexGLES", item.SimulationVertexGLES)
	setString(record, "simulationFragmentGLES", item.SimulationFragmentGLES)
	setString(record, "normalVertexGLSL", item.NormalVertexGLSL)
	setString(record, "normalFragmentGLSL", item.NormalFragmentGLSL)
	setString(record, "normalVertexGLES", item.NormalVertexGLES)
	setString(record, "normalFragmentGLES", item.NormalFragmentGLES)
	setString(record, "causticsVertexGLSL", item.CausticsVertexGLSL)
	setString(record, "causticsFragmentGLSL", item.CausticsFragmentGLSL)
	setString(record, "causticsVertexGLES", item.CausticsVertexGLES)
	setString(record, "causticsFragmentGLES", item.CausticsFragmentGLES)
	setString(record, "poolVertexGLSL", item.PoolVertexGLSL)
	setString(record, "poolFragmentGLSL", item.PoolFragmentGLSL)
	setString(record, "poolVertexGLES", item.PoolVertexGLES)
	setString(record, "poolFragmentGLES", item.PoolFragmentGLES)
	setString(record, "surfaceVertexGLSL", item.SurfaceVertexGLSL)
	setString(record, "surfaceFragmentGLSL", item.SurfaceFragmentGLSL)
	setString(record, "surfaceVertexGLES", item.SurfaceVertexGLES)
	setString(record, "surfaceFragmentGLES", item.SurfaceFragmentGLES)
	setString(record, "surfaceBelowVertexGLSL", item.SurfaceBelowVertexGLSL)
	setString(record, "surfaceBelowFragmentGLSL", item.SurfaceBelowFragmentGLSL)
	setString(record, "surfaceBelowVertexGLES", item.SurfaceBelowVertexGLES)
	setString(record, "surfaceBelowFragmentGLES", item.SurfaceBelowFragmentGLES)
	setString(record, "objectShadowVertexGLSL", item.ObjectShadowVertexGLSL)
	setString(record, "objectShadowFragmentGLSL", item.ObjectShadowFragmentGLSL)
	setString(record, "objectShadowVertexGLES", item.ObjectShadowVertexGLES)
	setString(record, "objectShadowFragmentGLES", item.ObjectShadowFragmentGLES)
	setString(record, "compoundShadowVertexGLSL", item.CompoundShadowVertexGLSL)
	setString(record, "compoundShadowFragmentGLSL", item.CompoundShadowFragmentGLSL)
	setString(record, "compoundShadowVertexGLES", item.CompoundShadowVertexGLES)
	setString(record, "compoundShadowFragmentGLES", item.CompoundShadowFragmentGLES)
	setString(record, "objectMeshShadowVertexGLSL", item.ObjectMeshShadowVertexGLSL)
	setString(record, "objectMeshShadowFragmentGLSL", item.ObjectMeshShadowFragmentGLSL)
	setString(record, "objectMeshShadowVertexGLES", item.ObjectMeshShadowVertexGLES)
	setString(record, "objectMeshShadowFragmentGLES", item.ObjectMeshShadowFragmentGLES)
	setString(record, "objectMaterialVertexGLSL", item.ObjectMaterialVertexGLSL)
	setString(record, "objectMaterialFragmentGLSL", item.ObjectMaterialFragmentGLSL)
	setString(record, "objectMaterialVertexGLES", item.ObjectMaterialVertexGLES)
	setString(record, "objectMaterialFragmentGLES", item.ObjectMaterialFragmentGLES)
	setString(record, "duckMaterialVertexGLSL", item.DuckMaterialVertexGLSL)
	setString(record, "duckMaterialFragmentGLSL", item.DuckMaterialFragmentGLSL)
	setString(record, "duckMaterialVertexGLES", item.DuckMaterialVertexGLES)
	setString(record, "duckMaterialFragmentGLES", item.DuckMaterialFragmentGLES)
	if len(item.ShaderDescriptors) > 0 {
		descriptors := make(map[string]any, len(item.ShaderDescriptors))
		//gosx:allow map-range copies each entry independently; order does not matter
		for k, v := range item.ShaderDescriptors {
			clone := make(json.RawMessage, len(v))
			copy(clone, v)
			descriptors[k] = clone
		}
		record["shaderDescriptors"] = descriptors
	}
	return record
}

func legacyAnimations(items []AnimationClipIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		out = append(out, item.legacyProps())
	}
	return out
}

func (item AnimationClipIR) legacyProps() map[string]any {
	record := map[string]any{
		"name":     item.Name,
		"duration": item.Duration,
	}
	if len(item.Channels) > 0 {
		channels := make([]map[string]any, 0, len(item.Channels))
		for _, ch := range item.Channels {
			channels = append(channels, ch.legacyProps())
		}
		record["channels"] = channels
	}
	return record
}

func (ch AnimationChannelIR) legacyProps() map[string]any {
	record := map[string]any{
		"targetNode": ch.TargetNode,
		"property":   ch.Property,
	}
	setString(record, "targetID", ch.TargetID)
	setString(record, "interpolation", ch.Interpolation)
	if len(ch.CompressedTimes) > 0 {
		record["compressedTimes"] = ch.CompressedTimes
	} else if len(ch.Times) > 0 {
		record["times"] = ch.Times
	}
	if len(ch.PreviewTimes) > 0 {
		record["previewTimes"] = ch.PreviewTimes
	}
	if len(ch.CompressedValues) > 0 {
		record["compressedValues"] = ch.CompressedValues
	} else if len(ch.Values) > 0 {
		record["values"] = ch.Values
	}
	if len(ch.PreviewValues) > 0 {
		record["previewValues"] = ch.PreviewValues
	}
	return record
}

func legacyLabels(items []LabelIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if record := item.legacyProps(); record != nil {
			out = append(out, record)
		}
	}
	return out
}

func legacySprites(items []SpriteIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if record := item.legacyProps(); record != nil {
			out = append(out, record)
		}
	}
	return out
}

func legacyHTML(items []HTMLIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if record := item.legacyProps(); record != nil {
			out = append(out, record)
		}
	}
	return out
}

func (item LabelIR) legacyProps() map[string]any {
	text := strings.TrimSpace(item.Text)
	if text == "" {
		return nil
	}
	record := map[string]any{
		"id":   item.ID,
		"text": text,
	}
	if className := strings.TrimSpace(item.ClassName); className != "" {
		record["className"] = className
	}
	setNumeric(record, "x", item.X)
	setNumeric(record, "y", item.Y)
	setNumeric(record, "z", item.Z)
	setNumeric(record, "priority", item.Priority)
	setNumeric(record, "shiftX", item.ShiftX)
	setNumeric(record, "shiftY", item.ShiftY)
	setNumeric(record, "shiftZ", item.ShiftZ)
	setNumeric(record, "driftSpeed", item.DriftSpeed)
	setNumeric(record, "driftPhase", item.DriftPhase)
	setNumeric(record, "maxWidth", item.MaxWidth)
	setInt(record, "maxLines", item.MaxLines)
	setString(record, "overflow", item.Overflow)
	setString(record, "font", item.Font)
	setNumeric(record, "lineHeight", item.LineHeight)
	setString(record, "color", item.Color)
	setString(record, "background", item.Background)
	setString(record, "borderColor", item.BorderColor)
	setNumeric(record, "offsetX", item.OffsetX)
	setNumeric(record, "offsetY", item.OffsetY)
	setNumeric(record, "anchorX", item.AnchorX)
	setNumeric(record, "anchorY", item.AnchorY)
	setString(record, "collision", item.Collision)
	if item.Occlude {
		record["occlude"] = true
	}
	setString(record, "whiteSpace", item.WhiteSpace)
	setString(record, "textAlign", item.TextAlign)
	applySceneLifecycleRecord(record, item.Transition, item.InState, item.OutState, item.Live)
	setString(record, "parentNode", item.ParentNode)
	return record
}

func (item SpriteIR) legacyProps() map[string]any {
	src := strings.TrimSpace(item.Src)
	if src == "" {
		return nil
	}
	record := map[string]any{
		"id":  item.ID,
		"src": src,
	}
	setString(record, "className", item.ClassName)
	setNumeric(record, "x", item.X)
	setNumeric(record, "y", item.Y)
	setNumeric(record, "z", item.Z)
	setNumeric(record, "priority", item.Priority)
	setNumeric(record, "shiftX", item.ShiftX)
	setNumeric(record, "shiftY", item.ShiftY)
	setNumeric(record, "shiftZ", item.ShiftZ)
	setNumeric(record, "driftSpeed", item.DriftSpeed)
	setNumeric(record, "driftPhase", item.DriftPhase)
	setNumeric(record, "width", item.Width)
	setNumeric(record, "height", item.Height)
	setNumeric(record, "scale", item.Scale)
	setNumeric(record, "opacity", item.Opacity)
	setNumeric(record, "offsetX", item.OffsetX)
	setNumeric(record, "offsetY", item.OffsetY)
	setNumeric(record, "anchorX", item.AnchorX)
	setNumeric(record, "anchorY", item.AnchorY)
	if item.Occlude {
		record["occlude"] = true
	}
	setString(record, "fit", item.Fit)
	applySceneLifecycleRecord(record, item.Transition, item.InState, item.OutState, item.Live)
	setString(record, "parentNode", item.ParentNode)
	return record
}

func (item HTMLIR) legacyProps() map[string]any {
	html := strings.TrimSpace(item.HTML)
	if html == "" {
		return nil
	}
	record := map[string]any{
		"id":   item.ID,
		"html": html,
	}
	setString(record, "target", item.Target)
	setString(record, "mode", item.Mode)
	if item.Perspective {
		record["perspective"] = true
	}
	setString(record, "className", item.ClassName)
	setString(record, "fallback", item.Fallback)
	setString(record, "fallbackReason", item.FallbackReason)
	setString(record, "textureKey", item.TextureKey)
	setInt(record, "textureWidth", item.TextureWidth)
	setInt(record, "textureHeight", item.TextureHeight)
	setInt(record, "maxTexturePixels", item.MaxTexturePixels)
	setNumeric(record, "surfaceWidth", item.SurfaceWidth)
	setNumeric(record, "surfaceHeight", item.SurfaceHeight)
	setNumeric(record, "x", item.X)
	setNumeric(record, "y", item.Y)
	setNumeric(record, "z", item.Z)
	setNumeric(record, "rotationX", item.RotationX)
	setNumeric(record, "rotationY", item.RotationY)
	setNumeric(record, "rotationZ", item.RotationZ)
	setNumeric(record, "spinX", item.SpinX)
	setNumeric(record, "spinY", item.SpinY)
	setNumeric(record, "spinZ", item.SpinZ)
	setNumeric(record, "priority", item.Priority)
	setNumeric(record, "shiftX", item.ShiftX)
	setNumeric(record, "shiftY", item.ShiftY)
	setNumeric(record, "shiftZ", item.ShiftZ)
	setNumeric(record, "driftSpeed", item.DriftSpeed)
	setNumeric(record, "driftPhase", item.DriftPhase)
	setNumeric(record, "width", item.Width)
	setNumeric(record, "height", item.Height)
	setNumeric(record, "scale", item.Scale)
	setNumeric(record, "opacity", item.Opacity)
	setNumeric(record, "offsetX", item.OffsetX)
	setNumeric(record, "offsetY", item.OffsetY)
	setNumeric(record, "anchorX", item.AnchorX)
	setNumeric(record, "anchorY", item.AnchorY)
	if item.Occlude {
		record["occlude"] = true
	}
	setString(record, "pointerEvents", item.PointerEvents)
	applySceneLifecycleRecord(record, item.Transition, nil, nil, item.Live)
	setString(record, "parentNode", item.ParentNode)
	return record
}

func legacyLights(items []LightIR) []map[string]any {
	if len(items) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if record := item.legacyProps(); record != nil {
			out = append(out, record)
		}
	}
	return out
}

func (item LightIR) legacyProps() map[string]any {
	kind := strings.TrimSpace(item.Kind)
	if kind == "" {
		return nil
	}
	record := map[string]any{
		"id":   item.ID,
		"kind": kind,
	}
	setString(record, "color", item.Color)
	setString(record, "groundColor", item.GroundColor)
	setNumeric(record, "intensity", item.Intensity)
	setNumeric(record, "x", item.X)
	setNumeric(record, "y", item.Y)
	setNumeric(record, "z", item.Z)
	setNumeric(record, "directionX", item.DirectionX)
	setNumeric(record, "directionY", item.DirectionY)
	setNumeric(record, "directionZ", item.DirectionZ)
	setNumeric(record, "angle", item.Angle)
	setNumeric(record, "penumbra", item.Penumbra)
	setNumeric(record, "range", item.Range)
	setNumeric(record, "decay", item.Decay)
	setNumeric(record, "width", item.Width)
	setNumeric(record, "height", item.Height)
	if coefficients := legacyLinePoints(item.Coefficients); len(coefficients) > 0 {
		record["coefficients"] = coefficients
	}
	if item.CastShadow {
		record["castShadow"] = true
	}
	setNumeric(record, "shadowBias", item.ShadowBias)
	setInt(record, "shadowSize", item.ShadowSize)
	setInt(record, "shadowCascades", item.ShadowCascades)
	setNumeric(record, "shadowSoftness", item.ShadowSoftness)
	setNumeric(record, "shadowDistance", item.ShadowDistance)
	applySceneLifecycleRecord(record, item.Transition, item.InState, item.OutState, item.Live)
	setString(record, "parentNode", item.ParentNode)
	return record
}

// IsZero is required for the `json:"environment,omitzero"` tag on SceneIR
// to omit zero-valued environments. Must be exported so encoding/json's
// struct-tag reflection can find it.
func (item EnvironmentIR) IsZero() bool {
	return item.AmbientColor == "" &&
		item.AmbientIntensity == 0 &&
		item.SkyColor == "" &&
		item.SkyIntensity == 0 &&
		item.GroundColor == "" &&
		item.GroundIntensity == 0 &&
		item.EnvMap == "" &&
		item.IBL.IsZero() &&
		len(item.Probes) == 0 &&
		!item.ClusteredLighting &&
		item.Sky == nil && item.Haze == nil && item.VolumetricFog == nil && item.AutoExposure == nil &&
		item.Ocean == nil &&
		item.Terrain == nil &&
		item.Wind == nil &&
		item.EnvIntensity == 0 &&
		item.EnvRotation == 0 &&
		item.Exposure == 0 &&
		item.ToneMapping == "" &&
		item.LightModel == "" &&
		item.FogColor == "" &&
		item.FogDensity == 0 &&
		len(item.Crowds) == 0 &&
		item.VisBuffer == nil &&
		item.VSM == nil &&
		item.GI == nil &&
		item.PathTracer == nil &&
		item.TAAU == nil &&
		item.HairSSS == nil &&
		item.GPUBVH == nil &&
		item.ElioVFX == nil &&
		item.ElioSynth == nil &&
		item.FloatingOrigin == nil &&
		item.WorldStream == nil &&
		item.PipelineIDBCache == nil &&
		item.StudioIBL == nil &&
		item.PlanarReflector == nil &&
		item.SelenaEffect == nil &&
		item.SelenaPostChain == nil &&
		item.FrameGraph == nil &&
		item.SWRaster == nil &&
		item.RadianceCascades == nil &&
		item.Optics == nil &&
		item.GPUDriven == nil &&
		item.Foliage == nil &&
		item.WaterWakes == nil &&
		len(item.AreaLights) == 0 &&
		item.Transition.IsZero() &&
		len(item.InState) == 0 &&
		len(item.OutState) == 0 &&
		len(item.Live) == 0
}

func (item EnvironmentIR) legacyProps() map[string]any {
	if item.IsZero() {
		return nil
	}
	record := map[string]any{}
	setString(record, "ambientColor", item.AmbientColor)
	setNumeric(record, "ambientIntensity", item.AmbientIntensity)
	setString(record, "skyColor", item.SkyColor)
	setNumeric(record, "skyIntensity", item.SkyIntensity)
	setString(record, "groundColor", item.GroundColor)
	setNumeric(record, "groundIntensity", item.GroundIntensity)
	setString(record, "envMap", item.EnvMap)
	if !item.IBL.IsZero() {
		record["ibl"] = item.IBL
	}
	if len(item.Probes) > 0 {
		record["probes"] = item.Probes
	}
	if item.ClusteredLighting {
		record["clusteredLighting"] = true
	}
	if item.Sky != nil {
		record["sky"] = item.Sky
	}
	if item.Haze != nil {
		record["haze"] = item.Haze
	}
	if item.VolumetricFog != nil {
		record["volumetricFog"] = item.VolumetricFog
	}
	if item.AutoExposure != nil {
		record["autoExposure"] = item.AutoExposure
	}
	if item.Ocean != nil {
		record["ocean"] = item.Ocean
	}
	if item.Terrain != nil {
		record["terrain"] = item.Terrain
	}
	if item.Wind != nil {
		record["wind"] = item.Wind
	}
	setNumeric(record, "envIntensity", item.EnvIntensity)
	setNumeric(record, "envRotation", item.EnvRotation)
	setNumeric(record, "exposure", item.Exposure)
	setString(record, "toneMapping", item.ToneMapping)
	setString(record, "lightModel", item.LightModel)
	setString(record, "fogColor", item.FogColor)
	setNumeric(record, "fogDensity", item.FogDensity)
	if len(item.Crowds) > 0 {
		record["crowds"] = item.Crowds
	}
	if item.VisBuffer != nil {
		record["visBuffer"] = item.VisBuffer
	}
	if item.VSM != nil {
		record["vsm"] = item.VSM
	}
	if item.GI != nil {
		record["gi"] = item.GI
	}
	if item.PathTracer != nil {
		record["pathTracer"] = item.PathTracer
	}
	if item.TAAU != nil {
		record["taau"] = item.TAAU
	}
	if item.HairSSS != nil {
		record["hairSSS"] = item.HairSSS
	}
	if item.GPUBVH != nil {
		record["gpuBVH"] = item.GPUBVH
	}
	if item.ElioVFX != nil {
		record["elioVFX"] = item.ElioVFX
	}
	if item.ElioSynth != nil {
		record["elioSynth"] = item.ElioSynth
	}
	if item.FloatingOrigin != nil {
		record["floatingOrigin"] = item.FloatingOrigin
	}
	if item.WorldStream != nil {
		record["worldStream"] = item.WorldStream
	}
	if item.PipelineIDBCache != nil {
		record["pipelineIDBCache"] = item.PipelineIDBCache
	}
	if item.StudioIBL != nil {
		record["studioIBL"] = item.StudioIBL
	}
	if item.PlanarReflector != nil {
		record["planarReflector"] = item.PlanarReflector
	}
	if item.SelenaEffect != nil {
		record["selenaEffect"] = item.SelenaEffect
	}
	if item.SelenaPostChain != nil {
		record["selenaPostChain"] = item.SelenaPostChain
	}
	if item.FrameGraph != nil {
		record["frameGraph"] = item.FrameGraph
	}
	if item.SWRaster != nil {
		record["swRaster"] = item.SWRaster
	}
	if item.RadianceCascades != nil {
		record["radianceCascades"] = item.RadianceCascades
	}
	if item.Optics != nil {
		record["optics"] = item.Optics
	}
	if item.GPUDriven != nil {
		record["gpuDriven"] = item.GPUDriven
	}
	if item.Foliage != nil {
		record["foliage"] = item.Foliage
	}
	if item.WaterWakes != nil {
		record["waterWakes"] = item.WaterWakes
	}
	if len(item.AreaLights) > 0 {
		record["areaLights"] = item.AreaLights
	}
	applySceneLifecycleRecord(record, item.Transition, item.InState, item.OutState, item.Live)
	return record
}

func (environment Environment) sceneIR() EnvironmentIR {
	return EnvironmentIR{
		AmbientColor:      strings.TrimSpace(environment.AmbientColor),
		AmbientIntensity:  environment.AmbientIntensity,
		SkyColor:          strings.TrimSpace(environment.SkyColor),
		SkyIntensity:      environment.SkyIntensity,
		GroundColor:       strings.TrimSpace(environment.GroundColor),
		GroundIntensity:   environment.GroundIntensity,
		EnvMap:            strings.TrimSpace(environment.EnvironmentMap),
		IBL:               normalizeEnvironmentIBL(environment.IBL),
		Probes:            normalizeEnvironmentProbes(environment.Probes),
		ClusteredLighting: environment.ClusteredLighting,
		Sky:               normalizeSky(environment.Sky),
		Ocean:             shorelineOcean(normalizeOcean(environment.Ocean), environment.Terrain),
		Haze:              normalizeHaze(environment.Haze),
		VolumetricFog:     normalizeEnvironmentVolumetricFog(environment.VolumetricFog),
		AutoExposure:      normalizeAutoExposure(environment.AutoExposure),
		Terrain:           environment.Terrain.SceneIR(),
		Wind:              environment.Wind.SceneIR(),
		EnvIntensity:      environment.EnvIntensity,
		EnvRotation:       environment.EnvRotation,
		Exposure:          environment.Exposure,
		ToneMapping:       strings.TrimSpace(environment.ToneMapping),
		LightModel:        strings.TrimSpace(environment.LightModel),
		FogColor:          strings.TrimSpace(environment.FogColor),
		FogDensity:        environment.FogDensity,
		Crowds:            normalizeCrowds(environment.Crowds),
		VisBuffer:         cloneEnabledConfig(environment.VisBuffer, (*VisBufferConfig).IsEnabled),
		VSM:               cloneEnabledConfig(environment.VSM, (*VSMConfig).IsEnabled),
		GI:                cloneEnabledConfig(environment.GI, (*GIConfig).IsEnabled),
		PathTracer:        cloneEnabledConfig(environment.PathTracer, (*PathTracerConfig).IsEnabled),
		TAAU:              cloneEnabledConfig(environment.TAAU, (*TAAUConfig).IsEnabled),
		HairSSS:           cloneEnabledConfig(environment.HairSSS, (*HairSSSConfig).IsEnabled),
		GPUBVH:            cloneEnabledConfig(environment.GPUBVH, (*GPUBVHConfig).IsEnabled),
		ElioVFX:           cloneEnabledConfig(environment.ElioVFX, (*ElioVFXConfig).IsEnabled),
		ElioSynth:         cloneEnabledConfig(environment.ElioSynth, (*ElioSynthConfig).IsEnabled),
		FloatingOrigin:    normalizeFloatingOriginConfig(environment.FloatingOrigin),
		WorldStream:       normalizeWorldStreamConfig(environment.WorldStream),
		PipelineIDBCache:  cloneEnabledConfig(environment.PipelineIDBCache, (*PipelineIDBCacheConfig).IsEnabled),
		StudioIBL:         cloneEnabledConfig(environment.StudioIBL, (*StudioIBLConfig).IsEnabled),
		PlanarReflector:   cloneEnabledConfig(environment.PlanarReflector, (*PlanarReflectorConfig).IsEnabled),
		SelenaEffect:      cloneEnabledConfig(environment.SelenaEffect, (*SelenaEffectConfig).IsEnabled),
		GPUDriven:         cloneEnabledConfig(environment.GPUDriven, (*GPUDrivenConfig).IsEnabled),
		Foliage:           lowerFoliage(environment.Foliage),
		WaterWakes:        cloneEnabledConfig(environment.WaterWakes, (*WaterWakesConfig).IsEnabled),
		SelenaPostChain:   cloneEnabledConfig(environment.SelenaPostChain, (*SelenaPostChainConfig).IsEnabled),
		FrameGraph:        cloneEnabledConfig(environment.FrameGraph, (*FrameGraphConfig).IsEnabled),
		SWRaster:          cloneEnabledConfig(environment.SWRaster, (*SWRasterConfig).IsEnabled),
		RadianceCascades:  cloneEnabledConfig(environment.RadianceCascades, (*RadianceCascadesConfig).IsEnabled),
		Optics:            cloneEnabledConfig(environment.Optics, (*OpticsConfig).IsEnabled),
		AreaLights:        normalizeAreaLights(environment.AreaLights),
		Transition:        lowerTransition(environment.Transition),
		InState:           environment.InState.legacyProps(),
		OutState:          environment.OutState.legacyProps(),
		Live:              normalizeLive(environment.Live),
	}
}

func applySceneLifecycleRecord(record map[string]any, transition TransitionIR, inState, outState map[string]any, live []string) {
	if record == nil {
		return
	}
	if current := transition.legacyProps(); len(current) > 0 {
		record["transition"] = current
	}
	if len(inState) > 0 {
		record["inState"] = inState
	}
	if len(outState) > 0 {
		record["outState"] = outState
	}
	if len(live) > 0 {
		record["live"] = append([]string(nil), live...)
	}
}

var collectFeatureOrder = []capability.Feature{
	capability.FeatureWaterObjectMeshShadowPass,
	capability.FeatureWaterObjectTexturePass,
	capability.FeatureWaterSim,
	capability.FeatureIBL,
	capability.FeatureEnvironmentMap,
	capability.FeatureSkyEnvironment,
	capability.FeatureSkyGradient,
	capability.FeatureSkyPhysical,
	capability.FeatureOcean,
	capability.FeatureTransmission,
	capability.FeatureGPUPicking,
	capability.FeatureLineDashed,
	capability.FeatureSkinning,
	capability.FeatureComputeParts,
	capability.FeatureGPUCull,
	capability.FeatureMipStreaming,
	capability.FeatureManyLights,
	capability.FeatureTemporalUpscale,
	capability.FeatureRectAreaLight,
	capability.FeatureRectAreaSpecular,
	capability.FeatureLightProbeSH,
}

func waterSystemUsesObjectTexturePass(w WaterSystemIR) bool {
	if w.ObjectTextureResolution > 0 || strings.TrimSpace(w.ObjectTextureResolutionMode) != "" || w.ObjectTexturePixelBudget > 0 || w.ObjectShadowResolution > 0 {
		return true
	}
	if waterObjectKindUsesObjectTexturePass(w.ObjectKind) || waterObjectKindUsesObjectTexturePass(w.ActiveObject) || waterObjectKindUsesObjectTexturePass(w.InteractionObject) {
		return true
	}
	if len(w.ObjectDisplacementSpheres) > 0 {
		return true
	}
	for _, event := range w.ObjectDisplacementEvents {
		if len(event.ObjectDisplacementSpheres) > 0 || waterObjectKindUsesObjectTexturePass(event.ObjectKind) || waterObjectKindUsesObjectTexturePass(event.ActiveObject) {
			return true
		}
	}
	return false
}

func waterObjectKindUsesObjectTexturePass(value string) bool {
	return waterObjectKindUsesMeshProjectedPass(value)
}

func waterSystemUsesObjectMeshShadowPass(w WaterSystemIR) bool {
	if strings.TrimSpace(w.ObjectMeshShadowVertexWGSL) != "" ||
		strings.TrimSpace(w.ObjectMeshShadowFragmentWGSL) != "" ||
		strings.TrimSpace(w.ObjectMeshShadowVertexWGSLRef) != "" ||
		strings.TrimSpace(w.ObjectMeshShadowFragmentWGSLRef) != "" {
		return true
	}
	if waterObjectKindUsesMeshProjectedPass(w.ObjectKind) ||
		waterObjectKindUsesMeshProjectedPass(w.ActiveObject) ||
		waterObjectKindUsesMeshProjectedPass(w.InteractionObject) {
		return true
	}
	for _, event := range w.ObjectDisplacementEvents {
		if waterObjectKindUsesMeshProjectedPass(event.ObjectKind) || waterObjectKindUsesMeshProjectedPass(event.ActiveObject) {
			return true
		}
	}
	return false
}

func waterObjectKindUsesMeshProjectedPass(value string) bool {
	text := strings.ToLower(strings.TrimSpace(value))
	if text == "" || text == "none" || text == "off" || text == "disabled" || text == "no_object" {
		return false
	}
	return strings.Contains(text, "compound") ||
		strings.Contains(text, "mesh") ||
		strings.Contains(text, "torus") ||
		strings.Contains(text, "duck") ||
		strings.Contains(text, "gltf") ||
		strings.Contains(text, "glb")
}

// collectFeatures inspects the wire SceneIR and returns the de-duplicated set
// of backend-constrained features the scene uses. Only features detectable
// from the wire record are returned; caller-side features (skinning, custom
// shader) are handled by later tasks.
func collectFeatures(ir SceneIR) []capability.Feature {
	seen := map[capability.Feature]bool{}
	for _, o := range ir.Objects {
		if o.Transmission > 0 {
			seen[capability.FeatureTransmission] = true
		}
	}
	for _, model := range ir.Models {
		if model.Transmission > 0 {
			seen[capability.FeatureTransmission] = true
		}
	}

	// ibl and environment-map: the environment carries a non-empty env-map.
	//
	// One authored field raises two features because the two questions differ.
	// ibl asks whether a backend runs a split-sum fit: WebGPU does
	// (syncEnvironmentIBL consumes the prefiltered products unconditionally);
	// WebGL2 only above the 18-fragment-texture-unit gate, so its cell stays
	// false. environment-map asks whether a backend opens the legacy equirect
	// image at all: both backends do now. See capability.go's ibl and
	// environment-map rows.
	//
	// Pairing a bare EnvMap with ibl is conservative: an env-map-only scene now
	// degrades on WebGL2 even though it authored no split-sum descriptor. See
	// the open question this raises in specs/scene3d-parity/cluster-a-
	// environment.md section 4, Q7; this cluster does not resolve it.
	if strings.TrimSpace(ir.Environment.EnvMap) != "" {
		seen[capability.FeatureIBL] = true
		seen[capability.FeatureEnvironmentMap] = true
	}
	if !ir.Environment.IBL.IsZero() {
		seen[capability.FeatureIBL] = true
	}
	if len(ir.Environment.Probes) > 0 {
		seen[capability.FeatureEnvironmentProbes] = true
	}
	if ir.Environment.ClusteredLighting {
		seen[capability.FeatureClusteredLighting] = true
	}

	if skyRaisesEnvironmentFeature(ir.Environment.Sky) {
		seen[capability.FeatureSkyEnvironment] = true
	}
	if skyRaisesGradientFeature(ir.Environment.Sky) {
		seen[capability.FeatureSkyGradient] = true
	}
	if skyRaisesPhysicalFeature(ir.Environment.Sky) {
		seen[capability.FeatureSkyPhysical] = true
	}
	if ir.Environment.Ocean != nil {
		seen[capability.FeatureOcean] = true
	}

	for _, o := range ir.InstancedMeshes {
		if o.Transmission > 0 {
			seen[capability.FeatureTransmission] = true
		}
	}

	// gpu-picking: any ObjectIR or InstancedGLBMeshIR is explicitly pickable.
	for i := range ir.Objects {
		if ir.Objects[i].Pickable != nil && *ir.Objects[i].Pickable {
			seen[capability.FeatureGPUPicking] = true
			break
		}
	}
	if !seen[capability.FeatureGPUPicking] {
		for i := range ir.Models {
			if ir.Models[i].Pickable != nil && *ir.Models[i].Pickable {
				seen[capability.FeatureGPUPicking] = true
				break
			}
		}
	}
	if !seen[capability.FeatureGPUPicking] {
		for i := range ir.InstancedGLBMeshes {
			if ir.InstancedGLBMeshes[i].Pickable != nil && *ir.InstancedGLBMeshes[i].Pickable {
				seen[capability.FeatureGPUPicking] = true
				break
			}
		}
	}

	// line-dashed: any ObjectIR has LineDash set to true (set by LineDashedMaterial lowering).
	for i := range ir.Objects {
		if ir.Objects[i].LineDash != nil && *ir.Objects[i].LineDash {
			seen[capability.FeatureLineDashed] = true
			break
		}
	}
	if !seen[capability.FeatureLineDashed] {
		for i := range ir.Models {
			if ir.Models[i].LineDash != nil && *ir.Models[i].LineDash {
				seen[capability.FeatureLineDashed] = true
				break
			}
		}
	}

	if len(ir.WaterSystems) > 0 {
		seen[capability.FeatureWaterSim] = true
		for i := range ir.WaterSystems {
			if waterSystemUsesObjectTexturePass(ir.WaterSystems[i]) {
				seen[capability.FeatureWaterObjectTexturePass] = true
			}
			if waterSystemUsesObjectMeshShadowPass(ir.WaterSystems[i]) {
				seen[capability.FeatureWaterObjectMeshShadowPass] = true
			}
			if seen[capability.FeatureWaterObjectTexturePass] && seen[capability.FeatureWaterObjectMeshShadowPass] {
				break
			}
		}
	}

	// skinning: check build-time probe for each Model and InstancedGLBMesh.
	if skinLookup != nil && !seen[capability.FeatureSkinning] {
		for i := range ir.Models {
			if skinLookup.Skinned(ir.Models[i].Src) {
				seen[capability.FeatureSkinning] = true
				break
			}
		}
	}
	if skinLookup != nil && !seen[capability.FeatureSkinning] {
		for i := range ir.InstancedGLBMeshes {
			if skinLookup.Skinned(ir.InstancedGLBMeshes[i].Src) {
				seen[capability.FeatureSkinning] = true
				break
			}
		}
	}

	// compute-particles: the scene declares at least one GPU particle system.
	// WebGL has no compute-particle path (Matrix: WebGPU=true, WebGL=false),
	// so this reports a real degradation instead of a silent CPU fallback.
	if len(ir.ComputeParticles) > 0 {
		seen[capability.FeatureComputeParts] = true
	}

	// gpu-cull: any InstancedMesh carries an Elio GPU cull kernel, inline or
	// hoisted into ShaderLib. The JS runtime only runs GPU frustum culling
	// on WebGPU when cullKernelWGSL (or its Ref) is present; WebGL never
	// culls on the GPU (Matrix: WebGPU=true, WebGL=false).
	for i := range ir.InstancedMeshes {
		if ir.InstancedMeshes[i].CullKernelWGSL != "" || ir.InstancedMeshes[i].CullKernelWGSLRef != "" {
			seen[capability.FeatureGPUCull] = true
			break
		}
	}

	// These capabilities report per-backend lighting differences without
	// excluding a backend from selection.
	for i := range ir.Lights {
		for _, f := range capability.LightKindFeatures(ir.Lights[i].Kind) {
			seen[f] = true
		}
	}
	if len(ir.Lights) > 8 || ir.Environment.ClusteredLighting {
		seen[capability.FeatureManyLights] = true
	}
	for _, effect := range ir.PostEffects {
		switch e := effect.(type) {
		case TAAIR:
			if e.Upscale {
				seen[capability.FeatureTemporalUpscale] = true
			}
		case *TAAIR:
			if e != nil && e.Upscale {
				seen[capability.FeatureTemporalUpscale] = true
			}
		}
	}
	if sceneIRUsesMipStreaming(ir) {
		seen[capability.FeatureMipStreaming] = true
	}

	return orderedSceneFeatures(seen)
}

func orderedSceneFeatures(seen map[capability.Feature]bool) []capability.Feature {
	features := make([]capability.Feature, 0, len(seen))
	for _, f := range collectFeatureOrder {
		if seen[f] {
			features = append(features, f)
			delete(seen, f)
		}
	}
	// Features outside collectFeatureOrder follow in name order.
	features = append(features, slices.Sorted(maps.Keys(seen))...)
	return features
}

func sceneIRUsesMipStreaming(ir SceneIR) bool {
	for _, obj := range ir.Objects {
		if shaderLayoutHasMipStream(obj.ShaderLayout) {
			return true
		}
	}
	for _, mdl := range ir.Models {
		if shaderLayoutHasMipStream(mdl.ShaderLayout) {
			return true
		}
	}
	for _, inst := range ir.InstancedMeshes {
		if shaderLayoutHasMipStream(inst.ShaderLayout) {
			return true
		}
	}
	for _, inst := range ir.InstancedGLBMeshes {
		if shaderLayoutHasMipStream(inst.ShaderLayout) {
			return true
		}
	}
	return false
}

func shaderLayoutHasMipStream(layout map[string]any) bool {
	if len(layout) == 0 {
		return false
	}
	raw, ok := layout["surfaceTextures"]
	if !ok || raw == nil {
		return false
	}
	entryStreams := func(m map[string]any) bool {
		if len(m) == 0 {
			return false
		}
		p, _ := m["previewURI"].(string)
		if strings.TrimSpace(p) == "" {
			p, _ = m["PreviewURI"].(string)
		}
		r, _ := m["refinementURI"].(string)
		if strings.TrimSpace(r) == "" {
			r, _ = m["RefinementURI"].(string)
		}
		return strings.TrimSpace(p) != "" && strings.TrimSpace(r) != ""
	}
	switch entries := raw.(type) {
	case []map[string]any:
		for _, entry := range entries {
			if entryStreams(entry) {
				return true
			}
		}
	case []any:
		for _, item := range entries {
			if m, ok := item.(map[string]any); ok && entryStreams(m) {
				return true
			}
		}
	}
	return false
}
