package bundle

import (
	"fmt"
	"math"
	"regexp"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
)

// Drift guards for the lit shader.
//
// GoSX shades the same authored material twice. engine.RenderMaterial carries
// one set of fields (Roughness, Metalness, Clearcoat, Sheen, Transmission,
// Iridescence, Anisotropy, RoughnessMap, MetalnessMap, EmissiveMap). The native
// Go renderer reads them in render/bundle/lit.go litWGSL. The browser WebGPU
// renderer reads them in client/js/bootstrap-src/16a-scene-webgpu.js
// WGSL_PBR_FRAGMENT. Nothing regenerates one copy from the other.
//
// WHY A STRING COMPARISON IS THE WRONG GUARD HERE
//
// The two copies are not, and must not be, byte identical. They differ in bind
// group layout, in uniform packing (Go packs flags into vec4 lanes, the browser
// uses u32 fields), in entry point names (fs_main against fragmentMain), in the
// light record size (Go packs five vec4, the browser packs seven), and in render
// targets (Go writes a second pick target). A byte comparison would fail on the
// first day and would teach the reader to delete the test.
//
// WHAT THESE GUARDS PIN INSTEAD
//
// The shared material response: the numeric terms that turn one authored
// material into pixels. A viewer who loads the same scene under server side
// rendering and under the browser must see the same surface. Each pinned row
// names the term, the value, and the visible effect of a change.

// litJSFragmentName is the browser copy of the lit fragment shader.
const litJSFragmentName = "WGSL_PBR_FRAGMENT"

// goLitWhere and jsLitWhere label the two copies in failure output.
const (
	goLitWhere = "render/bundle/lit.go litWGSL"
	jsLitWhere = "client/js/bootstrap-src/16a-scene-webgpu.js WGSL_PBR_FRAGMENT"
)

// normalizeWGSLSyntax removes spelling differences that carry no math, so one
// pinned expression can be checked against both copies.
//
// It rewrites the long WGSL type spellings to the short ones (vec3<f32> becomes
// vec3f), collapses runs of blanks, and trims each line. It changes no operator,
// no constant, and no identifier, so a math edit on either side still shows up.
func normalizeWGSLSyntax(src string) string {
	replacer := strings.NewReplacer(
		"vec2<f32>", "vec2f",
		"vec3<f32>", "vec3f",
		"vec4<f32>", "vec4f",
		"mat3x3<f32>", "mat3x3f",
		"mat4x4<f32>", "mat4x4f",
	)
	lines := strings.Split(replacer.Replace(src), "\n")
	blanks := regexp.MustCompile(`[ \t]+`)
	for i, line := range lines {
		lines[i] = strings.TrimSpace(blanks.ReplaceAllString(line, " "))
	}
	return strings.Join(lines, "\n")
}

// sharedTerm is one shading term that both copies must compute the same way.
//
// goPat and jsPat are regular expressions over the normalized source of their
// own copy. want is the value every capture group must produce, with several
// groups joined by "|". An empty want makes the row a presence check.
type sharedTerm struct {
	id     string
	effect string // what a viewer sees when the two copies disagree
	goPat  string
	jsPat  string
	want   string
}

