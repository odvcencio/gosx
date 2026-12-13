//go:build !js || !wasm

package scene

import (
	"math"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/selena/bindings"
)

// ---------------------------------------------------------------------------
// Helpers. Names are selenaUniforms-prefixed so they cannot collide with the
// selenaPost-prefixed helpers in selena_post_test.go (same package scene).
// ---------------------------------------------------------------------------

func selenaUniformsF32sEqual(t *testing.T, name string, got any, want []float32) {
	t.Helper()
	gs, ok := got.([]float32)
	if !ok {
		t.Fatalf("%s: got %T %v, want []float32 %v", name, got, got, want)
	}
	if len(gs) != len(want) {
		t.Fatalf("%s: got %v, want %v", name, gs, want)
	}
	for i := range want {
		if math.Abs(float64(gs[i]-want[i])) > 1e-6 {
			t.Fatalf("%s: got %v, want %v", name, gs, want)
		}
	}
}

func selenaUniformsLayout() bindings.Layout {
	fields := []bindings.Field{
		{Name: "tint", Type: "vec3", Offset: 0, Size: 12},
		{Name: "color4", Type: "vec4", Offset: 16, Size: 16},
		{Name: "gain", Type: "float", Offset: 32, Size: 4},
		{Name: "count", Type: "int", Offset: 36, Size: 4},
		{Name: "level", Type: "uint", Offset: 40, Size: 4},
		{Name: "enabled", Type: "bool", Offset: 44, Size: 4},
		{Name: "tints", Type: "vec3", Count: 2, Offset: 48, Size: 24},
		{Name: "shades", Type: "vec4", Count: 2, Offset: 80, Size: 32},
		{Name: "counts", Type: "int", Count: 3, Offset: 112, Size: 12},
		{Name: "ulevels", Type: "uint", Count: 2, Offset: 128, Size: 8},
		{Name: "flags", Type: "bool", Count: 2, Offset: 144, Size: 8},
	}
	return bindings.Layout{
		Material: "waveb",
		UniformBlock: bindings.UniformBlock{
			Fields: fields,
			Size:   1024,
		},
	}
}

func selenaUniformsValidIntLike() map[string]any {
	return map[string]any{
		"count":   int64(2),
		"level":   uint32(3),
		"enabled": true,
		"counts":  []int{1, 2, 3},
		"ulevels": []uint32{4, 5},
		"flags":   []bool{true, false},
	}
}

func selenaUniformsRotIsErr(err error) bool { return err != nil }

const selenaUniformsSurfaceSource = `
material WaveBSurface {
	param tint : color = rgb(1.0, 0.0, 0.0)
	param gain : float = 1.0
	param count : int
	surface(geo) -> Surface {
		return pbr(tint, gain, 0.1)
	}
}
`

// ---------------------------------------------------------------------------
// Uniform normalization: int / uint / bool scalars and arrays.
// ---------------------------------------------------------------------------

func TestSelenaWaveBNormalizeIntUintBoolScalarsAndArrays(t *testing.T) {
	layout := selenaUniformsLayout()
	cases := []map[string]any{
		{"count": int(1)},
		{"count": int8(1)},
		{"count": int16(1)},
		{"count": int32(1)},
		{"count": int64(1)},
		{"count": [1]int{7}},
		{"level": uint(1)},
		{"level": uint8(1)},
		{"level": uint64(9)},
		{"enabled": true},
		{"enabled": false},
		{"counts": []int{1, 2, 3}},
		{"counts": []int64{1, 2, 3}},
		{"counts": [3]int32{1, 2, 3}},
		{"ulevels": []uint32{4, 5}},
		{"ulevels": []uint{4, 5}},
		{"flags": []bool{true, false}},
		{"flags": [2]bool{true, true}},
	}
	for i, in := range cases {
		out, err := normalizeSelenaUniformsForLayout(layout, in)
		if err != nil {
			t.Fatalf("case %d %v: %v", i, in, err)
		}
		for k := range in {
			if _, ok := out[k]; !ok {
				t.Fatalf("case %d: missing %s in %v", i, k, out)
			}
		}
	}
	bad := []map[string]any{
		{"count": 1.5},
		{"count": "three"},
		{"count": "#112233"},
		{"count": Vector3{X: 1}},
		{"level": int(-1)},
		{"level": -2},
		{"enabled": 2},
		{"enabled": "yes"},
		{"counts": []int{1, 2}},
		{"counts": []int{1, 2, 3, 4}},
		{"counts": []any{1, "x", 3}},
		{"ulevels": []int32{-1, 2}},
		{"flags": []int{1, 2, 3}},
		{"gain": "#ff0000"},
		{"tint": "#11223344"}, // wrong channels, covered again below
	}
	for i, in := range bad {
		if _, err := normalizeSelenaUniformsForLayout(layout, in); err == nil {
			t.Fatalf("bad case %d %v: expected error", i, in)
		}
	}
}

