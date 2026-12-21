package scene

import (
	"math"

	"m31labs.dev/gosx/det"
)

// MaterialOption customizes a preset StandardMaterial. Options are applied in
// the order supplied, after the preset's tuned defaults have been established.
type MaterialOption func(*StandardMaterial)

// PBRGlassMaterial returns the PBR glass preset. The name is distinct from the
// legacy GlassMaterial adapter type already declared in scene.go.
func PBRGlassMaterial(tint string, opts ...MaterialOption) StandardMaterial {
	ior, thickness := 1.5, .24
	material := StandardMaterial{
		Color: tint, Roughness: .035, Metalness: 0, Clearcoat: .3, ClearcoatRoughness: .08,
		Transmission: .96, Dispersion: .025, Thickness: thickness, IOR: materialFloatPtr(ior),
		AttenuationDistance: 2.5, AttenuationColor: materialColorPtr(tint),
	}
	return applyMaterialOptions(material, opts...)
}

// CrystalMaterial returns a clear, slightly dispersive crystal preset.
func CrystalMaterial(tint string, opts ...MaterialOption) StandardMaterial {
	ior, thickness := 1.52, .42
	material := StandardMaterial{
		Color: tint, Roughness: .075, Metalness: .08, Clearcoat: .9, ClearcoatRoughness: .035,
		Transmission: .82, Dispersion: .12, Thickness: thickness, IOR: materialFloatPtr(ior),
		Iridescence: .2, IridescenceIOR: materialFloatPtr(1.3),
		AttenuationDistance: 3, AttenuationColor: materialColorPtr(tint),
	}
	return applyMaterialOptions(material, opts...)
}

// ChromeMaterial returns a polished, nearly perfect metal preset.
func ChromeMaterial(tint string) StandardMaterial {
	return StandardMaterial{Color: tint, Roughness: .035, Metalness: .98, Clearcoat: .35, ClearcoatRoughness: .025, Anisotropy: .08}
}

// BrushedMetalMaterial returns an anisotropic metal with authored roughness.
func BrushedMetalMaterial(tint string, roughness float64) StandardMaterial {
	roughness = materialClamp(roughness, .28, .08, 1)
	return StandardMaterial{Color: tint, Roughness: roughness, Metalness: .98, Anisotropy: .72, AnisotropyRotation: math.Pi / 4, Clearcoat: .2, ClearcoatRoughness: .18}
}

// IridescentMaterial returns an interference-film metal centered at thicknessNm.
func IridescentMaterial(tint string, thicknessNm float64) StandardMaterial {
	thicknessNm = materialClamp(thicknessNm, 420, 100, 1000)
	return StandardMaterial{
		Color: tint, Roughness: .2, Metalness: .68, Clearcoat: .55, ClearcoatRoughness: .12,
		Iridescence: .95, IridescenceIOR: materialFloatPtr(1.32),
		IridescenceThicknessMin: materialFloatPtr(math.Max(100, thicknessNm-90)),
		IridescenceThicknessMax: materialFloatPtr(math.Min(1000, thicknessNm+90)),
		Anisotropy:              .18,
	}
}

// VelvetMaterial returns a soft, high-roughness fabric with a colored sheen.
func VelvetMaterial(tint string, sheenColor string) StandardMaterial {
	return StandardMaterial{Color: tint, Roughness: .88, Metalness: 0, Sheen: .95, SheenColor: materialColorPtr(sheenColor), SheenRoughness: materialFloatPtr(.72)}
}

// NeonMaterial returns a strongly emissive colored surface.
func NeonMaterial(color string, intensity float64) StandardMaterial {
	intensity = materialClamp(intensity, 3, 0, 1000)
	return StandardMaterial{Color: color, Roughness: .28, Metalness: .15, Emissive: intensity, EmissiveColor: materialColorPtr(color), Clearcoat: .45, ClearcoatRoughness: .12}
}

// CeramicMaterial returns a glazed, nonmetallic ceramic.
func CeramicMaterial(tint string) StandardMaterial {
	return StandardMaterial{Color: tint, Roughness: .2, Metalness: 0, Clearcoat: .78, ClearcoatRoughness: .09, SpecularAA: &GeometricSpecularAA{}}
}

