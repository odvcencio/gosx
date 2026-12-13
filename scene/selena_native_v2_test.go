//go:build !js || !wasm

package scene

import (
	"math"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/selena/bindings"
	"m31labs.dev/selena/result"
)

// nativeV2Fixture converts a compiled v1 surface material into the shape a
// native v2 compiler emits: a 19-field SelenaSurface struct, selenaOut_*
// locals for every field, and a 19-argument return. No example artifact or
// new compiler output is involved.
func nativeV2Fixture(t *testing.T) CustomMaterial {
	t.Helper()
	base, _, err := CompileSelenaMaterial(surfaceRockSource(t), SelenaMaterialOptions{
		Standard: StandardMaterial{BlendMode: BlendOpaque},
		Uniforms: map[string]any{"albedo": "/rock.png"},
	})
	if err != nil {
		t.Fatal(err)
	}
	extra := SelenaSurfaceV2Fields()[len(SelenaSurfaceV1Fields()):]
	expand := func(src string, wgsl bool) string {
		structStart := strings.Index(src, "struct SelenaSurface {")
		if structStart < 0 {
			t.Fatalf("fixture SelenaSurface struct not found")
		}
		rel := strings.Index(src[structStart:], "};")
		end := -1
		if rel >= 0 {
			end = structStart + rel
		}
		if end < 0 {
			t.Fatalf("fixture struct not found in %q", src[:min(len(src), 200)])
		}
		var fields strings.Builder
		for _, f := range extra {
			if wgsl {
				typ := "f32"
				if f.Type == "vec3" {
					typ = "vec3<f32>"
				}
				fields.WriteString("  " + f.Name + " : " + typ + ",\n")
			} else {
				fields.WriteString("  " + f.Type + " " + f.Name + ";\n")
			}
		}
		src = src[:end] + fields.String() + src[end:]
		// Declare the native selenaOut_* locals just before the return.
		ret := strings.LastIndex(src, "return SelenaSurface(")
		if ret < 0 {
			t.Fatalf("fixture return not found")
		}
		var decls strings.Builder
		for _, f := range extra {
			val := "0.0"
			if f.Type == "vec3" {
				val = "vec3(0.0, 0.0, 0.0)"
				if wgsl {
					val = "vec3<f32>(0.0, 0.0, 0.0)"
				}
			}
			if f.Name == "iridescenceIOR" {
				val = "1.3"
			}
			if f.Name == "iridescenceThickness" {
				val = "400.0"
			}
			kw := ""
			if wgsl {
				kw = "let "
			} else if f.Type == "vec3" {
				kw = "vec3 "
			} else {
				kw = "float "
			}
			decls.WriteString("  " + kw + "selenaOut_" + f.Name + " = " + val + ";\n")
		}
		src = src[:ret] + decls.String() + src[ret:]
		// Append the extra selenaOut_* locals to the 11-field return.
		ret = strings.LastIndex(src, "return SelenaSurface(")
		closeParen := strings.Index(src[ret:], ");")
		if closeParen < 0 {
			t.Fatalf("fixture return close not found")
		}
		var args strings.Builder
		for _, f := range extra {
			args.WriteString(", selenaOut_" + f.Name)
		}
		insertAt := ret + closeParen
		return src[:insertAt] + args.String() + src[insertAt:]
	}
	out := base
	surface := map[string]any{}
	for k, v := range base.ShaderLayout["surface"].(map[string]any) {
		surface[k] = v
	}
	surface["abi"] = SelenaSurfaceABIv2
	surface["version"] = SelenaSurfaceV2Version
	surface["outputs"] = []string{"sheenColor", "sheenRoughness"}
	layout := map[string]any{}
	for k, v := range base.ShaderLayout {
		layout[k] = v
	}
	layout["surface"] = surface
	out.ShaderLayout = layout
	out.FragmentGLSL = expand(base.FragmentGLSL, false)
	out.FragmentWGSL = expand(base.FragmentWGSL, true)
	return out
}

