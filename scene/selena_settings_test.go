//go:build !js || !wasm

package scene

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/selena/result"
)

const selenaSettingsSource = `material Stripes {
    param tint : color = rgb(0.2, 0.4, 0.9)
    param decal : texture2d
    surface(geo) -> color {
        return tint * sample(decal, geo.uv).rgb
    }
}
material Glass {
    param tint : color = rgb(0.2, 0.4, 0.9)
    surface(geo) -> Surface {
        return withTransmission(pbr(tint, 0.1, 0.0), 0.8)
    }
}
material Clay {
    param tint : color = rgb(0.2, 0.4, 0.9)
    surface(geo) -> Surface {
        return pbr(tint, 0.6, 0.0)
    }
}
material Metal {
    param tint : color = rgb(0.2, 0.4, 0.9)
    surface(geo) -> Surface {
        return pbr(tint, 0.3, 1.0)
    }
}
material Alloy {
    param tint : color = rgb(0.2, 0.4, 0.9)
    param shine : float = 0.5
    surface(geo) -> Surface {
        return pbr(tint, 0.3, shine)
    }
}
`

// A custom material is a standard material with shaders on top, so every
// standard field arrives, and the hooks reach the browser as hooks.
func TestCustomMaterialKeepsStandardFields(t *testing.T) {
	ior, spec := 2.0, 0.5
	custom := CustomMaterial{
		StandardMaterial: StandardMaterial{
			Color: "#ff0000", IOR: &ior, SpecularIntensity: &spec, SpecularColor: &[3]float64{1, 0, 0},
			Detail: &Detail{}, RimColor: &[3]float64{0, 1, 0}, RimPower: 3, RimStrength: 2,
		},
		ShaderBackend: "selena",
		FragmentGLSL:  "void gosxApplyCustomFragment(){}",
	}
	var record ObjectIR
	applyMaterialToObjectIR(&record, custom)
	props := custom.legacyMaterial()
	raw, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	var lowered map[string]any
	if err := json.Unmarshal(raw, &lowered); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"color", "ior", "specularIntensity", "specularColor", "detail", "rimColor", "rimPower", "rimStrength"} {
		if _, ok := lowered[key]; !ok {
			t.Errorf("lowered object lacks %s", key)
		}
	}
	for name, got := range map[string]any{"object": lowered, "map": props} {
		values := got.(map[string]any)
		if values["wireframe"] != false {
			t.Errorf("%s: wireframe = %v, want false: a nil Wireframe is not a wire frame", name, values["wireframe"])
		}
		if backend, ok := values["shaderBackend"]; ok {
			t.Errorf("%s: shaderBackend = %v for hand-written hooks without a layout", name, backend)
		}
	}
}

func TestSelenaMaterialOptionsThatMustNotBeIgnored(t *testing.T) {
	surface := func(change func(*SelenaSurfaceV3Options)) error {
		opts := SelenaSurfaceV3Options{}
		opts.Material = "Clay"
		change(&opts)
		_, _, err := CompileSelenaSurfaceV3([]byte(selenaSettingsSource), opts)
		return err
	}
	for _, c := range []struct {
		name string
		err  error
		want []string // parts of the error
	}{
		{"unknown uniform on a surface", surface(func(o *SelenaSurfaceV3Options) { o.Uniforms = map[string]any{"tnit": "#fff"} }), []string{`"tnit"`, "tint"}},
		{"unknown uniform on a mesh", func() error {
			_, _, err := CompileSelenaMaterial([]byte(selenaSettingsSource), SelenaMaterialOptions{Material: "Stripes", Uniforms: map[string]any{"tnit": "#fff"}})
			return err
		}(), []string{`"tnit"`, "decal", "tint"}},
		{"a scale for a normal map", surface(func(o *SelenaSurfaceV3Options) { o.Standard.NormalScale = Float(2) }), []string{"Standard.NormalScale"}},
		{"a strength for an occlusion map", surface(func(o *SelenaSurfaceV3Options) { o.Standard.OcclusionStrength = Float(0.5) }), []string{"Standard.OcclusionStrength"}},
		{"unknown hook", surface(func(o *SelenaSurfaceV3Options) { o.Hooks = map[string]string{"fragNope": "x"} }), []string{"fragNope", "fragSurfaceOverride"}},
		{"displacement given twice", surface(func(o *SelenaSurfaceV3Options) {
			o.Hooks = map[string]string{"vertDisplace": "gosxPos.y += 1.0;"}
			o.Displace = &SelenaVertexDisplacement{GLSL: "vec3 selenaDisplace(vec3 p, vec3 n, vec2 uv, float t) { return p; }"}
		}), []string{"vertDisplace"}},
	} {
		if c.err == nil {
			t.Errorf("%s: no error", c.name)
			continue
		}
		for _, part := range c.want {
			if !strings.Contains(c.err.Error(), part) {
				t.Errorf("%s: error %q does not name %s", c.name, c.err, part)
			}
		}
	}
}

