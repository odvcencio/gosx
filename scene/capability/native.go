package capability

import "sort"

// NativeLevel says how much of a feature the Go renderer in render/bundle draws.
type NativeLevel string

const (
	// NativeSupported means that the whole feature is drawn.
	NativeSupported NativeLevel = "supported"
	// NativePartial means that a part is drawn and the rest is reported.
	NativePartial NativeLevel = "partial"
	// NativeUnsupported means that nothing is drawn and the gap is reported.
	NativeUnsupported NativeLevel = "unsupported"
)

// NativeNote is one level with the reason for a gap.
type NativeNote struct {
	Level NativeLevel
	Why   string
}

// Native holds one note for every feature in Matrix. It is a separate table
// because Matrix answers which browser backend to choose, and a Go program that
// renders with render/bundle has no other backend to choose.
//
// TestNativeColumnMatchesTheRenderer in scene/preview renders every row, and
// also checks that the renderer reports each gap.
var Native = map[Feature]NativeNote{
	FeatureClusteredLighting:         {NativeUnsupported, "every light is shaded for every pixel, without light clusters"},
	FeatureComputeParts:              {NativePartial, "a program that renders many frames sees particles; a one-frame preview does not. Authored kernels, emitter shapes and alpha blending are ignored"},
	FeatureElioVFX:                   {NativeUnsupported, "the particle fountain is not simulated or drawn"},
	FeatureEnvironmentMap:            {NativePartial, "the program must register a KTX2 cube; other sources are replaced by colors made from the file name"},
	FeatureEnvironmentProbes:         {NativeUnsupported, "no probe data is loaded or blended"},
	FeatureGlobalIllumination:        {NativeUnsupported, "surfaces get no light from other surfaces"},
	FeatureGPUBVH:                    {NativeUnsupported, "no triangle tree is built, because nothing traces rays"},
	FeatureGPUCull:                   {NativePartial, "a built-in kernel culls instances; an authored kernel is ignored"},
	FeatureGPUPicking:                {NativeSupported, ""},
	FeatureIBL:                       {NativeUnsupported, "the prefiltered radiance, irradiance and BRDF images are not loaded"},
	FeatureLightProbeSH:              {NativeUnsupported, "a light probe is shaded as flat ambient light without its coefficients"},
	FeatureLineDashed:                {NativeUnsupported, "line objects draw nothing"},
	FeatureManyLights:                {NativeSupported, ""},
	FeatureMipStreaming:              {NativeUnsupported, "surface textures of custom materials are not loaded"},
	FeatureOcean:                     {NativeUnsupported, "no ocean surface is drawn"},
	FeaturePathTracing:               {NativeUnsupported, "the scene is always rasterized"},
	FeatureRectAreaLight:             {NativeUnsupported, "the light adds nothing, because its width and height do not reach the renderer"},
	FeatureRectAreaSpecular:          {NativeUnsupported, "the light adds nothing, because its width and height do not reach the renderer"},
	FeatureSkinning:                  {NativePartial, "a program can supply a skinned mesh and its bones; scenes cannot, because glTF models are not loaded"},
	FeatureSkyEnvironment:            {NativeUnsupported, "the background is one color"},
	FeatureSkyGradient:               {NativeUnsupported, "the background is one color"},
	FeatureSkyPhysical:               {NativeUnsupported, "the background is one color"},
	FeatureTemporalUpscale:           {NativeUnsupported, "there is no temporal pass"},
	FeatureTransmission:              {NativePartial, "the surface shading changes, but the scene behind is not refracted and transmissionMap is ignored"},
	FeatureVirtualShadowMaps:         {NativeUnsupported, "one ordinary shadow map is drawn instead"},
	FeatureWaterObjectMeshShadowPass: {NativeUnsupported, "objects cast no shadow into the water"},
	FeatureWaterObjectTexturePass:    {NativeUnsupported, "objects are not refracted or reflected by the water"},
	FeatureWaterSim:                  {NativePartial, "a fixed wave formula replaces the simulation, so drops and objects do not move the water"},
}

// NativeGaps names scene features that Matrix does not list and the native
// renderer does not draw. Each value is the reason.
var NativeGaps = map[string]string{
	"custom materials and shaders":        "standard shading replaces the authored shader",
	"decals":                              "there is no decal pass",
	"deformable bodies":                   "there is no deformable solver",
	"fog":                                 "the material shader has no fog term",
	"glTF models":                         "model files are not loaded",
	"inline and generated mesh geometry":  "only the built-in shapes are drawn",
	"orthographic camera in scene props":  "previews always use the perspective camera",
	"per-instance colors and attributes":  "every instance has the same color",
	"point clouds":                        "there is no point pipeline",
	"ribbons":                             "there is no ribbon pipeline",
	"screen-space reflections":            "there is no SSR pass",
	"splats":                              "there is no Gaussian splat pipeline",
	"sprites, labels and HTML surfaces":   "the renderer draws no images or text over the scene",
	"temporal anti-aliasing":              "FXAA always runs instead",
	"terrain":                             "no terrain mesh is built",
	"wireframe, unlit and additive looks": "materials are filled, lit and alpha blended",
}

func nativeGapNames() []string {
	names := make([]string, 0, len(NativeGaps))
	for name := range NativeGaps {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}