// litSharedTerms is the pinned agreement between litWGSL and WGSL_PBR_FRAGMENT.
//
// Add a row when you find a term both copies already share. Do not add a row
// for a term they compute differently; record that in litDivergentTerms so the
// difference stays visible instead of hiding inside a passing test.
var litSharedTerms = []sharedTerm{
	{
		id:     "instance-color",
		effect: "Every instance of a batch takes the same color on one backend only.",
		goPat:  `let baseColor = solid \* sampled\.rgb \* in\.instanceColor\.rgb;`,
		jsPat:  `albedo = albedo \* in\.instanceColor\.rgb;`,
	},
	{
		id:     "instance-alpha",
		effect: "An instance faded through the alpha of its color stays opaque on one backend only.",
		goPat:  `let opacity = material\.baseColor\.a \* instanceAlpha;`,
		jsPat:  `let finalOpacity = material\.opacity \* clamp\(in\.instanceColor\.a, 0\.0, 1\.0\);`,
	},
	{
		id:     "unlit-color",
		effect: "An unlit material takes light, or loses its glow, on one backend only.",
		goPat:  `if \(\(look & LOOK_UNLIT\) != 0u\) \{\s*var shown = baseColor \+ emissive;`,
		jsPat:  `if \(material\.unlit != 0u\) \{[^}]*?var color = albedo \+ emissiveColor \* emissiveStrength;`,
	},
	{
		id:     "dielectric-f0-authored",
		effect: "Every non-metal highlight changes brightness.",
		// The dielectric F0 is authored (derived from the optional IOR) and
		// dynamic, so no literal can be pinned. This row is a presence check:
		// the native copy must read the prepared effective F0 the material
		// uploaded (specularParams.xyz), and the negative mutation below
		// proves that reverting it fails this row.
		goPat: `var specF0 = material\.specularParams\.xyz;[\s\S]*?mix\(specF0, baseColor, metalness\)`,
		jsPat: `mix\(specF0, albedo, metalness\)`,
		want:  "",
	},
	{
		// Both copies weight the diffuse lobe by the scalar max-RGB of the
		// dielectric Fresnel term, so the diffuse tint never carries the
		// inverse of a per-channel Fresnel colour and never borrows the
		// metallic Fresnel. The row pins the direct-loop form on each side;
		// the environment paths carry the same shape.
		id:     "diffuse-weight-scalar-dielectric",
		effect: "Diffuse brightness for a mixed-metal material shifts between the backends.",
		goPat:  `let kD = \(1\.0 - max\(FdielL\.x, max\(FdielL\.y, FdielL\.z\)\)\) \* \(1\.0 - metalness\);`,
		jsPat:  `let kD = \(1\.0 - max\(Fdiel\.x, max\(Fdiel\.y, Fdiel\.z\)\)\) \* \(1\.0 - metalness\);`,
	},
	{
		// Both copies take F90 from the authored specular intensity, so a
		// sub-1 intensity dims the whole specular lobe on both backends.
		id:     "specular-f90-authored",
		effect: "An authored specular intensity below 1 dims the specular lobe on one backend only.",
		goPat:  `var specF90 = material\.specularParams\.w;[\s\S]*?var F90 = mix\(specF90, 1\.0, metalness\);`,
		jsPat:  `var F90 = mix\(specF90, 1\.0, metalness\);`,
	},
	{
		// A fully metallic surface takes the base colour exactly on both
		// sides, so no dielectric specular setting can leak into a metal
		// through a rounding of the mix.
		id:     "fully-metal-specular-branch",
		effect: "A fully metallic surface picks up dielectric specular settings on one backend.",
		goPat:  `if \(metalness >= 1\.0\) \{\nF0 = baseColor;\nF90 = 1\.0;\n\}`,
		jsPat:  `if \(metalness >= 1\.0\) \{ F0 = albedo; F90 = 1\.0; \}`,
	},
	{
		id:     "roughness-floor",
		effect: "A polished material turns into a pinpoint mirror on one backend only.",
		goPat:  `clamp\(material\.pbrParams\.y \* orm\.g, ([0-9.]+), 1\.0\)`,
		jsPat:  `roughness = clamp\(roughness, ([0-9.]+), 1\.0\);`,
		want:   "0.04",
	},
	{
		id:     "ggx-alpha-is-roughness-squared",
		effect: "The whole specular lobe widens or narrows on one backend.",
		goPat:  `let a = roughness \* roughness;`,
		jsPat:  `let a = roughness \* roughness;`,
	},
	{
		id:     "ggx-alpha-squared",
		effect: "The specular lobe shape changes on one backend.",
		goPat:  `let a2 = a \* a;`,
		jsPat:  `let a2 = a \* a;`,
	},
	{
		id:     "ggx-denominator-shape",
		effect: "The specular peak moves off the mirror direction on one backend.",
		goPat:  `\(1\.0 - nh \* nh\) \+ nh \* nh \* a2`,
		jsPat:  `\(1\.0 - NdotH \* NdotH\) \+ NdotH \* NdotH \* a2`,
	},
	{
		id:     "fresnel-schlick-exponent",
		effect: "The rim brightening at grazing angles changes strength.",
		goPat:  `pow\(clamp\(1\.0 - [A-Za-z]+, 0\.0, 1\.0\), ([0-9.]+)\)`,
		jsPat:  `pow\(clamp\(1\.0 - [A-Za-z]+, 0\.0, 1\.0\), ([0-9.]+)\)`,
		want:   "5.0",
	},
	{
		id:     "lambert-diffuse-normalization",
		effect: "Diffuse brightness shifts by a factor of pi.",
		goPat:  `let bodyColor = frontColor \* \(1\.0 - transmission\);[\s\S]*kD \* bodyColor / 3\.141592653589793`,
		jsPat:  `kD \* albedo \* \(1\.0 - transmission\) / PI`,
	},
	{
		// The browser reads transmission through surfaceTransmission inside
		// WGSL_PBR_FRAGMENT and clamps it inside gosxSetupLobes before scaling by
		// (1.0 - metalness).
		id:     "transmission-metal-gate",
		effect: "A metal becomes translucent on one backend.",
		goPat:  `clamp\(material\.physicalParams\.z, 0\.0, 1\.0\) \* \(1\.0 - metalness\)`,
		jsPat:  `var surfaceTransmission = material\.transmission;[\s\S]*let transmission = lobes\.y \* \(1\.0 - metalness\);`,
	},
	{
		id:     "volume-transmission",
		effect: "Glass stops bending the scene behind it on one backend, or shows it at another strength.",
		goPat:  `color = color \+ transmission \* \(vec3f\(1\.0\) - glassEdge\) \* throughGlass\(in\.worldPos, N, V, roughness, depth\);`,
		jsPat:  `color = color \+ transmission \* \(vec3f\(1\.0\) - Ft\) \* volumeTransmission\(in\.worldPos, N, V, roughness, volumePathLength\);`,
	},
	{
		id:     "hemisphere-normal-blend",
		effect: "Sky and ground ambient swap or skew across the normal range.",
		goPat:  `N\.y \* 0\.5 \+ 0\.5`,
		jsPat:  `N\.y \* 0\.5 \+ 0\.5`,
	},
	{
		id:     "shadow-uses-hardware-compare",
		effect: "Shadow edges change from a hardware compare to a manual depth test.",
		goPat:  `textureSampleCompareLevel\(`,
		jsPat:  `textureSampleCompareLevel\(`,
	},
	{
		// The browser sums diffuse and specular inside gosxDirectBRDF
		// (WGSL_BRDF: let base = kD * albedo * (1.0 - transmission) / PI
		// + specular), and the light loop scales that sum.
		id:     "direct-light-composition",
		effect: "Direct light stops scaling by the cosine term or by the shadow factor.",
		goPat:  `\(diffuse \+ specular\) \* radiance \* NdotL \* shadow`,
		jsPat:  `Lo = Lo \+ lit\.color \* radiance \* NdotL \* shadowAtten;`,
	},

	// The rows below arrived from litDivergentTerms. Each one records a
	// difference the two copies had until the native copy adopted the browser
	// form. The ledger row went away in the same change, so the difference
	// cannot come back unnoticed on either side.
	{
		// glTF 2.0 packs occlusion in red, roughness in green, and metalness in
		// blue. assetpipe/texture PackMetallicRoughness writes that layout, and
		// both browser renderers read it. The native copy read red, so a packed
		// texture drove roughness from the occlusion channel.
		id:     "roughness-map-channel",
		effect: "A packed glTF texture drives roughness from the occlusion channel on one backend.",
		goPat:  `let roughSample = textureSample\(roughnessMapTex, baseColorSampler, in\.uv\)\.([rgba]);`,
		jsPat:  `orm = textureSample\(roughnessTex, roughnessSamp, materialUV\)\.rgb; } var roughness = material\.roughness \* orm\.([rgba]);`,
		want:   "g",
	},
	{
		id:     "metalness-map-channel",
		effect: "A packed glTF texture drives metalness from the occlusion channel on one backend.",
		goPat:  `let metalSample = textureSample\(metalnessMapTex, baseColorSampler, in\.uv\)\.([rgba]);`,
		jsPat:  `metalness = metalness \* textureSample\(metalnessTex, metalnessSamp, materialUV\)\.([rgba]);`,
		want:   "b",
	},
	{
		// The browser sums hemisphere ambient before gosxSheenAlbedo and
		// gosxCoatOver. It carries the light-model factor
		// select(1.0, 1.0 - metalness, env.lightModel == 1u).
		id:     "ambient-scaled-by-base-colour",
		effect: "Ambient light stops taking the surface colour, so every shadowed face turns grey.",
		goPat:  `let ambient = \(envDiffuse \* bodyColor \+ ambientAround\(-N\.y\) \* thinBody\) \* ao;`,
		jsPat:  `GosxLit\(\(envDiffuse \* frontAlbedo \+ \(eA \+ mix\(eS, eG, hemi\)\) \* tint\) \* \(1\.0 - transmission\) \* select\(1\.0, 1\.0 - metalness, env\.lightModel == 1u\) \+ envHemiSpec, envHemiSpec\)`,
	},
	{
		// The emissive map replaces the emissive colour. The native copy used to
		// multiply the map by material.emissive.rgb. materialFromRender fills
		// those lanes from the base colour, so the native copy applied the base
		// colour twice.
		//
		// The two copies spell the choice differently, and they have to. The
		// native flag arrives as a float lane, so the native copy stays
		// branchless. The browser flag is a u32, so the browser branches. This
		// row is therefore a presence check on each side, not a value check.
		id:     "emissive-map-replaces-colour",
		effect: "With an emissive map one backend emits the map colour and the other emits the map times the base colour.",
		goPat:  `let emissiveColor = mix\(baseColor, emissiveSample, hasEmissiveMap\);`,
		jsPat:  `emissiveColor = textureSample\(emissiveTex, emissiveSamp, materialUV\)\.rgb;`,
	},
	{
		id:     "emissive-color-tints-map",
		effect: "An authored emissive color is ignored, or stops tinting the emissive map, on one backend only.",
		goPat:  `if \(material\.emissionColor\.w > 0\.0\) \{\s*emissiveSample = emissiveSample \* material\.emissionColor\.rgb;\s*hasEmissiveMap = 1\.0;`,
		jsPat:  `if \(material\.hasEmissiveColor != 0u\) \{ emissiveColor = material\.emissiveColor; if \(material\.hasEmissiveMap != 0u\) \{ emissiveColor = emissiveColor \*`,
	},
	{
		id:     "normal-map-strength",
		effect: "NormalScale changes the relief on one backend only.",
		goPat:  `mapped = vec3f\(mapped\.xy \* material\.emissive\.w, mapped\.z\);`,
		jsPat:  `mapNormal = vec3f\(mapNormal\.xy \* material\.normalScale, mapNormal\.z\);`,
	},
	{
		id:     "emissive-strength-scales-colour",
		effect: "Emissive strength stops scaling the emissive colour, so a glow saturates or vanishes.",
		goPat:  `let emissive = emissiveColor \* material\.pbrParams\.z;`,
		jsPat:  `let emission = emissiveColor \* emissiveStrength;`,
	},
	{
		// The three ambient terms are independent, so each intensity gates only
		// its own colour. The native copy used to multiply the sky and ground
		// blend by the ambient intensity as well. That cut the whole dome to the
		// ambient intensity, which is 0.3 by default.
		//
		// The native sky and ground intensities arrive premultiplied into .rgb
		// from resolveHemisphereAmbient. The native pattern therefore carries no
		// explicit sky or ground factor, and the browser pattern does. The
		// ambient intensity travels in .a on the native side and as its own
		// uniform in the browser. TestLitAmbientIntensityReachesTheShaderOnce
		// pins that each intensity still arrives exactly once.
		id:     "ambient-three-term-sum",
		effect: "One intensity gates a colour it does not own, so the whole scene reads darker on one backend.",
		goPat:  `let hemi = clamp\(up \* 0\.5 \+ 0\.5, 0\.0, 1\.0\);\nreturn scene\.ambientColor\.rgb \* scene\.ambientColor\.a\n\+ scene\.skyColor\.rgb \* hemi\n\+ scene\.groundColor\.rgb \* \(1\.0 - hemi\);[\s\S]*let envDiffuse = ambientAround\(N\.y\);`,
		jsPat:  `let eA = env\.ambientColor \* env\.ambientIntensity; let eS = env\.skyColor \* env\.skyIntensity; let eG = env\.groundColor \* env\.groundIntensity; let hemi = N\.y \* 0\.5 \+ 0\.5; let envDiffuse = eA \+ mix\(eG, eS, hemi\);`,
	},
	{
		// Closed from litDivergentTerms: both browser renderers adopted height-correlated
		// Smith GGX visibility (vSmithGGXCorrelated), folding in 1/(4*NdotV*NdotL)
		// to match native geometrySmith (Hammon 2017) with no explicit divide.
		id:     "specular-visibility-correlated",
		effect: "Specular brightness diverges at grazing angles when one backend reverts to uncorrelated Schlick-GGX or re-introduces a separate 4*NdotV*NdotL divide.",
		goPat:  `return 0\.5 / max\(ggxV \+ ggxL, 1e-5\);`,
		jsPat:  `return 0\.5 / max\(lv \+ ll, 0\.00001\);`,
	},
	{
		id:     "clearcoat-lobe",
		effect: "A clear coat highlight sits in a different place, or keeps another strength at the edge.",
		goPat:  `let Fc = \(0\.04 \+ 0\.96 \* pow\(1\.0 - VdotH, 5\.0\)\) \* coat;`,
		jsPat:  `let Fc = \(0\.04 \+ 0\.96 \* pow\(1\.0 - VdotH, 5\.0\)\) \* layer\.coat;`,
	},
	{
		id:     "clearcoat-energy",
		effect: "A coated surface reflects more light than arrives on one backend, because the coat doesn't dim what lies below.",
		goPat:  `directSum \+ lit \* \(1\.0 - Fc\) \+ coatLight \* radiance \* NdotL \* shadow;`,
		jsPat:  `return GosxLit\(base \* \(1\.0 - Fc\) \+ coat, specOut \* \(1\.0 - Fc\) \+ coat\);`,
	},
	{
		id:     "clearcoat-reflection",
		effect: "A clear coat mirrors more of its surroundings on one backend.",
		goPat:  `coatEdge = \(0\.04 \* coatDFG\.x \+ coatDFG\.y\) \* coat;`,
		jsPat:  `let Ec = \(0\.04 \* dfg\.x \+ dfg\.y\) \* layer\.coat;`,
	},
	{
		id:     "sheen-lobe",
		effect: "Fabric loses its bright edge on one backend, or glows more than the light allows.",
		goPat:  `direct \* \(1\.0 - fuzzPeak \* max\(fuzzShare, fuzzAlbedo\(NdotL, fuzzRoughness\)\)\)\s*\+ fuzz \* fuzzLobe\(`,
		jsPat:  `let sheenScale = 1\.0 - sheenPeak \* max\(gosxSheenAlbedo\(NdotV, gosxSheenRoughness\), gosxSheenAlbedo\(NdotL, gosxSheenRoughness\)\);`,
	},
	{
		id:     "sheen-distribution",
		effect: "The bright edge of fabric is wider on one backend.",
		goPat:  `\(2\.0 \+ 1\.0 / alpha\) \* pow\(sin2h, 0\.5 / alpha\) / 6\.283185307179586`,
		jsPat:  `\(2\.0 \+ invR\) \* pow\(sin2h, invR \* 0\.5\) / \(2\.0 \* PI\)`,
	},
	{
		id:     "anisotropy-lobe",
		effect: "The highlight of brushed metal is longer on one backend, or round.",
		goPat:  `let at = max\(mix\(a, 1\.0, strength \* strength\), 0\.0016\);`,
		jsPat:  `let at = max\(mix\(a, 1\.0, s \* s\), 0\.0016\);`,
	},
	{
		id:     "anisotropy-reflection",
		effect: "Brushed metal smears its surroundings on one backend only.",
		goPat:  `normalize\(mix\(N, normalize\(bent\), strength \* clamp\(1\.0 - roughness, 0\.0, 1\.0\)\)\)`,
		jsPat:  `let weight = s \* clamp\(1\.0 - roughness, 0\.0, 1\.0\);`,
	},
	{
		id:     "iridescence-lobe",
		effect: "An oil film or a soap bubble shows its colors on one backend only.",
		goPat:  `F0 = mix\(F0, filmReflectance\(outsideIOR, F0, NdotV, thickness\), iridescence\);`,
		jsPat:  `F0 = mix\(F0, gosxThinFilm\(mix\(1\.0, 1\.5, clamp\(surfaceClearcoat, 0\.0, 1\.0\)\), material\.iridescenceIOR, lobes\.z, F0, NoV\), iridescence\);`,
	},
	{
		id:     "iridescence-spectrum",
		effect: "A film of the same thickness has another color on one backend.",
		goPat:  `vec3f\((1\.6810e\+06, 1\.7953e\+06, 2\.2084e\+06)\) \* phase \+ shift`,
		jsPat:  `let pos = vec3f\((1\.6810e\+06, 1\.7953e\+06, 2\.2084e\+06)\);`,
		want:   "1.6810e+06, 1.7953e+06, 2.2084e+06",
	},
	{
		// Closed from litDivergentTerms. It follows Fdez-Aguera 2019. The
		// browser reads the BRDF table of a scene with baked light, and both
		// copies use a fit for every other scene.
		id:     "specular-multiple-scattering",
		effect: "Rough surfaces, rough metals most, read darker on one backend, because a single GGX lobe loses the light that bounces between microfacets.",
		goPat:  `let specular = D \* G \* F \* energy;`,
		jsPat:  `specular = ndfVis \* fresnelSchlick\(VdotH, F0, F90\) \* layer\.energy;`,
	},
	{
		id:     "specular-multiple-scattering-gain",
		effect: "The brightness that a rough metal gets back changes on one backend.",
		goPat:  `vec3f\(1\.0\) \+ F0 \* \(1\.0 / max\(dfg\.x \+ dfg\.y, ([0-9.]+)\) - 1\.0\)`,
		jsPat:  `vec3f\(1\.0\) \+ F0 \* \(1\.0 / max\(dfg\.x \+ dfg\.y, ([0-9.]+)\) - 1\.0\)`,
		want:   "0.05",
	},
	{
		id:     "baked-light-average-fresnel",
		effect: "The light that bounces between the facets under baked image light changes on one backend.",
		goPat:  `\+ \(vec3f\(1\.0\) - F0\) / ([0-9.]+);`,
		jsPat:  `let Favg = F0 \+ \(vec3f\(1\.0\) - F0\) / ([0-9.]+);`,
		want:   "21.0",
	},
	{
		id:     "baked-light-specular",
		effect: "Reflections of baked image light are brighter or darker on one backend.",
		goPat:  `let specular = radiance \* single \+ irradiance \* multiscatter\(single, F0, dfg\);`,
		jsPat:  `let specular = radiance \* FssEss \+ irradiance \* gosxMultiscatter\(FssEss, F0, dfg\);`,
	},
	{
		id:     "rect-area-light",
		effect: "A rect-area light contributes nothing on one backend.",
		goPat:  `if \(kind == 5u\) \{\s*if \(USES_RECT_LIGHTS\) \{\s*directSum = directSum \+ rectAreaLightRadiance\(`,
		jsPat:  `Lo = Lo \+ rectAreaLightRadiance\(`,
	},
	{
		id:     "rect-area-diffuse",
		effect: "A rect-area light is brighter or darker on one backend.",
		goPat:  `let a = (0\.8543985 \+ \(0\.4965155 \+ 0\.0145206 \* y\) \* y);\s*let b = 3\.4175940 \+ \(4\.1616724 \+ y\) \* y;`,
		jsPat:  `let a = (0\.8543985 \+ \(0\.4965155 \+ 0\.0145206 \* y\) \* y);\s*let b = 3\.4175940 \+ \(4\.1616724 \+ y\) \* y;`,
		want:   "0.8543985 + (0.4965155 + 0.0145206 * y) * y",
	},
	{
		id:     "rect-area-specular",
		effect: "The highlight of a rect-area light has another strength on one backend.",
		goPat:  `\(F0 \* fit\.amplitude\.x \+ \(vec3f\(F90\) - F0\) \* fit\.amplitude\.y\)`,
		jsPat:  `let amplitude = F0 \* fit\.amplitude\.x \+ \(F90 - F0\) \* fit\.amplitude\.y;`,
	},
	{
		id:     "rect-area-falloff",
		effect: "A rect-area light reaches farther on one backend.",
		goPat:  `var fade = pow\(max\(dist, 1\.0\), 2\.0 - decay\);`,
		jsPat:  `var fade = pow\(max\(distance, 1\.0\), 2\.0 - decay\);`,
	},
	{
		id:     "light-probe-harmonics",
		effect: "Light probes and environment harmonics light diffuse surfaces from another direction on one backend.",
		goPat:  `dot\(scene\.probeSH\[5\], quadraticSH\)\)\s*\+ scene\.probeSH\[6\]\.rgb \* \(N\.x \* N\.x - N\.y \* N\.y\)`,
		jsPat:  `dot\(env\.probeSH\[5\], quadraticSH\)\) \+ env\.probeSH\[6\]\.rgb \* \(N\.x \* N\.x - N\.y \* N\.y\)`,
	},
	{
		id:     "light-probe-quadratic-terms",
		effect: "The terms that are quadratic in the normal no longer meet their coefficients.",
		goPat:  `let quadraticSH = (N\.xyzz \* N\.yzzx);`,
		jsPat:  `let quadraticSH = (N\.xyzz \* N\.yzzx);`,
		want:   "N.xyzz * N.yzzx",
	},
	{
		id:     "brdf-fit",
		effect: "The fit of the BRDF table changes, so rough metals differ between backends.",
		goPat:  `let r = roughness \* vec4f\((.*)\) \+ vec4f\((.*)\);`,
		jsPat:  `let r = roughness \* vec4f\((.*)\) \+ vec4f\((.*)\);`,
		want:   "-1.0, -0.0275, -0.572, 0.022|1.0, 0.0425, 1.04, -0.04",
	},

	// The rows below arrived with the scene light array. The native copy read
	// one directional light until 2026-07-26, so a scene lit by a point light,
	// a spot light or a hemisphere light took a canned key light under server
	// side rendering and on the desktop, and its authored lights on the web.
	// Each row pins one falloff both copies now compute the same way.
	{
		id:     "light-kind-codes",
		effect: "A scene reads a different light kind on one backend, so a spot light shades as a point light.",
		goPat:  `let kind = u32\(light\.position\.w\);`,
		jsPat:  `let lightType = u32\(light\.position\.w\);`,
	},
	{
		id:     "light-loop-is-runtime-bounded",
		effect: "A backend gains a compile-time light cap, so a scene silently loses its later lights.",
		goPat:  `arrayLength\(&lights\)`,
		jsPat:  `arrayLength\(&lights\)`,
	},
	{
		id:     "ambient-light-is-flat",
		effect: "An ambient light picks up a cosine term or a falloff on one backend.",
		goPat:  `directSum = directSum \+ evenColor \* lightColor \* intensity;`,
		jsPat:  `Lo = Lo \+ envAlbedo \* lightColor \* intensity;`,
	},
	{
		id:     "diffuse-transmission-light-from-behind",
		effect: "A leaf glows under light from behind on one renderer and stays dark on the other.",
		goPat:  `directSum = directSum \+ behindColor / 3\.141592653589793 \* radiance \* behind \* shadow;`,
		jsPat:  `Lo \+= back \* lightColor \* intensity \* attenuation \* shadowAtten \* \(-NdotL / PI\); continue;`,
	},
	{
		id:     "diffuse-transmission-share",
		effect: "The front of a thin surface keeps the light that it lets through, so it gets brighter than the light on it.",
		goPat:  `let frontColor = baseColor \* \(1\.0 - thin\.w\);`,
		jsPat:  `let frontAlbedo = albedo \* \(1\.0 - thin\.a\);`,
	},
	{
		id:     "hemisphere-light-blend",
		effect: "A hemisphere light swaps its sky and ground colours, or skews the blend across the normal range.",
		goPat:  `let hemiBlend = N\.y \* 0\.5 \+ 0\.5;`,
		jsPat:  `let hBlend = N\.y \* 0\.5 \+ 0\.5;`,
	},
	{
		id:     "hemisphere-light-colour-order",
		effect: "A hemisphere light lights the top of a sphere with the ground colour.",
		goPat:  `mix\(light\.groundPenumbra\.rgb, lightColor, hemiBlend\)`,
		jsPat:  `mix\(light\.groundPenumbra\.rgb, lightColor, hBlend\)`,
	},
	{
		// three.js windows the inverse square law by the range, so a point
		// light reaches exactly zero at its range instead of trailing off.
		id:     "point-light-windowed-falloff",
		effect: "A ranged point light reaches further on one backend, or stops short on the other.",
		goPat:  `let ratio = clamp\(1\.0 - pow\(dist / range, ([0-9.]+)\), 0\.0, 1\.0\);`,
		jsPat:  `let ratio = clamp\(1\.0 - pow\(distance / range, ([0-9.]+)\), 0\.0, 1\.0\);`,
		want:   "4.0",
	},
	{
		id:     "point-light-ranged-decay",
		effect: "A ranged point light ignores its decay on one backend, or falls off by another law.",
		goPat:  `return ratio \* ratio / max\(pow\(dist, decay\), ([0-9.]+)\);`,
		jsPat:  `return ratio \* ratio / max\(pow\(distance, decay\), ([0-9.]+)\);`,
		want:   "0.0001",
	},
	{
		id:     "point-light-decay-falloff",
		effect: "A point light with no range uses a different decay exponent, so it reads brighter far away.",
		goPat:  `return 1\.0 / max\(pow\(dist, decay\), ([0-9.]+)\);`,
		jsPat:  `return 1\.0 / max\(pow\(distance, decay\), ([0-9.]+)\);`,
		want:   "0.0001",
	},
	{
		id:     "spot-cone-angles",
		effect: "A spot light cone changes width, or its penumbra fades from the wrong edge.",
		goPat:  `let outerCos = cos\(angle\);\nlet innerCos = cos\(angle \* \(1\.0 - penumbra\)\);`,
		jsPat:  `let outerCos = cos\(angle\);\nlet innerCos = cos\(angle \* \(1\.0 - penumbra\)\);`,
	},
	{
		id:     "spot-cone-clamp",
		effect: "A spot light edge hardens or softens, or leaks light behind the cone.",
		goPat:  `return clamp\(\(cosAngle - outerCos\) / max\(innerCos - outerCos, ([0-9.]+)\), 0\.0, 1\.0\);`,
		jsPat:  `return clamp\(\(cosAngle - outerCos\) / max\(innerCos - outerCos, ([0-9.]+)\), 0\.0, 1\.0\);`,
		want:   "0.001",
	},
	{
		id:     "spot-attenuation-is-cone-times-distance",
		effect: "A spot light loses its distance falloff, so it stays as bright far away as near.",
		goPat:  `attenuation = pointLightAttenuation\(dist, range, decay\) \* cone;`,
		jsPat:  `attenuation = pointLightAttenuation\(dist, range, decay\); if \(lightType == 3u\) \{ attenuation \*= spotConeAttenuation\(L, light\.direction\.xyz, light\.params\.w, light\.groundPenumbra\.a\); \}`,
	},
	{
		id:     "radiance-includes-attenuation",
		effect: "A point or spot light stops attenuating with distance on one backend.",
		goPat:  `let radiance = lightColor \* intensity \* attenuation;`,
		jsPat:  `let radiance = lightColor \* intensity \* attenuation;`,
	},
	{
		id:     "shadow-follows-one-directional-light",
		effect: "The shadow map lands on a light it was never fitted to, or on every light at once.",
		goPat:  `if \(USES_SHADOW && kind == 1u && i32\(i\) == shadowLightIndex\)`,
		jsPat:  `if \(material\.receiveShadow != 0u && i32\(i\) == shadow\.lightIndex\.x\) \{ shadowAtten = shadowSlotFactor\(shadowMap0,`,
	},
}