// Code given in SelenaSurfaceV3Options.Hooks becomes part of the shaders.
func TestSelenaSurfaceHooksAddCode(t *testing.T) {
	names := []string{"fragOverrides", "fragDecls", "fragDerivatives", "fragMaterialBegin", "fragMaterialEnd",
		"fragNormalBegin", "fragNormalEnd", "fragSurfaceOverride", "vertOverrides", "vertDecls"}
	opts := SelenaSurfaceV3Options{Hooks: map[string]string{"vertDisplace": "gosxPos.y += 0.5;"}}
	opts.Material = "Clay"
	for _, name := range names {
		opts.Hooks[name] = "/* code of " + name + " */"
	}
	opts.Hooks["fragDecls.glsl"] = "/* only glsl */"
	opts.Hooks["fragDecls.wgsl"] = "/* only wgsl */"
	material, _, err := CompileSelenaSurfaceV3([]byte(selenaSettingsSource), opts)
	if err != nil {
		t.Fatal(err)
	}
	for language, source := range map[string][2]string{
		"glsl": {material.FragmentGLSL, material.VertexGLSL},
		"wgsl": {material.FragmentWGSL, material.VertexWGSL},
	} {
		for _, name := range names {
			part := source[0]
			if strings.HasPrefix(name, "vert") {
				part = source[1]
			}
			if !strings.Contains(part, "code of "+name+" ") {
				t.Errorf("%s: the shader lacks the code of %s", language, name)
			}
		}
		if !strings.Contains(source[0], "only "+language) {
			t.Errorf("%s: the shader lacks its own fragDecls code", language)
		}
		if other := map[string]string{"glsl": "wgsl", "wgsl": "glsl"}[language]; strings.Contains(source[0], "only "+other) {
			t.Errorf("%s: the shader holds code for %s", language, other)
		}
		if !strings.Contains(source[1], "selenaDisplace") || !strings.Contains(source[1], "gosxPos.y += 0.5;") {
			t.Errorf("%s: vertDisplace code is not a displacement: %q", language, source[1])
		}
	}
	// A record without lobes must say so, or a renderer reads fields it lacks.
	surface := material.ShaderLayout["surface"].(map[string]any)
	if outputs, ok := surface["outputs"].([]string); !ok || len(outputs) != 0 {
		t.Errorf("outputs of a record without lobes = %#v, want an empty list", surface["outputs"])
	}
}

func TestSelenaSurfaceTransmitsAndTargets(t *testing.T) {
	for material, want := range map[string]bool{"Glass": true, "Clay": false} {
		custom, _, err := CompileSelenaMaterial([]byte(selenaSettingsSource), SelenaMaterialOptions{Material: material, Targets: []result.Target{result.TargetMetal}})
		if err != nil {
			t.Fatal(err)
		}
		if got := custom.ShaderLayout["surface"].(map[string]any)["transmits"]; got != want {
			t.Errorf("%s: surface.transmits = %v, want %v", material, got, want)
		}
		if programs, _ := custom.ShaderLayout["programs"].(map[string]any); len(programs) != 3 {
			t.Errorf("%s: %d programs in the layout, want %d", material, len(programs), 3)
		}
	}
}

func TestSelenaTextureStructOnMeshMaterial(t *testing.T) {
	custom, _, err := CompileSelenaMaterial([]byte(selenaSettingsSource), SelenaMaterialOptions{Material: "Stripes",
		Uniforms: map[string]any{"decal": SelenaTexture{URL: " /d.png ", ColorSpace: TextureColorSpaceSRGB}}})
	if err != nil {
		t.Fatal(err)
	}
	if got := custom.Uniforms["decal"]; got != "/d.png" {
		t.Errorf("decal = %#v, want the URL", got)
	}
	textures, _ := custom.ShaderLayout["textures"].([]any)
	if len(textures) != 1 || textures[0].(map[string]any)["colorSpace"] != "srgb" {
		t.Errorf("layout textures = %v, want the colour space", textures)
	}
	_, _, err = CompileSelenaMaterial([]byte(selenaSettingsSource), SelenaMaterialOptions{Material: "Stripes",
		Uniforms: map[string]any{"decal": SelenaMipStream{Fallback: SelenaTexture{URL: "/d.ktx2"}}}})
	if err == nil {
		t.Error("a mip stream on a mesh material, which nothing streams, is accepted")
	}
}

