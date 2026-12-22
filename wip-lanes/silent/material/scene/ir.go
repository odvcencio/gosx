package scene

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
)

// IRVersion is the current canonical Scene3D IR schema version.
const IRVersion = 1

// IR is the canonical scene description consumed by Scene3D planners and
// backends. The existing SceneIR type remains the compatibility payload for
// legacy prop-based consumers; IR is the compiler-first contract.
type IR struct {
	Version     int            `json:"version"`
	Camera      IRCamera       `json:"camera"`
	Environment IREnvironment  `json:"environment"`
	Materials   []IRMaterial   `json:"materials,omitempty"`
	Lights      []IRLight      `json:"lights,omitempty"`
	Nodes       []IRNode       `json:"nodes,omitempty"`
	PostFX      []IRPostEffect `json:"postFX,omitempty"`
	Physics     *IRPhysics     `json:"physics,omitempty"`
	Metadata    map[string]any `json:"metadata,omitempty"`
}

// IRPhysics is the world-level physics configuration plus declared bodies
// and static colliders. Present only when the scene actually uses physics
// (at least one PhysicsWorld field set or one Mesh with a RigidBody).
type IRPhysics struct {
	Gravity          IRVector3      `json:"gravity,omitzero"`
	FixedTimestep    float64        `json:"fixedTimestep,omitempty"`
	SolverIterations int            `json:"solverIterations,omitempty"`
	BroadphaseCell   float64        `json:"broadphaseCell,omitempty"`
	DisableWarmStart bool           `json:"disableWarmStart,omitempty"`
	Topic            string         `json:"topic,omitempty"`
	Bodies           []IRRigidBody  `json:"bodies,omitempty"`
	Static           []IRCollider   `json:"static,omitempty"`
	Constraints      []IRConstraint `json:"constraints,omitempty"`
}

// IRRigidBody is a physics body declared by a scene mesh. ID matches the
// mesh ID so client-side renderers can bind WorldState body updates to the
// corresponding scene node's transform.
type IRRigidBody struct {
	ID              string       `json:"id"`
	Position        IRVector3    `json:"position,omitzero"`
	Rotation        IRVector3    `json:"rotation,omitzero"`
	Mass            float64      `json:"mass,omitempty"`
	Restitution     float64      `json:"restitution,omitempty"`
	Friction        float64      `json:"friction,omitempty"`
	LinearDamping   float64      `json:"linearDamping,omitempty"`
	AngularDamping  float64      `json:"angularDamping,omitempty"`
	Velocity        IRVector3    `json:"velocity,omitzero"`
	AngularVelocity IRVector3    `json:"angularVelocity,omitzero"`
	Static          bool         `json:"static,omitempty"`
	Colliders       []IRCollider `json:"colliders,omitempty"`
}

// IRCollider is a collision shape in the scene IR.
type IRCollider struct {
	Shape     string    `json:"shape"`
	Offset    IRVector3 `json:"offset,omitzero"`
	Rotation  IRVector3 `json:"rotation,omitzero"`
	IsTrigger bool      `json:"isTrigger,omitempty"`
	Width     float64   `json:"width,omitempty"`
	Height    float64   `json:"height,omitempty"`
	Depth     float64   `json:"depth,omitempty"`
	Radius    float64   `json:"radius,omitempty"`
	Normal    IRVector3 `json:"normal,omitzero"`
	Distance  float64   `json:"distance,omitempty"`
}

// IRConstraint is a physics constraint between two rigid bodies.
type IRConstraint struct {
	Kind     string    `json:"kind"`
	BodyA    string    `json:"bodyA"`
	BodyB    string    `json:"bodyB"`
	AttachA  IRVector3 `json:"attachA,omitzero"`
	AttachB  IRVector3 `json:"attachB,omitzero"`
	Distance float64   `json:"distance,omitempty"`
	Softness float64   `json:"softness,omitempty"`
}

// IRCamera describes the camera used to prepare a scene.
type IRCamera struct {
	Kind         string  `json:"kind,omitempty"`
	X            float64 `json:"x,omitempty"`
	Y            float64 `json:"y,omitempty"`
	Z            float64 `json:"z,omitempty"`
	RotationX    float64 `json:"rotationX,omitempty"`
	RotationY    float64 `json:"rotationY,omitempty"`
	RotationZ    float64 `json:"rotationZ,omitempty"`
	FOV          float64 `json:"fov,omitempty"`
	PortraitFOV  float64 `json:"portraitFOV,omitempty"`
	Left         float64 `json:"left,omitempty"`
	Right        float64 `json:"right,omitempty"`
	Top          float64 `json:"top,omitempty"`
	Bottom       float64 `json:"bottom,omitempty"`
	Zoom         float64 `json:"zoom,omitempty"`
	Near         float64 `json:"near,omitempty"`
	Far          float64 `json:"far,omitempty"`
	TransitionMS float64 `json:"transitionMS,omitempty"`
	// Orbit, when set, moves the mounted orbit controls' target and limits
	// together with the camera. See Orbit.
	Orbit *Orbit `json:"orbit,omitempty"`
}

// IREnvironment describes scene-wide lighting, atmosphere, and exposure.
type IREnvironment struct {
	AmbientColor      string               `json:"ambientColor,omitempty"`
	AmbientIntensity  float64              `json:"ambientIntensity,omitempty"`
	SkyColor          string               `json:"skyColor,omitempty"`
	SkyIntensity      float64              `json:"skyIntensity,omitempty"`
	GroundColor       string               `json:"groundColor,omitempty"`
	GroundIntensity   float64              `json:"groundIntensity,omitempty"`
	EnvMap            string               `json:"envMap,omitempty"`
	IBL               EnvironmentIBL       `json:"ibl,omitzero"`
	Probes            []EnvironmentProbe   `json:"probes,omitempty"`
	ClusteredLighting bool                 `json:"clusteredLighting,omitempty"`
	Sky               *Sky                 `json:"sky,omitempty"`
	Ocean             *Ocean               `json:"ocean,omitempty"`
	Haze              *Haze                `json:"haze,omitempty"`
	VolumetricFog     *VolumetricFogConfig `json:"volumetricFog,omitempty"`
	AutoExposure      *AutoExposure        `json:"autoExposure,omitempty"`
	EnvIntensity      float64              `json:"envIntensity,omitempty"`
	EnvRotation       float64              `json:"envRotation,omitempty"`
	Background        string               `json:"background,omitempty"`
	Exposure          float64              `json:"exposure,omitempty"`
	ToneMapping       string               `json:"toneMapping,omitempty"`
	LightModel        string               `json:"lightModel,omitempty"`
	FogColor          string               `json:"fogColor,omitempty"`
	FogDensity        float64              `json:"fogDensity,omitempty"`
}

