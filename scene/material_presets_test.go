package scene

import (
	"math"
	"testing"
)

func TestW40CreativeMaterialPresetsProduceTunedValidPBRMaterials(t *testing.T) {
	options := []MaterialOption{
		func(material *StandardMaterial) { material.Roughness = .41 },
		func(material *StandardMaterial) { material.Clearcoat = .73 },
	}
	materials := []struct {
		name     string
		material StandardMaterial
	}{
		{"glass", PBRGlassMaterial("#abcdee", options...)},
		{"crystal", CrystalMaterial("#bcddef", options...)},
		{"chrome", ChromeMaterial("#dceeff")},
		{"brushed-metal", BrushedMetalMaterial("#9aaabb", .38)},
		{"iridescent", IridescentMaterial("#ddccbb", 510)},
		{"velvet", VelvetMaterial("#442244", "#cc88dd")},
		{"neon", NeonMaterial("#44ffff", 4.5)},
		{"ceramic", CeramicMaterial("#faf8f1")},
		{"frosted-acrylic", FrostedAcrylicMaterial("#bdeeff")},
		{"hologram", HologramMaterial("#88bbff")},
		{"anodized-metal", AnodizedMetalMaterial("#496f9e", .34)},
		{"car-paint", CarPaintMaterial("#ba1828", "#e8d9a8")},
		{"carbon-fiber", CarbonFiberMaterial()},
		{"jade", JadeMaterial("#167b52")},
		{"obsidian", ObsidianMaterial()},
		{"marble", MarbleMaterial("#e7e0d2")},
		{"gold", GoldMaterial()},
		{"copper", CopperMaterial()},
		{"titanium", TitaniumMaterial()},
		{"matte-clay", MatteClayMaterial("#bf725f")},
	}
	for _, test := range materials {
		t.Run(test.name, func(t *testing.T) {
			if test.material.Color == "" || test.material.Roughness < 0 || test.material.Roughness > 1 {
				t.Fatalf("invalid preset values: %#v", test.material)
			}
			if test.name == "glass" || test.name == "crystal" {
				if test.material.Roughness != .41 || test.material.Clearcoat != .73 {
					t.Fatalf("options did not override preset defaults: %#v", test.material)
				}
			}
			props := Props{Graph: NewGraph(Mesh{ID: "creative-" + test.name, Geometry: SphereGeometry{Segments: 16}, Material: test.material})}
			ir := props.CanonicalIR()
			if err := ir.Validate(); err != nil {
				t.Fatalf("material did not lower to valid scene IR: %v", err)
			}
		})
	}
}