// A standard factor fills the lobe the record leaves unset, and no other field:
// the compiler shares one name between equal values, so a metal surface names
// its clearcoat as its sheen and its transmission.
func TestSelenaSurfaceTakesStandardLobesItLeavesUnset(t *testing.T) {
	green := &[3]float64{0, 1, 0}
	all := StandardMaterial{Color: "#ff0000", Roughness: 0.3, Clearcoat: 0.5, ClearcoatRoughness: 0.25, Sheen: 0.75, Transmission: 0.125, Emissive: 2, EmissiveColor: green}
	for _, c := range []struct {
		material string
		std      StandardMaterial
		set      map[string]string // the fields the standard settings change
	}{
		{"Clay", all, map[string]string{"clearcoat": "0.5", "clearcoatRoughness": "0.25", "sheen": "0.75", "transmission": "0.125", "emissive": " * 2.0", "roughness": "0.6"}},
		{"Glass", all, map[string]string{"clearcoat": "0.5", "clearcoatRoughness": "0.25", "sheen": "0.75", "transmission": "0.8", "emissive": " * 2.0"}}, // the record's own value wins
		{"Metal", StandardMaterial{Clearcoat: 0.9}, map[string]string{"clearcoat": "0.9"}},
		{"Alloy", StandardMaterial{Clearcoat: 0.9}, map[string]string{"clearcoat": "0.9"}},
		{"Metal", StandardMaterial{Sheen: 0.4}, map[string]string{"sheen": "0.4"}},
		{"Metal", StandardMaterial{Emissive: 1}, map[string]string{"emissive": " * 1.0"}},
	} {
		compile := func(std StandardMaterial) CustomMaterial {
			custom, _, err := CompileSelenaMaterial([]byte(selenaSettingsSource), SelenaMaterialOptions{Material: c.material, Standard: std})
			if err != nil {
				t.Fatal(err)
			}
			return custom
		}
		plain, with := compile(StandardMaterial{}), compile(c.std)
		for wgsl, sources := range map[bool][2]string{false: {plain.FragmentGLSL, with.FragmentGLSL}, true: {plain.FragmentWGSL, with.FragmentWGSL}} {
			for _, field := range SelenaSurfaceV1Fields() {
				before, ok := selenaSurfaceOutput(sources[0], field.Name, wgsl)
				after, found := selenaSurfaceOutput(sources[1], field.Name, wgsl)
				if !ok || !found {
					t.Fatalf("%s: no value for %s", c.material, field.Name)
				}
				if want, set := c.set[field.Name]; set && !strings.HasSuffix(after, want) {
					t.Errorf("%s %v: %s = %s, want %s", c.material, c.set, field.Name, after, want)
				} else if !set && after != before {
					t.Errorf("%s %v: %s changed from %s to %s", c.material, c.set, field.Name, before, after)
				}
			}
		}
		transmits := c.set["transmission"] != ""
		if got := with.ShaderLayout["surface"].(map[string]any)["transmits"]; got != transmits {
			t.Errorf("%s %v: surface.transmits = %v, want %v", c.material, c.set, got, transmits)
		}
	}
}

// A hook that writes the record's transmission needs the scene behind it.
func TestSelenaSurfaceHookThatTransmits(t *testing.T) {
	for code, want := range map[string]bool{
		"s.transmission = 0.9;":          true,
		"s.transmission *= 2.0;":         true,
		"s.roughness = s.transmission;":  false,
		"if (s.transmission == 0.0) { }": false,
		"s.baseColor.r = 1.0;":           false,
	} {
		opts := SelenaSurfaceV3Options{Hooks: map[string]string{"fragSurfaceOverride": code}}
		opts.Material = "Clay"
		material, _, err := CompileSelenaSurfaceV3([]byte(selenaSettingsSource), opts)
		if err != nil {
			t.Fatal(err)
		}
		if got := material.ShaderLayout["surface"].(map[string]any)["transmits"]; got != want {
			t.Errorf("%q: surface.transmits = %v, want %v", code, got, want)
		}
	}
}
