package bundle

import (
	"fmt"
	"math"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/internal/litmaps"
)

// materialFingerprint is the hashable identity of a material as seen by the
// GPU side of the renderer. Two InstancedMesh entries with the same
// fingerprint share a single uniform buffer + bind group; subsequent frames
// with the same bundle reuse both without re-uploading.
type materialFingerprint struct {
	// baseColor packs to vec4 (rgba). Stored as quantized uint16
	// so the type stays comparable with == and usable as a map key.
	baseColorR, baseColorG, baseColorB, opacity uint16
	alphaCutoff                                 float32
	metalness, roughness                        uint16
	clearcoat, sheen, transmission, iridescence uint16
	anisotropy                                  int16
	// dielectricF0 is the exact float32 F0 derived from the authored IOR. It
	// deliberately bypasses quantize(): the 1/1024 lattice would move the
	// default 0.04 to a different bit pattern, and an authored F0 of exactly
	// zero (IOR 1) must stay distinct from "lane never written".
	dielectricF0 float32
	// Effective dielectric specular terms after the authored specular
	// intensity and linear RGB colour are applied: specF0R/G/B is the
	// per-channel F0 and specF90 the F90 term (= intensity). These are exact
	// float32 values on purpose — like dielectricF0, quantizing them to the
	// 1/1024 lattice would move the default bit patterns and collapse the
	// "lane never written" vs "explicitly zero" distinction.
	specF0R, specF0G, specF0B       float32
	specF90                         float32
	emissiveR, emissiveG, emissiveB uint16
	emissiveStrength                uint16
	// emissionColor is the authored emissive color with 1 in the last lane, or
	// zero when the material emits its base color or its emissive map.
	emissionColor [4]float32
	// normalScale scales the tilt of the normal map.
	normalScale float32
	// rim is the light at the silhouette, linear and times its strength, and its power.
	rim [4]float32
	// specularAA is the variance and the threshold of the highlight filter.
	specularAA [2]float32
	// coatRoughness is the roughness of the clear coat, or zero without one.
	coatRoughness float32
	// stretchTurn is the angle of the stretched highlight, in radians.
	stretchTurn float32
	// sheen is the fabric layer: a linear color times its strength, and its roughness.
	sheenLayer [4]float32
	// film is the refractive index and thickness in nanometers of an iridescent
	// film, or zero without one.
	film [2]float32
	// glass and glassColor are the inside of a glass body, see glassVolume, or zero
	// when no light passes through.
	glass      [4]float32
	glassColor [3]float32
	// thin is the color of the light that shines through a thin surface and its share,
	// or zero without one.
	thin [4]float32
	// layerMaps joins the maps of the layers above and of the glass, see layerMaps.
	layerMaps       string
	coatNormalScale float32
	filmLeast       float32 // the thickness where its map is black
	// layerMask is zero in a key. It tells the shader which layer maps were read.
	layerMask uint32
	// textureURL: "" means no texture; the fallback 1×1 white is bound so
	// the bind group layout stays static.
	textureURL string
	// normalURL: "" means no normal map; the shader keeps the interpolated
	// geometric normal and ignores the bound fallback texture.
	normalURL string
	// roughnessURL / metalnessURL / emissiveURL: separate glTF map slots.
	// litWGSL samples roughness from green and metalness from blue, the
	// channels glTF 2.0 defines, and multiplies each one against the scalar
	// factor in pbrParams. The emissive map replaces the emissive colour, it
	// does not tint it. Empty means the 1x1 white fallback, which leaves the
	// flat factor unchanged.
	roughnessURL                           string
	metalnessURL                           string
	emissiveURL                            string
	occlusionURL, heightURL                string
	specularIntensityURL, specularColorURL string
	mapFlags                               uint32
	occlusionStrength, parallaxScale       float32
	// F0 before clamping, for multiplying a texture into an HDR tint.
	specularMapF0 [3]float32
	// useVertexColor = 1 when the renderer should mix in the per-vertex color
	// as baseColor. Unlit-fallback legacy primitives (cube/plane/sphere)
	// set this; explicit RenderMaterial entries clear it.
	useVertexColor bool
	// look holds the lookBlended, lookUnlit and lookAdditive flags.
	look uint8
	// subsurface is the strength of the light that spreads under the surface.
	subsurface uint8
}