func TestW40CreativeMaterialPresetPhysicalParameters(t *testing.T) {
	glass := PBRGlassMaterial("#ffffff")
	if glass.Transmission < .9 || glass.IOR == nil || *glass.IOR < 1 || *glass.IOR > 2.5 {
		t.Fatalf("glass lacks its transmissive dielectric tuning: %#v", glass)
	}
	chrome := ChromeMaterial("#ffffff")
	if chrome.Metalness < .9 || chrome.Roughness >= .1 {
		t.Fatalf("chrome is not polished metal: %#v", chrome)
	}
	brushed := BrushedMetalMaterial("#ffffff", 9)
	if brushed.Roughness != 1 || brushed.Anisotropy <= 0 {
		t.Fatalf("brushed metal did not clamp roughness or tune anisotropy: %#v", brushed)
	}
	film := IridescentMaterial("#ffffff", 480)
	if film.Iridescence <= 0 || film.IridescenceThicknessMin == nil || film.IridescenceThicknessMax == nil || *film.IridescenceThicknessMin >= 480 || *film.IridescenceThicknessMax <= 480 {
		t.Fatalf("iridescent film is not centered around its requested thickness: %#v", film)
	}
	velvet := VelvetMaterial("#442244", "#cc88dd")
	if velvet.Sheen < .8 || velvet.SheenColor == nil || velvet.SheenRoughness == nil {
		t.Fatalf("velvet has no fabric sheen: %#v", velvet)
	}
	neon := NeonMaterial("#44ffff", math.NaN())
	if neon.Emissive <= 0 || neon.EmissiveColor == nil {
		t.Fatalf("neon fallback/emission color missing: %#v", neon)
	}
	frosted := FrostedAcrylicMaterial("#ffffff")
	if frosted.Transmission <= 0 || frosted.Roughness <= 0 {
		t.Fatalf("frosted acrylic should transmit and scatter light: %#v", frosted)
	}
	hologram := HologramMaterial("#88bbff")
	if hologram.Opacity == nil || hologram.BlendMode != BlendAlpha || hologram.Iridescence <= 0 {
		t.Fatalf("hologram lacks translucent interference treatment: %#v", hologram)
	}

	anodized := AnodizedMetalMaterial("#496f9e", math.Inf(1))
	if anodized.Roughness != .28 || anodized.Metalness < .9 || anodized.Clearcoat < .5 || anodized.Iridescence <= 0 || anodized.Anisotropy <= 0 || anodized.SpecularAA == nil {
		t.Fatalf("anodized metal is missing its calibrated coated-metal response: %#v", anodized)
	}
	if got := AnodizedMetalMaterial("#496f9e", 2).Roughness; got != .72 {
		t.Fatalf("anodized roughness was not clamped: %g", got)
	}
	paint := CarPaintMaterial("#ba1828", "#e8d9a8")
	if paint.Color != "#ba1828" || paint.SpecularColor == nil || paint.Clearcoat < .9 || paint.Metalness <= 0 {
		t.Fatalf("car paint lost its base, flake tint, or clearcoat: %#v", paint)
	}
	carbon := CarbonFiberMaterial()
	if carbon.Metalness < .5 || carbon.Anisotropy < .5 || carbon.Clearcoat <= 0 || carbon.SpecularAA == nil {
		t.Fatalf("carbon fiber lacks directional composite tuning: %#v", carbon)
	}
	jade := JadeMaterial("#167b52")
	if jade.Transmission <= 0 || jade.Subsurface <= 0 || jade.IOR == nil || jade.AttenuationColor == nil {
		t.Fatalf("jade lacks gemstone transmission/scattering: %#v", jade)
	}
	obsidian := ObsidianMaterial()
	if obsidian.Roughness >= .2 || obsidian.Clearcoat < .8 || obsidian.SpecularAA == nil {
		t.Fatalf("obsidian is not polished glassy stone: %#v", obsidian)
	}
	marble := MarbleMaterial("#e7e0d2")
	if marble.Metalness != 0 || marble.Roughness < .3 || marble.DiffuseTransmission <= 0 || marble.SpecularAA == nil {
		t.Fatalf("marble lacks softly scattering dielectric tuning: %#v", marble)
	}
	for name, metal := range map[string]StandardMaterial{
		"gold": GoldMaterial(), "copper": CopperMaterial(), "titanium": TitaniumMaterial(),
	} {
		if metal.Metalness < .95 || metal.Roughness <= 0 || metal.Roughness > 1 || metal.SpecularAA == nil {
			t.Errorf("%s is not a calibrated metal: %#v", name, metal)
		}
	}
	clay := MatteClayMaterial("#bf725f")
	if clay.Roughness < .75 || clay.Metalness != 0 || clay.SheenRoughness == nil || clay.SpecularAA == nil {
		t.Fatalf("matte clay lacks its soft dielectric finish: %#v", clay)
	}
}

func TestW40CreativeMaterialOptionOrderAndColorConversion(t *testing.T) {
	material := CrystalMaterial("#808080", func(m *StandardMaterial) { m.Roughness = .2 }, func(m *StandardMaterial) { m.Roughness *= 2 }, nil)
	if material.Roughness != .4 {
		t.Fatalf("options were not applied in sequence: %g", material.Roughness)
	}
	if material.AttenuationColor == nil || (*material.AttenuationColor)[0] <= 0 || (*material.AttenuationColor)[0] >= .5 {
		t.Fatalf("hex tint was not converted to linear attenuation: %#v", material.AttenuationColor)
	}
}
