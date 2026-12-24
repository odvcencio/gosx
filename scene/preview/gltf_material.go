package preview

import (
	"encoding/base64"
	"fmt"
	"math"
	"net/url"
	"path"
	"strings"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/scene"
)

// gltfTextureInfo points a material slot at a texture.
type gltfTextureInfo struct {
	Index      int      `json:"index"`
	TexCoord   int      `json:"texCoord"`
	Scale      *float64 `json:"scale"`
	Strength   *float64 `json:"strength"`
	Extensions struct {
		Transform *gltfTransform `json:"KHR_texture_transform"`
	} `json:"extensions"`
}

// set returns the UV set that the slot reads.
func (t *gltfTextureInfo) set() int {
	if transform := t.Extensions.Transform; transform != nil && transform.TexCoord != nil {
		return *transform.TexCoord
	}
	return t.TexCoord
}

type gltfTransform struct {
	Offset   [2]float64  `json:"offset"`
	Rotation float64     `json:"rotation"`
	Scale    *[2]float64 `json:"scale"`
	TexCoord *int        `json:"texCoord"`
}

func (t *gltfTransform) identity() bool {
	return t == nil || t.Offset == [2]float64{} && t.Rotation == 0 && (t.Scale == nil || *t.Scale == [2]float64{1, 1})
}

// apply bakes the transform into uvs.
func (t *gltfTransform) apply(uvs []float64) {
	if t.identity() {
		return
	}
	scale := [2]float64{1, 1}
	if t.Scale != nil {
		scale = *t.Scale
	}
	sin, cos := det.Sin(t.Rotation), det.Cos(t.Rotation)
	for i := 0; i+1 < len(uvs); i += 2 {
		u, v := float64(uvs[i]*scale[0]), float64(uvs[i+1]*scale[1])
		uvs[i] = float64(cos*u) + float64(sin*v) + t.Offset[0]
		uvs[i+1] = float64(cos*v) - float64(sin*u) + t.Offset[1]
	}
}

type gltfTexture struct {
	Source  *int `json:"source"`
	Sampler *int `json:"sampler"`
}

type gltfImage struct {
	URI        string `json:"uri"`
	MimeType   string `json:"mimeType"`
	BufferView *int   `json:"bufferView"`
}

type gltfSampler struct {
	WrapS int `json:"wrapS"`
	WrapT int `json:"wrapT"`
}