// The look flags match the LOOK_ constants of litWGSL.
const (
	// lookBlended marks a material that the browser draws in its alpha or
	// additive pass: after the opaque ones, both sides, without depth writes.
	// Only then does the alpha of an instance color show.
	lookBlended uint8 = 1 << iota
	// lookUnlit marks a material that shows its color without light.
	lookUnlit
	// lookAdditive adds the material to what lies behind it. It comes with
	// lookBlended.
	lookAdditive
	// lookDoubleSided keeps the back faces of an opaque material, in the picture
	// and in the shadow maps.
	lookDoubleSided
	// lookNoShadow keeps every shadow off a mesh. It comes from the mesh, not from
	// its material, see receiving.
	lookNoShadow
	// lookGlass marks a material that shows the scene behind it.
	lookGlass
)

// receiving returns the fingerprint for a mesh with this ReceiveShadow. An unlit
// material shows no shadow, so it needs no second set of resources.
func (fp materialFingerprint) receiving(shadow bool) materialFingerprint {
	if !shadow && fp.look&lookUnlit == 0 {
		fp.look |= lookNoShadow
	}
	return fp
}

func (fp *materialFingerprint) blended() bool { return fp.look&lookBlended != 0 }

// materialLook resolves the pass and the shading of a material by the rules of
// normalizeSceneMaterialRenderPass in the browser runtime.
func materialLook(mat engine.RenderMaterial, opacity float32) uint8 {
	kind := strings.ToLower(strings.TrimSpace(mat.Kind))
	var look uint8
	if mat.Unlit || kind == "flat" {
		look = lookUnlit
	}
	pass := materialPassName(mat.RenderPass)
	if isGlass(&mat) {
		look |= lookGlass
		if pass != surfacePassAdditive {
			pass = surfacePassAlpha
		}
	}
	if pass == "" {
		pass = materialPassName(mat.BlendMode)
	}
	if pass == "" {
		switch {
		case kind == "glow":
			pass = surfacePassAdditive
		case kind == "ghost" || kind == "glass":
			pass = surfacePassAlpha
		case mat.AlphaCutoff <= 0 && opacity < 0.999:
			pass = surfacePassAlpha
		}
	}
	switch pass {
	case surfacePassAlpha:
		look |= lookBlended
	case surfacePassAdditive:
		look |= lookBlended | lookAdditive
	}
	if mat.DoubleSided {
		look |= lookDoubleSided
	}
	return look
}

// materialPassName resolves the names that the browser accepts for a blend mode
// or a render pass. An unknown name gives "".
func materialPassName(name string) string {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "opaque", "solid":
		return surfacePassOpaque
	case "alpha", "transparent", "translucent":
		return surfacePassAlpha
	case "add", "additive", "glow", "emissive":
		return surfacePassAdditive
	}
	return ""
}

// materialResources holds the GPU-side material record.
type materialResources struct {
	buf               gpu.Buffer
	bindGroup         gpu.BindGroup
	skinnedBindGroup  gpu.BindGroup
	shadowMask        gpu.BindGroup
	surfaceBindGroups map[string]gpu.BindGroup
}

// materialUniformSize is the std140-aligned size of the WGSL Material struct.
// Sixteen vec4 records = 256 bytes (baseColor + pbrParams + emissive + two
// texture-flag vectors + two physical-material vectors + specularParams +
// emissionColor + rimLight + specularAA + sheen + film + glass + glassColor).
const materialUniformSize = 256

// resolveMaterialFingerprint picks the effective material for one instanced
// mesh. Lookup prefers materials[MaterialIndex]; out-of-range or missing
// indices fall back to a sensible vertex-color default so legacy primitives
// still render lit.
//
// The parameter is the material slice, not the whole bundle. A RenderBundle is
// 864 bytes and a RenderInstancedMesh is 296 bytes, and the previous signature
// copied both on every call. prepareMeshStates calls this once per mesh per
// frame, so at a thousand meshes the copies alone cost more than the work.
func resolveMaterialFingerprint(materials []engine.RenderMaterial, materialIndex int) materialFingerprint {
	if materialIndex < 0 || materialIndex >= len(materials) {
		return defaultVertexColorMaterial()
	}
	return materialFromRender(materials[materialIndex])
}

// materialFingerprintMemo holds one fingerprint per bundle material index for
// the frame in progress. resolveMaterialFingerprint parses a CSS colour string
// and quantizes fifteen floats, and prepareMeshStates used to repeat that for
// every mesh. Scenes normally share a handful of materials across many meshes,
// so the repeat was the largest single cost in a high-mesh-count frame: a CPU
// profile of a 1000-mesh frame put 26 percent of all samples in that one
// function.
//
// The memo lives for one frame. Materials may change between frames, and
// engine.RenderMaterial holds maps, so it cannot be compared with == to detect
// that. Rebuilding once per material per frame is cheap and always correct.
type materialFingerprintMemo struct {
	fps   []materialFingerprint
	valid []bool
}

