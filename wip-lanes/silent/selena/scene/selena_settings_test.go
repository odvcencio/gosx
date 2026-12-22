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

func TestSelenaSurfaceTakesStandardLobesItLeavesUnset(t *testing.T) {
	std := StandardMaterial{Color: "#ff0000", Roughness: 0.3, Clearcoat: 0.5, ClearcoatRoughness: 0.25, Sheen: 0.75, Transmission: 0.125, Emissive: 2, EmissiveColor: &[3]float64{0, 1, 0}}
	for material, want := range map[string][]string{
		"Clay":  {"selenaOut_clearcoat = 0.5;", "selenaOut_clearcoatRoughness = 0.25;", "selenaOut_sheen = 0.75;", "selenaOut_transmission = 0.125;", "(0.0, 1.0, 0.0) * 2.0;", "selenaOut_roughness = 0.6;"},
		"Glass": {"selenaOut_transmission = 0.8;", "selenaOut_sheen = 0.75;"}, // the record's own value wins
	} {
		custom, _, err := CompileSelenaMaterial([]byte(selenaSettingsSource), SelenaMaterialOptions{Material: material, Standard: std})
		if err != nil {
			t.Fatal(err)
		}
		for _, source := range []string{custom.FragmentGLSL, custom.FragmentWGSL} {
			for _, part := range want {
				if !strings.Contains(source, part) {
					t.Errorf("%s: the hook lacks %q", material, part)
				}
			}
		}
		if custom.ShaderLayout["surface"].(map[string]any)["transmits"] != true {
			t.Errorf("%s: a surface that transmits must capture the scene behind it", material)
		}
	}
}