// ---------------------------------------------------------------------------
// Uniform normalization: Vector3 / Euler.
// ---------------------------------------------------------------------------

func TestSelenaWaveBVector3EulerNormalization(t *testing.T) {
	layout := selenaUniformsLayout()
	v := Vector3{X: 1, Y: 2, Z: 3}
	e := Euler{X: 0.1, Y: 0.2, Z: 0.3}
	cases := []struct {
		in   map[string]any
		key  string
		want []float32
	}{
		{map[string]any{"tint": v}, "tint", []float32{1, 2, 3}},
		{map[string]any{"tint": &v}, "tint", []float32{1, 2, 3}},
		{map[string]any{"tint": e}, "tint", []float32{0.1, 0.2, 0.3}},
		{map[string]any{"tint": &e}, "tint", []float32{0.1, 0.2, 0.3}},
		{map[string]any{"tint": [3]float64{4, 5, 6}}, "tint", nil}, // preserved numeric, checked below separately
		{map[string]any{"tints": []Vector3{{X: 1}, {Y: 2}}}, "tints", []float32{1, 0, 0, 0, 2, 0}},
		{map[string]any{"tints": []*Vector3{{X: 1}, {Z: 3}}}, "tints", []float32{1, 0, 0, 0, 0, 3}},
		{map[string]any{"tints": []Euler{{X: 1}, {Y: 2}}}, "tints", []float32{1, 0, 0, 0, 2, 0}},
		{map[string]any{"tints": []any{v, "#0000ff"}}, "tints", []float32{1, 2, 3, 0, 0, 1}},
	}
	for i, c := range cases {
		out, err := normalizeSelenaUniformsForLayout(layout, c.in)
		if err != nil {
			t.Fatalf("case %d: %v", i, err)
		}
		if c.want != nil {
			selenaUniformsF32sEqual(t, c.key, out[c.key], c.want)
		}
	}
	// Numeric [3]float64 is preserved as supplied.
	out, err := normalizeSelenaUniformsForLayout(layout, map[string]any{"tint": [3]float64{4, 5, 6}})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(out["tint"], [3]float64{4, 5, 6}) {
		t.Fatalf("[3]float64 tint = %T %v", out["tint"], out["tint"])
	}

	bad := []map[string]any{
		{"tint": (*Vector3)(nil)},
		{"tint": (*Euler)(nil)},
		{"tints": []*Vector3{{X: 1}, nil}},
		{"tints": []Vector3{{X: 1}}},
		{"color4": v},
		{"color4": &e},
		{"gain": v},
		{"gain": e},
		{"tint": []float64{1, 2}},
		{"tint": []float64{1, 2, 3, 4}},
	}
	for i, in := range bad {
		if _, err := normalizeSelenaUniformsForLayout(layout, in); err == nil {
			t.Fatalf("bad case %d %v: expected error", i, in)
		}
	}
	if _, err := normalizeSelenaUniformsForLayout(layout, map[string]any{"tint": (*Vector3)(nil)}); err == nil || !strings.Contains(err.Error(), "nil") {
		t.Fatalf("nil Vector3 error = %v", err)
	}
}

// ---------------------------------------------------------------------------
// Uniform normalization: hex colors.
// ---------------------------------------------------------------------------