// IRMaterial is a reusable material profile referenced by node materialIndex.
type IRMaterial struct {
	Name                        string                       `json:"name,omitempty"`
	Kind                        string                       `json:"kind,omitempty"`
	Color                       string                       `json:"color,omitempty"`
	Albedo                      []float64                    `json:"albedo,omitempty"`
	Opacity                     float64                      `json:"opacity,omitempty"`
	Emissive                    float64                      `json:"emissive,omitempty"`
	Roughness                   float64                      `json:"roughness,omitempty"`
	Metalness                   float64                      `json:"metalness,omitempty"`
	Clearcoat                   float64                      `json:"clearcoat,omitempty"`
	ClearcoatRoughness          float64                      `json:"clearcoatRoughness,omitempty"`
	ClearcoatMap                string                       `json:"clearcoatMap,omitempty"`
	ClearcoatRoughnessMap       string                       `json:"clearcoatRoughnessMap,omitempty"`
	ClearcoatNormalMap          string                       `json:"clearcoatNormalMap,omitempty"`
	ClearcoatNormalScale        *float64                     `json:"clearcoatNormalScale,omitempty"`
	Sheen                       float64                      `json:"sheen,omitempty"`
	SheenColor                  *[3]float64                  `json:"sheenColor,omitempty"`
	SheenRoughness              *float64                     `json:"sheenRoughness,omitempty"`
	SheenColorMap               string                       `json:"sheenColorMap,omitempty"`
	SheenRoughnessMap           string                       `json:"sheenRoughnessMap,omitempty"`
	Transmission                float64                      `json:"transmission,omitempty"`
	TransmissionMap             string                       `json:"transmissionMap,omitempty"`
	Dispersion                  float64                      `json:"dispersion,omitempty"`
	Subsurface                  float64                      `json:"subsurface,omitempty"`
	Thickness                   float64                      `json:"thickness,omitempty"`
	ThicknessMap                string                       `json:"thicknessMap,omitempty"`
	SpecularAA                  *GeometricSpecularAA         `json:"specularAA,omitempty"`
	AttenuationDistance         float64                      `json:"attenuationDistance,omitempty"`
	AttenuationColor            *[3]float64                  `json:"attenuationColor,omitempty"`
	Iridescence                 float64                      `json:"iridescence,omitempty"`
	IridescenceIOR              *float64                     `json:"iridescenceIOR,omitempty"`
	IridescenceThicknessMin     *float64                     `json:"iridescenceThicknessMin,omitempty"`
	IridescenceThicknessMax     *float64                     `json:"iridescenceThicknessMax,omitempty"`
	IridescenceThicknessMap     string                       `json:"iridescenceThicknessMap,omitempty"`
	IridescenceMap              string                       `json:"iridescenceMap,omitempty"`
	RimColor                    *[3]float64                  `json:"rimColor,omitempty"`
	RimPower                    float64                      `json:"rimPower,omitempty"`
	RimStrength                 float64                      `json:"rimStrength,omitempty"`
	Anisotropy                  float64                      `json:"anisotropy,omitempty"`
	AnisotropyRotation          float64                      `json:"anisotropyRotation,omitempty"`
	AnisotropyMap               string                       `json:"anisotropyMap,omitempty"`
	SpecularIntensity           *float64                     `json:"specularIntensity,omitempty"`
	SpecularColor               *[3]float64                  `json:"specularColor,omitempty"`
	IOR                         *float64                     `json:"ior,omitempty"`
	Texture                     string                       `json:"texture,omitempty"`
	NormalMap                   string                       `json:"normalMap,omitempty"`
	RoughnessMap                string                       `json:"roughnessMap,omitempty"`
	MetalnessMap                string                       `json:"metalnessMap,omitempty"`
	OcclusionMap                string                       `json:"occlusionMap,omitempty"`
	ORMMap                      string                       `json:"ormMap,omitempty"`
	HeightMap                   string                       `json:"heightMap,omitempty"`
	SpecularIntensityMap        string                       `json:"specularIntensityMap,omitempty"`
	SpecularColorMap            string                       `json:"specularColorMap,omitempty"`
	DiffuseTransmission         float64                      `json:"diffuseTransmission,omitempty"`
	DiffuseTransmissionColor    *[3]float64                  `json:"diffuseTransmissionColor,omitempty"`
	DiffuseTransmissionMap      string                       `json:"diffuseTransmissionMap,omitempty"`
	DiffuseTransmissionColorMap string                       `json:"diffuseTransmissionColorMap,omitempty"`
	NeuralBRDF                  string                       `json:"neuralBRDF,omitempty"`
	ParallaxScale               float64                      `json:"parallaxScale,omitempty"`
	EmissiveMap                 string                       `json:"emissiveMap,omitempty"`
	Detail                      *Detail                      `json:"detail,omitempty"`
	AlphaCutoff                 AlphaCutoff                  `json:"alphaCutoff,omitzero"`
	TextureDescriptors          MaterialTextureDescriptors   `json:"textureDescriptors,omitzero"`
	BlendMode                   string                       `json:"blendMode,omitempty"`
	RenderPass                  string                       `json:"renderPass,omitempty"`
	Wireframe                   *bool                        `json:"wireframe,omitempty"`
	DoubleSided                 *bool                        `json:"doubleSided,omitempty"`
	DepthWrite                  *bool                        `json:"depthWrite,omitempty"`
	LineDash                    *bool                        `json:"lineDash,omitempty"`
	DashSize                    float64                      `json:"dashSize,omitempty"`
	GapSize                     float64                      `json:"gapSize,omitempty"`
	CustomVertex                string                       `json:"customVertex,omitempty"`
	CustomFragment              string                       `json:"customFragment,omitempty"`
	CustomVertexWGSL            string                       `json:"customVertexWGSL,omitempty"`
	CustomFragmentWGSL          string                       `json:"customFragmentWGSL,omitempty"`
	SpecularFragmentGLSL        string                       `json:"specularFragmentGLSL,omitempty"`
	SpecularFragmentWGSL        string                       `json:"specularFragmentWGSL,omitempty"`
	CustomUniforms              map[string]any               `json:"customUniforms,omitempty"`
	ShaderBackend               string                       `json:"shaderBackend,omitempty"`
	ShaderLayout                map[string]any               `json:"shaderLayout,omitempty"`
	ShaderSource                string                       `json:"shaderSource,omitempty"`
	ShaderSourceFiles           map[string]string            `json:"shaderSourceFiles,omitempty"`
	Variants                    map[string]IRMaterialVariant `json:"variants,omitempty"`
}

// IRMaterialVariant is a partial material override selected by a runtime
// capability tier such as "full", "balanced", or "constrained".
type IRMaterialVariant struct {
	Kind                        string                     `json:"kind,omitempty"`
	Color                       string                     `json:"color,omitempty"`
	Albedo                      []float64                  `json:"albedo,omitempty"`
	Opacity                     float64                    `json:"opacity,omitempty"`
	Emissive                    float64                    `json:"emissive,omitempty"`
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
	Texture                     string                     `json:"texture,omitempty"`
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
	BlendMode                   string                     `json:"blendMode,omitempty"`
	RenderPass                  string                     `json:"renderPass,omitempty"`
	Wireframe                   *bool                      `json:"wireframe,omitempty"`
	DepthWrite                  *bool                      `json:"depthWrite,omitempty"`
	LineDash                    *bool                      `json:"lineDash,omitempty"`
	DashSize                    float64                    `json:"dashSize,omitempty"`
	GapSize                     float64                    `json:"gapSize,omitempty"`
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
}

// IRNode is a discriminated union over Kind. Exactly one payload should be set
// for the corresponding kind.
type IRNode struct {
	Kind          string           `json:"kind"`
	ID            string           `json:"id,omitempty"`
	MaterialIndex int              `json:"materialIndex,omitempty"`
	Transform     IRTransform      `json:"transform"`
	Group         *IRGroupNode     `json:"group,omitempty"`
	Mesh          *IRMeshNode      `json:"mesh,omitempty"`
	Points        *IRPointsNode    `json:"points,omitempty"`
	InstancedMesh *IRInstancedMesh `json:"instancedMesh,omitempty"`
	Compute       *IRComputeNode   `json:"compute,omitempty"`
	Sprite        *IRSpriteNode    `json:"sprite,omitempty"`
	Label         *IRLabelNode     `json:"label,omitempty"`
	HTML          *IRHTMLNode      `json:"html,omitempty"`
	Splat         *IRSplatNode     `json:"splat,omitempty"`
	Capabilities  []string         `json:"capabilities,omitempty"`
	Metadata      map[string]any   `json:"metadata,omitempty"`
}

// IRTransform is the shared transform block used by every renderable node.
type IRTransform struct {
	ParentNode   string    `json:"parentNode,omitempty"`
	X            float64   `json:"x,omitempty"`
	Y            float64   `json:"y,omitempty"`
	Z            float64   `json:"z,omitempty"`
	RotationX    float64   `json:"rotationX,omitempty"`
	RotationY    float64   `json:"rotationY,omitempty"`
	RotationZ    float64   `json:"rotationZ,omitempty"`
	SpinX        float64   `json:"spinX,omitempty"`
	SpinY        float64   `json:"spinY,omitempty"`
	SpinZ        float64   `json:"spinZ,omitempty"`
	ScaleX       float64   `json:"scaleX,omitempty"`
	ScaleY       float64   `json:"scaleY,omitempty"`
	ScaleZ       float64   `json:"scaleZ,omitempty"`
	ParentMatrix []float64 `json:"parentMatrix,omitempty"`
}

// IRGroupNode is a retained transform boundary, with no drawable geometry.
type IRGroupNode struct{}

// IRMeshNode describes a single mesh primitive or model instance.
type IRMeshNode struct {
	Kind               string             `json:"kind,omitempty"`
	Src                string             `json:"src,omitempty"`
	PreviewSrc         string             `json:"previewSrc,omitempty"`
	FullSrc            string             `json:"fullSrc,omitempty"`
	Progressive        bool               `json:"progressive,omitempty"`
	Bounds             float64            `json:"bounds,omitempty"`
	Fit                string             `json:"fit,omitempty"`
	FitAlign           string             `json:"fitAlign,omitempty"`
	Size               float64            `json:"size,omitempty"`
	Width              float64            `json:"width,omitempty"`
	Height             float64            `json:"height,omitempty"`
	Depth              float64            `json:"depth,omitempty"`
	Radius             float64            `json:"radius,omitempty"`
	Segments           int                `json:"segments,omitempty"`
	Points             []IRVector3        `json:"points,omitempty"`
	LineSegments       [][2]int           `json:"lineSegments,omitempty"`
	LineWidth          float64            `json:"lineWidth,omitempty"`
	RadiusTop          float64            `json:"radiusTop,omitempty"`
	RadiusBottom       float64            `json:"radiusBottom,omitempty"`
	Tube               float64            `json:"tube,omitempty"`
	RadialSegments     int                `json:"radialSegments,omitempty"`
	TubularSegments    int                `json:"tubularSegments,omitempty"`
	CastShadow         bool               `json:"castShadow,omitempty"`
	ReceiveShadow      bool               `json:"receiveShadow,omitempty"`
	Overlay            string             `json:"overlay,omitempty"`
	OverlayOrder       int                `json:"overlayOrder,omitempty"`
	PlanarReflection   *bool              `json:"planarReflection,omitempty"`
	StaticShadow       bool               `json:"staticShadow,omitempty"`
	Pickable           *bool              `json:"pickable,omitempty"`
	Visible            *bool              `json:"visible,omitempty"`
	LODGroup           string             `json:"lodGroup,omitempty"`
	LODLevel           int                `json:"lodLevel,omitempty"`
	LODMinDistance     float64            `json:"lodMinDistance,omitempty"`
	LODMaxDistance     float64            `json:"lodMaxDistance,omitempty"`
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
	DoubleSided        *bool              `json:"doubleSided,omitempty"`
}

