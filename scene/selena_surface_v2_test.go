//go:build !js || !wasm

package scene

import (
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/selena"
	"m31labs.dev/selena/artifact/builder"
	"m31labs.dev/selena/bindings"
	"m31labs.dev/selena/result"
)

func TestSelenaSurfaceV2SchemaAndLobes(t *testing.T) {
	v1 := SelenaSurfaceV1Fields()
	if len(v1) != 11 {
		t.Fatalf("v1 fields = %d, want 11", len(v1))
	}
	v2 := SelenaSurfaceV2Fields()
	if len(v2) != 19 {
		t.Fatalf("v2 fields = %d, want 19", len(v2))
	}
	wantExtra := map[string]string{
		"sheenColor":           "vec3",
		"sheenRoughness":       "float",
		"iridescence":          "float",
		"iridescenceIOR":       "float",
		"iridescenceThickness": "float",
		"anisotropy":           "float",
		"anisotropyRotation":   "float",
		"dispersion":           "float",
	}
	seen := map[string]string{}
	for _, f := range v2 {
		seen[f.Name] = f.Type
	}
	for name, typ := range wantExtra {
		if seen[name] != typ {
			t.Fatalf("v2 field %s = %q, want %q", name, seen[name], typ)
		}
	}
	wantLobes := []string{
		"clearcoatRoughness", "sheenColor", "sheenRoughness",
		"iridescence", "iridescenceIOR", "iridescenceThickness",
		"anisotropy", "anisotropyRotation", "dispersion",
	}
	if got := SelenaSurfaceV2WaveBLobeNames(); !reflect.DeepEqual(got, wantLobes) {
		t.Fatalf("Wave B lobes = %v, want %v", got, wantLobes)
	}
}

func TestCompileSelenaSurfaceV2AllWaveBLobesAndDisplace(t *testing.T) {
	src := []byte(`
material SurfaceV2Full {
    param baseTint : color = rgb(0.8, 0.82, 0.85)
    param iridFactor : float = 0.85
    param dispAmp : float = 0.12

    surface(geo) -> Surface {
        let s = pbr(baseTint, 0.25, 0.1)
        return withClearcoat(withTransmission(withSheen(s, 0.7), 0.4), 0.9, 0.15)
    }
}
`)
	opts := SelenaSurfaceV2Options{
		SelenaMaterialOptions: SelenaMaterialOptions{
			Standard: StandardMaterial{BlendMode: BlendOpaque},
			Uniforms: map[string]any{"iridFactor": 0.9, "dispAmp": 0.2},
		},
		Lobes: SelenaSurfaceV2Lobes{
			ClearcoatRoughness:   SelenaSurfaceFloat(0.12),
			SheenColor:           SelenaSurfaceVec3(0.95, 0.45, 0.25),
			SheenRoughness:       SelenaSurfaceFloat(0.35),
			Iridescence:          SelenaSurfaceParam("iridFactor"),
			IridescenceIOR:       SelenaSurfaceFloat(1.42),
			IridescenceThickness: SelenaSurfaceFloat(320.0),
			Anisotropy:           SelenaSurfaceFloat(0.65),
			AnisotropyRotation:   SelenaSurfaceFloat(0.785),
			Dispersion:           SelenaSurfaceCode("0.35", "0.35"),
		},
		Displace: &SelenaVertexDisplacement{
			GLSL: `SelenaDisplaceOut selenaDisplace(vec3 pos, vec3 normal, vec2 uv, float time) {
  float wave = sin(pos.x * 4.0 + time) * selena_dispAmp;
  return SelenaDisplaceOut(pos + normal * wave, normal);
}`,
			WGSL: `fn selenaDisplace(pos : vec3<f32>, normal : vec3<f32>, uv : vec2<f32>, time : f32) -> SelenaDisplaceOut {
  let wave = sin(pos.x * 4.0 + time) * selenaParams.dispAmp;
  return SelenaDisplaceOut(pos + normal * wave, normal);
}`,
		},
	}

	mat, layout, err := CompileSelenaSurfaceV2(src, opts)
	if err != nil {
		t.Fatal(err)
	}
	if layout.Kind != bindings.SurfaceKindSurface {
		t.Fatalf("layout.Kind = %q, want surface", layout.Kind)
	}
	surfaceMap, _ := mat.ShaderLayout["surface"].(map[string]any)
	if surfaceMap["abi"] != bindings.SurfaceABI {
		t.Fatalf("surface abi = %v, want %s", surfaceMap["abi"], bindings.SurfaceABI)
	}
	if surfaceMap["version"] != SelenaSurfaceV2Version {
		t.Fatalf("surface version = %v, want %d", surfaceMap["version"], SelenaSurfaceV2Version)
	}
	if surfaceMap["displace"] != true {
		t.Fatalf("surface displace = %v, want true", surfaceMap["displace"])
	}
	outputs, _ := surfaceMap["outputs"].([]string)
	if !reflect.DeepEqual(outputs, SelenaSurfaceV2WaveBLobeNames()) {
		t.Fatalf("surface outputs = %v, want all 9 Wave B lobes", outputs)
	}

	for _, field := range SelenaSurfaceV2WaveBLobeNames() {
		if !strings.Contains(mat.FragmentGLSL, field) {
			t.Fatalf("FragmentGLSL missing %s:\n%s", field, mat.FragmentGLSL)
		}
		if !strings.Contains(mat.FragmentWGSL, field) {
			t.Fatalf("FragmentWGSL missing %s:\n%s", field, mat.FragmentWGSL)
		}
	}
	if !strings.Contains(mat.FragmentGLSL, "selena_iridFactor") || !strings.Contains(mat.FragmentWGSL, "selenaParams.iridFactor") {
		t.Fatal("SelenaSurfaceParam did not lower to backend-specific param uniform")
	}
	if !strings.Contains(mat.VertexGLSL, "struct SelenaDisplaceOut") || !strings.Contains(mat.VertexGLSL, "selenaDisplace(") {
		t.Fatalf("VertexGLSL missing SelenaDisplaceOut / selenaDisplace:\n%s", mat.VertexGLSL)
	}
	if !strings.Contains(mat.VertexWGSL, "struct SelenaDisplaceOut") || !strings.Contains(mat.VertexWGSL, "fn selenaDisplace(") {
		t.Fatalf("VertexWGSL missing SelenaDisplaceOut / selenaDisplace:\n%s", mat.VertexWGSL)
	}

	ir := Props{Graph: NewGraph(Mesh{ID: "v2mesh", Geometry: SphereGeometry{Segments: 8}, Material: mat})}.SceneIR()
	if len(ir.Objects) != 1 {
		t.Fatalf("IR objects = %d, want 1", len(ir.Objects))
	}
	obj := ir.Objects[0]
	if !strings.Contains(obj.CustomVertex, "selenaDisplace") || !strings.Contains(obj.CustomVertexWGSL, "selenaDisplace") {
		t.Fatal("SceneIR object lost vertex displacement hooks")
	}
}