// TestLitWGSLSharedMaterialTermsMatchJSWebGPU pins the shading terms that
// render/bundle/lit.go litWGSL and 16a-scene-webgpu.js WGSL_PBR_FRAGMENT
// already compute the same way.
//
// A PASS PROVES: every pinned term still appears in both copies and still
// carries the same numeric value there. An edit to one copy that changes one of
// those values, renames the expression, or deletes it fails here.
//
// A PASS DOES NOT PROVE: that the two shaders produce the same pixel. They do
// not. See TestLitWGSLKnownDivergenceFromJSWebGPU for the recorded differences.
// A pass also covers only the rows in litSharedTerms; a term absent from that
// table is unguarded. It proves nothing about bind group layout, uniform
// offsets, texture binding order, or anything either shader computes outside
// these expressions.
//
// TestLitDriftGuardsDetectMutation proves this test can fail.
func TestLitWGSLSharedMaterialTermsMatchJSWebGPU(t *testing.T) {
	goSrc, jsSrc := litShaderCopies(t)
	for _, problem := range checkSharedTerms(litSharedTerms, goLitWhere, goSrc, jsLitWhere, jsSrc) {
		t.Error(problem)
	}
}

// TestLitAmbientIntensityReachesTheShaderOnce pins where each backend applies
// each environment intensity.
//
// The two backends split the work differently. The native path multiplies the
// sky and ground intensity into the colour before upload, in
// resolveHemisphereAmbient, and carries the ambient intensity in
// ambientColor.a. The browser uploads three raw colours and three raw
// intensities and multiplies in the shader. Both must apply one factor per term.
// Apply one twice and that term darkens by its own intensity squared.
//
// A PASS PROVES four things:
//
//   - resolveHemisphereAmbient applies the sky and ground intensity once.
//   - litWGSL names scene.skyColor and scene.groundColor once each, and
//     multiplies neither one by an intensity.
//   - The browser uniform packer uploads each intensity unmultiplied.
//   - WGSL_PBR_FRAGMENT names each intensity once.
//
// A PASS DOES NOT PROVE: that an unauthored environment lights the two backends
// the same. It does not. TestLitEnvironmentDefaultFallbacksDiverge records that.
func TestLitAmbientIntensityReachesTheShaderOnce(t *testing.T) {
	// An authored sky of pure red at half intensity must arrive as 0.5 in red.
	// A second application would arrive as 0.25.
	sky, ground := resolveHemisphereAmbient(&engine.RenderBundle{
		Environment: engine.RenderEnvironment{
			SkyColor:        "#ff0000",
			SkyIntensity:    0.5,
			GroundColor:     "#00ff00",
			GroundIntensity: 0.25,
		},
	})
	if sky[0] != 0.5 {
		t.Errorf("resolveHemisphereAmbient returned sky red %g for colour #ff0000 at intensity 0.5, want 0.5. A value of 0.25 means the intensity is applied twice.", sky[0])
	}
	if ground[1] != 0.25 {
		t.Errorf("resolveHemisphereAmbient returned ground green %g for colour #00ff00 at intensity 0.25, want 0.25.", ground[1])
	}

	goSrc, jsSrc := litShaderCopies(t)
	// The fragment and the environment transmission fallback each apply the
	// raw intensity once. Count them separately so a duplicate in either path
	// cannot hide behind the other path's reference.
	fragmentStart := strings.Index(jsSrc, "@fragment")
	if fragmentStart < 0 {
		t.Fatal("browser fragment entry point missing")
	}
	// Both ordinary and MRT entry points share the same shading function.
	colorStart := strings.Index(jsSrc, "fn gosxPBRColor(")
	if colorStart < 0 || colorStart >= fragmentStart || !strings.Contains(jsSrc[fragmentStart:], "return gosxPBRColor(in);") {
		t.Fatal("browser entry point no longer delegates to shared PBR color")
	}
	jsFragment := jsSrc[colorStart:fragmentStart]
	jsTransmission := jsShaderSource(t, readJSWebGPURenderer(t), "WGSL_TRANSMISSION")
	for _, once := range []struct {
		where  string
		src    string
		needle string
		why    string
	}{
		{goLitWhere, goSrc, "scene.skyColor", "the sky intensity is already inside .rgb, so a second mention risks a second factor"},
		{goLitWhere, goSrc, "scene.groundColor", "the ground intensity is already inside .rgb, so a second mention risks a second factor"},
		{goLitWhere, goSrc, "scene.ambientColor.a", "the ambient intensity belongs in the ambient term only"},
		{jsLitWhere, jsFragment, "env.skyIntensity", "the fragment scales the raw sky colour once"},
		{jsLitWhere, jsFragment, "env.groundIntensity", "the fragment scales the raw ground colour once"},
		{jsLitWhere, jsFragment, "env.ambientIntensity", "the fragment scales the raw ambient colour once"},
		{"WGSL_TRANSMISSION", jsTransmission, "env.skyIntensity", "the transmission fallback scales the raw sky colour once"},
		{"WGSL_TRANSMISSION", jsTransmission, "env.groundIntensity", "the transmission fallback scales the raw ground colour once"},
		{"WGSL_TRANSMISSION", jsTransmission, "env.ambientIntensity", "the transmission fallback scales the raw ambient colour once"},
	} {
		if got := strings.Count(once.src, once.needle); got != 1 {
			t.Errorf("%s names %s %d times, want once: %s", once.where, once.needle, got, once.why)
		}
	}

	// The browser packer must upload the raw intensity. A product here would
	// apply it twice, because the shader multiplies as well.
	js := readJSWebGPURenderer(t)
	for _, raw := range []string{
		"data[3] = sceneNumber(env.ambientIntensity, 0);",
		"data[7] = sceneNumber(env.skyIntensity, 0);",
		"data[11] = sceneNumber(env.groundIntensity, 0);",
	} {
		if !strings.Contains(js, raw) {
			t.Errorf("%s no longer uploads the raw intensity line:\n  %s\nWGSL_PBR_FRAGMENT multiplies the colour by the intensity, so premultiplying here would apply it twice.", jsWebGPURendererFile, raw)
		}
	}
}