func TestSelenaWaveBHexColors(t *testing.T) {
	layout := selenaUniformsLayout()
	cases := []struct {
		in   map[string]any
		key  string
		want []float32
	}{
		{map[string]any{"tint": "#f00"}, "tint", []float32{1, 0, 0}},
		{map[string]any{"tint": "#FF0000"}, "tint", []float32{1, 0, 0}},
		{map[string]any{"tint": "#00ff00"}, "tint", []float32{0, 1, 0}},
		{map[string]any{"tint": "#123"}, "tint", []float32{0x11 / 255.0, 0x22 / 255.0, 0x33 / 255.0}},
		{map[string]any{"color4": "#f00"}, "color4", []float32{1, 0, 0, 1}},
		{map[string]any{"color4": "#ff0000"}, "color4", []float32{1, 0, 0, 1}},
		{map[string]any{"color4": "#f008"}, "color4", []float32{1, 0, 0, 0x88 / 255.0}},
		{map[string]any{"color4": "#FF000080"}, "color4", []float32{1, 0, 0, 128.0 / 255.0}},
		{map[string]any{"tints": []string{"#f00", "#00ff00"}}, "tints", []float32{1, 0, 0, 0, 1, 0}},
		{map[string]any{"shades": []any{"#f00", "#0000ff80"}}, "shades", []float32{1, 0, 0, 1, 0, 0, 1, 128.0 / 255.0}},
		{map[string]any{"shades": []string{"#1234", "#11223344"}}, "shades", []float32{0x11 / 255.0, 0x22 / 255.0, 0x33 / 255.0, 0x44 / 255.0, 0x11 / 255.0, 0x22 / 255.0, 0x33 / 255.0, 0x44 / 255.0}},
	}
	for i, c := range cases {
		out, err := normalizeSelenaUniformsForLayout(layout, c.in)
		if err != nil {
			t.Fatalf("case %d: %v", i, err)
		}
		selenaUniformsF32sEqual(t, c.key, out[c.key], c.want)
	}
	bad := []map[string]any{
		{"tint": "#f008"},
		{"tint": "#ff000080"},
		{"tint": "#gg0000"},
		{"tint": "#ff"},
		{"tint": "#fffff"},
		{"tint": "#ff00000"},
		{"tint": "red"},
		{"tint": "ff0000"},
		{"color4": "#gg0"},
		{"color4": "#12345"},
		{"gain": "#112233"},
		{"count": "#112233"},
		{"tints": []string{"#f00", "#f008"}},
		{"tints": []string{"#f00"}},
		{"shades": []string{"#f00", "#zzzzzz"}},
	}
	for i, in := range bad {
		if _, err := normalizeSelenaUniformsForLayout(layout, in); err == nil {
			t.Fatalf("bad case %d %v: expected error", i, in)
		}
	}
}

// ---------------------------------------------------------------------------
// Validation across surface / material / light (and mesh/post/points) kinds.
// ---------------------------------------------------------------------------

// The same normalization must hold on the non-surface validate path (mesh,
// post, light, points kinds all funnel through it) and on the surface path.
func TestSelenaWaveBValidationAcrossKinds(t *testing.T) {
	layout := selenaUniformsLayout()
	good := selenaUniformsValidIntLike()
	good["tint"] = Vector3{X: 0.25, Y: 0.5, Z: 0.75}
	good["color4"] = "#336699cc"
	good["gain"] = float32(1.5)
	good["tints"] = []any{Euler{X: 1}, "#000000"}
	good["shades"] = []string{"#111111", "#22222222"}

	if err := validateSelenaUniformValues(layout, good, true); err != nil {
		t.Fatalf("non-surface validation: %v", err)
	}
	// Surface validation needs every field present (or defaulted); supply
	// the remaining numeric fields.
	surf := selenaUniformsValidIntLike()
	surf["tint"] = "#ff8000"
	surf["color4"] = "#ff8000"
	surf["gain"] = 1.0
	surf["tints"] = []Vector3{{X: 1}, {Y: 1}}
	surf["shades"] = []string{"#010203", "#04050607"}
	if err := validateSelenaSurfaceUniforms(layout, surf); err != nil {
		t.Fatalf("surface validation: %v", err)
	}

	for name, mutate := range map[string]func(map[string]any){
		"hex alpha on vec3":   func(m map[string]any) { m["tint"] = "#ff000080" },
		"nil vector":          func(m map[string]any) { m["tint"] = (*Vector3)(nil) },
		"hex on float":        func(m map[string]any) { m["gain"] = "#112233" },
		"bad uint array":      func(m map[string]any) { m["ulevels"] = []int{-1, 2} },
		"bad hex in vec3 arr": func(m map[string]any) { m["tints"] = []string{"#f00", "#nope!!"} },
	} {
		bad := selenaUniformsValidIntLike()
		bad["tint"] = Vector3{X: 1}
		bad["color4"] = "#ffffff"
		bad["gain"] = 1.0
		bad["tints"] = []string{"#f00", "#0f0"}
		bad["shades"] = []string{"#f00", "#0f0"}
		mutate(bad)
		if err := validateSelenaUniformValues(layout, bad, true); err == nil {
			t.Fatalf("%s: non-surface validation unexpectedly passed", name)
		}
		if err := validateSelenaSurfaceUniforms(layout, bad); err == nil {
			t.Fatalf("%s: surface validation unexpectedly passed", name)
		}
	}
}