// reset sizes the memo for a bundle with count materials and marks every slot
// stale. The slices only grow, so a steady-state frame allocates nothing.
func (m *materialFingerprintMemo) reset(count int) {
	if cap(m.fps) < count {
		m.fps = make([]materialFingerprint, count)
		m.valid = make([]bool, count)
	}
	m.fps = m.fps[:count]
	m.valid = m.valid[:count]
	clear(m.valid)
}

// lookup returns the fingerprint for one material index, computing it on first
// request in the frame and reusing it afterwards.
func (m *materialFingerprintMemo) lookup(materials []engine.RenderMaterial, materialIndex int) materialFingerprint {
	if materialIndex < 0 || materialIndex >= len(m.valid) {
		// Out of range indices take the default, which costs no parsing.
		return resolveMaterialFingerprint(materials, materialIndex)
	}
	if m.valid[materialIndex] {
		return m.fps[materialIndex]
	}
	fp := resolveMaterialFingerprint(materials, materialIndex)
	m.fps[materialIndex] = fp
	m.valid[materialIndex] = true
	return fp
}

func defaultVertexColorMaterial() materialFingerprint {
	return materialFingerprint{
		baseColorR:       quantize(0.8),
		baseColorG:       quantize(0.8),
		baseColorB:       quantize(0.8),
		opacity:          quantize(1),
		metalness:        quantize(0.0),
		roughness:        quantize(0.6),
		clearcoat:        0,
		sheen:            0,
		transmission:     0,
		iridescence:      0,
		anisotropy:       0,
		dielectricF0:     defaultDielectricF0,
		specF0R:          defaultDielectricF0,
		specF0G:          defaultDielectricF0,
		specF0B:          defaultDielectricF0,
		specF90:          1,
		emissiveR:        0,
		emissiveG:        0,
		emissiveB:        0,
		emissiveStrength: 0,
		normalScale:      1,
		useVertexColor:   true,
	}
}

// defaultDielectricF0 is the F0 of the default IOR 1.5, kept as the exact
// float32 the shaders have always used so a material with no authored IOR
// renders bit-identically to one authored before the field existed.
const defaultDielectricF0 = float32(0.04)

// dielectricF0FromIOR converts an authored index of refraction to the
// normal-incidence reflectance F0 = ((ior-1)/(ior+1))^2. The computation runs
// in float64 so math.MaxFloat64 cannot overflow the float32 lane. ok is false
// when the value must fall back to the default: non-finite, negative, or
// strictly between 0 and 1. An explicit zero is valid and yields F0 = 1; an
// IOR of exactly one yields F0 = 0 and must survive as zero, never be
// re-defaulted on read.
func dielectricF0FromIOR(ior float64) (f0 float64, ok bool) {
	if math.IsNaN(ior) || math.IsInf(ior, 0) {
		return 0, false
	}
	if ior < 1 && ior != 0 {
		return 0, false
	}
	if ior == 0 {
		return 1, true
	}
	t := (ior - 1) / (ior + 1)
	return float64(t * t), true
}