type gltfMaterial struct {
	PBR struct {
		BaseColorFactor          *[4]float64      `json:"baseColorFactor"`
		BaseColorTexture         *gltfTextureInfo `json:"baseColorTexture"`
		MetallicFactor           *float64         `json:"metallicFactor"`
		RoughnessFactor          *float64         `json:"roughnessFactor"`
		MetallicRoughnessTexture *gltfTextureInfo `json:"metallicRoughnessTexture"`
	} `json:"pbrMetallicRoughness"`
	NormalTexture    *gltfTextureInfo `json:"normalTexture"`
	OcclusionTexture *gltfTextureInfo `json:"occlusionTexture"`
	EmissiveTexture  *gltfTextureInfo `json:"emissiveTexture"`
	EmissiveFactor   [3]float64       `json:"emissiveFactor"`
	AlphaMode        string           `json:"alphaMode"`
	AlphaCutoff      *float64         `json:"alphaCutoff"`
	DoubleSided      bool             `json:"doubleSided"`
	Extensions       struct {
		Unlit            *struct{} `json:"KHR_materials_unlit"`
		EmissiveStrength struct {
			Strength *float64 `json:"emissiveStrength"`
		} `json:"KHR_materials_emissive_strength"`
		IOR *struct {
			IOR *float64 `json:"ior"`
		} `json:"KHR_materials_ior"`
		Specular *struct {
			Factor       *float64         `json:"specularFactor"`
			Texture      *gltfTextureInfo `json:"specularTexture"`
			ColorFactor  *[3]float64      `json:"specularColorFactor"`
			ColorTexture *gltfTextureInfo `json:"specularColorTexture"`
		} `json:"KHR_materials_specular"`
		Clearcoat struct {
			Factor           float64          `json:"clearcoatFactor"`
			Roughness        float64          `json:"clearcoatRoughnessFactor"`
			Texture          *gltfTextureInfo `json:"clearcoatTexture"`
			RoughnessTexture *gltfTextureInfo `json:"clearcoatRoughnessTexture"`
			NormalTexture    *gltfTextureInfo `json:"clearcoatNormalTexture"`
		} `json:"KHR_materials_clearcoat"`
		Sheen *struct {
			Color            [3]float64       `json:"sheenColorFactor"`
			Roughness        float64          `json:"sheenRoughnessFactor"`
			ColorTexture     *gltfTextureInfo `json:"sheenColorTexture"`
			RoughnessTexture *gltfTextureInfo `json:"sheenRoughnessTexture"`
		} `json:"KHR_materials_sheen"`
		Transmission struct {
			Factor  float64          `json:"transmissionFactor"`
			Texture *gltfTextureInfo `json:"transmissionTexture"`
		} `json:"KHR_materials_transmission"`
		DiffuseTransmission struct {
			Factor       float64          `json:"diffuseTransmissionFactor"`
			Texture      *gltfTextureInfo `json:"diffuseTransmissionTexture"`
			Color        *[3]float64      `json:"diffuseTransmissionColorFactor"`
			ColorTexture *gltfTextureInfo `json:"diffuseTransmissionColorTexture"`
		} `json:"KHR_materials_diffuse_transmission"`
		Volume struct {
			Thickness           float64          `json:"thicknessFactor"`
			Texture             *gltfTextureInfo `json:"thicknessTexture"`
			AttenuationDistance float64          `json:"attenuationDistance"`
			AttenuationColor    *[3]float64      `json:"attenuationColor"`
		} `json:"KHR_materials_volume"`
		Iridescence struct {
			Factor           float64          `json:"iridescenceFactor"`
			IOR              *float64         `json:"iridescenceIor"`
			ThicknessMin     *float64         `json:"iridescenceThicknessMinimum"`
			ThicknessMax     *float64         `json:"iridescenceThicknessMaximum"`
			Texture          *gltfTextureInfo `json:"iridescenceTexture"`
			ThicknessTexture *gltfTextureInfo `json:"iridescenceThicknessTexture"`
		} `json:"KHR_materials_iridescence"`
		Anisotropy struct {
			Strength float64          `json:"anisotropyStrength"`
			Rotation float64          `json:"anisotropyRotation"`
			Texture  *gltfTextureInfo `json:"anisotropyTexture"`
		} `json:"KHR_materials_anisotropy"`
		Dispersion struct {
			Dispersion float64 `json:"dispersion"`
		} `json:"KHR_materials_dispersion"`
	} `json:"extensions"`
}

// gltfUVs says which UV set a material reads and how the base color texture
// transforms it. Every map of the native renderer reads the same coordinates.
type gltfUVs struct {
	set       int
	transform *gltfTransform
}

// smallestRoughness is where the shader clamps roughness. The scene records read
// a roughness of zero as unset, so a mirror uses this value.
const smallestRoughness = 0.04

