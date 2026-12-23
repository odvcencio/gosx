package docs

import (
	_ "embed"
	"fmt"
	"sort"
	"strings"

	"m31labs.dev/gosx"
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene/capability"
	"m31labs.dev/gosx/scene/schema"
)

//go:embed probe.js
var capabilityProbeScript string

const capabilitySourceBase = "https://github.com/odvcencio/gosx/tree/main/"

var capabilityBackendOrder = []capability.Backend{
	capability.BackendWebGPU,
	capability.BackendWebGL,
	capability.BackendCanvas2D,
}

var capabilityFeatureLabels = map[capability.Feature]string{
	capability.FeatureSkinning:                  "Skinning",
	capability.FeatureIBL:                       "Image-based lighting",
	capability.FeatureEnvironmentProbes:         "Local environment probes",
	capability.FeatureClusteredLighting:         "Clustered lighting",
	capability.FeaturePathTracing:               "Path tracing",
	capability.FeatureGlobalIllumination:        "Global illumination",
	capability.FeatureGPUBVH:                    "Triangle tree for tracing",
	capability.FeatureEnvironmentMap:            "Environment map",
	capability.FeatureGPUPicking:                "GPU picking",
	capability.FeatureLineDashed:                "Dashed lines",
	capability.FeatureComputeParts:              "Compute particles",
	capability.FeatureGPUCull:                   "GPU culling",
	capability.FeatureWaterSim:                  "Water simulation",
	capability.FeatureWaterObjectTexturePass:    "Water object texture pass",
	capability.FeatureWaterObjectMeshShadowPass: "Water object mesh shadow pass",
	capability.FeatureRectAreaLight:             "Rect-area light shape",
	capability.FeatureRectAreaSpecular:          "Rect-area specular lobe",
	capability.FeatureLightProbeSH:              "Light probe spherical harmonics",
	capability.FeatureSkyEnvironment:            "Environment sky",
	capability.FeatureSkyGradient:               "Gradient sky",
	capability.FeatureSkyPhysical:               "Physical sky",
	capability.FeatureOcean:                     "Ocean surface",
	capability.FeatureTransmission:              "Volume transmission",
	capability.FeatureManyLights:                "Clustered many-lights",
	capability.FeatureTemporalUpscale:           "Temporal upscaling",
	capability.FeatureMipStreaming:              "BC7 mip streaming",
	capability.FeatureElioVFX:                   "Elio VFX particles",
	capability.FeatureVirtualShadowMaps:         "Virtual shadow maps",
}