func materialFromRender(mat engine.RenderMaterial) materialFingerprint {
	base := parseCSSColor(mat.Color, [3]float32{0.8, 0.8, 0.8})
	opacity := materialOpacity(mat)
	metal := float32(mat.Metalness)
	rough := float32(mat.Roughness)
	if rough <= 0 {
		// 0 roughness mirrors to a near-perfect mirror. Clamp unspecified
		// materials to a practical default while preserving explicit values.
		rough = 0.4
	}
	// RenderMaterial.Emissive is a scalar strength in the bundle schema, so the
	// emissive colour has to come from somewhere else. Both browser renderers
	// colour it already sampled, and lets an emissive map replace it. The
	// reserved emissive RGB lanes hold unclamped F0 when a tint map is bound.
	emissiveStrength := float32(mat.Emissive)
	// Authored dielectric F0 from the optional IOR. Computed in float64 and
	// cast once, with the default 0.04 for nil, non-finite, negative, or
	// sub-unity values other than an explicit zero. The float64 value feeds the
	// effective specular computation below so an HDR colour cannot overflow on
	// the way to the clamp; only the final lane is float32.
	dielectricF0 := 0.04
	if mat.IOR != nil {
		if f0, ok := dielectricF0FromIOR(*mat.IOR); ok {
			dielectricF0 = f0
		}
	}
	specF0, specF90 := effectiveDielectricSpecular(mat, dielectricF0)
	var cutoff float32
	if mat.AlphaCutoff > 0 {
		// Values above one reject all fragments. Preserve that distinction
		// even when the input rounds down to one in float32.
		cutoff = float32(mat.AlphaCutoff)
		if mat.AlphaCutoff > 1 {
			cutoff = 2
		}
	}
	fp := materialFingerprint{
		alphaCutoff:      cutoff,
		baseColorR:       quantize(base[0]),
		baseColorG:       quantize(base[1]),
		baseColorB:       quantize(base[2]),
		opacity:          quantize(opacity),
		metalness:        quantize(metal),
		roughness:        quantize(rough),
		clearcoat:        quantize(clamp01f(float32(mat.Clearcoat))),
		sheen:            quantize(clamp01f(float32(mat.Sheen))),
		transmission:     quantize(clamp01f(float32(mat.Transmission))),
		iridescence:      quantize(clamp01f(float32(mat.Iridescence))),
		anisotropy:       quantizeSignedUnit(float32(mat.Anisotropy)),
		dielectricF0:     float32(dielectricF0),
		specF0R:          specF0[0],
		specF0G:          specF0[1],
		specF0B:          specF0[2],
		specF90:          specF90,
		emissiveR:        quantize(base[0]),
		emissiveG:        quantize(base[1]),
		emissiveB:        quantize(base[2]),
		emissiveStrength: quantize(emissiveStrength),
		normalScale:      1,
		textureURL:       mat.Texture,
		normalURL:        mat.NormalMap,
		roughnessURL:     mat.RoughnessMap,
		metalnessURL:     mat.MetalnessMap,
		emissiveURL:      mat.EmissiveMap,
		useVertexColor:   false,
		look:             materialLook(mat, opacity),
		subsurface:       uint8(math.Round(min(max(mat.Subsurface, 0), 1) * 255)),
	}
	if mat.NormalScale != nil {
		if scale := *mat.NormalScale; math.Abs(scale) <= math.MaxFloat32 {
			fp.normalScale = float32(scale)
		}
	}
	if c := mat.EmissiveColor; c != nil {
		if color := [4]float32{float32(c[0]), float32(c[1]), float32(c[2]), 1}; validEmissionColor(color) {
			fp.emissionColor = color
		}
	}
	fp.rim = rimLight(mat)
	fp.sheenLayer = sheenLayer(mat)
	if fp.anisotropy != 0 {
		turn := mat.AnisotropyRotation
		if fp.anisotropy < 0 {
			// A negative strength stretches the other way.
			turn += math.Pi / 2
		}
		if turn = math.Remainder(turn, 2*math.Pi); !math.IsNaN(turn) {
			fp.stretchTurn = float32(turn)
		}
	}
	if fp.iridescence > 0 {
		fp.film = [2]float32{1.3, 400}
		if ior := mat.IridescenceIOR; ior != nil {
			fp.film[0] = float32(min(max(*ior, 1), 100))
		}
		if thickness := mat.IridescenceThicknessMax; thickness != nil {
			fp.film[1] = float32(min(max(*thickness, 0), 1e6))
		}
		fp.filmLeast = 100
		if thickness := mat.IridescenceThicknessMin; thickness != nil {
			fp.filmLeast = float32(min(max(*thickness, 0), 1e6))
		}
	}
	if fp.transmission > 0 {
		fp.glass, fp.glassColor = glassVolume(&mat)
	}
	if share := clamp01f(float32(mat.DiffuseTransmission)); share > 0 {
		fp.thin = [4]float32{1, 1, 1, share}
		if color := mat.DiffuseTransmissionColor; color != nil {
			for i, channel := range color {
				if !math.IsNaN(channel) {
					fp.thin[i] = clamp01f(float32(channel))
				}
			}
		}
	}
	if fp.clearcoat > 0 && mat.ClearcoatRoughness > 0 {
		fp.coatRoughness = float32(min(mat.ClearcoatRoughness, 1))
	}
	if fp.layerMaps = layerMaps(&mat, &fp); fp.layerMaps != "" {
		fp.coatNormalScale = 1
		if scale := mat.ClearcoatNormalScale; scale != nil && math.Abs(*scale) <= math.MaxFloat32 {
			fp.coatNormalScale = float32(*scale)
		}
	}
	if mat.SpecularAAVariance > 0 && mat.SpecularAAThreshold > 0 {
		fp.specularAA = [2]float32{float32(min(mat.SpecularAAVariance, 1)), float32(min(mat.SpecularAAThreshold, 1))}
	}
	if mat.ORMMap != "" {
		fp.mapFlags |= litmaps.ORM
		fp.roughnessURL = mat.ORMMap
		fp.metalnessURL = ""
	} else if mat.OcclusionMap != "" {
		fp.mapFlags |= litmaps.Occlusion
		fp.occlusionURL = mat.OcclusionMap
	}
	if fp.mapFlags&(litmaps.ORM|litmaps.Occlusion) != 0 {
		fp.occlusionStrength = 1
		if s := mat.OcclusionStrength; s != nil && *s >= 0 && *s <= 1 {
			fp.occlusionStrength = float32(*s)
		}
	}
	if scale := mat.ParallaxScale; scale > 0 && !math.IsInf(scale, 0) && (mat.HeightMap != "" || mat.ORMMap != "") {
		fp.parallaxScale = float32(min(litmaps.MaxScale, scale))
		if mat.HeightMap != "" {
			fp.mapFlags |= litmaps.Height
			fp.heightURL = mat.HeightMap
		}
	}
	if mat.SpecularColorMap != "" {
		fp.mapFlags |= litmaps.SpecularColor
		fp.specularColorURL = mat.SpecularColorMap
		for i, channel := range specularTint(mat) {
			// Apply the texel before the physical clamp. Even the lightest
			// nonzero byte in a colour map saturates above MaxFloat32.
			fp.specularMapF0[i] = float32(min(dielectricF0*channel, math.MaxFloat32))
		}
	}
	if mat.SpecularIntensityMap != "" {
		if mat.SpecularIntensityMap == mat.SpecularColorMap {
			fp.mapFlags |= litmaps.SharedSpecular
		} else {
			fp.mapFlags |= litmaps.SpecularIntensity
			fp.specularIntensityURL = mat.SpecularIntensityMap
		}
	}
	return fp
}