func returnArgs(t *testing.T, src string) []string {
	t.Helper()
	i := strings.LastIndex(src, "return SelenaSurface(")
	if i < 0 {
		t.Fatalf("no return SelenaSurface in:\n%s", src)
	}
	rest := src[i+len("return SelenaSurface("):]
	j := strings.Index(rest, ");")
	if j < 0 {
		t.Fatalf("unterminated return in:\n%s", src)
	}
	return splitSelenaSurfaceArgs(rest[:j])
}

func TestApplySelenaSurfaceV2NativeV2PreservesAuthoredAndMerges(t *testing.T) {
	mat := nativeV2Fixture(t)
	if args := returnArgs(t, mat.FragmentWGSL); len(args) != 19 {
		t.Fatalf("fixture WGSL return args = %d, want 19: %v", len(args), args)
	}
	origGLSL, origWGSL := mat.FragmentGLSL, mat.FragmentWGSL
	origOutputs := append([]string(nil), mat.ShaderLayout["surface"].(map[string]any)["outputs"].([]string)...)

	sheenColorStd := [3]float64{0.0, 1.0, 0.0}
	sheenRoughStd := 0.11
	opts := SelenaSurfaceV2Options{
		SelenaMaterialOptions: SelenaMaterialOptions{Standard: StandardMaterial{
			BlendMode: BlendOpaque,
			// Authored sheenRoughness must win over this Standard value.
			SheenRoughness: &sheenRoughStd,
			SheenColor:     &sheenColorStd,
			// Inactive (not in authored outputs): may receive defaults.
			Iridescence:    0.44,
			IridescenceIOR: func() *float64 { v := 1.77; return &v }(),
		}},
		Lobes: SelenaSurfaceV2Lobes{
			SheenColor:  SelenaSurfaceCode("vec3(9.0, 8.0, 7.0)", "vec3<f32>(9.0, 8.0, 7.0)"),
			Anisotropy:  SelenaSurfaceFloat(0.66),
			Iridescence: SelenaSurfaceFloat(0.55), // explicit wins over Standard 0.44
		},
	}
	got, err := ApplySelenaSurfaceV2(mat, opts)
	if err != nil {
		t.Fatal(err)
	}
	// Original material and its map/slice untouched.
	if mat.FragmentGLSL != origGLSL || mat.FragmentWGSL != origWGSL {
		t.Fatal("ApplySelenaSurfaceV2 mutated the original fragments")
	}
	if orig := mat.ShaderLayout["surface"].(map[string]any)["outputs"].([]string); !reflect.DeepEqual(orig, origOutputs) {
		t.Fatalf("original outputs mutated: %v", orig)
	}
	// Merged outputs: existing first in canonical Wave B order, no duplicates.
	surface := got.ShaderLayout["surface"].(map[string]any)
	outputs, _ := surface["outputs"].([]string)
	wantOutputs := []string{"sheenColor", "sheenRoughness", "iridescence", "iridescenceIOR", "anisotropy"}
	if !reflect.DeepEqual(outputs, wantOutputs) {
		t.Fatalf("outputs = %v, want %v", outputs, wantOutputs)
	}
	if surface["version"] != SelenaSurfaceV2Version {
		t.Fatalf("version = %v", surface["version"])
	}
	for _, tc := range []struct {
		name, src string
	}{
		{"GLSL", got.FragmentGLSL},
		{"WGSL", got.FragmentWGSL},
	} {
		args := returnArgs(t, tc.src)
		if len(args) != 19 {
			t.Fatalf("%s return args = %d, want 19: %v", tc.name, len(args), args)
		}
		byField := map[string]string{}
		for i, f := range SelenaSurfaceV2Fields() {
			byField[f.Name] = args[i]
		}
		if byField["sheenColor"] != "selenaOutV2_sheenColor" {
			t.Fatalf("%s sheenColor arg = %q, want selenaOutV2_sheenColor", tc.name, byField["sheenColor"])
		}
		// Exact-field replacement: iridescence must not clobber iridescenceIOR.
		if byField["iridescence"] != "selenaOutV2_iridescence" {
			t.Fatalf("%s iridescence arg = %q", tc.name, byField["iridescence"])
		}
		if byField["iridescenceIOR"] != "selenaOutV2_iridescenceIOR" {
			t.Fatalf("%s iridescenceIOR arg = %q, want Standard-default override (inactive)", tc.name, byField["iridescenceIOR"])
		}
		if byField["anisotropy"] != "selenaOutV2_anisotropy" {
			t.Fatalf("%s anisotropy arg = %q", tc.name, byField["anisotropy"])
		}
		// Authored wins over Standard: no override declaration for sheenRoughness.
		if byField["sheenRoughness"] != "selenaOut_sheenRoughness" {
			t.Fatalf("%s sheenRoughness arg = %q, want authored selenaOut_sheenRoughness", tc.name, byField["sheenRoughness"])
		}
		if strings.Contains(tc.src, "selenaOutV2_sheenRoughness") {
			t.Fatalf("%s redeclared authored sheenRoughness:\n%s", tc.name, tc.src)
		}
		// Untouched authored/absent fields keep their native locals.
		if byField["dispersion"] != "selenaOut_dispersion" || byField["clearcoatRoughness"] != "selenaOut_clearcoatRoughness" {
			t.Fatalf("%s dispersion/clearcoatRoughness args = %q/%q", tc.name, byField["dispersion"], byField["clearcoatRoughness"])
		}
		// Exactly one override declaration, and never a duplicate native decl.
		if n := strings.Count(tc.src, "selenaOutV2_sheenColor"); n != 2 {
			t.Fatalf("%s selenaOutV2_sheenColor occurrences = %d, want 2 (decl+arg):\n%s", tc.name, n, tc.src)
		}
	}
	// Backend-specific override expressions, WGSL let / GLSL typed decl.
	if !strings.Contains(got.FragmentWGSL, "let selenaOutV2_sheenColor = vec3<f32>(9.0, 8.0, 7.0);") {
		t.Fatalf("WGSL sheenColor override missing:\n%s", got.FragmentWGSL)
	}
	if !strings.Contains(got.FragmentGLSL, "vec3 selenaOutV2_sheenColor = vec3(9.0, 8.0, 7.0);") {
		t.Fatalf("GLSL sheenColor override missing:\n%s", got.FragmentGLSL)
	}
	if strings.Contains(got.FragmentWGSL, "selenaOut_sheenColor = vec3<f32>(9.0") {
		t.Fatal("WGSL assigns to immutable let selenaOut_sheenColor")
	}
	if n := strings.Count(got.FragmentWGSL, "let selenaOut_sheenColor"); n != 1 {
		t.Fatalf("WGSL duplicate selenaOut_sheenColor decls = %d", n)
	}
	if n := strings.Count(got.FragmentGLSL, "vec3 selenaOut_sheenColor"); n != 1 {
		t.Fatalf("GLSL duplicate selenaOut_sheenColor decls = %d", n)
	}
	if !strings.Contains(got.FragmentWGSL, "let selenaOutV2_anisotropy = 0.66;") || !strings.Contains(got.FragmentGLSL, "float selenaOutV2_anisotropy = 0.66;") {
		t.Fatalf("anisotropy override missing:\nGLSL %s\nWGSL %s", got.FragmentGLSL, got.FragmentWGSL)
	}
	if !strings.Contains(got.FragmentWGSL, "let selenaOutV2_iridescence = 0.55;") {
		t.Fatalf("explicit iridescence override missing:\n%s", got.FragmentWGSL)
	}

	// Idempotence: a second identical application is a fixed point.
	again, err := ApplySelenaSurfaceV2(got, opts)
	if err != nil {
		t.Fatal(err)
	}
	if again.FragmentGLSL != got.FragmentGLSL || again.FragmentWGSL != got.FragmentWGSL {
		t.Fatalf("not idempotent:\nfirst GLSL:\n%s\nsecond GLSL:\n%s\nfirst WGSL:\n%s\nsecond WGSL:\n%s", got.FragmentGLSL, again.FragmentGLSL, got.FragmentWGSL, again.FragmentWGSL)
	}
	if out2 := again.ShaderLayout["surface"].(map[string]any)["outputs"]; !reflect.DeepEqual(out2, outputs) {
		t.Fatalf("outputs not idempotent: %v vs %v", out2, outputs)
	}
}

