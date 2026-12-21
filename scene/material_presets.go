package scene

import "math"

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
	return math.Pow((value+.055)/1.055, 2.4)
}