func TestSelenaSurfaceV2FromArtifactAndV1BackwardCompat(t *testing.T) {
	src := surfaceRockSource(t)
	file, err := builder.Build(src, builder.Options{
		Path:     "surface-rock.sel",
		Targets:  []selena.Target{selena.TargetWGSL, selena.TargetGLES},
		Optimize: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	opts := SelenaSurfaceV2Options{
		SelenaMaterialOptions: SelenaMaterialOptions{
			Uniforms: map[string]any{"albedo": SelenaTexture{URL: "/rock.png", ColorSpace: TextureColorSpaceSRGB}},
		},
		Lobes: SelenaSurfaceV2Lobes{
			Anisotropy:         SelenaSurfaceFloat(0.5),
			AnisotropyRotation: SelenaSurfaceFloat(1.2),
		},
	}
	compiled, _, err := CompileSelenaSurfaceV2(src, opts)
	if err != nil {
		t.Fatal(err)
	}
	loaded, _, err := SelenaSurfaceV2FromArtifact(file, opts)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(loaded, compiled) {
		t.Fatal("SelenaSurfaceV2FromArtifact differs from CompileSelenaSurfaceV2")
	}

	// Empty v2 config preserves v1 material unchanged.
	v1Mat, _, err := CompileSelenaMaterial(src, opts.SelenaMaterialOptions)
	if err != nil {
		t.Fatal(err)
	}
	unchanged, err := ApplySelenaSurfaceV2(v1Mat, SelenaSurfaceV2Options{})
	if err != nil {
		t.Fatal(err)
	}
	if unchanged.VertexGLSL != "" || unchanged.VertexWGSL != "" || unchanged.FragmentGLSL != v1Mat.FragmentGLSL || unchanged.FragmentWGSL != v1Mat.FragmentWGSL {
		t.Fatal("empty v2 upgrade mutated v1 material")
	}

	// Rejects displacement snippets lacking selenaDisplace.
	if _, err := ApplySelenaSurfaceV2(v1Mat, SelenaSurfaceV2Options{
		Displace: &SelenaVertexDisplacement{GLSL: "void helper() {}"},
	}); err == nil {
		t.Fatal("expected error for displacement missing selenaDisplace")
	}
}

func TestSelenaSurfaceMaterialAcceptsABIv2Result(t *testing.T) {
	src := surfaceRockSource(t)
	v1Mat, layout, err := CompileSelenaMaterial(src, SelenaMaterialOptions{
		Uniforms: map[string]any{"albedo": "/rock.png"},
	})
	if err != nil {
		t.Fatal(err)
	}
	v2Mat, err := ApplySelenaSurfaceV2(v1Mat, SelenaSurfaceV2Options{
		Lobes: SelenaSurfaceV2Lobes{Iridescence: SelenaSurfaceFloat(0.75)},
		Displace: &SelenaVertexDisplacement{
			GLSL: "vec3 selenaDisplace(vec3 p, vec3 n, vec2 uv, float t) { return p; }",
			WGSL: "fn selenaDisplace(p: vec3<f32>, n: vec3<f32>, uv: vec2<f32>, t: f32) -> vec3<f32> { return p; }",
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	layout.Surface.ABI = SelenaSurfaceABIv2
	res := result.Result{
		Layout: layout,
		Artifacts: []result.Artifact{
			{Target: result.TargetWGSL, Source: v2Mat.FragmentWGSL, Vertex: v2Mat.VertexWGSL},
			{Target: result.TargetGLES, Vertex: v2Mat.VertexGLSL, Fragment: v2Mat.FragmentGLSL},
		},
	}
	mat, err := MaterialFromSelena(res, SelenaMaterialOptions{Uniforms: map[string]any{"albedo": "/rock.png"}})
	if err != nil {
		t.Fatalf("MaterialFromSelena(ABIv2) failed: %v", err)
	}
	surfaceMap := mat.ShaderLayout["surface"].(map[string]any)
	if surfaceMap["abi"] != SelenaSurfaceABIv2 || surfaceMap["version"] != SelenaSurfaceV2Version || surfaceMap["displace"] != true {
		t.Fatalf("unexpected v2 surface metadata: %#v", surfaceMap)
	}
}