func TestApplySelenaSurfaceV2NativeV2NoLobesPreservesOutputs(t *testing.T) {
	mat := nativeV2Fixture(t)
	got, err := ApplySelenaSurfaceV2(mat, SelenaSurfaceV2Options{})
	if err != nil {
		t.Fatal(err)
	}
	if got.FragmentGLSL != mat.FragmentGLSL || got.FragmentWGSL != mat.FragmentWGSL {
		t.Fatal("empty options mutated native v2 fragments")
	}
	if outs := got.ShaderLayout["surface"].(map[string]any)["outputs"]; !reflect.DeepEqual(outs, []string{"sheenColor", "sheenRoughness"}) {
		t.Fatalf("outputs = %v, want preserved authored outputs", outs)
	}
}

func TestApplySelenaSurfaceV2SequentialAnisotropyReplacesGeneratedDecl(t *testing.T) {
	mat := nativeV2Fixture(t)
	first, err := ApplySelenaSurfaceV2(mat, SelenaSurfaceV2Options{Lobes: SelenaSurfaceV2Lobes{Anisotropy: SelenaSurfaceFloat(0.11)}})
	if err != nil {
		t.Fatal(err)
	}
	declLine := func(src, needle string) string {
		for _, line := range strings.Split(src, "\n") {
			if strings.Contains(line, needle) && strings.Contains(line, "=") {
				return line
			}
		}
		return ""
	}
	second, err := ApplySelenaSurfaceV2(first, SelenaSurfaceV2Options{Lobes: SelenaSurfaceV2Lobes{Anisotropy: SelenaSurfaceFloat(0.22)}})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, before, after string }{{"GLSL", first.FragmentGLSL, second.FragmentGLSL}, {"WGSL", first.FragmentWGSL, second.FragmentWGSL}} {
		if !strings.Contains(tc.after, "selenaOutV2_anisotropy = 0.22;") || strings.Contains(tc.after, "selenaOutV2_anisotropy = 0.11;") {
			t.Fatalf("%s anisotropy not updated to latest:\n%s", tc.name, tc.after)
		}
		if n := strings.Count(tc.after, "selenaOutV2_anisotropy = "); n != 1 {
			t.Fatalf("%s selenaOutV2_anisotropy declarations = %d, want 1:\n%s", tc.name, n, tc.after)
		}
		if args := returnArgs(t, tc.after); args[16] != "selenaOutV2_anisotropy" {
			t.Fatalf("%s anisotropy arg = %q", tc.name, args[16])
		}
		if b, a := declLine(tc.before, "selenaOut_iridescenceIOR"), declLine(tc.after, "selenaOut_iridescenceIOR"); a != b {
			t.Fatalf("%s iridescenceIOR declaration changed %q -> %q", tc.name, b, a)
		}
		if b, a := declLine(tc.before, "selenaOutV2_iridescenceIOR"), declLine(tc.after, "selenaOutV2_iridescenceIOR"); a != b {
			t.Fatalf("%s iridescenceIOR override changed %q -> %q", tc.name, b, a)
		}
	}
}