// rimLight packs the rim of a material, or returns zero without one. The browser
// takes white for a color that it cannot use, and a power of 2 for none.
func rimLight(mat engine.RenderMaterial) (rim [4]float32) {
	strength := float32(mat.RimStrength)
	if !(strength > 0.0001 && strength <= math.MaxFloat32) {
		return rim
	}
	color := [3]float64{1, 1, 1}
	if c := mat.RimColor; c != nil && c[0] >= 0 && c[1] >= 0 && c[2] >= 0 && max(c[0], c[1], c[2]) <= math.MaxFloat32 {
		color = *c
	}
	for i, channel := range color {
		rim[i] = min(float32(channel)*strength, math.MaxFloat32)
	}
	rim[3] = 2
	if power := float32(mat.RimPower); power != 0 && !math.IsNaN(float64(power)) && !math.IsInf(float64(power), 0) {
		rim[3] = max(power, 0.0001)
	}
	return rim
}

// sheenLayer returns zeros for a material without sheen. A color or a color map alone
// counts as full sheen, as in the browser.
func sheenLayer(mat engine.RenderMaterial) (layer [4]float32) {
	strength := clamp01f(float32(mat.Sheen))
	color := [3]float64{1, 1, 1}
	if c := mat.SheenColor; c != nil && c[0] >= 0 && c[1] >= 0 && c[2] >= 0 && max(c[0], c[1], c[2]) <= math.MaxFloat32 {
		color = *c
		if strength == 0 {
			strength = 1
		}
	}
	if strength == 0 && strings.TrimSpace(mat.SheenColorMap) != "" {
		strength = 1
	}
	if strength == 0 {
		return layer
	}
	for i, channel := range color {
		layer[i] = float32(channel) * strength
	}
	layer[3] = 0.5
	if strings.TrimSpace(mat.SheenRoughnessMap) != "" {
		layer[3] = 1
	}
	if r := mat.SheenRoughness; r != nil && *r == *r {
		layer[3] = clamp01f(float32(*r))
	}
	return layer
}

// effectiveDielectricSpecular folds the authored specular intensity and
// linear RGB colour into the IOR-derived dielectric F0:
//
//	F0_rgb = min(f0 * color, 1) * intensity
//	F90    = intensity
//
// A nil intensity means 1; a finite [0,1] value is honoured verbatim,
// including an explicit zero. Anything else (non-finite, negative, >1) falls
// back to 1. A nil colour means linear white; a finite non-negative RGB is
// honoured verbatim, including zero and HDR values above 1. An invalid vector
// (any NaN, Inf, or negative channel) falls back to white. The clamp runs
// BEFORE the intensity multiply, and everything is computed in float64 so a
// colour at math.MaxFloat64 cannot overflow before the clamp; an IOR of 1
// (f0 = 0) yields exact zeros, never NaN.
func effectiveDielectricSpecular(mat engine.RenderMaterial, f0 float64) ([3]float32, float32) {
	intensity := 1.0
	if mat.SpecularIntensity != nil {
		v := *mat.SpecularIntensity
		if !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 && v <= 1 {
			intensity = v
		}
	}
	color := specularTint(mat)
	var out [3]float32
	for i := range out {
		out[i] = float32(math.Min(float64(f0*color[i]), 1) * intensity)
	}
	return out, float32(intensity)
}