// These reasons summarize the implementation recorded in capability.Matrix
// and its renderer corroboration. Keep one reason for every backend cell.
var capabilityCellReasons = map[capability.Feature]map[capability.Backend]string{
	capability.FeatureSkinning: {
		capability.BackendWebGPU:   "The compute pass skins positions, normals, and tangents.",
		capability.BackendWebGL:    "The vertex shader skins positions, normals, and tangents.",
		capability.BackendCanvas2D: "Canvas2D draws line and point data, not triangle meshes.",
	},
	capability.FeatureIBL: {
		capability.BackendWebGPU:   "The renderer binds irradiance, radiance, and BRDF lookup textures.",
		capability.BackendWebGL:    "The renderer samples the IBL products within its core texture budget.",
		capability.BackendCanvas2D: "Canvas2D draws no lit mesh surfaces to receive image-based lighting.",
	},
	capability.FeatureEnvironmentProbes: {
		capability.BackendWebGPU:   "Lit materials blend box-local irradiance and parallax-corrected radiance from cubemap arrays.",
		capability.BackendWebGL:    "Lit materials keep the scene-wide environment or ambient fill.",
		capability.BackendCanvas2D: "Canvas2D has no lit mesh surfaces to receive local environment lighting.",
	},
	capability.FeaturePathTracing: {
		capability.BackendWebGPU:   "Compute passes trace the meshes, lights and materials of the scene.",
		capability.BackendWebGL:    "WebGL2 draws the rasterized scene.",
		capability.BackendCanvas2D: "Canvas2D has no compute stage.",
	},
	capability.FeatureGlobalIllumination: {
		capability.BackendWebGPU:   "Compute passes add light that bounces between surfaces.",
		capability.BackendWebGL:    "WebGL2 draws the scene without bounced light.",
		capability.BackendCanvas2D: "Canvas2D has no compute stage.",
	},
	capability.FeatureGPUBVH: {
		capability.BackendWebGPU:   "The traced features share one triangle tree in GPU buffers.",
		capability.BackendWebGL:    "WebGL2 has no traced features to use a tree.",
		capability.BackendCanvas2D: "Canvas2D has no compute stage.",
	},
	capability.FeatureClusteredLighting: {
		capability.BackendWebGPU:   "The renderer builds per-view light lists for screen tiles and depth slices.",
		capability.BackendWebGL:    "The renderer evaluates the scene's lights in its forward pass.",
		capability.BackendCanvas2D: "Canvas2D has no lit mesh surfaces.",
	},
	capability.FeatureEnvironmentMap: {
		capability.BackendWebGPU:   "The shader samples the authored equirectangular map when IBL is inactive.",
		capability.BackendWebGL:    "The shader samples the authored environment map after the IBL branch.",
		capability.BackendCanvas2D: "Canvas2D draws no lit mesh surfaces to receive an environment map.",
	},
	capability.FeatureGPUPicking: {
		capability.BackendWebGPU:   "An integer ID pass identifies the picked mesh.",
		capability.BackendWebGL:    "The shared raycast helpers return the same mesh hit contract.",
		capability.BackendCanvas2D: "Canvas2D has no GPU ID pass or Scene3D mesh picker.",
	},
	capability.FeatureLineDashed: {
		capability.BackendWebGPU:   "Dashed lines are refused instead of being drawn as solid lines.",
		capability.BackendWebGL:    "The WebGL2 line shader has no dash pattern path.",
		capability.BackendCanvas2D: "Canvas2D applies the authored dash and gap with setLineDash.",
	},
	capability.FeatureComputeParts: {
		capability.BackendWebGPU:   "The authored particle kernel runs in a GPU compute pass.",
		capability.BackendWebGL:    "A bounded CPU mirror moves particles but cannot run authored WGSL.",
		capability.BackendCanvas2D: "Canvas2D has no compute stage for Scene3D particle systems.",
	},
	capability.FeatureGPUCull: {
		capability.BackendWebGPU:   "Compute culling builds the visible instance list before drawing.",
		capability.BackendWebGL:    "The renderer has no GPU compute culling path.",
		capability.BackendCanvas2D: "Canvas2D does not draw instanced triangle meshes.",
	},
	capability.FeatureWaterSim: {
		capability.BackendWebGPU:   "Compute passes advance the authored water height field.",
		capability.BackendWebGL:    "Ping-pong fragment passes advance the authored water height field.",
		capability.BackendCanvas2D: "Canvas2D does not simulate the Scene3D water height field.",
	},
	capability.FeatureWaterObjectTexturePass: {
		capability.BackendWebGPU:   "The renderer updates object textures used by water shading.",
		capability.BackendWebGL:    "The renderer updates object textures used by water shading.",
		capability.BackendCanvas2D: "Canvas2D has no water object texture pass.",
	},
	capability.FeatureWaterObjectMeshShadowPass: {
		capability.BackendWebGPU:   "The pass rasterizes the caster mesh geometry.",
		capability.BackendWebGL:    "The pass uses analytic shapes and does not rasterize caster meshes.",
		capability.BackendCanvas2D: "Canvas2D does not render Scene3D water shadows.",
	},
	capability.FeatureRectAreaLight: {
		capability.BackendWebGPU:   "The shader evaluates the rectangle's analytic light shape.",
		capability.BackendWebGL:    "The shader evaluates the rectangle's one-sided diffuse shape.",
		capability.BackendCanvas2D: "Canvas2D does not shade light sources on meshes.",
	},
	capability.FeatureRectAreaSpecular: {
		capability.BackendWebGPU:   "The shader uses fitted LTC tables; anisotropic highlights use a representative point.",
		capability.BackendWebGL:    "The shader uses fitted LTC tables; anisotropic highlights use a representative point.",
		capability.BackendCanvas2D: "Canvas2D does not shade specular lobes on meshes.",
	},
	capability.FeatureLightProbeSH: {
		capability.BackendWebGPU:   "The shader evaluates nine spherical harmonic coefficients against the surface normal.",
		capability.BackendWebGL:    "The shader evaluates nine spherical harmonic coefficients against the surface normal.",
		capability.BackendCanvas2D: "Canvas2D does not shade spherical-harmonic probes.",
	},
	capability.FeatureSkyEnvironment: {
		capability.BackendWebGPU:   "The renderer draws the authored environment as a sky.",
		capability.BackendWebGL:    "The renderer draws the authored environment as a sky.",
		capability.BackendCanvas2D: "Canvas2D keeps a flat clear color instead of an environment sky.",
	},
	capability.FeatureSkyGradient: {
		capability.BackendWebGPU:   "The renderer draws the authored gradient as a sky.",
		capability.BackendWebGL:    "The renderer draws the authored gradient as a sky.",
		capability.BackendCanvas2D: "Canvas2D keeps a flat clear color instead of a gradient sky.",
	},
	capability.FeatureSkyPhysical: {
		capability.BackendWebGPU:   "The renderer draws analytic Rayleigh and Mie scattering with a sun disk.",
		capability.BackendWebGL:    "The renderer draws analytic Rayleigh and Mie scattering with a sun disk.",
		capability.BackendCanvas2D: "Canvas2D keeps a flat clear color; the server fills matching gradient stops.",
	},
	capability.FeatureOcean: {
		capability.BackendWebGPU:   "The renderer draws Gerstner swell, sky reflection, sun glint, foam and depth-aware shallows.",
		capability.BackendWebGL:    "The renderer draws Gerstner swell, sky reflection, sun glint, foam and depth-aware shallows.",
		capability.BackendCanvas2D: "Canvas2D does not draw an ocean.",
	},
	capability.FeatureTransmission: {
		capability.BackendWebGPU:   "The shader refracts a mipmapped opaque scene with volume absorption and Fresnel reflection; low tiers sample the environment.",
		capability.BackendWebGL:    "WebGL2 refracts a mipmapped opaque scene with volume absorption and Fresnel reflection; low tiers sample the environment.",
		capability.BackendCanvas2D: "Canvas2D does not shade transmissive meshes.",
	},
	capability.FeatureManyLights: {
		capability.BackendWebGPU:   "Evaluates a storage buffer of lights via clustered bins without a fixed uniform cap.",
		capability.BackendWebGL:    "WebGL2 caps forward lights at 8 uniform lights.",
		capability.BackendCanvas2D: "Canvas2D has no lit mesh surfaces.",
	},
	capability.FeatureTemporalUpscale: {
		capability.BackendWebGPU:   "WebGPU TAA renders scaled history and confidence targets and resolves to full output resolution when upscale is enabled.",
		capability.BackendWebGL:    "WebGL2 TAA operates only at native target resolution and ignores upscale.",
		capability.BackendCanvas2D: "Canvas2D has no temporal post-processing pass.",
	},
	capability.FeatureMipStreaming: {
		capability.BackendWebGPU:   "WebGPU loads preview BC7 coarse tails and refines asynchronously using GoSXMipChain.",
		capability.BackendWebGL:    "WebGL2 has no preview/refinement BC7 mip streamer and uses the fallback URI.",
		capability.BackendCanvas2D: "Canvas2D does not stream PBR GPU texture mip chains.",
	},
	capability.FeatureElioVFX: {
		capability.BackendWebGPU:   "Compute passes spawn, move, collide and cull the particles and solve the cloth.",
		capability.BackendWebGL:    "WebGL2 has no compute shaders, so ElioVFXConfig draws nothing.",
		capability.BackendCanvas2D: "Canvas2D has no compute shaders.",
	},
	capability.FeatureVirtualShadowMaps: {
		capability.BackendWebGPU:   "Compute shaders mark the shadow pages the frame reads, and only those pages are drawn.",
		capability.BackendWebGL:    "WebGL2 has no compute shaders; Environment.VSM draws ordinary shadow maps.",
		capability.BackendCanvas2D: "Canvas2D draws no shadows.",
	},
}