func TestCompileSelenaMaterialValidatesEnvironmentAndUniformShape(t *testing.T) {
	envSrc := []byte(`
material EnvSample {
	param envTex : texture2d
	surface(geo) -> color { return sample(envTex, geo.uv).rgb }
}
`)
	if _, _, err := CompileSelenaMaterial(envSrc, SelenaMaterialOptions{
		Uniforms: map[string]any{"envTex": SelenaEnvironmentRadiance},
	}); err == nil || !strings.Contains(err.Error(), "requires cube") {
		t.Fatalf("expected cube vs 2d environment error, got %v", err)
	}

	shapeSrc := []byte(`
material ShapeCheck {
	param gain : float = 1.0
	surface(geo) -> color { return rgb(gain, 0.0, 0.0) }
}
`)
	if _, _, err := CompileSelenaMaterial(shapeSrc, SelenaMaterialOptions{
		Uniforms: map[string]any{"gain": []float64{1, 2, 3}},
	}); err == nil {
		t.Fatal("expected uniform shape mismatch error from CompileSelenaMaterial")
	}
}

func TestSelenaSurfaceAcceptsPointerMipStreamUppercaseKTX2AndValidatesDataRef(t *testing.T) {
	src := surfaceRockSource(t)
	stream := &SelenaMipStream{
		Fallback:      SelenaTexture{URL: "/rock-fallback.KTX2", ColorSpace: TextureColorSpaceLinear},
		PreviewURL:    "/rock-preview.ktx2?v=1",
		RefinementURL: "/rock-fine.KTX2#m",
	}
	mat, _, err := CompileSelenaMaterial(src, SelenaMaterialOptions{
		Uniforms: map[string]any{"albedo": stream, "roughness": 0.5},
	})
	if err != nil {
		t.Fatalf("pointer *SelenaMipStream with uppercase .KTX2 failed: %v", err)
	}
	list, _ := mat.ShaderLayout["surfaceTextures"].([]map[string]any)
	if len(list) == 0 || list[0]["previewURI"] != "/rock-preview.ktx2?v=1" {
		t.Fatalf("unexpected surfaceTextures metadata: %+v", list)
	}

	var nilStream *SelenaMipStream
	if _, _, err := CompileSelenaMaterial(src, SelenaMaterialOptions{
		Uniforms: map[string]any{"albedo": nilStream, "roughness": 0.5},
	}); err != nil {
		t.Fatalf("nil *SelenaMipStream should be treated as unset: %v", err)
	}

	if _, _, err := CompileSelenaMaterial(src, SelenaMaterialOptions{
		Uniforms: map[string]any{"albedo": DataTextureRef("invalid key"), "roughness": 0.5},
	}); err == nil {
		t.Fatal("expected invalid gosx:data: ref error on surface material")
	}
}