func specularTint(mat engine.RenderMaterial) [3]float64 {
	color := [3]float64{1, 1, 1}
	if mat.SpecularColor != nil {
		c := *mat.SpecularColor
		valid := true
		for _, ch := range c {
			if math.IsNaN(ch) || math.IsInf(ch, 0) || ch < 0 {
				valid = false
				break
			}
		}
		if valid {
			color = c
		}
	}
	return color
}

// explicitlyTransparent reports whether the material names a transparent pass.
func explicitlyTransparent(mat engine.RenderMaterial) bool {
	mode, pass := materialPassName(mat.BlendMode), materialPassName(mat.RenderPass)
	return mode == surfacePassAlpha || mode == surfacePassAdditive || pass == surfacePassAlpha || pass == surfacePassAdditive
}

func materialOpacity(mat engine.RenderMaterial) float32 {
	if mat.Opacity <= 0 && !explicitlyTransparent(mat) {
		return 1
	}
	opacity := float32(mat.Opacity)
	if opacity < 0 {
		return 0
	}
	if opacity > 1 {
		return 1
	}
	return opacity
}

// quantize folds a float in a reasonable range ([0, 4]) down to a uint16 for
// the fingerprint key. 1/1024 LSB is precise enough for the cache to reject
// visually-different materials without over-fragmenting on FP rounding.
func quantize(v float32) uint16 {
	if v < 0 {
		v = 0
	}
	if v > 4 {
		v = 4
	}
	return uint16(v * 1024)
}

func dequantize(u uint16) float32 { return float32(u) / 1024 }

func clamp01f(v float32) float32 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func quantizeSignedUnit(v float32) int16 {
	if v < -1 {
		v = -1
	}
	if v > 1 {
		v = 1
	}
	return int16(v * 1024)
}

func dequantizeSignedUnit(v int16) float32 { return float32(v) / 1024 }

// ensureMaterial vends a (uniform-buffer, bind-group) pair for this
// fingerprint, creating + uploading on cache miss. The bind group includes
// the material uniform buffer, base-color texture view, normal-map texture
// view, and shared color sampler — WebGPU bind-group layouts are fixed, so
// unspecified texture URLs fall back to the 1×1 white texture.
func (r *Renderer) ensureMaterial(fp materialFingerprint) (*materialResources, error) {
	if r.litMaterialLayout == nil {
		return nil, fmt.Errorf("bundle: material layout not built")
	}
	if cached, ok := r.materialCache[fp]; ok {
		return cached, nil
	}
	buf, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  materialUniformSize,
		Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
		Label: "bundle.material.uniform",
	})
	if err != nil {
		return nil, fmt.Errorf("bundle: create material buffer: %w", err)
	}
	upload := fp
	if r.srgbColors {
		upload.baseColorR = linearizeSRGB16(fp.baseColorR)
		upload.baseColorG = linearizeSRGB16(fp.baseColorG)
		upload.baseColorB = linearizeSRGB16(fp.baseColorB)
	}
	textures, err := r.materialTextures(fp)
	if err != nil {
		buf.Destroy()
		return nil, err
	}
	upload.layerMask = textures.layers.mask
	r.device.Queue().WriteBuffer(buf, 0, materialUniformBytes(upload))
	rigidLayout, skinnedLayout := r.litMaterialLayout, r.skinnedLitMaterialLayout
	if fp.blended() {
		// Each pipeline has a layout of its own, and only the blended pair draws
		// this material.
		if err := r.ensureBlendedPipelines(); err != nil {
			buf.Destroy()
			return nil, err
		}
		rigidLayout = r.blended.rigid.GetBindGroupLayout(1)
		skinnedLayout = r.blended.skinned.GetBindGroupLayout(1)
	}
	bg, err := r.createMaterialBindGroup(rigidLayout, buf, &textures, "bundle.material.bindgroup")
	if err != nil {
		buf.Destroy()
		return nil, fmt.Errorf("bundle: create material bind group: %w", err)
	}
	skinnedBG, err := r.createMaterialBindGroup(skinnedLayout, buf, &textures, "bundle.material.skinned.bindgroup")
	if err != nil {
		buf.Destroy()
		bg.Destroy()
		return nil, fmt.Errorf("bundle: create skinned material bind group: %w", err)
	}
	res := &materialResources{buf: buf, bindGroup: bg, skinnedBindGroup: skinnedBG, surfaceBindGroups: make(map[string]gpu.BindGroup)}
	if (fp.alphaCutoff > 0 || fp.look&lookDoubleSided != 0) && r.shadowPipeline != nil {
		res.shadowMask, err = r.newShadowMask(buf, textures.maps[0].view)
		if err != nil {
			skinnedBG.Destroy()
			bg.Destroy()
			buf.Destroy()
			return nil, fmt.Errorf("bundle: create shadow mask: %w", err)
		}
	}
	r.materialCache[fp] = res
	return res, nil
}