// TestLitEnvironmentDefaultFallbacksDiverge records the one ambient difference
// the audit of 2026-07-26 could not close.
//
// litWGSL and WGSL_PBR_FRAGMENT now compose ambient light the same way. The
// values they compose do not match when a scene authors no environment. The
// native path substitutes a full sky and ground intensity of 1.0 in
// resolveHemisphereAmbient. The browser substitutes 0, so an unauthored scene
// gets no dome at all in the browser and a bright dome under server side
// rendering.
//
// The old litWGSL masked that gap: it multiplied the whole dome by the ambient
// intensity. The composition fix removed the mask, so this test records the gap
// instead of leaving it to memory.
//
// A PASS PROVES: the two default sets are still the ones written down. A change
// to either forces a fresh decision.
//
// A PASS DOES NOT PROVE: that the gap is acceptable. It is not. Closing it means
// editing resolveHemisphereAmbient in render/bundle/renderer.go, which sits
// outside the files this audit owns.
func TestLitEnvironmentDefaultFallbacksDiverge(t *testing.T) {
	sky, ground := resolveHemisphereAmbient(&engine.RenderBundle{})
	// 0.80 sky red and 0.28 ground red are the authored defaults, so an
	// intensity of 1.0 leaves them untouched.
	if sky[0] != 0.80 || ground[0] != 0.28 {
		t.Errorf("resolveHemisphereAmbient defaults are now sky red %g and ground red %g, recorded as 0.80 and 0.28. If the fallback intensities moved toward the browser default of 0, say so and update this record.", sky[0], ground[0])
	}
	js := readJSWebGPURenderer(t)
	for _, zero := range []string{
		"data[7] = sceneNumber(env.skyIntensity, 0);",
		"data[11] = sceneNumber(env.groundIntensity, 0);",
	} {
		if !strings.Contains(js, zero) {
			t.Errorf("%s no longer defaults its sky or ground intensity to 0:\n  %s\nThe native path defaults both to 1.0. If the browser default moved, the gap changed size; re-measure it.", jsWebGPURendererFile, zero)
		}
	}
}

