package preview

import (
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// This file names every authored field that the native renderer does not draw.
//
// Each table sorts all fields of one scene struct into groups. The test
// TestEverySceneFieldIsClassified fails for a field in no group, so a new scene
// field cannot reach the native renderer without a decision. The test
// TestIgnoredFieldsChangeNoPixelAndAreReported renders the ignored fields.

// fieldTable sorts the Go field names of one struct. Each list is separated by
// spaces.
type fieldTable struct {
	// drawn fields reach a pixel.
	drawn string
	// ignored fields reach no pixel. A value that differs from the field's
	// neutral value is reported.
	ignored string
	// elsewhere fields have their own diagnostic, or count under another field.
	elsewhere string
	// inert fields change no picture in any renderer. They hold page behavior,
	// frame-rate limits or build information.
	inert string
}

var sceneFields = fieldTable{
	drawn:   "Groups Objects InstancedMeshes Models InstancedGLBMeshes Points Labels Sprites WaterSystems Animations Lights Environment PostEffects ShaderLib",
	ignored: "ShadowAtlas ShadowAtlasSize MaterialMotionProgram",
	// SpinTracks and MotionProgram encode the spin fields of each object.
	// MaterialTracks encodes MaterialMotionProgram.
	elsewhere: "ModelTemplates ComputeParticles ComputeGraphs Deformables " +
		"Splats Ribbons HTML SpinTracks MotionProgram MaterialTracks",
	inert: "Schema PostFXMaxPixels ShadowMaxPixels ShadowAtlasMaxPixels GPUDriven QualityLadder QualityStartRung " +
		"PointQualityGroups AdaptiveCooldownMS AdaptiveSevereCooldownMS AutoQualityGovernor BackendCaps",
}

var environmentFields = fieldTable{
	drawn: "AmbientColor AmbientIntensity SkyColor SkyIntensity GroundColor GroundIntensity " +
		"EnvMap EnvIntensity EnvRotation Exposure ToneMapping FogColor FogDensity AreaLights",
	ignored: "Haze VolumetricFog StudioIBL Probes ClusteredLighting LightModel " +
		"Ocean WaterWakes Terrain Foliage Wind Crowds AutoExposure VisBuffer VSM GI PathTracer TAAU HairSSS " +
		"ElioVFX ElioSynth WorldStream PlanarReflector SelenaEffect SelenaPostChain FloatingOrigin " +
		"SWRaster RadianceCascades Optics GPUBVH Transition InState OutState Live",
	// environmentDiagnostic reports an IBL that lights nothing and parts of a physical sky.
	elsewhere: "IBL Sky",
	inert:     "PipelineIDBCache GPUDriven FrameGraph",
}

// surfaceDrawn and surfaceIgnored hold the material fields that ObjectIR and
// InstancedMeshIR share.
const (
	surfaceDrawn = " Color Texture Opacity Emissive EmissiveMap OcclusionMap OcclusionStrength Roughness RoughnessMap " +
		"Metalness MetalnessMap ORMMap NormalMap HeightMap ParallaxScale AlphaCutoff Clearcoat Sheen Transmission " +
		"Iridescence Anisotropy IOR SpecularIntensity SpecularIntensityMap SpecularColor SpecularColorMap RenderPass " +
		"MaterialKind BlendMode EmissiveColor NormalScale DoubleSided "
	surfaceIgnored = " DepthWrite " +
		"SpecularFragmentGLSL SpecularFragmentWGSL ClearcoatRoughness ClearcoatRoughnessMap ClearcoatNormalMap " +
		"ClearcoatNormalScale SheenColor SheenRoughness SheenColorMap SheenRoughnessMap TransmissionMap Dispersion " +
		"Subsurface Thickness ThicknessMap AttenuationDistance AttenuationColor SpecularAA IridescenceIOR " +
		"IridescenceThicknessMin IridescenceThicknessMax IridescenceThicknessMap AnisotropyRotation AnisotropyMap " +
		"DiffuseTransmission DiffuseTransmissionColor DiffuseTransmissionMap DiffuseTransmissionColorMap NeuralBRDF " +
		"TextureDescriptors "
	surfaceElsewhere = " CustomVertex CustomFragment CustomVertexWGSL CustomFragmentWGSL CustomUniforms ShaderBackend ShaderLayout "
	shapeDrawn       = " ParentNode ID Kind Size Width Height Depth Radius RadiusTop RadiusBottom Tube Segments RadialSegments TubularSegments "
)

// objectMaterialFields and instanceMaterialFields feed the note about material
// fields. The remaining object fields go in a note of their own.
var objectMaterialFields = fieldTable{
	drawn:     surfaceDrawn + "Wireframe LineWidth LineDash DashSize GapSize",
	ignored:   surfaceIgnored + "RimColor RimPower RimStrength",
	elsewhere: surfaceElsewhere + "CustomVertexRef CustomFragmentRef CustomVertexWGSLRef CustomFragmentWGSLRef SpecularFragmentGLSLRef SpecularFragmentWGSLRef",
	inert:     "ShaderSource ShaderSourceFiles",
}

var instanceMaterialFields = fieldTable{
	drawn: surfaceDrawn + "Wireframe LineWidth LineDash DashSize GapSize", ignored: surfaceIgnored, elsewhere: surfaceElsewhere, inert: "ShaderSource ShaderSourceFiles",
}

var objectFields = fieldTable{
	drawn: shapeDrawn + "X Y Z RotationX RotationY RotationZ ScaleX ScaleY ScaleZ ParentMatrix CastShadow StaticShadow Vertices Points LineSegments " +
		"Visible LODGroup LODLevel LODMinDistance LODMaxDistance",
	ignored: "Selected OutlineColor OutlineWidth Overlay OverlayOrder PlanarReflection Detail " +
		"SpinX SpinY SpinZ ShiftX ShiftY ShiftZ DriftSpeed DriftPhase " +
		"Transition InState OutState Live",
	// geometryDiagnostic names a mesh with referenced vertices, and
	// receiveShadowIgnored reports ReceiveShadow.
	elsewhere: "VerticesURL ReceiveShadow",
	inert:     "Pickable Interactive InteractiveOrder Label QualityGroup GizmoRing GizmoHelper GizmoFormMode",
}

var instanceFields = fieldTable{
	drawn: shapeDrawn + "Count Transforms CompressedTransforms TransformStride CastShadow Colors Vertices Points LineSegments " +
		"X Y Z LODGroup LODLevel LODMinDistance LODMaxDistance",
	ignored: "Attributes Wind Overlay OverlayOrder Detail " +
		"Transition InState OutState Live CullKernelWGSL",
	elsewhere: "VerticesURL ReceiveShadow",
	// PreviewTransforms is an early copy of Transforms.
	inert: "Pickable PreviewTransforms CullKernelWGSLRef CullKernelEntry CullRadius CullBackend",
}

// pointFields leaves the fields of an authored shader in one place: the
// native renderer draws such a cloud with the built-in point shader.
var pointFields = fieldTable{
	drawn: "ParentNode ID Count Positions Sizes Colors Color Style Size MinPixelSize MaxPixelSize Opacity BlendMode DepthWrite " +
		"Attenuation X Y Z RotationX RotationY RotationZ ParentMatrix SpinX SpinY SpinZ CompressedPositions CompressedSizes " +
		"PositionStride Generator LODGroup LODLevel LODMinDistance LODMaxDistance LODCenter",
	ignored: "CustomVertex CustomFragment CustomVertexWGSL CustomFragmentWGSL CustomVertexRef CustomFragmentRef " +
		"CustomVertexWGSLRef CustomFragmentWGSLRef SpecularFragmentGLSL SpecularFragmentWGSL SpecularFragmentGLSLRef " +
		"SpecularFragmentWGSLRef Transition InState OutState Live",
	elsewhere: "CustomUniforms ShaderBackend ShaderLayout",
	inert:     "PreviewPositions PreviewSizes ShaderSource ShaderSourceFiles QualityGroup",
}

// spriteFields leaves out the class name, because no style sheet reaches the
// native renderer.
var spriteFields = fieldTable{
	drawn: "ParentNode ID Src X Y Z Priority ShiftX ShiftY ShiftZ DriftSpeed DriftPhase Width Height Scale Opacity " +
		"OffsetX OffsetY AnchorX AnchorY Occlude Fit LODGroup LODLevel LODMinDistance LODMaxDistance LODCenter",
	ignored: "ClassName Transition InState OutState Live",
}

var labelFields = fieldTable{
	drawn: "ParentNode ID Text X Y Z Priority ShiftX ShiftY ShiftZ DriftSpeed DriftPhase MaxWidth MaxLines Overflow Font " +
		"LineHeight Color Background BorderColor OffsetX OffsetY AnchorX AnchorY Collision Occlude WhiteSpace TextAlign " +
		"LODGroup LODLevel LODMinDistance LODMaxDistance LODCenter",
	ignored: "ClassName Transition InState OutState Live",
}

// modelFields holds the fields that ModelIR adds to ObjectIR. appendModel passes
// the others on to the meshes of the file.
var modelFields = fieldTable{
	drawn: "Src ScaleX ScaleY ScaleZ Bounds Fit FitAlign MorphWeights JointScales Attachments " +
		"Animation AnimationSpeed AnimationWeight AnimationFadeInMS Loop ClipSampled",
	// The fade out and the sequence number act on a change of clip. RootMotion
	// acts on clip frames. Neither happens in a scene document.
	inert: "AnimationSeq AnimationFadeOutMS RootMotion ObjectIR PreviewSrc FullSrc Progressive Static Template",
}

// modelBatchFields leaves out the material fields. appendModelBatch passes them
// on to the meshes of the file.
var modelBatchFields = fieldTable{
	drawn:     "ID Src Instances Palette ParentNode CastShadow Visible",
	elsewhere: "Detail",
	inert:     "Pickable Static SharedAppearance",
}

var modelInstanceFields = fieldTable{
	drawn: "X Y Z ScaleX ScaleY ScaleZ RotationX RotationY RotationZ ParentMatrix Tint Animation AnimationTime AnimationLoop",
	inert: "ID",
}

var lightFields = fieldTable{
	drawn: "ParentNode ID Kind Color GroundColor Intensity X Y Z DirectionX DirectionY DirectionZ Angle Penumbra Range Decay Width Height Coefficients " +
		"LODGroup LODLevel LODMinDistance LODMaxDistance LODCenter",
	ignored: "ShadowCascades ShadowDistance " +
		"Transition InState OutState Live",
	// countShadowRequests reports what the shadow of a light leaves out.
	elsewhere: "CastShadow ShadowBias ShadowSize ShadowSoftness",
}

// waterFields leaves out the shader sources, which appendNativeWaterPreview
// reports as a whole.
var waterFields = fieldTable{
	drawn: "ID PoolWidth PoolHeight PoolLength Resolution SurfaceResolution ShallowColor DeepColor SeedDrops DropStrength",
	ignored: "SurfaceMeshResolution PoolShape RenderPool CornerRadius WaveSpeed Damping NormalScale DropRadius " +
		"DropEventID DropX DropZ DropEventRadius DropEventStrength TileTexture CubeMap AboveWaterColorR AboveWaterColorG " +
		"AboveWaterColorB CausticsResolution ObjectTextureResolution ObjectTextureResolutionMode ObjectTexturePixelBudget " +
		"ObjectShadowResolution Caustics Reflection Refraction Paused FollowCamera LightDirectionX LightDirectionY " +
		"LightDirectionZ ActiveObject ObjectKind ObjectX ObjectY ObjectZ ObjectPreviousSet ObjectPreviousX ObjectPreviousY " +
		"ObjectPreviousZ ObjectRadius ObjectHalfSizeX ObjectHalfSizeY ObjectHalfSizeZ ObjectDriftX ObjectDriftY " +
		"ObjectDriftZ ObjectBobAmplitude ObjectBobSpeed ObjectDisplacementScale ObjectDisplacementSpheres " +
		"ObjectDisplacementEvents",
	inert: "InteractionProfile InteractionTarget InteractionObject",
}

// propsFields covers the page-level scene. Props.SceneIR lowers most of it, and
// the tables above cover the result.
var propsFields = fieldTable{
	drawn: "Background Controls ControlTarget Camera OrthographicCamera Environment PostFX Shadows Graph",
	ignored: "Optics Presentation DayCycle XR MSAASamples " +
		"AutoRotate ScrollCameraStart ScrollCameraEnd ScrollCameraOffset Physics CanvasAlpha",
	elsewhere: "ComputeGraphs Deformables Splats VisBuffer VSM GI PathTracer TAAU HairSSS ElioVFX ElioSynth " +
		"FloatingOrigin WorldStream AreaLights Compression SWRaster RadianceCascades GPUBVH",
	inert: "ExperienceRef ProgramRef Capabilities RequiredCapabilities Width Height Label AriaLabel Walk Vessel " +
		"Responsive FillHeight PreferWebGPU PreferWebGL ForceWebGL RequireWebGL PreferCanvas UnsupportedMessage " +
		"DragToRotate PointerLock DeferPostFX DeferPostFXDelayMS DragSignalNamespace PickSignalNamespace " +
		"EventSignalNamespace Timelines ParticleBursts CameraInputSignal SelectionInputSignal CameraOutputSignal " +
		"CursorOutputSignal GizmoInputSignal GizmoOutputSignal CapabilityTier ControlRotateMode ControlRotateDirection " +
		"ControlRotateSpeed Exploration MetricsSignal ControlZoom ControlPan ControlPanHandle ControlZoomMinFOV " +
		"ControlZoomMaxFOV ControlZoomSpeed ControlLookSpeed ControlMoveSpeed ControlMinDistance ControlMaxDistance " +
		"ControlPitchLimit ScrollFrameRate MaxFrameRate MaxFPS FrameIntervalMS ModelPreparation ShaderWarmup " +
		"PipelineWarmup TextAtlases TextureDeliveryProfile RenderBeforeModels FramePacing MaxDevicePixelRatio " +
		"MaxPixels MinDevicePixelRatio AdaptiveQuality AdaptiveTargetFrameMS AdaptiveWarmupFrames AdaptivePostFX " +
		"AdaptiveBudget AdaptiveCooldownMS AdaptiveSevereCooldownMS AutoQualityGovernor GeometryAssets " +
		"WebGPUAlphaMode WebGPUColorSpace WebGPUToneMapping WebGPUPowerPreference Stats Inspector QualityLadder " +
		"QualityStartRung PointQualityGroups Audio GPUDriven PipelineIDBCache OffscreenWorker",
}

// neutralValues holds the values that ask for what the native renderer already
// does. A field that is absent here is neutral at its zero value only.
var neutralValues = map[string]any{
	"Visible": true, "DepthWrite": true, "PlanarReflection": false, "AutoRotate": false,
	"Wireframe": false, "CanvasAlpha": false, "ClearcoatNormalScale": 1.0,
	"MSAASamples": 1,
}

// reader is a table prepared for one struct type.
type reader struct {
	index [][]int
	name  []string
}

func newReader(sample any, table fieldTable) reader {
	var r reader
	kind := reflect.TypeOf(sample)
	for _, name := range strings.Fields(table.ignored) {
		field, ok := kind.FieldByName(name)
		if !ok {
			continue // TestEverySceneFieldIsClassified reports the stale name.
		}
		r.index = append(r.index, field.Index)
		r.name = append(r.name, authoredName(field))
	}
	return r
}

// authoredName returns the JSON name of a field, which is the name an author
// sees in a scene document.
func authoredName(field reflect.StructField) string {
	name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
	if name != "" && name != "-" {
		return name
	}
	if field.Name == strings.ToUpper(field.Name) {
		return strings.ToLower(field.Name) // XR is serialized as xr.
	}
	return strings.ToLower(field.Name[:1]) + field.Name[1:]
}

// count adds one to used for each ignored field that record sets.
func (r reader) count(used map[string]int, record any) {
	value := reflect.ValueOf(record).Elem()
	for i, index := range r.index {
		if fieldSet(value.Type().FieldByIndex(index).Name, value.FieldByIndex(index)) {
			used[r.name[i]]++
		}
	}
}

var (
	sceneReader            = newReader(scene.SceneIR{}, sceneFields)
	environmentReader      = newReader(scene.EnvironmentIR{}, environmentFields)
	objectReader           = newReader(scene.ObjectIR{}, objectFields)
	instanceReader         = newReader(scene.InstancedMeshIR{}, instanceFields)
	objectMaterialReader   = newReader(scene.ObjectIR{}, objectMaterialFields)
	instanceMaterialReader = newReader(scene.InstancedMeshIR{}, instanceMaterialFields)
	modelReader            = newReader(scene.ModelIR{}, modelFields)
	modelBatchReader       = newReader(scene.InstancedGLBMeshIR{}, modelBatchFields)
	modelInstanceReader    = newReader(scene.MeshInstanceIR{}, modelInstanceFields)
	pointReader            = newReader(scene.PointsIR{}, pointFields)
	labelReader            = newReader(scene.LabelIR{}, labelFields)
	spriteReader           = newReader(scene.SpriteIR{}, spriteFields)
	lightReader            = newReader(scene.LightIR{}, lightFields)
	waterReader            = newReader(scene.WaterSystemIR{}, waterFields)
	propsReader            = newReader(scene.Props{}, propsFields)
)

// fieldSet reports whether a field asks for something the native renderer does
// not already do.
func fieldSet(name string, value reflect.Value) bool {
	switch name {
	case "SpecularAA":
		aa, _ := value.Interface().(*scene.GeometricSpecularAA)
		return aa != nil && aa.Variance > 0 && aa.Threshold > 0
	}
	if zero, ok := value.Interface().(interface{ IsZero() bool }); ok && value.Kind() == reflect.Struct {
		return !zero.IsZero()
	}
	if value.Kind() == reflect.Pointer {
		if value.IsNil() {
			return false
		}
		value = value.Elem()
		if value.Kind() == reflect.Struct {
			enabled := value.FieldByName("Enabled")
			return enabled.Kind() != reflect.Bool || enabled.Bool()
		}
		if neutral, ok := neutralValues[name]; ok {
			return value.Interface() != neutral
		}
		return true // An explicit zero differs from an absent value.
	}
	switch value.Kind() {
	case reflect.Slice, reflect.Map:
		return value.Len() > 0
	case reflect.String:
		return strings.TrimSpace(value.String()) != ""
	}
	return !value.IsZero() && value.Interface() != neutralValues[name]
}

// fieldNote returns one diagnostic that lists the fields in used, or nothing
// when used is empty. One note covers the frame, because a note per record
// would hide the diagnostics that name a broken record.
func fieldNote(severity, area, lead string, used map[string]int, counts bool) []engine.RenderDiagnostic {
	if len(used) == 0 {
		return nil
	}
	names := make([]string, 0, len(used))
	//gosx:allow map-range names are sorted on the next lines
	for name, n := range used {
		if counts {
			name = fmt.Sprintf("%s(%d)", name, n)
		}
		names = append(names, name)
	}
	sort.Strings(names)
	return []engine.RenderDiagnostic{{
		Severity: severity, Code: "scene.preview." + area + "_fields_ignored", Backend: "headless",
		Message: lead + strings.Join(names, ", "),
	}}
}

// ignoredFieldDiagnostics reports the ignored fields of every record in ir.
// materialCoverageDiagnostic and environmentDiagnostic report the other two.
func ignoredFieldDiagnostics(ir scene.SceneIR) []engine.RenderDiagnostic {
	const counted = "the native renderer does not draw these authored fields, shown with the number of records that set each: "
	objects, points, labels, sprites, lights, water, whole := map[string]int{}, map[string]int{}, map[string]int{}, map[string]int{}, map[string]int{}, map[string]int{}, map[string]int{}
	for i := range ir.Objects {
		objectReader.count(objects, &ir.Objects[i])
	}
	for i := range ir.InstancedMeshes {
		instanceReader.count(objects, &ir.InstancedMeshes[i])
	}
	for i := range ir.Models {
		modelReader.count(objects, &ir.Models[i])
	}
	for i := range ir.InstancedGLBMeshes {
		modelBatchReader.count(objects, &ir.InstancedGLBMeshes[i])
		for j := range ir.InstancedGLBMeshes[i].Instances {
			modelInstanceReader.count(objects, &ir.InstancedGLBMeshes[i].Instances[j])
		}
	}
	for i := range ir.Points {
		pointReader.count(points, &ir.Points[i])
	}
	for i := range ir.Labels {
		labelReader.count(labels, &ir.Labels[i])
	}
	for i := range ir.Sprites {
		spriteReader.count(sprites, &ir.Sprites[i])
	}
	if n := receiveShadowIgnored(ir); n > 0 {
		objects["receiveShadow=false"] = n
	}
	for i := range ir.Lights {
		lightReader.count(lights, &ir.Lights[i])
	}
	countShadowRequests(lights, ir.Lights)
	for i := range ir.WaterSystems {
		waterReader.count(water, &ir.WaterSystems[i])
	}
	sceneReader.count(whole, &ir)
	out := fieldNote("warning", "object", counted, objects, true)
	out = append(out, fieldNote("warning", "points", counted, points, true)...)
	out = append(out, fieldNote("warning", "label", counted, labels, true)...)
	out = append(out, fieldNote("warning", "sprite", counted, sprites, true)...)
	out = append(out, fieldNote("warning", "light", counted, lights, true)...)
	out = append(out, fieldNote("info", "water", counted, water, true)...)
	return append(out, fieldNote("warning", "scene", "the native renderer does not use these authored scene settings: ", whole, false)...)
}

// countShadowRequests counts what lights ask of their shadows in vain. The first
// directional light with CastShadow casts into cascades, which have a fixed size
// and bias. The other directional lights, spot lights and point lights have maps of their own.
func countShadowRequests(used map[string]int, lights []scene.LightIR) {
	first := true
	for i := range lights {
		light := &lights[i]
		switch light.Kind {
		case "point", "spot":
			continue
		case "directional":
			if !first || !light.CastShadow {
				continue
			}
			first = false
			if light.ShadowBias != 0 {
				used["shadowBias"]++
			}
			if light.ShadowSize != 0 {
				used["shadowSize"]++
			}
			if light.ShadowSoftness != 0 {
				used["shadowSoftness"]++
			}
		default:
			if light.CastShadow {
				used["castShadow"]++
			}
		}
	}
}

// receiveShadowIgnored counts the meshes that ask to stay out of a shadow. The
// native renderer shades every surface with the shadow map.
func receiveShadowIgnored(ir scene.SceneIR) int {
	cast := false
	for _, object := range ir.Objects {
		cast = cast || object.CastShadow
	}
	for _, mesh := range ir.InstancedMeshes {
		cast = cast || mesh.CastShadow
	}
	lit := false
	for _, light := range ir.Lights {
		lit = lit || (light.CastShadow && (light.Kind == "directional" || light.Kind == "spot" || light.Kind == "point"))
	}
	if !cast || !lit {
		return 0
	}
	count := 0
	for _, object := range ir.Objects {
		if !object.ReceiveShadow {
			count++
		}
	}
	for _, mesh := range ir.InstancedMeshes {
		if !mesh.ReceiveShadow {
			count++
		}
	}
	return count
}

const propsNote = "the native renderer does not use these authored page settings: "

// propsDiagnostics reports the page-level settings that SceneIR does not carry
// and the native renderer does not use.
func propsDiagnostics(props scene.Props) []engine.RenderDiagnostic {
	used := map[string]int{}
	propsReader.count(used, &props)
	if props.Camera.PortraitFOV != 0 {
		used["camera.portraitFOV"]++
	}
	return fieldNote("warning", "props", propsNote, used, false)
}

// envelopeDiagnostics does the work of propsDiagnostics for serialized props.
func envelopeDiagnostics(data []byte) []engine.RenderDiagnostic {
	var document map[string]json.RawMessage
	if json.Unmarshal(data, &document) != nil || document["scene"] == nil {
		return nil
	}
	used := map[string]int{}
	for _, name := range propsReader.name {
		var value any
		if json.Unmarshal(document[name], &value) != nil {
			continue
		}
		if settings, ok := value.(map[string]any); ok && settings["enabled"] == false {
			continue
		}
		if value != nil && value != false && value != 0.0 && value != "" && !(name == "msaaSamples" && value == 1.0) {
			used[name]++
		}
	}
	var camera struct {
		PortraitFOV float64 `json:"portraitFOV"`
	}
	if json.Unmarshal(document["camera"], &camera) == nil && camera.PortraitFOV != 0 {
		used["camera.portraitFOV"]++
	}
	return fieldNote("warning", "props", propsNote, used, false)
}

// postEffectParameters lists the numeric parameters that each native pass
// reads. An effect that is absent has no pass, and its own diagnostic says so.
var postEffectParameters = map[string]string{
	"ssao":       "radius intensity bias falloff slices steps bilateralBlur indirectStrength",
	"dof":        "focusDistance aperture maxBlur",
	"gtao":       "radius intensity bias falloff slices steps bilateralBlur indirectStrength",
	"ssr":        "maxDistance thickness roughnessLimit intensity maxSteps binarySteps edgeFade",
	"vignette":   "intensity",
	"colorgrade": "exposure contrast saturation",
	"bloom":      "threshold intensity strength radius scale",
	// environment marks the curve that comes from the environment.
	"tonemapping": "exposure contrast environment",
	"taa":         "historyWeight clampGamma depthThreshold trackInstances",
	"decals":      "maxDistance",

	"contactshadows": "distance thickness bias intensity",
	"godrays":        "intensity decay density samples",
	"smaa":           "threshold maxSearchSteps cornerRounding",
	"wboit":          "weightPower depthScale opacity",
	"motionblur":     "strength maxBlur samples tileSize",
	"sharpen":        "strength clamp",
	"grain":          "intensity",
}

// postEffectFieldDiagnostics reports the numeric parameters that a native pass
// does not read.
func postEffectFieldDiagnostics(effects []engine.RenderPostEffect) []engine.RenderDiagnostic {
	used := map[string]int{}
	for _, effect := range effects {
		read, ok := postEffectParameters[strings.ToLower(strings.TrimSpace(effect.Kind))]
		if !ok {
			continue
		}
		//gosx:allow map-range fieldNote sorts the names
		for name, value := range effect.Params {
			if value != 0 && !strings.Contains(" "+read+" ", " "+name+" ") {
				used[effect.Kind+"."+name]++
			}
		}
		if normalizeKind(effect.Kind) == "bloom" && effect.Mode != "" {
			used[effect.Kind+".mode"]++
		}
	}
	return fieldNote("warning", "post_effect", "the native passes do not read these authored post effect settings: ", used, false)
}