func (r *Renderer) materialTextures(fp materialFingerprint) (textures materialTextureSet, err error) {
	// All absent maps share the existing white fallback. Color and data
	// views of the same file must retain their distinct transfer functions.
	sources := [...]struct {
		url    string
		linear bool
		label  string
	}{
		{fp.textureURL, false, "material texture"},
		{fp.normalURL, true, "material normal map"},
		{fp.roughnessURL, true, "roughness map"},
		{fp.metalnessURL, true, "metalness map"},
		{fp.emissiveURL, false, "emissive map"},
		{fp.occlusionURL, true, "occlusion map"},
		{fp.heightURL, true, "height map"},
		{fp.specularIntensityURL, true, "specular intensity map"},
		{fp.specularColorURL, false, "specular color map"},
	}
	for i, source := range sources {
		if textures.maps[i], err = r.ensureMaterialTexture(source.url, source.linear); err != nil {
			return textures, fmt.Errorf("bundle: resolve %s: %w", source.label, err)
		}
	}
	textures.layers, err = r.ensureLayerMaps(fp.layerMaps)
	return textures, err
}

// materialTextureSet holds the textures of group 1.
type materialTextureSet struct {
	maps   [9]*textureResources
	layers *layerMapStack
}

func (r *Renderer) createMaterialBindGroup(layout gpu.BindGroupLayout, buf gpu.Buffer, textures *materialTextureSet, label string) (gpu.BindGroup, error) {
	return r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: layout,
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: buf, Size: materialUniformSize},
			{Binding: 1, TextureView: textures.maps[0].view},
			{Binding: 2, Sampler: r.materialSampler},
			{Binding: 3, TextureView: textures.maps[1].view},
			{Binding: 4, Sampler: r.materialSampler},
			{Binding: 5, TextureView: textures.maps[2].view},
			{Binding: 6, TextureView: textures.maps[3].view},
			{Binding: 7, TextureView: textures.maps[4].view},
			{Binding: 8, TextureView: textures.maps[5].view},
			{Binding: 9, TextureView: textures.maps[6].view},
			{Binding: 10, TextureView: textures.maps[7].view},
			{Binding: 11, TextureView: textures.maps[8].view},
			{Binding: 12, TextureView: textures.layers.view},
		},
		Label: label,
	})
}

func linearizeSRGB16(encoded uint16) uint16 {
	return quantize(float32(linearizeSRGB(float64(dequantize(encoded)))))
}

// encodeSRGB is the inverse of linearizeSRGB.
func encodeSRGB(value float64) float64 {
	if value <= 0.0031308 {
		return value * 12.92
	}
	return float64(1.055*math.Pow(value, 1/2.4)) - 0.055
}

func linearizeSRGB(value float64) float64 {
	if value <= 0.04045 {
		return value / 12.92
	}
	return math.Pow((value+0.055)/1.055, 2.4)
}

// validEmissionColor follows the browser runtime, which ignores a color with a
// negative or non-finite part.
func validEmissionColor(color [4]float32) bool {
	for _, c := range color {
		if !(c >= 0 && c <= math.MaxFloat32) {
			return false
		}
	}
	return true
}