// material returns the scene material of a primitive.
func (r *gltfReader) material(index *int) (scene.ObjectIR, gltfUVs) {
	if index == nil || *index < 0 || *index >= len(r.materials) {
		return scene.ObjectIR{Color: "#cccccc", Roughness: 1, Metalness: 1, EmissiveColor: &[3]float64{}}, gltfUVs{}
	}
	m := r.materials[*index]
	uvs := r.uvs(m)
	ext := &m.Extensions
	base := [4]float64{1, 1, 1, 1}
	if m.PBR.BaseColorFactor != nil {
		base = *m.PBR.BaseColorFactor
	}
	one, strength := 1.0, unitFactor(1)
	if m.OcclusionTexture != nil && m.OcclusionTexture.Strength != nil {
		strength = unitFactor(*m.OcclusionTexture.Strength)
	}
	glow := max(0, min(1000, factorOr(ext.EmissiveStrength.Strength, 1)))
	doubleSided, metalRough := m.DoubleSided, r.image(m.PBR.MetallicRoughnessTexture)
	o := scene.ObjectIR{
		Color: gltfHex(base), Texture: r.image(m.PBR.BaseColorTexture),
		Roughness: max(factorOr(m.PBR.RoughnessFactor, 1), smallestRoughness), RoughnessMap: metalRough,
		Metalness: factorOr(m.PBR.MetallicFactor, 1), MetalnessMap: metalRough,
		NormalMap: r.image(m.NormalTexture), OcclusionMap: r.image(m.OcclusionTexture), OcclusionStrength: strength,
		Emissive: &glow, EmissiveColor: &[3]float64{*unitFactor(m.EmissiveFactor[0]), *unitFactor(m.EmissiveFactor[1]), *unitFactor(m.EmissiveFactor[2])},
		EmissiveMap: r.image(m.EmissiveTexture), DoubleSided: &doubleSided,
	}
	if m.NormalTexture != nil {
		o.NormalScale = m.NormalTexture.Scale
	}
	opacity := one
	if m.AlphaMode == "BLEND" || m.AlphaMode == "MASK" {
		opacity = base[3]
	}
	o.Opacity, o.RenderPass = &opacity, "opaque"
	switch {
	case m.AlphaMode == "MASK":
		o.AlphaCutoff = scene.Cutoff(0.5)
		if m.AlphaCutoff != nil && *m.AlphaCutoff >= 0 {
			o.AlphaCutoff = scene.Cutoff(*m.AlphaCutoff)
		}
	case m.AlphaMode == "BLEND":
		o.RenderPass, o.BlendMode = "alpha", "alpha"
	}

	if ext.Unlit != nil {
		o.MaterialKind = "flat"
	}
	if ext.IOR != nil {
		ior := factorOr(ext.IOR.IOR, 1.5)
		if ior < 1 && ior != 0 {
			ior = 1.5
		}
		o.IOR = &ior
	}
	if s := ext.Specular; s != nil {
		o.SpecularIntensity, o.SpecularColor = unitFactor(factorOr(s.Factor, 1)), s.ColorFactor
		o.SpecularIntensityMap, o.SpecularColorMap = r.image(s.Texture), r.image(s.ColorTexture)
	}
	if c := ext.Clearcoat; c.Factor > 0 {
		o.Clearcoat, o.ClearcoatRoughness = min(c.Factor, 1), c.Roughness
		o.ClearcoatRoughnessMap, o.ClearcoatNormalMap = r.image(c.RoughnessTexture), r.image(c.NormalTexture)
		if c.Texture != nil {
			r.asset.skipped["clearcoat strength maps"]++
		}
	}
	if s := ext.Sheen; s != nil {
		o.Sheen, o.SheenColor = *unitFactor(max(s.Color[0], s.Color[1], s.Color[2])), &s.Color
		o.SheenRoughness, o.SheenColorMap, o.SheenRoughnessMap = &s.Roughness, r.image(s.ColorTexture), r.image(s.RoughnessTexture)
	}
	o.Transmission, o.TransmissionMap = *unitFactor(ext.Transmission.Factor), r.image(ext.Transmission.Texture)
	if d := ext.DiffuseTransmission; d.Factor > 0 {
		o.DiffuseTransmission, o.DiffuseTransmissionColor = min(d.Factor, 1), d.Color
		o.DiffuseTransmissionMap, o.DiffuseTransmissionColorMap = r.image(d.Texture), r.image(d.ColorTexture)
	}
	o.Thickness, o.ThicknessMap = ext.Volume.Thickness, r.image(ext.Volume.Texture)
	o.AttenuationDistance, o.AttenuationColor = ext.Volume.AttenuationDistance, ext.Volume.AttenuationColor
	if i := ext.Iridescence; i.Factor > 0 {
		o.Iridescence, o.IridescenceIOR = min(i.Factor, 1), i.IOR
		o.IridescenceThicknessMin, o.IridescenceThicknessMax = i.ThicknessMin, i.ThicknessMax
		o.IridescenceThicknessMap = r.image(i.ThicknessTexture)
		if i.Texture != nil {
			r.asset.skipped["iridescence strength maps"]++
		}
	}
	// The native shader has no rotation, so the strength along the tangent
	// stands in for it, as it does in the browser's fallback.
	a := ext.Anisotropy
	o.Anisotropy = float64(*unitFactor(a.Strength) * det.Cos(2*a.Rotation))
	o.AnisotropyRotation, o.AnisotropyMap = a.Rotation, r.image(a.Texture)
	o.Dispersion = ext.Dispersion.Dispersion
	return o, uvs
}