func TestSelenaSurfaceV2DisplacementOnlyOutputs(t *testing.T) {
	res := result.Result{
		Layout: bindings.Layout{
			Material: "disp",
			Kind:     bindings.SurfaceKindSurface,
			Surface:  &bindings.SurfaceHook{ABI: SelenaSurfaceABIv2, Outputs: nil},
		},
		Artifacts: []result.Artifact{
			{Target: result.TargetWGSL, Source: "wgsl hook", Vertex: "vertex wgsl"},
			{Target: result.TargetGLES, Fragment: "frag glsl", Vertex: "vertex glsl"},
		},
	}
	mat, err := selenaSurfaceMaterial(res, SelenaMaterialOptions{Standard: StandardMaterial{BlendMode: BlendOpaque}})
	if err != nil {
		t.Fatal(err)
	}
	surface := mat.ShaderLayout["surface"].(map[string]any)
	if outs, ok := surface["outputs"].([]string); !ok || outs == nil || len(outs) != 0 {
		t.Fatalf("outputs = %#v want non-nil empty []string{}", surface["outputs"])
	}
	if surface["displace"] != true {
		t.Fatalf("displace = %v want true", surface["displace"])
	}
	if surface["version"] != SelenaSurfaceV2Version {
		t.Fatalf("version = %v", surface["version"])
	}
}