// TestLightKindCodesMatchTheBrowserPacker pins the kind code every backend
// writes for one authored light kind.
//
// The codes are the contract between the packer and the shader, and each side
// owns its own packer: lightKindCode in render/bundle/renderer.go, and
// sceneWebGPULightTypeCode in the browser renderer. A code that drifts on one
// side shades a spot light as a point light, with no error anywhere.
//
// A PASS PROVES: both packers map the same seven authored kinds to the same
// seven numbers, and both fall back to the point code for an unknown kind.
//
// A PASS DOES NOT PROVE: that the shader shades each code the same way. The
// rows in litSharedTerms cover the five kinds both copies shade, and the
// rect-area-light row in litDivergentTerms records the one they do not.
func TestLightKindCodesMatchTheBrowserPacker(t *testing.T) {
	js := readJSWebGPURenderer(t)
	for _, row := range []struct {
		kind string
		code float32
	}{
		{"ambient", 0},
		{"light-probe", 0},
		{"directional", 1},
		{"point", 2},
		{"spot", 3},
		{"hemisphere", 4},
		{"rect-area", 5},
	} {
		if got := lightKindCode(row.kind); got != row.code {
			t.Errorf("lightKindCode(%q) = %g, want %g. Both packers feed the same shader branch, so change both or neither.",
				row.kind, got, row.code)
		}
		want := fmt.Sprintf("case %q: return %d;", row.kind, int(row.code))
		if !strings.Contains(js, want) {
			t.Errorf("%s no longer maps %q to code %d:\n  %s\nA drifted code shades one light kind as another with no error.",
				jsWebGPURendererFile, row.kind, int(row.code), want)
		}
	}
	// An unknown kind takes the point code on both sides. Dropping it instead
	// would make one backend ignore a light the other shades.
	if got := lightKindCode("no-such-kind"); got != lightKindPoint {
		t.Errorf("lightKindCode of an unknown kind = %g, want the point code %d", got, lightKindPoint)
	}
	if !strings.Contains(js, "default: return 2;") {
		t.Errorf("%s no longer defaults an unknown light kind to the point code", jsWebGPURendererFile)
	}
}

// TestLightPackingDefaultsMatchTheBrowser pins the substituted value each
// backend uses for an unset light field.
//
// engine.RenderBundle marshals with omitempty, so a zero on the native side is
// an absent field on the browser side, and an absent field takes the browser
// default. The two therefore have to substitute the same numbers or the same
// authored light shades differently on the two backends.
//
// A PASS PROVES: resolveSceneLights substitutes intensity 1, decay 2, shadow
// bias 0.005 and a straight-down direction, and the browser packer names the
// same four defaults.
//
// A PASS DOES NOT PROVE: that a partially authored direction agrees. It does
// not. TestLightDirectionOmitEmptyGapIsRecorded holds that gap.
// browserPackedLightLanes follows the bulk out.set upload used by the browser.
func browserPackedLightLanes(t *testing.T) []string {
	t.Helper()
	body := jsFunctionBody(t, jsWebGPURendererFile, readJSWebGPURenderer(t), "sceneWebGPUPackLights")
	start := strings.Index(body, "out.set([")
	if start < 0 {
		t.Fatal("light packer lost its bulk upload")
	}
	body = body[start+len("out.set(["):]
	end := strings.Index(body, "], b);")
	if end < 0 {
		t.Fatal("light packer lost its base offset")
	}
	body = body[:end]
	var lanes []string
	depth, start := 0, 0
	for i, r := range body {
		switch r {
		case '(':
			depth++
		case ')':
			depth--
		case ',':
			if depth == 0 {
				lanes = append(lanes, strings.TrimSpace(body[start:i]))
				start = i + 1
			}
		}
	}
	if strings.TrimSpace(body[start:]) != "" {
		lanes = append(lanes, strings.TrimSpace(body[start:]))
	}
	if len(lanes) != 20 {
		t.Fatalf("light packer has %d common lanes, want 20", len(lanes))
	}
	if !strings.Contains(body, "sn(") || !strings.Contains(jsFunctionBody(t, jsWebGPURendererFile, readJSWebGPURenderer(t), "sceneWebGPUPackLights"), "sn = sceneNumber") {
		t.Fatal("light numeric alias changed")
	}
	return lanes
}

func TestLightPackingDefaultsMatchTheBrowser(t *testing.T) {
	packed, shadowIndex := resolveSceneLights(&engine.RenderBundle{
		Lights: []engine.RenderLight{{Kind: "point"}},
	}, nil)
	if len(packed) != 1 {
		t.Fatalf("resolveSceneLights packed %d lights for one authored light", len(packed))
	}
	if shadowIndex != -1 {
		t.Errorf("shadow index = %d for a scene with no directional light, want -1", shadowIndex)
	}
	for _, row := range []struct {
		name  string
		index int
		want  float32
		js    string
	}{
		{"direction x", 4, 0, "sn(light.directionX, 0)"},
		{"direction y", 5, -1, "sn(light.directionY, -1)"},
		{"direction z", 6, 0, "sn(light.directionZ, 0)"},
		{"intensity", 7, 1, "sn(light.intensity, 1)"},
		{"decay", 12, 2, "sn(light.decay, 2)"},
		{"shadow bias", 13, 0.005, "sn(light.shadowBias, 0.005)"},
		{"cone angle", 15, 0, "sn(light.angle, 0)"},
		{"penumbra", 19, 0, "clamp01(sn(light.penumbra, 0))"},
	} {
		if got := packed[0][row.index]; got != row.want {
			t.Errorf("resolveSceneLights substitutes %s = %g for an unset field, want %g", row.name, got, row.want)
		}
		if js := browserPackedLightLanes(t)[row.index]; js != row.js {
			t.Errorf("%s no longer substitutes the same %s default:\n  %s\nengine.RenderBundle omits a zero field, so the two defaults have to match.",
				jsWebGPURendererFile, row.name, row.js)
		}
	}
	// An unset colour is white on both sides, and an unset ground colour is
	// black. A hemisphere light with no ground colour must darken downward.
	if packed[0][8] != 1 || packed[0][9] != 1 || packed[0][10] != 1 {
		t.Errorf("an unset light colour packed as %v, want white", packed[0][8:11])
	}
	if packed[0][16] != 0 || packed[0][17] != 0 || packed[0][18] != 0 {
		t.Errorf("an unset ground colour packed as %v, want black", packed[0][16:19])
	}
}

// TestLightDirectionOmitEmptyGapIsRecorded holds a wire-format gap the light
// array did not create and cannot close.
//
// engine.RenderLight tags DirectionY with omitempty. A light authored with
// direction (1, 0, 0) therefore marshals without directionY, and the browser
// packer substitutes -1 for the missing field. The native packer sees the Go
// struct, not the JSON, so it keeps 0. The same light points along +X natively
// and diagonally down in the browser.
//
// A PASS PROVES: the native packer keeps a partially zero direction, and the
// browser still substitutes -1 for an absent directionY.
//
// A PASS DOES NOT PROVE: that the gap is acceptable. It is not. Closing it
// means dropping omitempty from the three direction fields in
// engine/render_bundle.go, which changes the wire format for every backend.
func TestLightDirectionOmitEmptyGapIsRecorded(t *testing.T) {
	packed, _ := resolveSceneLights(&engine.RenderBundle{
		Lights: []engine.RenderLight{{Kind: "directional", DirectionX: 1}},
	}, nil)
	if packed[0][4] != 1 || packed[0][5] != 0 || packed[0][6] != 0 {
		t.Errorf("resolveSceneLights packed direction %v for an authored (1, 0, 0); a change here changes the size of the recorded gap", packed[0][4:7])
	}
	if browserPackedLightLanes(t)[5] != "sn(light.directionY, -1)" {
		t.Errorf("%s no longer substitutes -1 for an absent directionY; re-measure the omitempty gap", jsWebGPURendererFile)
	}
}

// TestNativeKeyLightFallbackDivergesFromTheBrowser records the one lighting
// difference the light array did not close.
//
// The native path substitutes a built-in key light when a bundle authors no
// light at all, so an unlit demo still shows a shaded body. The browser
// substitutes nothing and renders the environment dome alone. Every native
// golden frame in scene/harness/testdata depends on the fallback, and a preview
// that renders black teaches an author the renderer is broken.
//
// A PASS PROVES three things:
//
//   - The fallback fires only when the bundle authors no light at all.
//   - Its direction, colour and intensity are still the ones
//     resolveDirectionalLight substitutes, so the two agree on the same frame.
//   - The browser still bounds its loop by the authored count alone.
//
// A PASS DOES NOT PROVE: that the difference is acceptable. Closing it means
// giving the browser the same fallback.
func TestNativeKeyLightFallbackDivergesFromTheBrowser(t *testing.T) {
	packed, shadowIndex := resolveSceneLights(&engine.RenderBundle{}, nil)
	if len(packed) != 1 {
		t.Fatalf("a bundle with no lights packed %d lights, want the one fallback key light", len(packed))
	}
	if shadowIndex != 0 {
		t.Errorf("the fallback key light has shadow index %d, want 0; the cascades are fitted to its direction", shadowIndex)
	}
	dir, color, _ := resolveDirectionalLight(&engine.RenderBundle{})
	// litWGSL normalizes both scene.lightDir and every packed direction, so
	// compare the unit vectors the shader really uses. The cascade fit reads
	// scene.lightDir and the light loop reads the record; a mismatch would put
	// the shadow map on a light it was never fitted to.
	packedDir := unitVector([3]float32{packed[0][4], packed[0][5], packed[0][6]})
	fitDir := unitVector(dir)
	for i := range fitDir {
		if absDiff(packedDir[i], fitDir[i]) > 1e-6 {
			t.Errorf("fallback direction component %d is %g, and resolveDirectionalLight uses %g. The cascade fit reads one and the shader reads the other, so a mismatch puts the shadow in the wrong place.", i, packedDir[i], fitDir[i])
		}
	}
	for i := 0; i < 3; i++ {
		if got := packed[0][8+i]; got != color[i] {
			t.Errorf("fallback colour component %d is %g, want %g", i, got, color[i])
		}
	}
	if got := packed[0][7]; got != color[3] {
		t.Errorf("fallback intensity is %g, want %g", got, color[3])
	}
	// One authored light of any kind cancels the fallback, exactly as the
	// browser has no fallback at all.
	authored, _ := resolveSceneLights(&engine.RenderBundle{
		Lights: []engine.RenderLight{{Kind: "ambient", Color: "#ffffff"}},
	}, nil)
	if len(authored) != 1 || authored[0][3] != lightKindAmbient {
		t.Fatalf("a scene with one ambient light packed %d records, first kind %v; the fallback must not join an authored scene",
			len(authored), authored[0][3])
	}
	if !strings.Contains(readJSWebGPURenderer(t), "return vec2u(0u, min(frame.lightCount, arrayLength(&lights)));") {
		t.Errorf("%s no longer bounds its light loop by the authored count; re-measure the fallback gap", jsWebGPURendererFile)
	}
}

func absDiff(a, b float32) float32 {
	if a > b {
		return a - b
	}
	return b - a
}

// unitVector returns v scaled to unit length, or v unchanged when it is zero.
func unitVector(v [3]float32) [3]float32 {
	length := float32(math.Sqrt(float64(v[0]*v[0] + v[1]*v[1] + v[2]*v[2])))
	if length == 0 {
		return v
	}
	return [3]float32{v[0] / length, v[1] / length, v[2] / length}
}