// uvs picks the set of the base color texture, or the set that most maps read.
func (r *gltfReader) uvs(m gltfMaterial) gltfUVs {
	var out gltfUVs
	var counts [8]int
	infos := [...]*gltfTextureInfo{m.PBR.BaseColorTexture, m.PBR.MetallicRoughnessTexture, m.NormalTexture, m.OcclusionTexture, m.EmissiveTexture}
	total := 0
	for _, info := range infos {
		if info != nil {
			if set := info.set(); set >= 0 && set < len(counts) {
				counts[set]++
				total++
			}
		}
	}
	for set, n := range counts {
		if n > counts[out.set] {
			out.set = set
		}
	}
	if base := m.PBR.BaseColorTexture; base != nil {
		out.transform = base.Extensions.Transform
		if set := base.set(); set >= 0 && set < len(counts) {
			out.set = set
		}
	}
	if counts[out.set] != total {
		r.asset.skipped["maps on a second UV set"]++
	}
	for _, info := range infos {
		if info != nil && !sameTransform(info.Extensions.Transform, out.transform) {
			r.asset.skipped["maps with a UV transform of their own"]++
			break
		}
	}
	return out
}

func sameTransform(a, b *gltfTransform) bool {
	if a.identity() || b.identity() {
		return a.identity() && b.identity()
	}
	scale := func(t *gltfTransform) [2]float64 {
		if t.Scale == nil {
			return [2]float64{1, 1}
		}
		return *t.Scale
	}
	return a.Offset == b.Offset && a.Rotation == b.Rotation && scale(a) == scale(b)
}

// image returns the source of a texture: a name relative to the scene, or a data
// URL for an image inside the file.
func (r *gltfReader) image(info *gltfTextureInfo) string {
	if info == nil || info.Index < 0 || info.Index >= len(r.textures) {
		return ""
	}
	texture := r.textures[info.Index]
	if s := texture.Sampler; s != nil && *s >= 0 && *s < len(r.samplers) {
		const repeat = 10497
		if sampler := r.samplers[*s]; sampler.WrapS != 0 && sampler.WrapS != repeat || sampler.WrapT != 0 && sampler.WrapT != repeat {
			r.asset.skipped["texture wrap modes other than repeat"]++
		}
	}
	if texture.Source == nil || *texture.Source < 0 || *texture.Source >= len(r.images) {
		r.asset.skipped["textures without a PNG or JPEG image"]++
		return ""
	}
	index := *texture.Source
	if source, ok := r.imageURLs[index]; ok {
		return source
	}
	source, err := r.imageSource(r.images[index])
	if err != nil {
		r.asset.skipped["textures without a PNG or JPEG image"]++
	}
	r.imageURLs[index] = source
	return source
}

func (r *gltfReader) imageSource(image gltfImage) (string, error) {
	mime := strings.ToLower(image.MimeType)
	name := strings.ToLower(stripTextureQuery(image.URI))
	portable := mime == "image/png" || mime == "image/jpeg" ||
		strings.HasPrefix(name, "data:image/png") || strings.HasPrefix(name, "data:image/jpeg") ||
		strings.HasSuffix(name, ".png") || strings.HasSuffix(name, ".jpg") || strings.HasSuffix(name, ".jpeg")
	switch {
	case !portable:
		return "", fmt.Errorf("image type %q", image.MimeType)
	case image.BufferView != nil:
		data, err := r.doc.BufferViewBytes(*image.BufferView)
		if err != nil {
			return "", err
		}
		return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data), nil
	case strings.HasPrefix(name, "data:"):
		return image.URI, nil
	}
	return relativeSource(r.base, image.URI), nil
}

// relativeSource resolves a name inside a glTF file against the file's directory.
func relativeSource(base, uri string) string {
	if strings.Contains(uri, "://") || strings.HasPrefix(uri, "/") {
		return uri
	}
	if name, err := url.PathUnescape(uri); err == nil {
		uri = name
	}
	return path.Join(base, uri)
}

func factorOr(value *float64, fallback float64) float64 {
	if value == nil {
		return fallback
	}
	return *value
}

func unitFactor(value float64) *float64 {
	value = max(0, min(1, value))
	return &value
}

// gltfHex rounds a linear color to an sRGB hex color, as the browser runtime does.
func gltfHex(color [4]float64) string {
	hex := "#"
	for _, value := range color[:3] {
		value = max(0, min(1, value))
		if value <= 0.0031308 {
			value = float64(value * 12.92)
		} else {
			value = float64(1.055*det.Pow(value, 1/2.4)) - 0.055
		}
		hex += fmt.Sprintf("%02x", int(math.Round(float64(value*255))))
	}
	return hex
}