// IRPointsNode describes a static point cloud.
type IRPointsNode struct {
	Count          int       `json:"count"`
	Positions      []float64 `json:"positions,omitempty"`
	Sizes          []float64 `json:"sizes,omitempty"`
	Colors         []string  `json:"colors,omitempty"`
	Color          string    `json:"color,omitempty"`
	Style          string    `json:"style,omitempty"`
	Size           float64   `json:"size,omitempty"`
	MinPixelSize   float64   `json:"minPixelSize,omitempty"`
	MaxPixelSize   float64   `json:"maxPixelSize,omitempty"`
	Opacity        float64   `json:"opacity,omitempty"`
	BlendMode      string    `json:"blendMode,omitempty"`
	DepthWrite     *bool     `json:"depthWrite,omitempty"`
	Attenuation    bool      `json:"attenuation,omitempty"`
	PositionStride int       `json:"positionStride,omitempty"`
}

// IRInstancedMesh describes one instanced primitive batch.
type IRInstancedMesh struct {
	Count           int                  `json:"count"`
	Kind            string               `json:"kind"`
	Size            float64              `json:"size,omitempty"`
	Width           float64              `json:"width,omitempty"`
	Height          float64              `json:"height,omitempty"`
	Depth           float64              `json:"depth,omitempty"`
	Radius          float64              `json:"radius,omitempty"`
	RadiusTop       float64              `json:"radiusTop,omitempty"`
	RadiusBottom    float64              `json:"radiusBottom,omitempty"`
	Tube            float64              `json:"tube,omitempty"`
	Segments        int                  `json:"segments,omitempty"`
	RadialSegments  int                  `json:"radialSegments,omitempty"`
	TubularSegments int                  `json:"tubularSegments,omitempty"`
	Transforms      []float64            `json:"transforms"`
	Colors          []string             `json:"colors,omitempty"`
	Attributes      map[string][]float64 `json:"attributes,omitempty"`
	CastShadow      bool                 `json:"castShadow,omitempty"`
	ReceiveShadow   bool                 `json:"receiveShadow,omitempty"`
	Overlay         string               `json:"overlay,omitempty"`
	OverlayOrder    int                  `json:"overlayOrder,omitempty"`
	DoubleSided     *bool                `json:"doubleSided,omitempty"`
}

// IRComputeNode describes a GPU particle system.
type IRComputeNode struct {
	Count    int                `json:"count"`
	Emitter  IRParticleEmitter  `json:"emitter"`
	Forces   []IRParticleForce  `json:"forces,omitempty"`
	Material IRParticleMaterial `json:"material"`
	Bounds   float64            `json:"bounds,omitempty"`
}