// divergentTerm is one shading term the two copies already compute differently.
//
// goLine and jsLine are exact substrings of the normalized source of their own
// copy. The check fails when either line disappears, so a change on either side
// forces an update to this ledger and a fresh decision about the difference.
type divergentTerm struct {
	id      string
	effect  string // what a viewer sees today
	verdict string // which copy this audit judges correct, and why
	goLine  string
	jsLine  string
}

// litDivergentTerms records where litWGSL and WGSL_PBR_FRAGMENT already shade
// the same authored material differently.
//
// This is a ledger of open defects, not a statement that the differences are
// acceptable. Each row lists the effect and a verdict.
//
// When a fix closes a difference, delete the row and add the term to
// litSharedTerms in the same change. Do not relax a row to let a one sided fix
// pass. A row that names a term neither copy carries any more is a guard that
// stopped guarding.
var litDivergentTerms = []divergentTerm{
	// Closed rows specular-geometry-term and specular-denominator were moved to litSharedTerms (specular-visibility-correlated),
	// and so were clearcoat-lobe, clearcoat-energy, sheen-lobe, anisotropy-lobe, iridescence-lobe and volume-transmission.
	{
		// Browser WebGPU now consumes the generated assetpipe split-sum
		// radiance/irradiance/LUT products. This row remains because the native
		// renderer consumes the separate raw EnvironmentMap field and its
		// underived level-zero approximation, while browser WebGPU does not.
		// Closing it requires one transport vocabulary (preferably the generated
		// products) across native and browser, not removal of either live path.
		id:      "environment-map",
		effect:  "Both read an equirectangular Environment.EnvironmentMap with one formula. Native also lights with a cube that Go code registers, which no browser renderer can, so those scenes have no browser picture to match.",
		verdict: "Keep the registered cube. Baked image light is no longer a difference: bakedLight and multiscatter in litWGSL follow gosxImageLightFrom and gosxMultiscatter, and the baked-light rows of litSharedTerms pin them.",
		goLine:  "let cubeIBL = (cubeDiffuse + envSpecular) * scene.envParams.x * scene.envParams.z * ao;",
		jsLine:  "ambient = ibl.color * env.envIntensity;",
	},
	{
		// Both copies carry this underived factor for an equirectangular
		// image. Only the native copy has the registered cube, which also has
		// no prefiltered level to read.
		id:      "environment-specular-roughness-factor",
		effect:  "Follows from the row above. A rough native surface reflects a registered cube through a linear falloff instead of a prefiltered mip level, so a poster reads glossier than a split-sum fit would.",
		verdict: "Record only. The factor is not defensible on its own, and neither is deleting it while the cube has no prefiltered levels. It retires when a prefiltered cube and a BRDF lookup table land, which is the same work that closes the row above.",
		goLine:  "let envSpecular = textureSample(envCubeTexture, envCubeSampler, envReflect, 0).rgb * F * (1.0 - roughness * 0.65);",
		jsLine:  "var color = ambient + Lo + emission;",
	},
	{
		id:      "normal-map-tangent-basis",
		effect:  "A normal mapped surface lights differently on the two backends, most visibly on low polygon geometry.",
		verdict: "Go derives the tangent frame per pixel from screen space derivatives because its vertex format carries no tangent. The browser uses the authored vertex tangent. Neither is wrong, but the results differ. Record the gap, or add a tangent attribute to the native path.",
		goLine:  "let raw = (q1 * dy.y - q2 * dx.y) / det;",
		jsLine:  "let TBN = mat3x3f(T, B, N);",
	},
}

// TestLitWGSLKnownDivergenceFromJSWebGPU pins the recorded differences between
// render/bundle/lit.go litWGSL and 16a-scene-webgpu.js WGSL_PBR_FRAGMENT.
//
// A PASS PROVES: every recorded difference is still present, exactly as written
// down, on both sides. Nobody can change one of these terms, on either copy,
// without this test failing and forcing an update to the ledger. That is the
// point: these are open defects, and the test stops them from drifting further
// and stops them from being closed silently on one backend only.
//
// A PASS DOES NOT PROVE: that the differences are acceptable. Read the verdict
// on each row. A pass also does not prove the ledger is complete. It lists the
// differences this audit found by reading the two copies, and it covers no
// difference outside the fragment shading math.
//
// TestLitDriftGuardsDetectMutation proves this test can fail.
func TestLitWGSLKnownDivergenceFromJSWebGPU(t *testing.T) {
	goSrc, jsSrc := litShaderCopies(t)
	for _, problem := range checkDivergentTerms(litDivergentTerms, goLitWhere, goSrc, jsLitWhere, jsSrc) {
		t.Error(problem)
	}
}

// litShaderCopies returns the normalized source of both lit fragment copies.
func litShaderCopies(t *testing.T) (goSrc, jsSrc string) {
	t.Helper()
	return normalizeWGSLSyntax(litWGSL),
		normalizeWGSLSyntax(jsShaderSource(t, readJSWebGPURenderer(t), litJSFragmentName))
}

// checkSharedTerms returns one problem per violated row. It returns an empty
// slice when both copies agree on every row.
//
// The check lives apart from the test function so a self test can feed it a
// mutated copy and prove the guard fires. A guard nobody has seen fail is a
// guard nobody should trust.
func checkSharedTerms(terms []sharedTerm, goWhere, goSrc, jsWhere, jsSrc string) []string {
	var problems []string
	seen := map[string]bool{}
	for _, term := range terms {
		if seen[term.id] {
			problems = append(problems, fmt.Sprintf("the term table lists id %q twice", term.id))
			continue
		}
		seen[term.id] = true
		for _, side := range []struct {
			where   string
			src     string
			pattern string
		}{
			{goWhere, goSrc, term.goPat},
			{jsWhere, jsSrc, term.jsPat},
		} {
			values, err := findPinned(side.pattern, side.src)
			if err != nil {
				problems = append(problems, fmt.Sprintf("term %q: %s: %v\nEffect: %s\nThe expression was renamed, reshaped, or deleted. Update the pinned pattern together with the shader change.",
					term.id, side.where, err, term.effect))
				continue
			}
			for _, got := range values {
				if got == term.want {
					continue
				}
				problems = append(problems, fmt.Sprintf("term %q: %s now carries %q, pinned value is %q.\nEffect: %s\nBoth copies shade the same engine.RenderMaterial, so change both or neither.",
					term.id, side.where, got, term.want, term.effect))
			}
		}
	}
	return problems
}

// checkDivergentTerms returns one problem per ledger row whose recorded line no
// longer appears in its own copy.
func checkDivergentTerms(terms []divergentTerm, goWhere, goSrc, jsWhere, jsSrc string) []string {
	var problems []string
	seen := map[string]bool{}
	for _, term := range terms {
		if seen[term.id] {
			problems = append(problems, fmt.Sprintf("the divergence ledger lists id %q twice", term.id))
			continue
		}
		seen[term.id] = true
		if term.goLine == term.jsLine {
			problems = append(problems, fmt.Sprintf("ledger row %q records the same line on both sides, so it is not a divergence; move it to the shared table", term.id))
			continue
		}
		for _, side := range []struct {
			where string
			src   string
			line  string
		}{
			{goWhere, goSrc, term.goLine},
			{jsWhere, jsSrc, term.jsLine},
		} {
			if strings.Contains(side.src, side.line) {
				continue
			}
			problems = append(problems, fmt.Sprintf("ledger row %q: %s no longer contains the recorded line:\n  %s\nEffect on record: %s\nVerdict on record: %s\nUpdate the ledger and say whether the difference is now closed.",
				term.id, side.where, side.line, term.effect, term.verdict))
		}
	}
	return problems
}

// findPinned returns the capture text of every match of pattern in src, with
// several capture groups joined by "|". A pattern that matches nothing is an
// error, because a silent zero match is how a guard stops guarding.
func findPinned(pattern, src string) ([]string, error) {
	re, err := regexp.Compile(pattern)
	if err != nil {
		return nil, fmt.Errorf("pinned pattern %s does not compile: %w", pattern, err)
	}
	matches := re.FindAllStringSubmatch(src, -1)
	if len(matches) == 0 {
		return nil, fmt.Errorf("pinned pattern %s matches nothing", pattern)
	}
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		out = append(out, strings.Join(m[1:], "|"))
	}
	return out, nil
}

// litGuardMutation is one edit that the guards above must catch.
type litGuardMutation struct {
	name    string
	side    string // "go" or "js"
	from    string
	to      string
	wantRow string // the row id the failure must name
}