// FrostedAcrylicMaterial returns a rough translucent acrylic sheet.
func FrostedAcrylicMaterial(tint string) StandardMaterial {
	return StandardMaterial{Color: tint, Roughness: .32, Metalness: 0, Clearcoat: .35, ClearcoatRoughness: .22, Transmission: .68, Thickness: .18, IOR: materialFloatPtr(1.49), AttenuationDistance: 1.5, AttenuationColor: materialColorPtr(tint)}
}

// HologramMaterial returns a translucent, iridescent additive-looking film.
func HologramMaterial(tint string) StandardMaterial {
	return StandardMaterial{
		Color: tint, Roughness: .12, Metalness: .45, Clearcoat: .8, ClearcoatRoughness: .04,
		Transmission: .38, Dispersion: .15, Iridescence: 1, IridescenceIOR: materialFloatPtr(1.3),
		IridescenceThicknessMin: materialFloatPtr(250), IridescenceThicknessMax: materialFloatPtr(650),
		Opacity: materialFloatPtr(.72), BlendMode: BlendAlpha, DoubleSided: Bool(true),
	}
}

// AnodizedMetalMaterial returns a durable, softly iridescent anodized finish.
// Roughness is clamped to the physically useful range for coated metal.
func AnodizedMetalMaterial(tint string, roughness float64) StandardMaterial {
	roughness = materialClamp(roughness, .28, .08, .72)
	return StandardMaterial{
		Color: tint, Roughness: roughness, Metalness: .94,
		Clearcoat: .62, ClearcoatRoughness: .16,
		Anisotropy: .2, AnisotropyRotation: math.Pi / 4,
		Iridescence: .18, IridescenceIOR: materialFloatPtr(1.3),
		IridescenceThicknessMin: materialFloatPtr(280), IridescenceThicknessMax: materialFloatPtr(420),
		SpecularAA: &GeometricSpecularAA{Variance: .08, Threshold: .2},
	}
}

// CarPaintMaterial returns a metallic base under a smooth clearcoat. flakeTint
// tints the secondary specular response used to suggest fine metallic flake.
func CarPaintMaterial(baseColor, flakeTint string) StandardMaterial {
	return StandardMaterial{
		Color: baseColor, Roughness: .24, Metalness: .42,
		Clearcoat: .96, ClearcoatRoughness: .075,
		SpecularColor: materialColorPtr(flakeTint),
		Iridescence:   .08, IridescenceIOR: materialFloatPtr(1.3),
		IridescenceThicknessMin: materialFloatPtr(180), IridescenceThicknessMax: materialFloatPtr(320),
		SpecularAA: &GeometricSpecularAA{Variance: .06, Threshold: .18},
	}
}

// CarbonFiberMaterial returns a woven, directionally reflective composite.
func CarbonFiberMaterial() StandardMaterial {
	return StandardMaterial{
		Color: "#171a1d", Roughness: .31, Metalness: .58,
		Clearcoat: .72, ClearcoatRoughness: .14,
		Anisotropy: .64, AnisotropyRotation: math.Pi / 4,
		SpecularAA: &GeometricSpecularAA{Variance: .12, Threshold: .22},
	}
}

// JadeMaterial returns a dense green gemstone with restrained internal scatter.
func JadeMaterial(tint string) StandardMaterial {
	return StandardMaterial{
		Color: tint, Roughness: .19, Metalness: 0,
		Clearcoat: .38, ClearcoatRoughness: .12,
		Transmission: .12, Thickness: .55, IOR: materialFloatPtr(1.57),
		Subsurface: .22, AttenuationDistance: 1.8, AttenuationColor: materialColorPtr(tint),
		SpecularAA: &GeometricSpecularAA{Variance: .09, Threshold: .2},
	}
}

// ObsidianMaterial returns a dark volcanic glass with a deep polished coat.
func ObsidianMaterial() StandardMaterial {
	return StandardMaterial{
		Color: "#11131a", Roughness: .12, Metalness: .18,
		Clearcoat: .92, ClearcoatRoughness: .055,
		IOR: materialFloatPtr(1.48), SpecularAA: &GeometricSpecularAA{Variance: .07, Threshold: .18},
	}
}