type IRParticleEmitter struct {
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

type IRParticleForce struct {
	Kind      string  `json:"kind"`
	Strength  float64 `json:"strength,omitempty"`
	X         float64 `json:"x,omitempty"`
	Y         float64 `json:"y,omitempty"`
	Z         float64 `json:"z,omitempty"`
	Frequency float64 `json:"frequency,omitempty"`
}

type IRParticleMaterial struct {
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

type IRSpriteNode struct {
	Src       string  `json:"src"`
	ClassName string  `json:"className,omitempty"`
	Width     float64 `json:"width,omitempty"`
	Height    float64 `json:"height,omitempty"`
	Scale     float64 `json:"scale,omitempty"`
	Opacity   float64 `json:"opacity,omitempty"`
	Priority  float64 `json:"priority,omitempty"`
	OffsetX   float64 `json:"offsetX,omitempty"`
	OffsetY   float64 `json:"offsetY,omitempty"`
	AnchorX   float64 `json:"anchorX,omitempty"`
	AnchorY   float64 `json:"anchorY,omitempty"`
	Occlude   bool    `json:"occlude,omitempty"`
	Fit       string  `json:"fit,omitempty"`
}

type IRLabelNode struct {
	Text        string  `json:"text"`
	ClassName   string  `json:"className,omitempty"`
	Priority    float64 `json:"priority,omitempty"`
	MaxWidth    float64 `json:"maxWidth,omitempty"`
	MaxLines    int     `json:"maxLines,omitempty"`
	Overflow    string  `json:"overflow,omitempty"`
	Font        string  `json:"font,omitempty"`
	LineHeight  float64 `json:"lineHeight,omitempty"`
	Color       string  `json:"color,omitempty"`
	Background  string  `json:"background,omitempty"`
	BorderColor string  `json:"borderColor,omitempty"`
	OffsetX     float64 `json:"offsetX,omitempty"`
	OffsetY     float64 `json:"offsetY,omitempty"`
	AnchorX     float64 `json:"anchorX,omitempty"`
	AnchorY     float64 `json:"anchorY,omitempty"`
	Collision   string  `json:"collision,omitempty"`
	Occlude     bool    `json:"occlude,omitempty"`
	WhiteSpace  string  `json:"whiteSpace,omitempty"`
	TextAlign   string  `json:"textAlign,omitempty"`
}

type IRHTMLNode struct {
	Target           string  `json:"target,omitempty"`
	Mode             string  `json:"mode,omitempty"`
	Perspective      bool    `json:"perspective,omitempty"`
	HTML             string  `json:"html"`
	ClassName        string  `json:"className,omitempty"`
	Fallback         string  `json:"fallback,omitempty"`
	FallbackReason   string  `json:"fallbackReason,omitempty"`
	TextureKey       string  `json:"textureKey,omitempty"`
	TextureWidth     int     `json:"textureWidth,omitempty"`
	TextureHeight    int     `json:"textureHeight,omitempty"`
	MaxTexturePixels int     `json:"maxTexturePixels,omitempty"`
	SurfaceWidth     float64 `json:"surfaceWidth,omitempty"`
	SurfaceHeight    float64 `json:"surfaceHeight,omitempty"`
	Priority         float64 `json:"priority,omitempty"`
	Width            float64 `json:"width,omitempty"`
	Height           float64 `json:"height,omitempty"`
	Scale            float64 `json:"scale,omitempty"`
	Opacity          float64 `json:"opacity,omitempty"`
	OffsetX          float64 `json:"offsetX,omitempty"`
	OffsetY          float64 `json:"offsetY,omitempty"`
	AnchorX          float64 `json:"anchorX,omitempty"`
	AnchorY          float64 `json:"anchorY,omitempty"`
	Occlude          bool    `json:"occlude,omitempty"`
	PointerEvents    string  `json:"pointerEvents,omitempty"`
}

type IRVector3 struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	Z float64 `json:"z"`
}

// IRLight describes one scene light.
type IRLight struct {
	ParentNode     string      `json:"parentNode,omitempty"`
	ID             string      `json:"id,omitempty"`
	Kind           string      `json:"kind"`
	Color          string      `json:"color,omitempty"`
	GroundColor    string      `json:"groundColor,omitempty"`
	Intensity      float64     `json:"intensity,omitempty"`
	X              float64     `json:"x,omitempty"`
	Y              float64     `json:"y,omitempty"`
	Z              float64     `json:"z,omitempty"`
	DirectionX     float64     `json:"directionX,omitempty"`
	DirectionY     float64     `json:"directionY,omitempty"`
	DirectionZ     float64     `json:"directionZ,omitempty"`
	Angle          float64     `json:"angle,omitempty"`
	Penumbra       float64     `json:"penumbra,omitempty"`
	Range          float64     `json:"range,omitempty"`
	Decay          float64     `json:"decay,omitempty"`
	Width          float64     `json:"width,omitempty"`
	Height         float64     `json:"height,omitempty"`
	Coefficients   []IRVector3 `json:"coefficients,omitempty"`
	CastShadow     bool        `json:"castShadow,omitempty"`
	ShadowBias     float64     `json:"shadowBias,omitempty"`
	ShadowSize     int         `json:"shadowSize,omitempty"`
	ShadowCascades int         `json:"shadowCascades,omitempty"`
	ShadowSoftness float64     `json:"shadowSoftness,omitempty"`
	ShadowDistance float64     `json:"shadowDistance,omitempty"`
}

// IRPostEffect describes one post-processing pass.
type IRPostEffect struct {
	Kind          string             `json:"kind"`
	Threshold     float64            `json:"threshold,omitempty"`
	Intensity     float64            `json:"intensity,omitempty"`
	Radius        float64            `json:"radius,omitempty"`
	Scale         float64            `json:"scale,omitempty"`
	Saturation    float64            `json:"saturation,omitempty"`
	Contrast      float64            `json:"contrast,omitempty"`
	Exposure      float64            `json:"exposure,omitempty"`
	Mode          string             `json:"mode,omitempty"`
	FocusDistance float64            `json:"focusDistance,omitempty"`
	Aperture      float64            `json:"aperture,omitempty"`
	MaxBlur       float64            `json:"maxBlur,omitempty"`
	Props         map[string]float64 `json:"props,omitempty"`
}

// Validate checks the schema invariants that do not require a GPU backend.
func (ir *IR) Validate() error {
	if ir == nil {
		return errors.New("scene IR is nil")
	}
	var problems []string
	if ir.Version != IRVersion {
		problems = append(problems, fmt.Sprintf("version must be %d", IRVersion))
	}
	if ir.Camera.Near < 0 {
		problems = append(problems, "camera.near must be non-negative")
	}
	if ir.Camera.Far != 0 && ir.Camera.Near != 0 && ir.Camera.Far <= ir.Camera.Near {
		problems = append(problems, "camera.far must be greater than camera.near")
	}
	problems = append(problems, validateEnvironmentProbes(ir.Environment.Probes)...)
	for i, material := range ir.Materials {
		if problem := validateIRAlphaCutoff(fmt.Sprintf("materials[%d].alphaCutoff", i), material.AlphaCutoff); problem != "" {
			problems = append(problems, problem)
		}
		variantNames := make([]string, 0, len(material.Variants))
		//gosx:allow map-range names are sorted on the next lines
		for name := range material.Variants {
			variantNames = append(variantNames, name)
		}
		sort.Strings(variantNames)
		for _, name := range variantNames {
			variant := material.Variants[name]
			path := fmt.Sprintf("materials[%d].variants[%q].alphaCutoff", i, name)
			if problem := validateIRAlphaCutoff(path, variant.AlphaCutoff); problem != "" {
				problems = append(problems, problem)
			}
		}
	}
	var groups []GroupIR
	for _, node := range ir.Nodes {
		if node.Kind == "splat" {
			if err := validateSplat(node.Splat); err != nil {
				return fmt.Errorf("node %q: %w", node.ID, err)
			}
		}
		if node.Kind == "group" {
			tr := node.Transform
			groups = append(groups, GroupIR{ID: node.ID, ParentNode: tr.ParentNode, X: tr.X, Y: tr.Y, Z: tr.Z, RotationX: tr.RotationX, RotationY: tr.RotationY, RotationZ: tr.RotationZ, SpinX: tr.SpinX, SpinY: tr.SpinY, SpinZ: tr.SpinZ, ScaleX: tr.ScaleX, ScaleY: tr.ScaleY, ScaleZ: tr.ScaleZ, ParentMatrix: tr.ParentMatrix})
		}
	}
	if len(groups) > 0 {
		ids := map[string]bool{}
		for _, node := range ir.Nodes {
			if node.Kind == "splat" {
				if err := validateSplat(node.Splat); err != nil {
					return fmt.Errorf("node %q: %w", node.ID, err)
				}
			}
			if ids[node.ID] && node.ID != "" {
				problems = append(problems, "duplicate node ID: "+node.ID)
			}
			ids[node.ID] = true
		}
	}
	groupIDs := map[string]bool{}
	for _, g := range groups {
		groupIDs[g.ID] = true
	}
	if _, err := GroupWorldMatrices(groups, 0); err != nil {
		problems = append(problems, err.Error())
	}
	for i, node := range ir.Nodes {
		problems = append(problems, validateIRNode(i, node, len(ir.Materials))...)
		if parent := node.Transform.ParentNode; parent != "" && !groupIDs[parent] {
			known := false
			if node.Kind == "instanced-mesh" {
				for _, target := range ir.Nodes {
					if target.Kind == "mesh" && (target.ID == parent || strings.HasPrefix(target.ID, parent+"/")) {
						known = true
						break
					}
				}
			}
			if !known {
				problems = append(problems, fmt.Sprintf("nodes[%d].transform.parentNode is unknown", i))
			}
		}
	}
	for i, light := range ir.Lights {
		if light.ParentNode != "" && !groupIDs[light.ParentNode] {
			problems = append(problems, fmt.Sprintf("lights[%d].parentNode is unknown", i))
		}
		problems = append(problems, validateIRLight(i, light)...)
	}
	for i, effect := range ir.PostFX {
		if strings.TrimSpace(effect.Kind) == "" {
			problems = append(problems, fmt.Sprintf("postFX[%d].kind is required", i))
		}
	}
	if len(problems) > 0 {
		return errors.New(strings.Join(problems, "; "))
	}
	return nil
}

func validateIRLight(index int, light IRLight) []string {
	path := fmt.Sprintf("lights[%d]", index)
	kind := strings.ToLower(strings.TrimSpace(light.Kind))
	var problems []string
	if kind == "" {
		problems = append(problems, path+".kind is required")
	}
	numeric := []struct {
		name  string
		value float64
	}{
		{"intensity", light.Intensity},
		{"x", light.X}, {"y", light.Y}, {"z", light.Z},
		{"directionX", light.DirectionX}, {"directionY", light.DirectionY}, {"directionZ", light.DirectionZ},
		{"angle", light.Angle}, {"penumbra", light.Penumbra},
		{"range", light.Range}, {"decay", light.Decay},
		{"width", light.Width}, {"height", light.Height},
		{"shadowBias", light.ShadowBias}, {"shadowSoftness", light.ShadowSoftness},
		{"shadowDistance", light.ShadowDistance},
	}
	for _, field := range numeric {
		if math.IsNaN(field.value) || math.IsInf(field.value, 0) {
			problems = append(problems, path+"."+field.name+" must be finite")
		}
	}
	nonNegative := []struct {
		name  string
		value float64
	}{
		{"intensity", light.Intensity}, {"angle", light.Angle},
		{"penumbra", light.Penumbra}, {"range", light.Range},
		{"decay", light.Decay}, {"width", light.Width},
		{"height", light.Height}, {"shadowSoftness", light.ShadowSoftness},
		{"shadowDistance", light.ShadowDistance},
	}
	for _, field := range nonNegative {
		if field.value < 0 {
			problems = append(problems, path+"."+field.name+" must not be negative")
		}
	}
	if light.ShadowSize < 0 {
		problems = append(problems, path+".shadowSize must not be negative")
	}
	if light.ShadowCascades < 0 {
		problems = append(problems, path+".shadowCascades must not be negative")
	}
	if kind == "spot" && light.CastShadow {
		if !math.IsNaN(light.Angle) && !math.IsInf(light.Angle, 0) && light.Angle >= math.Pi/2 {
			problems = append(problems, path+".angle must be less than pi/2 for one-map spot shadows")
		}
		if light.ShadowCascades > 1 {
			problems = append(problems, path+".shadowCascades must be 0 or 1 for one-map spot shadows")
		}
	}
	return problems
}

func validateIRAlphaCutoff(path string, cutoff AlphaCutoff) string {
	switch cutoff.state {
	case alphaCutoffOmitted, alphaCutoffDisabled:
		return ""
	case alphaCutoffNumeric:
		if math.IsNaN(cutoff.value) || math.IsInf(cutoff.value, 0) {
			return path + " must be finite"
		}
		if cutoff.value < 0 {
			return path + " must not be negative"
		}
		return ""
	default:
		return path + " has an invalid state"
	}
}

func validateIRNode(index int, node IRNode, materialCount int) []string {
	var problems []string
	kind := strings.TrimSpace(node.Kind)
	if kind == "" {
		return []string{fmt.Sprintf("nodes[%d].kind is required", index)}
	}
	if node.MaterialIndex < 0 {
		problems = append(problems, fmt.Sprintf("nodes[%d].materialIndex must be non-negative", index))
	}
	if materialCount > 0 && node.MaterialIndex >= materialCount {
		problems = append(problems, fmt.Sprintf("nodes[%d].materialIndex out of range", index))
	}
	transformValues := []float64{
		node.Transform.X, node.Transform.Y, node.Transform.Z,
		node.Transform.RotationX, node.Transform.RotationY, node.Transform.RotationZ,
		node.Transform.SpinX, node.Transform.SpinY, node.Transform.SpinZ,
		node.Transform.ScaleX, node.Transform.ScaleY, node.Transform.ScaleZ,
	}
	for _, value := range transformValues {
		if math.IsNaN(value) || math.IsInf(value, 0) {
			problems = append(problems, fmt.Sprintf("nodes[%d].transform values must be finite", index))
			break
		}
	}
	if matrix := node.Transform.ParentMatrix; matrix != nil {
		if !ValidParentMatrix(matrix) {
			problems = append(problems, fmt.Sprintf("nodes[%d].transform.parentMatrix must be a finite, nonsingular affine 4x4 matrix", index))
		}
	}

	payloads := 0
	if node.Group != nil {
		payloads++
	}
	if node.Mesh != nil {
		payloads++
	}
	if node.Points != nil {
		payloads++
	}
	if node.InstancedMesh != nil {
		payloads++
	}
	if node.Compute != nil {
		payloads++
	}
	if node.Sprite != nil {
		payloads++
	}
	if node.Label != nil {
		payloads++
	}
	if node.HTML != nil {
		payloads++
	}
	if payloads != 1 {
		problems = append(problems, fmt.Sprintf("nodes[%d] must set exactly one payload", index))
	}

	switch kind {
	case "group":
		if node.Group == nil {
			problems = append(problems, fmt.Sprintf("nodes[%d].group is required", index))
		}
	case "mesh":
		if node.Mesh == nil {
			problems = append(problems, fmt.Sprintf("nodes[%d].mesh is required", index))
		}
	case "points":
		if node.Points == nil {
			problems = append(problems, fmt.Sprintf("nodes[%d].points is required", index))
		} else if node.Points.Count < 0 {
			problems = append(problems, fmt.Sprintf("nodes[%d].points.count must be non-negative", index))
		}
	case "instanced-mesh":
		if node.InstancedMesh == nil {
			problems = append(problems, fmt.Sprintf("nodes[%d].instancedMesh is required", index))
		} else if node.InstancedMesh.Count < 0 {
			problems = append(problems, fmt.Sprintf("nodes[%d].instancedMesh.count must be non-negative", index))
		}
	case "compute-particles":
		if node.Compute == nil {
			problems = append(problems, fmt.Sprintf("nodes[%d].compute is required", index))
		} else if node.Compute.Count < 0 {
			problems = append(problems, fmt.Sprintf("nodes[%d].compute.count must be non-negative", index))
		}
	case "sprite":
		if node.Sprite == nil {
			problems = append(problems, fmt.Sprintf("nodes[%d].sprite is required", index))
		}
	case "label":
		if node.Label == nil {
			problems = append(problems, fmt.Sprintf("nodes[%d].label is required", index))
		}
	case "html":
		if node.HTML == nil {
			problems = append(problems, fmt.Sprintf("nodes[%d].html is required", index))
		}
	default:
		problems = append(problems, fmt.Sprintf("nodes[%d].kind %q is unknown", index, kind))
	}
	return problems
}

// CanonicalIR lowers existing typed Scene3D props into the canonical IR. It is
// intentionally additive: old prop-based consumers still use Props.MarshalJSON.
func (p Props) CanonicalIR() IR {
	legacy := p.SceneIR()
	out := IR{
		Version:     IRVersion,
		Camera:      p.cameraToIR(),
		Environment: environmentToIR(p.Background, legacy.Environment),
		Lights:      lightsToIR(legacy.Lights),
		Nodes:       make([]IRNode, 0, len(legacy.Objects)+len(legacy.Models)+len(legacy.Points)+len(legacy.InstancedMeshes)+len(legacy.ComputeParticles)+len(legacy.Sprites)+len(legacy.Labels)+len(legacy.HTML)),
	}
	materialIndexes := map[string]int{}
	for _, group := range legacy.Groups {
		out.Nodes = append(out.Nodes, IRNode{
			Kind: "group", ID: group.ID, Group: &IRGroupNode{},
			Transform: IRTransform{
				ParentNode: group.ParentNode,
				X:          group.X, Y: group.Y, Z: group.Z,
				RotationX: group.RotationX, RotationY: group.RotationY, RotationZ: group.RotationZ,
				SpinX: group.SpinX, SpinY: group.SpinY, SpinZ: group.SpinZ,
				ScaleX: resolveIRScale(group.ScaleX), ScaleY: resolveIRScale(group.ScaleY), ScaleZ: resolveIRScale(group.ScaleZ),
				ParentMatrix: append([]float64(nil), group.ParentMatrix...),
			},
		})
	}
	for _, object := range legacy.Objects {
		materialIndex := appendIRMaterial(&out.Materials, materialIndexes, materialFromObjectIR(object))
		out.Nodes = append(out.Nodes, objectToIRNode(object, materialIndex))
	}
	for _, model := range legacy.Models {
		materialIndex := appendIRMaterial(&out.Materials, materialIndexes, materialFromObjectIR(model.ObjectIR))
		out.Nodes = append(out.Nodes, modelToIRNode(model, materialIndex))
	}
	for _, points := range legacy.Points {
		out.Nodes = append(out.Nodes, pointsToIRNode(points))
	}
	for _, instanced := range legacy.InstancedMeshes {
		materialIndex := appendIRMaterial(&out.Materials, materialIndexes, materialFromInstancedIR(instanced))
		out.Nodes = append(out.Nodes, instancedToIRNode(instanced, materialIndex))
	}
	for _, compute := range legacy.ComputeParticles {
		out.Nodes = append(out.Nodes, computeToIRNode(compute))
	}
	for _, sprite := range legacy.Sprites {
		out.Nodes = append(out.Nodes, spriteToIRNode(sprite))
	}
	for _, label := range legacy.Labels {
		out.Nodes = append(out.Nodes, labelToIRNode(label))
	}
	for _, html := range legacy.HTML {
		out.Nodes = append(out.Nodes, htmlToIRNode(html))
	}
	if physics := physicsToIR(p); physics != nil {
		out.Physics = physics
	}
	return out
}

// physicsToIR lowers the typed PhysicsWorld config + per-mesh RigidBody3D
// fields into a canonical IRPhysics node. Returns nil when the scene has no
// physics intent (zero-value PhysicsWorld AND no Mesh with a RigidBody).
func physicsToIR(p Props) *IRPhysics {
	bodies := collectRigidBodyIRs(p.Graph.Nodes)
	hasConfig := p.Physics.FixedTimestep != 0 ||
		p.Physics.SolverIterations != 0 ||
		p.Physics.BroadphaseCell != 0 ||
		p.Physics.DisableWarmStart ||
		strings.TrimSpace(p.Physics.Topic) != "" ||
		len(p.Physics.Colliders) > 0 ||
		len(p.Physics.Constraints) > 0 ||
		p.Physics.Gravity.X != 0 || p.Physics.Gravity.Y != 0 || p.Physics.Gravity.Z != 0
	if !hasConfig && len(bodies) == 0 {
		return nil
	}
	ir := &IRPhysics{
		Gravity:          IRVector3{X: p.Physics.Gravity.X, Y: p.Physics.Gravity.Y, Z: p.Physics.Gravity.Z},
		FixedTimestep:    p.Physics.FixedTimestep,
		SolverIterations: p.Physics.SolverIterations,
		BroadphaseCell:   p.Physics.BroadphaseCell,
		DisableWarmStart: p.Physics.DisableWarmStart,
		Topic:            strings.TrimSpace(p.Physics.Topic),
		Bodies:           bodies,
	}
	if len(p.Physics.Colliders) > 0 {
		ir.Static = make([]IRCollider, 0, len(p.Physics.Colliders))
		for _, c := range p.Physics.Colliders {
			ir.Static = append(ir.Static, collider3DToIR(c))
		}
	}
	if len(p.Physics.Constraints) > 0 {
		ir.Constraints = make([]IRConstraint, 0, len(p.Physics.Constraints))
		for _, c := range p.Physics.Constraints {
			ir.Constraints = append(ir.Constraints, constraint3DToIR(c))
		}
	}
	// Supply a sensible default gravity when any other config is set but
	// gravity is left at the zero value (bodies would float without it).
	if hasConfig && ir.Gravity == (IRVector3{}) && len(bodies) > 0 {
		ir.Gravity = IRVector3{Y: -9.81}
	}
	return ir
}

// collectRigidBodyIRs walks the scene graph and harvests RigidBody3D
// declarations from Mesh nodes. Group children are recursed but we do not
// yet composite group transforms into the body's initial pose — bodies
// should be declared at the top level or authored with world-space poses.
func collectRigidBodyIRs(nodes []Node) []IRRigidBody {
	var out []IRRigidBody
	for _, node := range nodes {
		switch n := node.(type) {
		case Mesh:
			if n.RigidBody == nil {
				continue
			}
			out = append(out, meshRigidBodyToIR(n))
		case Group:
			out = append(out, collectRigidBodyIRs(n.Children)...)
		}
	}
	return out
}

func meshRigidBodyToIR(m Mesh) IRRigidBody {
	rb := m.RigidBody
	body := IRRigidBody{
		ID:              strings.TrimSpace(m.ID),
		Position:        IRVector3{X: m.Position.X, Y: m.Position.Y, Z: m.Position.Z},
		Rotation:        IRVector3{X: m.Rotation.X, Y: m.Rotation.Y, Z: m.Rotation.Z},
		Mass:            rb.Mass,
		Restitution:     rb.Restitution,
		Friction:        rb.Friction,
		LinearDamping:   rb.LinearDamping,
		AngularDamping:  rb.AngularDamping,
		Velocity:        IRVector3{X: rb.Velocity.X, Y: rb.Velocity.Y, Z: rb.Velocity.Z},
		AngularVelocity: IRVector3{X: rb.AngularVelocity.X, Y: rb.AngularVelocity.Y, Z: rb.AngularVelocity.Z},
		Static:          rb.Static,
	}
	if len(rb.Colliders) > 0 {
		body.Colliders = make([]IRCollider, 0, len(rb.Colliders))
		for _, c := range rb.Colliders {
			body.Colliders = append(body.Colliders, collider3DToIR(c))
		}
	}
	return body
}

func collider3DToIR(c Collider3D) IRCollider {
	return IRCollider{
		Shape:     strings.ToLower(strings.TrimSpace(c.Shape)),
		Offset:    IRVector3{X: c.Offset.X, Y: c.Offset.Y, Z: c.Offset.Z},
		Rotation:  IRVector3{X: c.Rotation.X, Y: c.Rotation.Y, Z: c.Rotation.Z},
		IsTrigger: c.IsTrigger,
		Width:     c.Width,
		Height:    c.Height,
		Depth:     c.Depth,
		Radius:    c.Radius,
		Normal:    IRVector3{X: c.Normal.X, Y: c.Normal.Y, Z: c.Normal.Z},
		Distance:  c.Distance,
	}
}

func constraint3DToIR(c Constraint3D) IRConstraint {
	kind := strings.ToLower(strings.TrimSpace(c.Kind))
	if kind == "" {
		kind = "distance"
	}
	return IRConstraint{
		Kind:     kind,
		BodyA:    strings.TrimSpace(c.BodyA),
		BodyB:    strings.TrimSpace(c.BodyB),
		AttachA:  IRVector3{X: c.AttachA.X, Y: c.AttachA.Y, Z: c.AttachA.Z},
		AttachB:  IRVector3{X: c.AttachB.X, Y: c.AttachB.Y, Z: c.AttachB.Z},
		Distance: c.Distance,
		Softness: c.Softness,
	}
}

func (ir IR) MarshalJSON() ([]byte, error) {
	type alias IR
	if ir.Version == 0 {
		ir.Version = IRVersion
	}
	return json.Marshal(alias(ir))
}

func cameraToIR(camera PerspectiveCamera) IRCamera {
	return IRCamera{
		Kind:         "perspective",
		X:            camera.Position.X,
		Y:            camera.Position.Y,
		Z:            camera.Position.Z,
		RotationX:    camera.Rotation.X,
		RotationY:    camera.Rotation.Y,
		RotationZ:    camera.Rotation.Z,
		FOV:          camera.FOV,
		PortraitFOV:  camera.PortraitFOV,
		Near:         camera.Near,
		Far:          camera.Far,
		TransitionMS: camera.TransitionMS,
		Orbit:        camera.Orbit.clone(),
	}
}

func (p Props) cameraToIR() IRCamera {
	ir := p.lensToIR()
	if p.Controls == ControlOrbit && ir.Orbit == nil {
		// Orbit controls aim at ControlTarget. Carrying it in the camera record lets
		// a changed ControlTarget, ControlMinDistance, ControlMaxDistance or
		// ControlPitchLimit reach the mounted controls as a camera command.
		ir.Orbit = &Orbit{Target: p.ControlTarget, MinDistance: p.ControlMinDistance, MaxDistance: p.ControlMaxDistance, PitchLimit: p.ControlPitchLimit}
	}
	return ir
}

func (p Props) lensToIR() IRCamera {
	if p.OrthographicCamera != nil && !p.OrthographicCamera.isZero() {
		camera := p.OrthographicCamera
		return IRCamera{
			Kind:         "orthographic",
			X:            camera.Position.X,
			Y:            camera.Position.Y,
			Z:            camera.Position.Z,
			RotationX:    camera.Rotation.X,
			RotationY:    camera.Rotation.Y,
			RotationZ:    camera.Rotation.Z,
			Left:         camera.Left,
			Right:        camera.Right,
			Top:          camera.Top,
			Bottom:       camera.Bottom,
			Zoom:         camera.Zoom,
			Near:         camera.Near,
			Far:          camera.Far,
			TransitionMS: camera.TransitionMS,
		}
	}
	return cameraToIR(p.Camera)
}

func environmentToIR(background string, environment EnvironmentIR) IREnvironment {
	return IREnvironment{
		AmbientColor:      environment.AmbientColor,
		AmbientIntensity:  environment.AmbientIntensity,
		SkyColor:          environment.SkyColor,
		SkyIntensity:      environment.SkyIntensity,
		GroundColor:       environment.GroundColor,
		GroundIntensity:   environment.GroundIntensity,
		EnvMap:            environment.EnvMap,
		IBL:               normalizeEnvironmentIBL(environment.IBL),
		Probes:            environment.Probes,
		ClusteredLighting: environment.ClusteredLighting,
		Sky:               normalizeSky(environment.Sky),
		Ocean:             normalizeOcean(environment.Ocean),
		Haze:              normalizeHaze(environment.Haze),
		VolumetricFog:     normalizeEnvironmentVolumetricFog(environment.VolumetricFog),
		AutoExposure:      normalizeAutoExposure(environment.AutoExposure),
		EnvIntensity:      environment.EnvIntensity,
		EnvRotation:       environment.EnvRotation,
		Background:        strings.TrimSpace(background),
		Exposure:          environment.Exposure,
		ToneMapping:       environment.ToneMapping,
		LightModel:        strings.TrimSpace(environment.LightModel),
		FogColor:          environment.FogColor,
		FogDensity:        environment.FogDensity,
	}
}

func lightsToIR(items []LightIR) []IRLight {
	if len(items) == 0 {
		return nil
	}
	out := make([]IRLight, 0, len(items))
	for _, item := range items {
		out = append(out, IRLight{
			ParentNode:     item.ParentNode,
			ID:             item.ID,
			Kind:           item.Kind,
			Color:          item.Color,
			GroundColor:    item.GroundColor,
			Intensity:      item.Intensity,
			X:              item.X,
			Y:              item.Y,
			Z:              item.Z,
			DirectionX:     item.DirectionX,
			DirectionY:     item.DirectionY,
			DirectionZ:     item.DirectionZ,
			Angle:          item.Angle,
			Penumbra:       item.Penumbra,
			Range:          item.Range,
			Decay:          item.Decay,
			Width:          item.Width,
			Height:         item.Height,
			Coefficients:   vector3ListToIR(item.Coefficients),
			CastShadow:     item.CastShadow,
			ShadowBias:     item.ShadowBias,
			ShadowSize:     item.ShadowSize,
			ShadowCascades: item.ShadowCascades,
			ShadowSoftness: item.ShadowSoftness,
			ShadowDistance: item.ShadowDistance,
		})
	}
	return out
}

func appendIRMaterial(materials *[]IRMaterial, indexes map[string]int, material IRMaterial) int {
	key, err := canonicalMaterialKey(material)
	if err != nil {
		// Keep invalid authored materials independently addressable so IR.Validate
		// can diagnose each path. Never collapse marshal failures under an empty key.
		idx := len(*materials)
		*materials = append(*materials, material)
		return idx
	}
	if idx, ok := indexes[key]; ok {
		return idx
	}
	idx := len(*materials)
	indexes[key] = idx
	*materials = append(*materials, material)
	return idx
}

func canonicalMaterialKey(material IRMaterial) (string, error) {
	keyBytes, err := json.Marshal(material)
	if err != nil {
		return "", fmt.Errorf("marshal canonical material key: %w", err)
	}
	return string(keyBytes), nil
}

func materialFromObjectIR(object ObjectIR) IRMaterial {
	return IRMaterial{
		Kind:                        firstNonEmptySceneString(object.MaterialKind, "standard"),
		Color:                       object.Color,
		Texture:                     object.Texture,
		Opacity:                     derefFloat64(object.Opacity),
		Emissive:                    derefFloat64(object.Emissive),
		Roughness:                   object.Roughness,
		Metalness:                   object.Metalness,
		Clearcoat:                   object.Clearcoat,
		ClearcoatRoughness:          object.ClearcoatRoughness,
		ClearcoatMap:                object.ClearcoatMap,
		ClearcoatRoughnessMap:       object.ClearcoatRoughnessMap,
		ClearcoatNormalMap:          object.ClearcoatNormalMap,
		ClearcoatNormalScale:        object.ClearcoatNormalScale,
		Sheen:                       object.Sheen,
		SheenColor:                  copySpecularColor(object.SheenColor),
		SheenRoughness:              object.SheenRoughness,
		SheenColorMap:               object.SheenColorMap,
		SheenRoughnessMap:           object.SheenRoughnessMap,
		Transmission:                object.Transmission,
		TransmissionMap:             object.TransmissionMap,
		Dispersion:                  object.Dispersion,
		Subsurface:                  object.Subsurface,
		Thickness:                   object.Thickness,
		ThicknessMap:                object.ThicknessMap,
		SpecularAA:                  copySpecularAA(object.SpecularAA),
		AttenuationDistance:         object.AttenuationDistance,
		AttenuationColor:            copySpecularColor(object.AttenuationColor),
		Iridescence:                 object.Iridescence,
		IridescenceIOR:              object.IridescenceIOR,
		IridescenceThicknessMin:     object.IridescenceThicknessMin,
		IridescenceThicknessMax:     object.IridescenceThicknessMax,
		IridescenceThicknessMap:     object.IridescenceThicknessMap,
		IridescenceMap:              object.IridescenceMap,
		RimColor:                    copySpecularColor(object.RimColor),
		RimPower:                    object.RimPower,
		RimStrength:                 object.RimStrength,
		Anisotropy:                  object.Anisotropy,
		AnisotropyRotation:          object.AnisotropyRotation,
		AnisotropyMap:               object.AnisotropyMap,
		SpecularIntensity:           object.SpecularIntensity,
		SpecularColor:               copySpecularColor(object.SpecularColor),
		IOR:                         object.IOR,
		NormalMap:                   object.NormalMap,
		RoughnessMap:                object.RoughnessMap,
		MetalnessMap:                object.MetalnessMap,
		OcclusionMap:                object.OcclusionMap,
		ORMMap:                      object.ORMMap,
		HeightMap:                   object.HeightMap,
		SpecularIntensityMap:        object.SpecularIntensityMap,
		SpecularColorMap:            object.SpecularColorMap,
		DiffuseTransmission:         object.DiffuseTransmission,
		DiffuseTransmissionColor:    copySpecularColor(object.DiffuseTransmissionColor),
		DiffuseTransmissionMap:      object.DiffuseTransmissionMap,
		DiffuseTransmissionColorMap: object.DiffuseTransmissionColorMap,
		NeuralBRDF:                  object.NeuralBRDF,
		ParallaxScale:               object.ParallaxScale,
		EmissiveMap:                 object.EmissiveMap,
		Detail:                      cloneDetail(object.Detail),
		AlphaCutoff:                 object.AlphaCutoff,
		TextureDescriptors:          object.TextureDescriptors,
		BlendMode:                   object.BlendMode,
		RenderPass:                  object.RenderPass,
		Wireframe:                   object.Wireframe,
		DoubleSided:                 object.DoubleSided,
		DepthWrite:                  object.DepthWrite,
		LineDash:                    object.LineDash,
		DashSize:                    object.DashSize,
		GapSize:                     object.GapSize,
		CustomVertex:                object.CustomVertex,
		CustomFragment:              object.CustomFragment,
		CustomVertexWGSL:            object.CustomVertexWGSL,
		CustomFragmentWGSL:          object.CustomFragmentWGSL,
		SpecularFragmentGLSL:        object.SpecularFragmentGLSL,
		SpecularFragmentWGSL:        object.SpecularFragmentWGSL,
		CustomUniforms:              cloneSceneAnyMap(object.CustomUniforms),
		ShaderBackend:               object.ShaderBackend,
		ShaderLayout:                cloneSceneAnyMap(object.ShaderLayout),
		ShaderSource:                object.ShaderSource,
		ShaderSourceFiles:           cloneSceneStringMap(object.ShaderSourceFiles),
	}
}

func materialFromInstancedIR(mesh InstancedMeshIR) IRMaterial {
	return IRMaterial{
		Kind:                        firstNonEmptySceneString(mesh.MaterialKind, "standard"),
		Color:                       mesh.Color,
		Texture:                     mesh.Texture,
		Opacity:                     derefFloat64(mesh.Opacity),
		Emissive:                    derefFloat64(mesh.Emissive),
		Roughness:                   mesh.Roughness,
		Metalness:                   mesh.Metalness,
		Clearcoat:                   mesh.Clearcoat,
		ClearcoatRoughness:          mesh.ClearcoatRoughness,
		ClearcoatMap:                mesh.ClearcoatMap,
		ClearcoatRoughnessMap:       mesh.ClearcoatRoughnessMap,
		ClearcoatNormalMap:          mesh.ClearcoatNormalMap,
		ClearcoatNormalScale:        mesh.ClearcoatNormalScale,
		Sheen:                       mesh.Sheen,
		SheenColor:                  copySpecularColor(mesh.SheenColor),
		SheenRoughness:              mesh.SheenRoughness,
		SheenColorMap:               mesh.SheenColorMap,
		SheenRoughnessMap:           mesh.SheenRoughnessMap,
		Transmission:                mesh.Transmission,
		TransmissionMap:             mesh.TransmissionMap,
		Dispersion:                  mesh.Dispersion,
		Subsurface:                  mesh.Subsurface,
		Thickness:                   mesh.Thickness,
		ThicknessMap:                mesh.ThicknessMap,
		SpecularAA:                  copySpecularAA(mesh.SpecularAA),
		AttenuationDistance:         mesh.AttenuationDistance,
		AttenuationColor:            copySpecularColor(mesh.AttenuationColor),
		Iridescence:                 mesh.Iridescence,
		IridescenceIOR:              mesh.IridescenceIOR,
		IridescenceThicknessMin:     mesh.IridescenceThicknessMin,
		IridescenceThicknessMax:     mesh.IridescenceThicknessMax,
		IridescenceThicknessMap:     mesh.IridescenceThicknessMap,
		IridescenceMap:              mesh.IridescenceMap,
		RimColor:                    copySpecularColor(mesh.RimColor),
		RimPower:                    mesh.RimPower,
		RimStrength:                 mesh.RimStrength,
		Anisotropy:                  mesh.Anisotropy,
		AnisotropyRotation:          mesh.AnisotropyRotation,
		AnisotropyMap:               mesh.AnisotropyMap,
		SpecularIntensity:           mesh.SpecularIntensity,
		SpecularColor:               copySpecularColor(mesh.SpecularColor),
		IOR:                         mesh.IOR,
		NormalMap:                   mesh.NormalMap,
		RoughnessMap:                mesh.RoughnessMap,
		MetalnessMap:                mesh.MetalnessMap,
		OcclusionMap:                mesh.OcclusionMap,
		ORMMap:                      mesh.ORMMap,
		HeightMap:                   mesh.HeightMap,
		SpecularIntensityMap:        mesh.SpecularIntensityMap,
		SpecularColorMap:            mesh.SpecularColorMap,
		DiffuseTransmission:         mesh.DiffuseTransmission,
		DiffuseTransmissionColor:    copySpecularColor(mesh.DiffuseTransmissionColor),
		DiffuseTransmissionMap:      mesh.DiffuseTransmissionMap,
		DiffuseTransmissionColorMap: mesh.DiffuseTransmissionColorMap,
		NeuralBRDF:                  mesh.NeuralBRDF,
		ParallaxScale:               mesh.ParallaxScale,
		EmissiveMap:                 mesh.EmissiveMap,
		Detail:                      cloneDetail(mesh.Detail),
		AlphaCutoff:                 mesh.AlphaCutoff,
		TextureDescriptors:          mesh.TextureDescriptors,
		BlendMode:                   mesh.BlendMode,
		RenderPass:                  mesh.RenderPass,
		Wireframe:                   mesh.Wireframe,
		DoubleSided:                 mesh.DoubleSided,
		DepthWrite:                  mesh.DepthWrite,
		CustomVertex:                mesh.CustomVertex,
		CustomFragment:              mesh.CustomFragment,
		CustomVertexWGSL:            mesh.CustomVertexWGSL,
		CustomFragmentWGSL:          mesh.CustomFragmentWGSL,
		SpecularFragmentGLSL:        mesh.SpecularFragmentGLSL,
		SpecularFragmentWGSL:        mesh.SpecularFragmentWGSL,
		CustomUniforms:              cloneSceneAnyMap(mesh.CustomUniforms),
		ShaderBackend:               mesh.ShaderBackend,
		ShaderLayout:                cloneSceneAnyMap(mesh.ShaderLayout),
		ShaderSource:                mesh.ShaderSource,
		ShaderSourceFiles:           cloneSceneStringMap(mesh.ShaderSourceFiles),
	}
}

func objectToIRNode(object ObjectIR, materialIndex int) IRNode {
	return IRNode{
		Kind:          "mesh",
		ID:            object.ID,
		MaterialIndex: materialIndex,
		Transform:     transformFromObjectIR(object),
		Mesh: &IRMeshNode{
			Kind:            object.Kind,
			Size:            object.Size,
			Width:           object.Width,
			Height:          object.Height,
			Depth:           object.Depth,
			Radius:          object.Radius,
			Segments:        object.Segments,
			Points:          vector3ListToIR(object.Points),
			LineSegments:    object.LineSegments,
			LineWidth:       object.LineWidth,
			RadiusTop:       object.RadiusTop,
			RadiusBottom:    object.RadiusBottom,
			Tube:            object.Tube,
			RadialSegments:  object.RadialSegments,
			TubularSegments: object.TubularSegments,
			CastShadow:      object.CastShadow,
			ReceiveShadow:   object.ReceiveShadow,
			Overlay:         object.Overlay,
			OverlayOrder:    object.OverlayOrder,
			Pickable:        object.Pickable,
			Visible:         object.Visible,
			LODGroup:        object.LODGroup,
			LODLevel:        object.LODLevel,
			LODMinDistance:  object.LODMinDistance,
			LODMaxDistance:  object.LODMaxDistance,
			// Nil is the default participation and stays off the wire.
			PlanarReflection: object.PlanarReflection,
			StaticShadow:     object.StaticShadow,
			DoubleSided:      object.DoubleSided,
		},
	}
}

func modelToIRNode(model ModelIR, materialIndex int) IRNode {
	node := objectToIRNode(model.ObjectIR, materialIndex)
	node.ID = model.ID
	node.Transform.ScaleX = model.ScaleX
	node.Transform.ScaleY = model.ScaleY
	node.Transform.ScaleZ = model.ScaleZ
	node.Mesh.Src = model.Src
	node.Mesh.PreviewSrc = model.PreviewSrc
	node.Mesh.FullSrc = model.FullSrc
	node.Mesh.Progressive = model.Progressive
	node.Mesh.Bounds = model.Bounds
	node.Mesh.Fit = model.Fit
	node.Mesh.FitAlign = model.FitAlign
	node.Mesh.Static = model.Static
	node.Mesh.Animation = model.Animation
	node.Mesh.AnimationSeq = model.AnimationSeq
	node.Mesh.AnimationSpeed = nonNegativeFloatPtr(model.AnimationSpeed)
	node.Mesh.AnimationWeight = nonNegativeFloatPtr(model.AnimationWeight)
	node.Mesh.AnimationFadeInMS = nonNegativeIntPtr(model.AnimationFadeInMS)
	node.Mesh.AnimationFadeOutMS = nonNegativeIntPtr(model.AnimationFadeOutMS)
	node.Mesh.Loop = model.Loop
	node.Mesh.ClipSampled = model.ClipSampled
	node.Mesh.RootMotion = model.RootMotion
	node.Mesh.MorphWeights = finiteMorphWeights(model.MorphWeights)
	return node
}

func pointsToIRNode(points PointsIR) IRNode {
	return IRNode{
		Kind:      "points",
		ID:        points.ID,
		Transform: transformFromPointsIR(points),
		Points: &IRPointsNode{
			Count:          points.Count,
			Positions:      append([]float64(nil), points.Positions...),
			Sizes:          append([]float64(nil), points.Sizes...),
			Colors:         append([]string(nil), points.Colors...),
			Color:          points.Color,
			Style:          points.Style,
			Size:           points.Size,
			MinPixelSize:   points.MinPixelSize,
			MaxPixelSize:   points.MaxPixelSize,
			Opacity:        points.Opacity,
			BlendMode:      points.BlendMode,
			DepthWrite:     points.DepthWrite,
			Attenuation:    points.Attenuation,
			PositionStride: points.PositionStride,
		},
	}
}

func instancedToIRNode(mesh InstancedMeshIR, materialIndex int) IRNode {
	return IRNode{
		Transform:     IRTransform{ParentNode: mesh.ParentNode},
		Kind:          "instanced-mesh",
		ID:            mesh.ID,
		MaterialIndex: materialIndex,
		InstancedMesh: &IRInstancedMesh{
			Count:           mesh.Count,
			Kind:            mesh.Kind,
			Size:            mesh.Size,
			Width:           mesh.Width,
			Height:          mesh.Height,
			Depth:           mesh.Depth,
			Radius:          mesh.Radius,
			RadiusTop:       mesh.RadiusTop,
			RadiusBottom:    mesh.RadiusBottom,
			Tube:            mesh.Tube,
			Segments:        mesh.Segments,
			RadialSegments:  mesh.RadialSegments,
			TubularSegments: mesh.TubularSegments,
			Transforms:      append([]float64(nil), mesh.Transforms...),
			Colors:          append([]string(nil), mesh.Colors...),
			Attributes:      cloneFloat64Slices(mesh.Attributes),
			CastShadow:      mesh.CastShadow,
			ReceiveShadow:   mesh.ReceiveShadow,
			Overlay:         mesh.Overlay,
			OverlayOrder:    mesh.OverlayOrder,
			DoubleSided:     mesh.DoubleSided,
		},
	}
}

func computeToIRNode(compute ComputeParticlesIR) IRNode {
	return IRNode{
		Transform:    IRTransform{ParentNode: compute.ParentNode},
		Kind:         "compute-particles",
		ID:           compute.ID,
		Capabilities: []string{"compute"},
		Compute: &IRComputeNode{
			Count:    compute.Count,
			Emitter:  emitterToIR(compute.Emitter),
			Forces:   forcesToIR(compute.Forces),
			Material: particleMaterialToIR(compute.Material),
			Bounds:   compute.Bounds,
		},
	}
}

func spriteToIRNode(sprite SpriteIR) IRNode {
	return IRNode{
		Kind:      "sprite",
		ID:        sprite.ID,
		Transform: transformFromSpriteIR(sprite),
		Sprite: &IRSpriteNode{
			Src:       sprite.Src,
			ClassName: sprite.ClassName,
			Width:     sprite.Width,
			Height:    sprite.Height,
			Scale:     sprite.Scale,
			Opacity:   sprite.Opacity,
			Priority:  sprite.Priority,
			OffsetX:   sprite.OffsetX,
			OffsetY:   sprite.OffsetY,
			AnchorX:   sprite.AnchorX,
			AnchorY:   sprite.AnchorY,
			Occlude:   sprite.Occlude,
			Fit:       sprite.Fit,
		},
	}
}

func labelToIRNode(label LabelIR) IRNode {
	return IRNode{
		Kind:      "label",
		ID:        label.ID,
		Transform: transformFromLabelIR(label),
		Label: &IRLabelNode{
			Text:        label.Text,
			ClassName:   label.ClassName,
			Priority:    label.Priority,
			MaxWidth:    label.MaxWidth,
			MaxLines:    label.MaxLines,
			Overflow:    label.Overflow,
			Font:        label.Font,
			LineHeight:  label.LineHeight,
			Color:       label.Color,
			Background:  label.Background,
			BorderColor: label.BorderColor,
			OffsetX:     label.OffsetX,
			OffsetY:     label.OffsetY,
			AnchorX:     label.AnchorX,
			AnchorY:     label.AnchorY,
			Collision:   label.Collision,
			Occlude:     label.Occlude,
			WhiteSpace:  label.WhiteSpace,
			TextAlign:   label.TextAlign,
		},
	}
}

func htmlToIRNode(html HTMLIR) IRNode {
	return IRNode{
		Kind:      "html",
		ID:        html.ID,
		Transform: transformFromHTMLIR(html),
		HTML: &IRHTMLNode{
			Target:           html.Target,
			Mode:             html.Mode,
			Perspective:      html.Perspective,
			HTML:             html.HTML,
			ClassName:        html.ClassName,
			Fallback:         html.Fallback,
			FallbackReason:   html.FallbackReason,
			TextureKey:       html.TextureKey,
			TextureWidth:     html.TextureWidth,
			TextureHeight:    html.TextureHeight,
			MaxTexturePixels: html.MaxTexturePixels,
			SurfaceWidth:     html.SurfaceWidth,
			SurfaceHeight:    html.SurfaceHeight,
			Priority:         html.Priority,
			Width:            html.Width,
			Height:           html.Height,
			Scale:            html.Scale,
			Opacity:          html.Opacity,
			OffsetX:          html.OffsetX,
			OffsetY:          html.OffsetY,
			AnchorX:          html.AnchorX,
			AnchorY:          html.AnchorY,
			Occlude:          html.Occlude,
			PointerEvents:    html.PointerEvents,
		},
	}
}

func transformFromObjectIR(object ObjectIR) IRTransform {
	return IRTransform{
		ParentNode:   object.ParentNode,
		X:            object.X,
		Y:            object.Y,
		Z:            object.Z,
		RotationX:    object.RotationX,
		RotationY:    object.RotationY,
		RotationZ:    object.RotationZ,
		SpinX:        object.SpinX,
		SpinY:        object.SpinY,
		SpinZ:        object.SpinZ,
		ScaleX:       resolveIRScale(object.ScaleX),
		ScaleY:       resolveIRScale(object.ScaleY),
		ScaleZ:       resolveIRScale(object.ScaleZ),
		ParentMatrix: append([]float64(nil), object.ParentMatrix...),
	}
}

func transformFromPointsIR(points PointsIR) IRTransform {
	return IRTransform{
		ParentNode:   points.ParentNode,
		X:            points.X,
		Y:            points.Y,
		Z:            points.Z,
		RotationX:    points.RotationX,
		RotationY:    points.RotationY,
		RotationZ:    points.RotationZ,
		SpinX:        points.SpinX,
		SpinY:        points.SpinY,
		SpinZ:        points.SpinZ,
		ScaleX:       1,
		ScaleY:       1,
		ScaleZ:       1,
		ParentMatrix: append([]float64(nil), points.ParentMatrix...),
	}
}

func transformFromSpriteIR(sprite SpriteIR) IRTransform {
	return IRTransform{
		ParentNode: sprite.ParentNode,
		X:          sprite.X,
		Y:          sprite.Y,
		Z:          sprite.Z,
		ScaleX:     1,
		ScaleY:     1,
		ScaleZ:     1,
	}
}

func transformFromLabelIR(label LabelIR) IRTransform {
	return IRTransform{
		ParentNode: label.ParentNode,
		X:          label.X,
		Y:          label.Y,
		Z:          label.Z,
		ScaleX:     1,
		ScaleY:     1,
		ScaleZ:     1,
	}
}

func transformFromHTMLIR(html HTMLIR) IRTransform {
	return IRTransform{
		ParentNode: html.ParentNode,
		X:          html.X,
		Y:          html.Y,
		Z:          html.Z,
		RotationX:  html.RotationX,
		RotationY:  html.RotationY,
		RotationZ:  html.RotationZ,
		SpinX:      html.SpinX,
		SpinY:      html.SpinY,
		SpinZ:      html.SpinZ,
		ScaleX:     1,
		ScaleY:     1,
		ScaleZ:     1,
	}
}

func vector3ListToIR(points []Vector3) []IRVector3 {
	if len(points) == 0 {
		return nil
	}
	out := make([]IRVector3, 0, len(points))
	for _, point := range points {
		out = append(out, IRVector3(point))
	}
	return out
}

func emitterToIR(emitter ParticleEmitterIR) IRParticleEmitter {
	return IRParticleEmitter(emitter)
}

func forcesToIR(forces []ParticleForceIR) []IRParticleForce {
	if len(forces) == 0 {
		return nil
	}
	out := make([]IRParticleForce, 0, len(forces))
	for _, force := range forces {
		out = append(out, IRParticleForce(force))
	}
	return out
}

func particleMaterialToIR(material ParticleMaterialIR) IRParticleMaterial {
	return IRParticleMaterial(material)
}

func derefFloat64(value *float64) float64 {
	if value == nil {
		return 0
	}
	return *value
}

func firstNonEmptySceneString(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}