// litSharedGuardMutations are edits that break agreement between the copies.
var litSharedGuardMutations = []litGuardMutation{
	{
		name:    "native renderer stops shading a rect-area light",
		side:    "go",
		from:    "if (kind == 5u) {",
		to:      "if (kind == 6u) {",
		wantRow: "rect-area-light",
	},
	{
		name:    "browser stops shading a rect-area light",
		side:    "js",
		from:    "Lo = Lo + rectAreaLightRadiance(light, in.worldPos, N, V, frontAlbedo, roughness, metalness, F0, F90, NoV);",
		to:      "Lo = Lo + vec3f(0.0);",
		wantRow: "rect-area-light",
	},
	{
		name:    "browser drops the multiple-scattering energy",
		side:    "js",
		from:    "specular = ndfVis * fresnelSchlick(VdotH, F0, F90) * layer.energy;",
		to:      "specular = ndfVis * fresnelSchlick(VdotH, F0, F90);",
		wantRow: "specular-multiple-scattering",
	},
	{
		name:    "native renderer drops the multiple-scattering energy",
		side:    "go",
		from:    "let specular = D * G * F * energy;",
		to:      "let specular = D * G * F;",
		wantRow: "specular-multiple-scattering",
	},
	{
		name:    "native renderer drops the instance color",
		side:    "go",
		from:    "let baseColor = solid * sampled.rgb * in.instanceColor.rgb;",
		to:      "let baseColor = solid * sampled.rgb;",
		wantRow: "instance-color",
	},
	{
		name:    "browser drops the instance alpha",
		side:    "js",
		from:    "let finalOpacity = material.opacity * clamp(in.instanceColor.a, 0.0, 1.0);",
		to:      "let finalOpacity = material.opacity;",
		wantRow: "instance-alpha",
	},
	{
		name:    "native renderer drops the emission of an unlit material",
		side:    "go",
		from:    "var shown = baseColor + emissive;",
		to:      "var shown = baseColor;",
		wantRow: "unlit-color",
	},
	{
		name:    "browser drops the emission of an unlit material",
		side:    "js",
		from:    "var color = albedo + emissiveColor * emissiveStrength;",
		to:      "var color = albedo;",
		wantRow: "unlit-color",
	},
	{
		name:    "native renderer replaces the authored F0 with the fixed default",
		side:    "go",
		from:    "mix(specF0, baseColor, metalness)",
		to:      "mix(vec3f(0.04), baseColor, metalness)",
		wantRow: "dielectric-f0-authored",
	},
	{
		name:    "browser replaces the authored F0 with the fixed default",
		side:    "js",
		from:    "mix(specF0, albedo, metalness)",
		to:      "mix(vec3f(0.04), albedo, metalness)",
		wantRow: "dielectric-f0-authored",
	},
	{
		name:    "browser drops the authored F90 from the specular mix",
		side:    "js",
		from:    "var F90 = mix(specF90, 1.0, metalness);",
		to:      "var F90 = 1.0;",
		wantRow: "specular-f90-authored",
	},
	{
		name:    "native renderer drops the authored F90 from the specular mix",
		side:    "go",
		from:    "var F90 = mix(specF90, 1.0, metalness);",
		to:      "var F90 = 1.0;",
		wantRow: "specular-f90-authored",
	},
	{
		name:    "browser reverts the scalar diffuse weight to the componentwise form",
		side:    "js",
		from:    "let Fdiel = fresnelSchlick(VdotH, specF0, specF90);\nlet kD = (1.0 - max(Fdiel.x, max(Fdiel.y, Fdiel.z))) * (1.0 - metalness);",
		to:      "let kD = (vec3f(1.0) - F) * (1.0 - metalness);",
		wantRow: "diffuse-weight-scalar-dielectric",
	},
	{
		name:    "native renderer reverts the scalar diffuse weight to the componentwise form",
		side:    "go",
		from:    "let FdielL = fresnelSchlick(specF0, specF90, VdotH);\nlet kD = (1.0 - max(FdielL.x, max(FdielL.y, FdielL.z))) * (1.0 - metalness);",
		to:      "let kD = (vec3f(1.0) - F) * (1.0 - metalness);",
		wantRow: "diffuse-weight-scalar-dielectric",
	},
	{
		name:    "native renderer drops the pi normalization from the diffuse lobe",
		side:    "go",
		from:    "kD * bodyColor / 3.141592653589793",
		to:      "kD * bodyColor",
		wantRow: "lambert-diffuse-normalization",
	},
	{
		name:    "browser drops the shadow factor from the direct light term",
		side:    "js",
		from:    "Lo = Lo + lit.color * radiance * NdotL * shadowAtten;",
		to:      "Lo = Lo + lit.color * radiance * NdotL;",
		wantRow: "direct-light-composition",
	},

	// The mutations below revert one of the seven terms the audit of 2026-07-26
	// moved into litSharedTerms. The clear coat gain left that table on
	// 2026-11-09 for the clearcoat-energy ledger row, and its mutation moved
	// with it. Each one restores the exact value the native
	// copy carried before that audit. A passing run here is therefore the
	// evidence that nobody can undo one of those fixes in silence.
	{
		name:    "native renderer reverts the roughness map to the red channel",
		side:    "go",
		from:    "let roughSample = textureSample(roughnessMapTex, baseColorSampler, in.uv).g;",
		to:      "let roughSample = textureSample(roughnessMapTex, baseColorSampler, in.uv).r;",
		wantRow: "roughness-map-channel",
	},
	{
		name:    "browser moves the roughness map to the red channel",
		side:    "js",
		from:    "var roughness = material.roughness * orm.g;",
		to:      "var roughness = material.roughness * orm.r;",
		wantRow: "roughness-map-channel",
	},
	{
		name:    "native renderer reverts the metalness map to the red channel",
		side:    "go",
		from:    "let metalSample = textureSample(metalnessMapTex, baseColorSampler, in.uv).b;",
		to:      "let metalSample = textureSample(metalnessMapTex, baseColorSampler, in.uv).r;",
		wantRow: "metalness-map-channel",
	},
	{
		name:    "native renderer reverts the emissive map to a tint",
		side:    "go",
		from:    "let emissiveColor = mix(baseColor, emissiveSample, hasEmissiveMap);",
		to:      "let emissiveColor = material.emissive.rgb * mix(vec3f(1.0), emissiveSample, hasEmissiveMap);",
		wantRow: "emissive-map-replaces-colour",
	},
	{
		name:    "native renderer adds the emissive color to the map",
		side:    "go",
		from:    "emissiveSample = emissiveSample * material.emissionColor.rgb;",
		to:      "emissiveSample = emissiveSample + material.emissionColor.rgb;",
		wantRow: "emissive-color-tints-map",
	},
	{
		name:    "native renderer ignores the normal map strength",
		side:    "go",
		from:    "mapped = vec3f(mapped.xy * material.emissive.w, mapped.z);",
		to:      "mapped = vec3f(mapped.xy, mapped.z);",
		wantRow: "normal-map-strength",
	},
	{
		name:    "native renderer lets the ambient intensity gate the sky term again",
		side:    "go",
		from:    "+ scene.skyColor.rgb * hemi",
		to:      "+ scene.skyColor.rgb * hemi * scene.ambientColor.a",
		wantRow: "ambient-three-term-sum",
	},
	{
		name:    "native renderer drops the base colour from the ambient term",
		side:    "go",
		from:    "let ambient = (envDiffuse * bodyColor + ambientAround(-N.y) * thinBody) * ao;",
		to:      "let ambient = envDiffuse;",
		wantRow: "ambient-scaled-by-base-colour",
	},
	{
		name:    "native renderer reverts to uncorrelated specular visibility",
		side:    "go",
		from:    "return 0.5 / max(ggxV + ggxL, 1e-5);",
		to:      "return NdotV / (NdotV * (1.0 - 0.25) + 0.25);",
		wantRow: "specular-visibility-correlated",
	},
	{
		name:    "browser renderer alters correlated specular visibility denominator",
		side:    "js",
		from:    "return 0.5 / max(lv + ll, 0.00001);",
		to:      "return 1.0;",
		wantRow: "specular-visibility-correlated",
	},

	{
		name:    "browser reverts the clear coat to a view-facing power lobe",
		side:    "js",
		from:    "let Fc = (0.04 + 0.96 * pow(1.0 - VdotH, 5.0)) * layer.coat;",
		to:      "let Fc = pow(NoV, mix(12.0, 96.0, 1.0 - roughness)) * layer.coat;",
		wantRow: "clearcoat-lobe",
	},
	{
		name:    "native renderer reverts the clear coat to a view-facing power lobe",
		side:    "go",
		from:    "let Fc = (0.04 + 0.96 * pow(1.0 - VdotH, 5.0)) * coat;",
		to:      "let Fc = pow(NdotV, mix(12.0, 96.0, 1.0 - roughness)) * coat;",
		wantRow: "clearcoat-lobe",
	},
	{
		name:    "browser adds the clear coat on top of the base",
		side:    "js",
		from:    "return GosxLit(base * (1.0 - Fc) + coat, specOut * (1.0 - Fc) + coat);",
		to:      "return GosxLit(base + coat, specOut + coat);",
		wantRow: "clearcoat-energy",
	},
	{
		name:    "native renderer adds the clear coat on top of the base",
		side:    "go",
		from:    "directSum = directSum + lit * (1.0 - Fc) + coatLight * radiance * NdotL * shadow;",
		to:      "directSum = directSum + lit + coatLight * radiance * NdotL * shadow;",
		wantRow: "clearcoat-energy",
	},
	{
		name:    "native renderer mirrors all of the surroundings in the clear coat",
		side:    "go",
		from:    "coatEdge = (0.04 * coatDFG.x + coatDFG.y) * coat;",
		to:      "coatEdge = coat;",
		wantRow: "clearcoat-reflection",
	},

	{
		name:    "native renderer adds sheen without dimming what lies below",
		side:    "go",
		from:    "direct * (1.0 - fuzzPeak * max(fuzzShare, fuzzAlbedo(NdotL, fuzzRoughness)))",
		to:      "direct",
		wantRow: "sheen-lobe",
	},
	{
		name:    "browser adds sheen without dimming what lies below",
		side:    "js",
		from:    "let sheenScale = 1.0 - sheenPeak * max(gosxSheenAlbedo(NdotV, gosxSheenRoughness), gosxSheenAlbedo(NdotL, gosxSheenRoughness));",
		to:      "let sheenScale = 1.0;",
		wantRow: "sheen-lobe",
	},
	{
		name:    "native renderer widens the edge of fabric",
		side:    "go",
		from:    "pow(sin2h, 0.5 / alpha)",
		to:      "pow(sin2h, 0.25 / alpha)",
		wantRow: "sheen-distribution",
	},
	{
		name:    "browser drops the stretch of brushed metal",
		side:    "js",
		from:    "let at = max(mix(a, 1.0, s * s), 0.0016);",
		to:      "let at = max(a, 0.0016);",
		wantRow: "anisotropy-lobe",
	},
	{
		name:    "native renderer drops the stretch of brushed metal",
		side:    "go",
		from:    "let at = max(mix(a, 1.0, strength * strength), 0.0016);",
		to:      "let at = max(a, 0.0016);",
		wantRow: "anisotropy-lobe",
	},
	{
		name:    "native renderer mirrors a sharp image in brushed metal",
		side:    "go",
		from:    "strength * clamp(1.0 - roughness, 0.0, 1.0)",
		to:      "0.0",
		wantRow: "anisotropy-reflection",
	},
	{
		name:    "browser drops the iridescent film",
		side:    "js",
		from:    "if (iridescence > 0.0001) { F0 = mix(F0, gosxThinFilm(mix(1.0, 1.5, clamp(surfaceClearcoat, 0.0, 1.0)), material.iridescenceIOR, lobes.z, F0, NoV), iridescence); }",
		to:      "if (iridescence > 0.0001) { F0 = F0; }",
		wantRow: "iridescence-lobe",
	},
	{
		name:    "native renderer drops the iridescent film",
		side:    "go",
		from:    "F0 = mix(F0, filmReflectance(outsideIOR, F0, NdotV, thickness), iridescence);",
		to:      "F0 = F0;",
		wantRow: "iridescence-lobe",
	},
	{
		name:    "native renderer shifts the colors of a film",
		side:    "go",
		from:    "vec3f(1.6810e+06, 1.7953e+06, 2.2084e+06) * phase",
		to:      "vec3f(1.6810e+06, 1.6953e+06, 2.2084e+06) * phase",
		wantRow: "iridescence-spectrum",
	},
	{
		name:    "browser reverts volume transmission to a colour mix",
		side:    "js",
		from:    "color = color + transmission * (vec3f(1.0) - Ft) * volumeTransmission(in.worldPos, N, V, roughness, volumePathLength);",
		to:      "color = mix(color, ambient + albedo * 0.1, transmission * 0.55);",
		wantRow: "volume-transmission",
	},
	{
		name:    "native renderer drops the light behind glass",
		side:    "go",
		from:    "color = color + transmission * (vec3f(1.0) - glassEdge) * throughGlass(",
		to:      "color = mix(color, ambient, transmission); let unused = throughGlass(",
		wantRow: "volume-transmission",
	},
	// The mutations below cover the rows the scene light array added. Each one
	// breaks a light term on one backend only, which is exactly how a scene
	// starts shading differently under server side rendering than in a browser.
	{
		name:    "native renderer reads the light kind from the wrong lane",
		side:    "go",
		from:    "let kind = u32(light.position.w);",
		to:      "let kind = u32(light.direction.w);",
		wantRow: "light-kind-codes",
	},
	{
		name:    "native renderer puts a compile-time cap on the light loop",
		side:    "go",
		from:    "let lightCount = min(u32(max(scene.lightParams.x, 0.0)), arrayLength(&lights));",
		to:      "let lightCount = min(u32(max(scene.lightParams.x, 0.0)), 4u);",
		wantRow: "light-loop-is-runtime-bounded",
	},
	{
		name:    "native renderer gives an ambient light a cosine term",
		side:    "go",
		from:    "directSum = directSum + evenColor * lightColor * intensity;",
		to:      "directSum = directSum + evenColor * lightColor * intensity * NdotV;",
		wantRow: "ambient-light-is-flat",
	},
	{
		name:    "native renderer forgets the shadow on light from behind",
		side:    "go",
		from:    "* radiance * behind * shadow;",
		to:      "* radiance * behind;",
		wantRow: "diffuse-transmission-light-from-behind",
	},
	{
		name:    "browser skews the hemisphere blend across the normal range",
		side:    "js",
		from:    "let hBlend = N.y * 0.5 + 0.5;",
		to:      "let hBlend = N.y * 0.25 + 0.5;",
		wantRow: "hemisphere-light-blend",
	},
	{
		name:    "native renderer swaps the hemisphere sky and ground colours",
		side:    "go",
		from:    "mix(light.groundPenumbra.rgb, lightColor, hemiBlend)",
		to:      "mix(lightColor, light.groundPenumbra.rgb, hemiBlend)",
		wantRow: "hemisphere-light-colour-order",
	},
	{
		name:    "native renderer changes the point light window exponent",
		side:    "go",
		from:    "let ratio = clamp(1.0 - pow(dist / range, 4.0), 0.0, 1.0);",
		to:      "let ratio = clamp(1.0 - pow(dist / range, 2.0), 0.0, 1.0);",
		wantRow: "point-light-windowed-falloff",
	},
	{
		name:    "browser drops the decay from a ranged point light",
		side:    "js",
		from:    "return ratio * ratio / max(pow(distance, decay), 0.0001);",
		to:      "return ratio * ratio / max(pow(distance, decay), 0.001);",
		wantRow: "point-light-ranged-decay",
	},
	{
		name:    "native renderer raises the unranged point light floor",
		side:    "go",
		from:    "return 1.0 / max(pow(dist, decay), 0.0001);",
		to:      "return 1.0 / max(pow(dist, decay), 0.01);",
		wantRow: "point-light-decay-falloff",
	},
	{
		name:    "native renderer widens the spot inner cone",
		side:    "go",
		from:    "let innerCos = cos(angle * (1.0 - penumbra));",
		to:      "let innerCos = cos(angle * (1.0 - penumbra * 0.5));",
		wantRow: "spot-cone-angles",
	},
	{
		name:    "browser hardens the spot cone edge",
		side:    "js",
		from:    "return clamp((cosAngle - outerCos) / max(innerCos - outerCos, 0.001), 0.0, 1.0);",
		to:      "return clamp((cosAngle - outerCos) / max(innerCos - outerCos, 0.1), 0.0, 1.0);",
		wantRow: "spot-cone-clamp",
	},
	{
		name:    "native renderer drops the distance falloff from a spot light",
		side:    "go",
		from:    "attenuation = pointLightAttenuation(dist, range, decay) * cone;",
		to:      "attenuation = cone;",
		wantRow: "spot-attenuation-is-cone-times-distance",
	},
	{
		name:    "native renderer drops the attenuation from the radiance",
		side:    "go",
		from:    "let radiance = lightColor * intensity * attenuation;",
		to:      "let radiance = lightColor * intensity;",
		wantRow: "radiance-includes-attenuation",
	},
	{
		name:    "native renderer shadows every light with the one shadow map",
		side:    "go",
		from:    "if (USES_SHADOW && kind == 1u && i32(i) == shadowLightIndex)",
		to:      "if (kind == 1u)",
		wantRow: "shadow-follows-one-directional-light",
	},
}