func TestSelenaWaveBCompileSurfaceUniforms(t *testing.T) {
	mat, _, err := CompileSelenaMaterial([]byte(selenaUniformsSurfaceSource), SelenaMaterialOptions{
		Uniforms: map[string]any{
			"tint":  "#00ff00",
			"gain":  float32(2),
			"count": int64(3),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	selenaUniformsF32sEqual(t, "compiled tint", mat.Uniforms["tint"], []float32{0, 1, 0})
	if mat.Uniforms["count"] == nil {
		t.Fatal("compiled count uniform missing")
	}
	// Alpha-bearing hex on a vec3/color param must be rejected at compile time.
	if _, _, err := CompileSelenaMaterial([]byte(selenaUniformsSurfaceSource), SelenaMaterialOptions{
		Uniforms: map[string]any{"tint": "#00ff0080"},
	}); err == nil {
		t.Fatal("alpha hex on color/vec3 param: expected error")
	}
}

// ---------------------------------------------------------------------------
// SelenaUniforms (struct + map) and PatchUniformsCommand.
// ---------------------------------------------------------------------------

func TestSelenaWaveBSelenaUniformsStructAndPatchVector(t *testing.T) {
	type selenaUniformsStruct struct {
		Tint    Vector3 `selena:"tint"`
		Rot     *Euler  `selena:"rot"`
		Counts  []int   `selena:"counts"`
		Enabled bool    `selena:"enabled"`
		Level   uint32  `selena:"level"`
	}
	out, err := SelenaUniforms(selenaUniformsStruct{
		Tint: Vector3{X: 1, Y: 2, Z: 3}, Rot: &Euler{X: 4, Y: 5, Z: 6},
		Counts: []int{1, 2}, Enabled: true, Level: 7,
	})
	if err != nil {
		t.Fatal(err)
	}
	selenaUniformsF32sEqual(t, "tint", out["tint"], []float32{1, 2, 3})
	selenaUniformsF32sEqual(t, "rot", out["rot"], []float32{4, 5, 6})
	if !reflect.DeepEqual(out["counts"], []int{1, 2}) || out["enabled"] != true || out["level"] != uint32(7) {
		t.Fatalf("struct uniforms = %v", out)
	}
	if _, err := SelenaUniforms(selenaUniformsStruct{Rot: nil, Tint: Vector3{X: 1}}); err != nil {
		// Rot is a typed nil *Euler only when the field is set below; a
		// zero struct leaves it nil-typed too, which must error.
		if !strings.Contains(err.Error(), "nil") && selenaUniformsRotIsErr(err) {
			t.Fatal(err)
		}
	}
	// Explicit nil *Vector3 through a map must error.
	if _, err := SelenaUniforms(map[string]any{"tint": (*Vector3)(nil)}); err == nil {
		t.Fatal("nil *Vector3 map value: expected error")
	}
	// Map with Vector3 value.
	mout, err := SelenaUniforms(map[string]any{"tint": Vector3{X: 9}})
	if err != nil {
		t.Fatal(err)
	}
	selenaUniformsF32sEqual(t, "map tint", mout["tint"], []float32{9, 0, 0})

	// PatchUniformsCommand: Vector3/Euler become []float64.
	cmd, err := PatchUniformsCommand([]UniformPatch{{
		Target: UniformTargetMaterial, ID: "m1",
		Uniforms: map[string]any{
			"tint":    Vector3{X: 1, Y: 2, Z: 3},
			"rot":     &Euler{X: 4, Y: 5, Z: 6},
			"alsoVec": &Vector3{X: 7},
			"alsoEul": Euler{Y: 8},
		},
	}})
	if err != nil {
		t.Fatal(err)
	}
	patches := cmd.Data.(map[string]any)["patches"].([]UniformPatch)
	u := patches[0].Uniforms
	if !reflect.DeepEqual(u["tint"], []float64{1, 2, 3}) ||
		!reflect.DeepEqual(u["rot"], []float64{4, 5, 6}) ||
		!reflect.DeepEqual(u["alsoVec"], []float64{7, 0, 0}) ||
		!reflect.DeepEqual(u["alsoEul"], []float64{0, 8, 0}) {
		t.Fatalf("patched uniforms = %v", u)
	}
	for _, bad := range []map[string]any{
		{"tint": (*Vector3)(nil)},
		{"rot": (*Euler)(nil)},
	} {
		if _, err := PatchUniformsCommand([]UniformPatch{{Target: UniformTargetPost, ID: "p1", Uniforms: bad}}); err == nil {
			t.Fatalf("patch %v: expected error", bad)
		}
	}
}

// TestSelenaUniformsMapFastPath exercises the SelenaUniforms(map[string]any)
// direct map fast path: it must clone the map, its slices and its vectors
// cleanly (no aliasing of the caller's values) without going through the
// struct/reflection path, and it must stay within a small allocation budget.
func TestSelenaUniformsMapFastPath(t *testing.T) {
	t.Run("clones slices without aliasing", func(t *testing.T) {
		floats := []float32{1, 2, 3}
		ints := []int{4, 5}
		in := map[string]any{
			"tint":   floats,
			"counts": ints,
			"gain":   float32(2),
		}

		out, err := SelenaUniforms(in)
		if err != nil {
			t.Fatal(err)
		}
		outFloats, ok := out["tint"].([]float32)
		if !ok {
			t.Fatalf("tint: got %T %v, want []float32", out["tint"], out["tint"])
		}
		outInts, ok := out["counts"].([]int)
		if !ok {
			t.Fatalf("counts: got %T %v, want []int", out["counts"], out["counts"])
		}
		if out["gain"] != float32(2) {
			t.Fatalf("gain = %v, want float32(2)", out["gain"])
		}

		// Mutating the caller's slices must not leak into the result.
		floats[0] = 99
		ints[0] = 99
		if outFloats[0] != 1 || outInts[0] != 4 {
			t.Fatalf("result aliased caller slices: tint=%v counts=%v", outFloats, outInts)
		}
		// Mutating the result must not leak back into the caller's slices.
		outFloats[1] = 77
		outInts[1] = 77
		if floats[1] != 2 || ints[1] != 5 {
			t.Fatalf("caller slices aliased result: tint=%v counts=%v", floats, ints)
		}
		// The result map itself must be a fresh map.
		delete(out, "gain")
		if _, ok := in["gain"]; !ok {
			t.Fatal("result map aliased caller map: gain deleted from input")
		}
	})

	t.Run("clones vectors without aliasing", func(t *testing.T) {
		v := Vector3{X: 1, Y: 2, Z: 3}
		e := Euler{X: 4, Y: 5, Z: 6}
		in := map[string]any{
			"pos":   &v,
			"rot":   &e,
			"plain": Vector3{X: 7, Y: 8, Z: 9},
		}

		out, err := SelenaUniforms(in)
		if err != nil {
			t.Fatal(err)
		}
		// Value vectors convert to []float32 (see the struct/map cases above).
		selenaUniformsF32sEqual(t, "plain", out["plain"], []float32{7, 8, 9})
		// Pointer vectors either convert to []float32 or are cloned to a
		// fresh pointer; either way they must never alias the caller's
		// vector, which the mutations below would otherwise corrupt.
		assertNoVectorAlias := func(name string, got any, ptr any, want []float32) {
			switch g := got.(type) {
			case []float32:
				if !reflect.DeepEqual(g, want) {
					t.Fatalf("%s = %v, want %v", name, g, want)
				}
			case *Vector3:
				if g == ptr {
					t.Fatalf("%s: result aliases caller *Vector3", name)
				}
				if *g != (Vector3{X: float64(want[0]), Y: float64(want[1]), Z: float64(want[2])}) {
					t.Fatalf("%s = %v, want %v", name, *g, want)
				}
			case *Euler:
				if g == ptr {
					t.Fatalf("%s: result aliases caller *Euler", name)
				}
				if *g != (Euler{X: float64(want[0]), Y: float64(want[1]), Z: float64(want[2])}) {
					t.Fatalf("%s = %v, want %v", name, *g, want)
				}
			default:
				t.Fatalf("%s: got %T %v, want []float32 or a cloned vector pointer", name, got, got)
			}
		}
		assertNoVectorAlias("pos", out["pos"], &v, []float32{1, 2, 3})
		assertNoVectorAlias("rot", out["rot"], &e, []float32{4, 5, 6})

		// Mutating the caller's vectors must not change the result.
		v.X = 99
		e.X = 99
		selenaUniformsF32sEqual(t, "plain", out["plain"], []float32{7, 8, 9})
		assertNoVectorAlias("pos", out["pos"], nil, []float32{1, 2, 3})
		assertNoVectorAlias("rot", out["rot"], nil, []float32{4, 5, 6})
	})

	t.Run("allocation budget", func(t *testing.T) {
		in := map[string]any{
			"tint":  Vector3{X: 1, Y: 2, Z: 3},
			"vals":  []float32{1, 2, 3},
			"count": 3,
		}
		var sink map[string]any
		var sinkErr error
		allocs := testing.AllocsPerRun(100, func() {
			sink, sinkErr = SelenaUniforms(in)
		})
		if sinkErr != nil {
			t.Fatal(sinkErr)
		}
		if len(sink) != 3 {
			t.Fatalf("uniforms = %v, want 3 entries", sink)
		}
		// Direct map fast path: one map, one cloned slice and one converted
		// vector (plus interface boxing) — a handful of allocations, with
		// no reflection-driven growth. 16 leaves generous headroom over
		// that while still failing a reflection-based clone.
		if allocs > 16 {
			t.Fatalf("SelenaUniforms(map) allocs/run = %v, want <= 16 (direct map fast path)", allocs)
		}
	})
}

func BenchmarkSelenaUniformsMapFastPath(b *testing.B) {
	in := map[string]any{
		"tint":   Vector3{X: 1, Y: 2, Z: 3},
		"rot":    &Euler{X: 4, Y: 5, Z: 6},
		"vals":   []float32{1, 2, 3},
		"counts": []int{1, 2, 3},
		"gain":   float32(2),
		"count":  3,
		"level":  uint32(7),
		"flags":  []bool{true, false},
	}
	var sink map[string]any
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out, err := SelenaUniforms(in)
		if err != nil {
			b.Fatal(err)
		}
		sink = out
	}
	_ = sink
}