// materialUniformBytes encodes the Material struct layout expected by
// litWGSL. Layout in bytes:
//
//	 0..16  baseColor     vec4 (rgba)
//	16..32  pbrParams     vec4 (metalness, roughness, emissiveStrength, useVertexColor)
//	32..48  emissive      vec4 (map F0 rgb when a tint is bound, normal map strength)
//	48..64  textureParams vec4 (hasBaseColor, hasNormal, hasRoughMap, hasMetalMap)
//	64..80  textureParams2 vec4 (hasEmissiveMap, alphaCutoff, mapFlags, parallaxScale)
//	80..96  physicalParams vec4 (clearcoat, sheen, transmission, iridescence)
//	96..112 physicalParams2 vec4 (anisotropy, dielectricF0, occlusionStrength, look flags and 256 times the subsurface strength)
//	112..128 specularParams vec4 (effective F0 rgb, F90)
//	128..144 emissionColor vec4 (authored emissive rgb, 1 when there is one)
//	144..160 rimLight vec4 (linear rgb times strength, power)
//	160..176 specularAA vec4 (variance, threshold, coat roughness, turn of the anisotropy)
//	176..192 sheen vec4 (linear rgb times strength, roughness)
//	192..208 film vec4 (refractive index, thickness in nanometers, two free lanes)
//	208..224 glass vec4 (thickness, refractive index, 1 / attenuation distance, dispersion)
//	224..240 glassColor vec4 (attenuation rgb, strength of the clear coat normal map)
//	240..256 thin vec4 (linear rgb of the light that shines through, its share)
func materialUniformBytes(fp materialFingerprint) []byte {
	useVertex := float32(0)
	if fp.useVertexColor {
		useVertex = 1
	}
	flag := func(url string) float32 {
		if url == "" {
			return 0
		}
		return 1
	}
	emissive := [3]float32{dequantize(fp.emissiveR), dequantize(fp.emissiveG), dequantize(fp.emissiveB)}
	if fp.mapFlags&litmaps.SpecularColor != 0 {
		emissive = fp.specularMapF0
	}
	values := []float32{
		// baseColor (rgba)
		dequantize(fp.baseColorR), dequantize(fp.baseColorG), dequantize(fp.baseColorB), dequantize(fp.opacity),
		// pbrParams (metal, rough, emissiveStrength, useVertexColor)
		dequantize(fp.metalness), dequantize(fp.roughness), dequantize(fp.emissiveStrength), useVertex,
		// emissive (rgba)
		emissive[0], emissive[1], emissive[2], fp.normalScale,
		// textureParams (hasBaseColor, hasNormal, hasRough, hasMetal)
		flag(fp.textureURL), flag(fp.normalURL), flag(fp.roughnessURL), flag(fp.metalnessURL),
		// textureParams2 (hasEmissive, alphaCutoff, mapFlags, parallaxScale)
		flag(fp.emissiveURL), fp.alphaCutoff, float32(fp.mapFlags), fp.parallaxScale,
		// physicalParams (clearcoat, sheen, transmission, iridescence)
		dequantize(fp.clearcoat), dequantize(fp.sheen), dequantize(fp.transmission), dequantize(fp.iridescence),
		// physicalParams2 (anisotropy, dielectricF0, occlusionStrength, look flags)
		dequantizeSignedUnit(fp.anisotropy), fp.dielectricF0, fp.occlusionStrength, float32(uint32(fp.look) | uint32(fp.subsurface)<<8),
		// specularParams (effective dielectric F0 rgb, F90)
		fp.specF0R, fp.specF0G, fp.specF0B, fp.specF90,
		// emissionColor (rgb, 1 when authored)
		fp.emissionColor[0], fp.emissionColor[1], fp.emissionColor[2], fp.emissionColor[3],
		// rimLight (rgb, power)
		fp.rim[0], fp.rim[1], fp.rim[2], fp.rim[3],
		// specularAA (variance, threshold), coat roughness, turn of the anisotropy
		fp.specularAA[0], fp.specularAA[1], fp.coatRoughness, fp.stretchTurn,
		// sheen (rgb, roughness)
		fp.sheenLayer[0], fp.sheenLayer[1], fp.sheenLayer[2], fp.sheenLayer[3],
		// film (refractive index, thickness, least thickness), layer maps
		fp.film[0], fp.film[1], fp.filmLeast, float32(fp.layerMask),
		// glass (thickness, refractive index, 1 / attenuation distance, dispersion)
		fp.glass[0], fp.glass[1], fp.glass[2], fp.glass[3],
		// glassColor (attenuation rgb), strength of the clear coat normal map
		fp.glassColor[0], fp.glassColor[1], fp.glassColor[2], fp.coatNormalScale,
		// thin (rgb, share)
		fp.thin[0], fp.thin[1], fp.thin[2], fp.thin[3],
	}
	out := make([]byte, materialUniformSize)
	copy(out[:len(values)*4], float32sToBytes(values))
	return out
}