// litDivergentGuardMutations are edits that silently close a recorded
// divergence on one backend only, or move it further apart.
var litDivergentGuardMutations = []litGuardMutation{
	{
		name:    "native renderer drops the environment-map tap to reach parity without updating the ledger",
		side:    "go",
		from:    "let cubeIBL = (cubeDiffuse + envSpecular) * scene.envParams.x * scene.envParams.z * ao;",
		to:      "let cubeIBL = vec3f(0.0);",
		wantRow: "environment-map",
	},
	{
		name:    "browser drops generated split-sum IBL without updating the ledger",
		side:    "js",
		from:    "ambient = ibl.color * env.envIntensity;",
		to:      "ambient = ibl.specular * env.envIntensity;",
		wantRow: "environment-map",
	},
	{
		name:    "native renderer replaces the underived roughness factor without updating the ledger",
		side:    "go",
		from:    "let envSpecular = textureSample(envCubeTexture, envCubeSampler, envReflect, 0).rgb * F * (1.0 - roughness * 0.65);",
		to:      "let envSpecular = textureSampleLevel(envCubeTexture, envCubeSampler, envReflect, roughness * 6.0).rgb * F;",
		wantRow: "environment-specular-roughness-factor",
	},
	{
		name:    "native renderer adopts an authored tangent basis without updating the ledger",
		side:    "go",
		from:    "let raw = (q1 * dy.y - q2 * dx.y) / det;",
		to:      "let raw = in.tangent.xyz;",
		wantRow: "normal-map-tangent-basis",
	},
}

// TestLitDriftGuardsDetectMutation proves the two guards above can fail.
//
// It first confirms both guards pass on the shipped sources. It then applies one
// edit at a time to a copy held in memory and confirms the matching guard
// reports a problem that names the affected row. No file changes.
//
// An audit of this repository found eighteen tests that passed while proving
// nothing. This test is the evidence that the lit drift guards are not the
// nineteenth.
func TestLitDriftGuardsDetectMutation(t *testing.T) {
	goSrc, jsSrc := litShaderCopies(t)

	if problems := checkSharedTerms(litSharedTerms, goLitWhere, goSrc, jsLitWhere, jsSrc); len(problems) != 0 {
		t.Fatalf("the shared term table must pass on the shipped sources before the mutation check means anything; got %d problems:\n%s", len(problems), strings.Join(problems, "\n"))
	}
	if problems := checkDivergentTerms(litDivergentTerms, goLitWhere, goSrc, jsLitWhere, jsSrc); len(problems) != 0 {
		t.Fatalf("the divergence ledger must pass on the shipped sources before the mutation check means anything; got %d problems:\n%s", len(problems), strings.Join(problems, "\n"))
	}

	t.Run("shared", func(t *testing.T) {
		for _, mut := range litSharedGuardMutations {
			t.Run(mut.name, func(t *testing.T) {
				mutGo, mutJS := applyLitMutation(t, mut, goSrc, jsSrc)
				assertProblemNamesRow(t, checkSharedTerms(litSharedTerms, goLitWhere, mutGo, jsLitWhere, mutJS), mut)
			})
		}
	})

	t.Run("divergent", func(t *testing.T) {
		for _, mut := range litDivergentGuardMutations {
			t.Run(mut.name, func(t *testing.T) {
				mutGo, mutJS := applyLitMutation(t, mut, goSrc, jsSrc)
				assertProblemNamesRow(t, checkDivergentTerms(litDivergentTerms, goLitWhere, mutGo, jsLitWhere, mutJS), mut)
			})
		}
	})
}

// applyLitMutation returns the two copies with one edit applied to one of them.
// It fails when the text to edit is absent, because then the mutation would
// prove nothing.
func applyLitMutation(t *testing.T, mut litGuardMutation, goSrc, jsSrc string) (string, string) {
	t.Helper()
	switch mut.side {
	case "go":
		if !strings.Contains(goSrc, mut.from) {
			t.Fatalf("mutation %q cannot apply: %s does not contain %q", mut.name, goLitWhere, mut.from)
		}
		return strings.Replace(goSrc, mut.from, mut.to, 1), jsSrc
	case "js":
		if !strings.Contains(jsSrc, mut.from) {
			t.Fatalf("mutation %q cannot apply: %s does not contain %q", mut.name, jsLitWhere, mut.from)
		}
		return goSrc, strings.Replace(jsSrc, mut.from, mut.to, 1)
	default:
		t.Fatalf("mutation %q has side %q; use \"go\" or \"js\"", mut.name, mut.side)
		return goSrc, jsSrc
	}
}

// assertProblemNamesRow fails when the guard stayed silent, or when it
// complained about a row other than the mutated one.
func assertProblemNamesRow(t *testing.T, problems []string, mut litGuardMutation) {
	t.Helper()
	if len(problems) == 0 {
		t.Fatalf("mutation %q produced no problem; the guard does not cover row %q", mut.name, mut.wantRow)
	}
	for _, problem := range problems {
		if strings.Contains(problem, mut.wantRow) {
			return
		}
	}
	t.Fatalf("mutation %q produced problems, but none names row %q:\n%s", mut.name, mut.wantRow, strings.Join(problems, "\n"))
}