type capabilityPageCell struct {
	Backend      string
	BackendLabel string
	Supported    bool
	Status       string
	Reason       string
	SourceURL    string
}

type capabilityPageRow struct {
	Feature    string
	Label      string
	LightKinds string
	WebGPU     capabilityPageCell
	WebGL2     capabilityPageCell
	Canvas2D   capabilityPageCell
}

func init() {
	docsapp.RegisterStaticDocsPage(
		"Scene3D capabilities",
		"A source-linked record of Scene3D feature support and browser backend selection.",
		route.FileModuleOptions{
			Load: func(_ *route.RouteContext, _ route.FilePage) (any, error) {
				return map[string]any{
					"rows":        capabilityPageRows(),
					"probeScript": gosx.RawHTML("<script data-gosx-standalone>" + capabilityProbeScript + "</script>"),
				}, nil
			},
		},
	)
}

func capabilityPageRows() []capabilityPageRow {
	features := make([]capability.Feature, 0, len(capability.Matrix))
	for feature := range capability.Matrix {
		features = append(features, feature)
	}
	sort.Slice(features, func(i, j int) bool { return features[i] < features[j] })

	lightKinds := make(map[capability.Feature][]string)
	for _, kind := range schema.LightKinds() {
		for _, feature := range capability.LightKindFeatures(kind) {
			lightKinds[feature] = append(lightKinds[feature], kind)
		}
	}

	rows := make([]capabilityPageRow, 0, len(features))
	for _, feature := range features {
		label := capabilityFeatureLabels[feature]
		if label == "" {
			label = strings.ReplaceAll(string(feature), "-", " ")
			label = strings.ToUpper(label[:1]) + label[1:]
		}
		kinds := lightKinds[feature]
		kindLabel := ""
		if len(kinds) > 0 {
			for i := range kinds {
				kinds[i] = strings.ReplaceAll(kinds[i], "-", " ")
				kinds[i] = strings.ToUpper(kinds[i][:1]) + kinds[i][1:]
			}
			kindLabel = "Used by " + strings.Join(kinds, ", ")
		}

		row := capabilityPageRow{
			Feature:    string(feature),
			Label:      label,
			LightKinds: kindLabel,
		}
		for _, backend := range capabilityBackendOrder {
			supported := capability.Supports(backend, feature)
			reason := capabilityCellReasons[feature][backend]
			if reason == "" {
				panic(fmt.Sprintf("missing capability reason for %s on %s", feature, backend))
			}
			status := "Feature missing"
			if supported {
				status = "Supported"
			}
			cell := capabilityPageCell{
				Backend:      string(backend),
				BackendLabel: capabilityBackendLabel(backend),
				Supported:    supported,
				Status:       status,
				Reason:       reason,
				SourceURL:    capabilitySourceBase + capabilityRendererSource(backend),
			}
			switch backend {
			case capability.BackendWebGPU:
				row.WebGPU = cell
			case capability.BackendWebGL:
				row.WebGL2 = cell
			case capability.BackendCanvas2D:
				row.Canvas2D = cell
			}
		}
		rows = append(rows, row)
	}
	return rows
}

func capabilityBackendLabel(backend capability.Backend) string {
	switch backend {
	case capability.BackendWebGPU:
		return "WebGPU"
	case capability.BackendWebGL:
		return "WebGL2"
	case capability.BackendCanvas2D:
		return "Canvas2D"
	default:
		return string(backend)
	}
}

func capabilityRendererSource(backend capability.Backend) string {
	switch backend {
	case capability.BackendWebGPU, capability.BackendWebGL:
		return "client/runtime/scene3d/"
	case capability.BackendCanvas2D:
		return "client/js/bootstrap-src/"
	default:
		return ""
	}
}