// MarbleMaterial returns a softly polished stone with subtle dielectric scatter.
func MarbleMaterial(tint string) StandardMaterial {
	return StandardMaterial{
		Color: tint, Roughness: .42, Metalness: 0,
		Clearcoat: .16, ClearcoatRoughness: .28,
		DiffuseTransmission: .055, DiffuseTransmissionColor: materialColorPtr(tint),
		Subsurface: .08, SpecularAA: &GeometricSpecularAA{Variance: .16, Threshold: .25},
	}
}

// GoldMaterial returns a warm, nearly pure metallic gold.
func GoldMaterial() StandardMaterial {
	return StandardMaterial{
		Color: "#d4af37", Roughness: .22, Metalness: 1,
		Clearcoat: .18, ClearcoatRoughness: .14, Anisotropy: .08,
		SpecularAA: &GeometricSpecularAA{Variance: .08, Threshold: .2},
	}
}

// CopperMaterial returns a warm copper with a light brushed directionality.
func CopperMaterial() StandardMaterial {
	return StandardMaterial{
		Color: "#b87333", Roughness: .28, Metalness: .98,
		Clearcoat: .2, ClearcoatRoughness: .18,
		Anisotropy: .28, AnisotropyRotation: math.Pi / 2,
		SpecularAA: &GeometricSpecularAA{Variance: .1, Threshold: .22},
	}
}

// TitaniumMaterial returns a cool, satin-finished aerospace metal.
func TitaniumMaterial() StandardMaterial {
	return StandardMaterial{
		Color: "#858d94", Roughness: .3, Metalness: .98,
		Clearcoat: .24, ClearcoatRoughness: .2, Anisotropy: .34,
		Iridescence: .1, IridescenceIOR: materialFloatPtr(1.3),
		IridescenceThicknessMin: materialFloatPtr(220), IridescenceThicknessMax: materialFloatPtr(360),
		SpecularAA: &GeometricSpecularAA{Variance: .11, Threshold: .22},
	}
}

// MatteClayMaterial returns a softly scattering, uncoated nonmetallic clay.
func MatteClayMaterial(tint string) StandardMaterial {
	return StandardMaterial{
		Color: tint, Roughness: .86, Metalness: 0,
		Sheen: .06, SheenColor: materialColorPtr(tint), SheenRoughness: materialFloatPtr(.9),
		Subsurface: .12, SpecularAA: &GeometricSpecularAA{Variance: .18, Threshold: .28},
	}
}

func applyMaterialOptions(material StandardMaterial, opts ...MaterialOption) StandardMaterial {
	for _, option := range opts {
		if option != nil {
			option(&material)
		}
	}
	return material
}

func materialClamp(value, fallback, min, max float64) float64 {
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return fallback
	}
	return math.Max(min, math.Min(max, value))
}

func materialFloatPtr(value float64) *float64 { return &value }

func materialColorPtr(color string) *[3]float64 {
	parsed, ok := parseMaterialHexColor(color)
	if !ok {
		return nil
	}
	return &[3]float64{materialSRGBToLinear(parsed[0]), materialSRGBToLinear(parsed[1]), materialSRGBToLinear(parsed[2])}
}

func parseMaterialHexColor(color string) ([3]float64, bool) {
	var rgb [3]float64
	if len(color) == 4 && color[0] == '#' {
		for i := range rgb {
			v, ok := materialHexNibble(color[i+1])
			if !ok {
				return rgb, false
			}
			rgb[i] = float64(v*17) / 255
		}
		return rgb, true
	}
	if len(color) != 7 || color[0] != '#' {
		return rgb, false
	}
	for i := range rgb {
		hi, okHi := materialHexNibble(color[1+i*2])
		lo, okLo := materialHexNibble(color[2+i*2])
		if !okHi || !okLo {
			return rgb, false
		}
		rgb[i] = float64(hi*16+lo) / 255
	}
	return rgb, true
}

func materialHexNibble(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	default:
		return 0, false
	}
}

func materialSRGBToLinear(value float64) float64 {
	if value <= .04045 {
		return value / 12.92
	}
	return det.Pow((value+.055)/1.055, 2.4)
}