func TestValidateSelenaSurfaceUniformsIntUintBool(t *testing.T) {
	layout := bindings.Layout{UniformBlock: bindings.UniformBlock{Size: 48,
		Fields: []bindings.Field{
			{Name: "f", Type: "float", Offset: 0, Size: 4, Count: 1},
			{Name: "i", Type: "int", Offset: 4, Size: 4, Count: 1},
			{Name: "iarr", Type: "int", Offset: 8, Size: 12, Count: 3},
			{Name: "u", Type: "uint", Offset: 20, Size: 4, Count: 1},
			{Name: "uarr", Type: "uint", Offset: 24, Size: 8, Count: 2},
			{Name: "b", Type: "bool", Offset: 32, Size: 4, Count: 1},
			{Name: "barr", Type: "bool", Offset: 36, Size: 8, Count: 2},
			{Name: "withDef", Type: "int", Offset: 44, Size: 4, Count: 1},
		},
		Defaults: []bindings.DefaultValue{
			{Name: "f", Type: "float", Values: []float32{0}},
			{Name: "withDef", Type: "int", Values: []float32{7}},
		},
	}}
	good := map[string]any{"f": 1.5, "i": int32(-2), "iarr": []any{1, 2.0, int64(3)}, "u": uint32(4), "uarr": []uint32{1, 2}, "b": true, "barr": []any{1, 0.0}}
	if err := validateSelenaSurfaceUniforms(layout, good); err != nil {
		t.Fatal(err)
	}
	bad := []struct {
		name   string
		mutate func(map[string]any)
	}{
		{"int fraction", func(m map[string]any) { m["i"] = 1.5 }},
		{"int nan", func(m map[string]any) { m["i"] = math.NaN() }},
		{"int inf", func(m map[string]any) { m["i"] = math.Inf(1) }},
		{"int string", func(m map[string]any) { m["i"] = "x" }},
		{"int bool", func(m map[string]any) { m["i"] = true }},
		{"int array len", func(m map[string]any) { m["iarr"] = []int{1, 2} }},
		{"int array elem", func(m map[string]any) { m["iarr"] = []any{1, "x", 3} }},
		{"uint negative", func(m map[string]any) { m["u"] = -1 }},
		{"uint fraction", func(m map[string]any) { m["u"] = 1.2 }},
		{"uint array len", func(m map[string]any) { m["uarr"] = []uint32{1} }},
		{"bool two", func(m map[string]any) { m["b"] = 2 }},
		{"bool string", func(m map[string]any) { m["b"] = "true" }},
		{"bool array len", func(m map[string]any) { m["barr"] = []bool{true} }},
		{"bool array elem", func(m map[string]any) { m["barr"] = []any{true, 2} }},
		{"missing int", func(m map[string]any) { delete(m, "i") }},
	}
	for _, tc := range bad {
		m := map[string]any{}
		for k, v := range good {
			m[k] = v
		}
		tc.mutate(m)
		if err := validateSelenaSurfaceUniforms(layout, m); err == nil {
			t.Errorf("%s: want error", tc.name)
		}
	}
}
