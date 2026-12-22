package scene

import (
	"bytes"
	"encoding/binary"
	"math"
	"testing"
	"time"
)

// procTexDecodeHalfFloat decodes one IEEE binary16 value (test helper; the
// package only exports the encoder).
func procTexDecodeHalfFloat(bits uint16) float32 {
	sign := float32(1)
	if bits&0x8000 != 0 {
		sign = -1
	}
	exp := int(bits>>10) & 0x1f
	frac := float32(bits&0x3ff) / 1024
	switch {
	case exp == 0:
		return sign * frac * (1.0 / 65536) // subnormal: frac * 2^-14
	case exp == 31:
		if frac != 0 {
			return float32(math.NaN())
		}
		if sign < 0 {
			return float32(math.Inf(-1))
		}
		return float32(math.Inf(1))
	default:
		return sign * (1 + frac) * float32(math.Pow(2, float64(exp-15)))
	}
}

// procTexRGBA returns width*height RGBA texels decoded as float64s.
func procTexRGBA(t *testing.T, f DataTextureFrame) [][4]float64 {
	t.Helper()
	n := f.Width * f.Height
	out := make([][4]float64, n)
	switch f.Format {
	case TextureRGBA8Unorm:
		if len(f.Texels) != n*4 {
			t.Fatalf("RGBA8 texels = %d bytes, want %d", len(f.Texels), n*4)
		}
		for i := range out {
			for c := 0; c < 4; c++ {
				out[i][c] = float64(f.Texels[i*4+c]) / 255
			}
		}
	case TextureRGBA16Float:
		if len(f.Texels) != n*8 {
			t.Fatalf("RGBA16Float texels = %d bytes, want %d", len(f.Texels), n*8)
		}
		for i := range out {
			for c := 0; c < 4; c++ {
				out[i][c] = float64(procTexDecodeHalfFloat(binary.LittleEndian.Uint16(f.Texels[i*8+c*2:])))
			}
		}
	case TextureRGBA32Float:
		if len(f.Texels) != n*16 {
			t.Fatalf("RGBA32Float texels = %d bytes, want %d", len(f.Texels), n*16)
		}
		for i := range out {
			for c := 0; c < 4; c++ {
				out[i][c] = float64(math.Float32frombits(binary.LittleEndian.Uint32(f.Texels[i*16+c*4:])))
			}
		}
	default:
		t.Fatalf("procTexRGBA: unsupported format %v", f.Format)
	}
	return out
}

func procTexClose(t *testing.T, what string, got, want [4]float64, tol float64) {
	t.Helper()
	for c := 0; c < 4; c++ {
		if math.Abs(got[c]-want[c]) > tol {
			t.Errorf("%s = %v, want %v (tol %v)", what, got, want, tol)
		}
	}
}

func TestDecodeDataTextureFrameColorRamp(t *testing.T) {
	stops := []ColorStop{
		{Pos: 0, Color: [4]float64{0, 0, 0, 1}},
		{Pos: 1, Color: [4]float64{1, 0.5, 0, 1}},
	}
	cases := []struct {
		format TextureFormat
		tol    float64
	}{
		{TextureRGBA8Unorm, 1.0 / 255},
		{TextureRGBA16Float, 1e-3},
		{TextureRGBA32Float, 1e-6},
	}
	for _, tc := range cases {
		raw, err := BuildColorRampDataTexture("ramp", 7, 5, stops, tc.format)
		if err != nil {
			t.Fatalf("format %v: BuildColorRampDataTexture: %v", tc.format, err)
		}
		f, err := DecodeDataTextureFrame(raw)
		if err != nil {
			t.Fatalf("format %v: DecodeDataTextureFrame: %v", tc.format, err)
		}
		if f.Key != "ramp" || f.Revision != 7 || f.Op != DataTextureWrite || f.Format != tc.format {
			t.Errorf("format %v: frame = %+v, want key=ramp rev=7 op=write format=%v", tc.format, f, tc.format)
		}
		if f.Width != 5 || f.Height != 1 || f.RectWidth != 5 || f.RectHeight != 1 || f.OriginX != 0 || f.OriginY != 0 {
			t.Errorf("format %v: frame geometry %dx%d rect %dx%d at (%d,%d), want 5x1 rect 5x1 at (0,0)",
				tc.format, f.Width, f.Height, f.RectWidth, f.RectHeight, f.OriginX, f.OriginY)
		}
		px := procTexRGBA(t, f)
		procTexClose(t, "first texel", px[0], [4]float64{0, 0, 0, 1}, tc.tol)
		// Midpoint lerp check: x=2 of width 5 => t=0.5 => (0.5, 0.25, 0, 1).
		procTexClose(t, "midpoint texel", px[2], [4]float64{0.5, 0.25, 0, 1}, tc.tol)
		procTexClose(t, "last texel", px[4], [4]float64{1, 0.5, 0, 1}, tc.tol)
	}
}

func TestBuildColorLUTStripDataTexture(t *testing.T) {
	raw, err := BuildColorLUTStripDataTexture("lut", 3, 8, DefaultColorLUTTransform(), TextureRGBA32Float)
	if err != nil {
		t.Fatalf("BuildColorLUTStripDataTexture: %v", err)
	}
	f, err := DecodeDataTextureFrame(raw)
	if err != nil {
		t.Fatalf("DecodeDataTextureFrame: %v", err)
	}
	if f.Width != 64 || f.Height != 8 {
		t.Fatalf("LUT size = %dx%d, want 64x8 for size=8", f.Width, f.Height)
	}
	px := procTexRGBA(t, f)
	at := func(r, g, b int) [4]float64 {
		// Layout: x = blue*size + red, y = green.
		return px[g*f.Width+(b*8+r)]
	}
	// DefaultColorLUTTransform() must be the identity transform.
	procTexClose(t, "identity red", at(7, 0, 0), [4]float64{1, 0, 0, 1}, 1e-6)
	procTexClose(t, "identity green", at(0, 7, 0), [4]float64{0, 1, 0, 1}, 1e-6)
	procTexClose(t, "identity blue", at(0, 0, 7), [4]float64{0, 0, 1, 1}, 1e-6)
	procTexClose(t, "identity black", at(0, 0, 0), [4]float64{0, 0, 0, 1}, 1e-6)
	procTexClose(t, "identity white", at(7, 7, 7), [4]float64{1, 1, 1, 1}, 1e-6)
	procTexClose(t, "identity mid", at(3, 0, 0), [4]float64{3.0 / 7, 0, 0, 1}, 1e-6)

	def := DefaultColorLUTTransform()
	if def.Exposure != 1 || def.Contrast != 1 || def.Saturation != 1 ||
		def.Gamma != [3]float64{1, 1, 1} || def.Gain != [3]float64{1, 1, 1} || def.Lift != [3]float64{} {
		t.Errorf("DefaultColorLUTTransform() = %+v, want identity exposure/contrast/saturation/gamma/gain", def)
	}

	// Custom transform: halving exposure halves every channel.
	xf := DefaultColorLUTTransform()
	xf.Exposure = 0.5
	raw2, err := BuildColorLUTStripDataTexture("lut2", 4, 8, xf, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("custom LUT: %v", err)
	}
	f2, err := DecodeDataTextureFrame(raw2)
	if err != nil {
		t.Fatalf("custom LUT decode: %v", err)
	}
	px2 := procTexRGBA(t, f2)
	procTexClose(t, "custom red", px2[7], [4]float64{0.5, 0, 0, 1}, 1e-6)
	procTexClose(t, "custom white", px2[7*f2.Width+56+7], [4]float64{0.5, 0.5, 0.5, 1}, 1e-6)
}

func TestGenerateNoiseFieldFloatsAndBuildNoiseFieldDataTexture(t *testing.T) {
	cfg := NoiseFieldConfig{Width: 8, Height: 8, Seed: 42, Scale: 4, Octaves: 2, Lacunarity: 2, Gain: 0.5}
	vals, err := GenerateNoiseFieldFloats(cfg)
	if err != nil {
		t.Fatalf("GenerateNoiseFieldFloats: %v", err)
	}
	if len(vals) != 64 {
		t.Fatalf("noise len = %d, want 64", len(vals))
	}
	for i, v := range vals {
		if v < 0 || v > 1 {
			t.Errorf("noise[%d] = %v outside [0,1]", i, v)
		}
	}
	// Seed determinism.
	again, err := GenerateNoiseFieldFloats(cfg)
	if err != nil {
		t.Fatalf("GenerateNoiseFieldFloats again: %v", err)
	}
	if !bytes.Equal(appendFloat32sForTest(vals), appendFloat32sForTest(again)) {
		t.Errorf("same seed produced different noise fields")
	}
	other := cfg
	other.Seed = 43
	diff, err := GenerateNoiseFieldFloats(other)
	if err != nil {
		t.Fatalf("GenerateNoiseFieldFloats other seed: %v", err)
	}
	same := true
	for i := range vals {
		if vals[i] != diff[i] {
			same = false
			break
		}
	}
	if same {
		t.Errorf("different seeds produced identical noise fields")
	}

	// Tileable edge-wrap parity: with a single smooth octave the wrap
	// neighbours (col 0 and col Width-1) must be closer on average than
	// opposite (half-period apart) texels, i.e. the field wraps.
	tileCfg := NoiseFieldConfig{Width: 16, Height: 16, Seed: 7, Scale: 2, Octaves: 1, Tileable: true}
	tile, err := GenerateNoiseFieldFloats(tileCfg)
	if err != nil {
		t.Fatalf("tileable noise: %v", err)
	}
	var wrapDiff, farDiff float64
	for y := 0; y < 16; y++ {
		row := tile[y*16 : (y+1)*16]
		wrapDiff += math.Abs(float64(row[0] - row[15]))
		farDiff += math.Abs(float64(row[0] - row[8]))
	}
	if !(wrapDiff < farDiff) {
		t.Errorf("tileable wrap: avg |col0-col15| = %v, want < avg |col0-col8| = %v", wrapDiff/16, farDiff/16)
	}
	// The same field must be deterministic too.
	tile2, err := GenerateNoiseFieldFloats(tileCfg)
	if err != nil {
		t.Fatalf("tileable noise again: %v", err)
	}
	if !bytes.Equal(appendFloat32sForTest(tile), appendFloat32sForTest(tile2)) {
		t.Errorf("tileable noise not deterministic")
	}

	// Encoded frames in the R formats round-trip the float field.
	r32raw, err := BuildNoiseFieldDataTexture("noise32", 1, cfg, TextureR32Float)
	if err != nil {
		t.Fatalf("BuildNoiseFieldDataTexture R32: %v", err)
	}
	f32, err := DecodeDataTextureFrame(r32raw)
	if err != nil {
		t.Fatalf("decode R32: %v", err)
	}
	if f32.Width != 8 || f32.Height != 8 || f32.Format != TextureR32Float || len(f32.Texels) != 64*4 {
		t.Fatalf("R32 frame = %dx%d %v %d texel bytes, want 8x8 r32float 256", f32.Width, f32.Height, f32.Format, len(f32.Texels))
	}
	for i, v := range vals {
		got := math.Float32frombits(binary.LittleEndian.Uint32(f32.Texels[i*4:]))
		if math.Abs(float64(got-v)) > 1e-6 {
			t.Fatalf("R32 texel[%d] = %v, want %v", i, got, v)
		}
	}

	r16raw, err := BuildNoiseFieldDataTexture("noise16", 1, cfg, TextureR16Float)
	if err != nil {
		t.Fatalf("BuildNoiseFieldDataTexture R16: %v", err)
	}
	f16, err := DecodeDataTextureFrame(r16raw)
	if err != nil {
		t.Fatalf("decode R16: %v", err)
	}
	if f16.Width != 8 || f16.Height != 8 || f16.Format != TextureR16Float || len(f16.Texels) != 64*2 {
		t.Fatalf("R16 frame = %dx%d %v %d texel bytes, want 8x8 r16float 128", f16.Width, f16.Height, f16.Format, len(f16.Texels))
	}
	for i, v := range vals {
		got := procTexDecodeHalfFloat(binary.LittleEndian.Uint16(f16.Texels[i*2:]))
		if math.Abs(float64(got-v)) > 2e-3 {
			t.Fatalf("R16 texel[%d] = %v, want %v", i, got, v)
		}
	}

	// Encoded bytes are seed-deterministic.
	againRaw, err := BuildNoiseFieldDataTexture("noise32", 1, cfg, TextureR32Float)
	if err != nil {
		t.Fatalf("BuildNoiseFieldDataTexture again: %v", err)
	}
	if !bytes.Equal(r32raw, againRaw) {
		t.Errorf("same-seed encoded noise frames differ")
	}
}

func appendFloat32sForTest(vals []float32) []byte {
	out := make([]byte, 0, len(vals)*4)
	var b [4]byte
	for _, v := range vals {
		binary.LittleEndian.PutUint32(b[:], math.Float32bits(v))
		out = append(out, b[:]...)
	}
	return out
}

func TestBuildNormalMapFromHeight(t *testing.T) {
	// Flat height field => tangent normal (0,0,1) encoded as (0.5,0.5,1).
	flat := make([]float32, 9)
	for i := range flat {
		flat[i] = 0.75
	}
	raw, err := BuildNormalMapFromHeight("flat", 1, 3, 3, flat, 1, false, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("BuildNormalMapFromHeight flat: %v", err)
	}
	f, err := DecodeDataTextureFrame(raw)
	if err != nil {
		t.Fatalf("decode flat: %v", err)
	}
	for i, p := range procTexRGBA(t, f) {
		procTexClose(t, "flat texel", p, [4]float64{0.5, 0.5, 1, 0.75}, 1e-6)
		_ = i
	}

	// Slope rising along +x: centre normal tilts toward -x.
	sloped := []float32{0, 0.5, 1, 0, 0.5, 1, 0, 0.5, 1}
	raw2, err := BuildNormalMapFromHeight("slope", 1, 3, 3, sloped, 1, false, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("BuildNormalMapFromHeight sloped: %v", err)
	}
	f2, err := DecodeDataTextureFrame(raw2)
	if err != nil {
		t.Fatalf("decode sloped: %v", err)
	}
	centre := procTexRGBA(t, f2)[4]
	// dx = (1-0)*1 = 1, dy = 0 => n = (-1/sqrt2, 0, 1/sqrt2).
	wantX := 0.5 - 0.5/math.Sqrt2
	wantZ := 0.5 + 0.5/math.Sqrt2
	procTexClose(t, "sloped centre", centre, [4]float64{wantX, 0.5, wantZ, 0.5}, 1e-6)
	if !(centre[0] < 0.5 && centre[2] < 1) {
		t.Errorf("sloped centre = %v, want tilt (x<0.5, z<1)", centre)
	}
}

func TestProceduralTextureInvalidInputs(t *testing.T) {
	stops := []ColorStop{{Pos: 0, Color: [4]float64{0, 0, 0, 1}}, {Pos: 1, Color: [4]float64{1, 1, 1, 1}}}
	cases := []struct {
		name string
		run  func() error
	}{
		{"ramp width 0", func() error { _, e := BuildColorRampDataTexture("k", 1, 0, stops, TextureRGBA8Unorm); return e }},
		{"ramp no stops", func() error { _, e := BuildColorRampDataTexture("k", 1, 4, nil, TextureRGBA8Unorm); return e }},
		{"ramp stop pos >1", func() error {
			_, e := BuildColorRampDataTexture("k", 1, 4, []ColorStop{{Pos: 1.5, Color: [4]float64{1, 1, 1, 1}}}, TextureRGBA8Unorm)
			return e
		}},
		{"ramp stop NaN pos", func() error {
			_, e := BuildColorRampDataTexture("k", 1, 4, []ColorStop{{Pos: math.NaN(), Color: [4]float64{1, 1, 1, 1}}}, TextureRGBA8Unorm)
			return e
		}},
		{"ramp stop NaN color", func() error {
			_, e := BuildColorRampDataTexture("k", 1, 4, []ColorStop{{Pos: 0, Color: [4]float64{math.NaN(), 0, 0, 1}}}, TextureRGBA8Unorm)
			return e
		}},
		{"ramp non-RGBA format", func() error { _, e := BuildColorRampDataTexture("k", 1, 4, stops, TextureR16Float); return e }},
		{"ramp revision 0", func() error { _, e := BuildColorRampDataTexture("k", 0, 4, stops, TextureRGBA8Unorm); return e }},
		{"ramp empty key", func() error { _, e := BuildColorRampDataTexture("", 1, 4, stops, TextureRGBA8Unorm); return e }},
		{"lut size 1", func() error {
			_, e := BuildColorLUTStripDataTexture("k", 1, 1, DefaultColorLUTTransform(), TextureRGBA8Unorm)
			return e
		}},
		{"lut size 65", func() error {
			_, e := BuildColorLUTStripDataTexture("k", 1, 65, DefaultColorLUTTransform(), TextureRGBA8Unorm)
			return e
		}},
		{"lut NaN transform", func() error {
			xf := DefaultColorLUTTransform()
			xf.Exposure = math.NaN()
			_, e := BuildColorLUTStripDataTexture("k", 1, 8, xf, TextureRGBA8Unorm)
			return e
		}},
		{"lut non-RGBA format", func() error {
			_, e := BuildColorLUTStripDataTexture("k", 1, 8, DefaultColorLUTTransform(), TextureR32Float)
			return e
		}},
		{"noise width 0", func() error { _, e := GenerateNoiseFieldFloats(NoiseFieldConfig{Width: 0, Height: 4}); return e }},
		{"noise negative scale", func() error {
			_, e := GenerateNoiseFieldFloats(NoiseFieldConfig{Width: 4, Height: 4, Scale: -1})
			return e
		}},
		{"noise octaves 99", func() error {
			_, e := GenerateNoiseFieldFloats(NoiseFieldConfig{Width: 4, Height: 4, Octaves: 99})
			return e
		}},
		{"noise gain >=1", func() error {
			_, e := GenerateNoiseFieldFloats(NoiseFieldConfig{Width: 4, Height: 4, Gain: 1.5})
			return e
		}},
		{"noise WorleyMix >1", func() error {
			_, e := GenerateNoiseFieldFloats(NoiseFieldConfig{Width: 4, Height: 4, WorleyMix: 2})
			return e
		}},
		{"noise bad format", func() error {
			_, e := BuildNoiseFieldDataTexture("k", 1, NoiseFieldConfig{Width: 4, Height: 4}, TextureFormat(99))
			return e
		}},
		{"normal heights length", func() error {
			_, e := BuildNormalMapFromHeight("k", 1, 3, 3, []float32{1, 2}, 1, false, TextureRGBA32Float)
			return e
		}},
		{"normal NaN strength", func() error {
			_, e := BuildNormalMapFromHeight("k", 1, 2, 2, make([]float32, 4), math.NaN(), false, TextureRGBA32Float)
			return e
		}},
		{"normal width 0", func() error {
			_, e := BuildNormalMapFromHeight("k", 1, 0, 2, nil, 1, false, TextureRGBA32Float)
			return e
		}},
		{"normal non-RGBA format", func() error {
			_, e := BuildNormalMapFromHeight("k", 1, 2, 2, make([]float32, 4), 1, false, TextureR16Float)
			return e
		}},
		{"orm width 0", func() error {
			_, e := BuildORMDataTexture("k", 1, 0, 2, func(_, _ float64, _, _ int) (float64, float64, float64, float64) { return 1, 1, 0, 0 }, TextureRGBA8Unorm)
			return e
		}},
		{"orm height 0", func() error {
			_, e := BuildORMDataTexture("k", 1, 2, 0, func(_, _ float64, _, _ int) (float64, float64, float64, float64) { return 1, 1, 0, 0 }, TextureRGBA8Unorm)
			return e
		}},
		{"orm nil sampler", func() error { _, e := BuildORMDataTexture("k", 1, 2, 2, nil, TextureRGBA8Unorm); return e }},
		{"orm NaN sample", func() error {
			_, e := BuildORMDataTexture("k", 1, 2, 2, func(_, _ float64, _, _ int) (float64, float64, float64, float64) { return math.NaN(), 1, 0, 0 }, TextureRGBA8Unorm)
			return e
		}},
		{"orm Inf sample", func() error {
			_, e := BuildORMDataTexture("k", 1, 2, 2, func(_, _ float64, _, _ int) (float64, float64, float64, float64) { return 1, math.Inf(1), 0, 0 }, TextureRGBA8Unorm)
			return e
		}},
		{"orm non-RGBA format", func() error {
			_, e := BuildORMDataTexture("k", 1, 2, 2, func(_, _ float64, _, _ int) (float64, float64, float64, float64) { return 1, 1, 0, 0 }, TextureR16Float)
			return e
		}},
		{"orm maps length", func() error {
			_, e := BuildORMDataTextureFromMaps("k", 1, ORMMaps{Width: 2, Height: 2, Metallic: []float32{1}}, TextureRGBA8Unorm)
			return e
		}},
		{"orm maps NaN", func() error {
			_, e := BuildORMDataTextureFromMaps("k", 1, ORMMaps{Width: 2, Height: 2, Roughness: []float32{float32(math.NaN()), 0, 0, 0}}, TextureRGBA8Unorm)
			return e
		}},
		{"orm maps width 0", func() error {
			_, e := BuildORMDataTextureFromMaps("k", 1, ORMMaps{Width: 0, Height: 2}, TextureRGBA8Unorm)
			return e
		}},
		{"orm empty key", func() error {
			_, e := BuildORMDataTextureFromMaps("", 1, ORMMaps{Width: 1, Height: 1}, TextureRGBA8Unorm)
			return e
		}},
		{"curl width 0", func() error { _, e := GenerateCurlFlowFloats(CurlFlowConfig{Width: 0, Height: 4}); return e }},
		{"curl height 0", func() error { _, e := GenerateCurlFlowFloats(CurlFlowConfig{Width: 4, Height: 0}); return e }},
		{"curl negative scale", func() error {
			_, e := GenerateCurlFlowFloats(CurlFlowConfig{Width: 4, Height: 4, Scale: -1})
			return e
		}},
		{"curl NaN lacunarity", func() error {
			_, e := GenerateCurlFlowFloats(CurlFlowConfig{Width: 4, Height: 4, Lacunarity: math.NaN()})
			return e
		}},
		{"curl octaves 17", func() error {
			_, e := GenerateCurlFlowFloats(CurlFlowConfig{Width: 4, Height: 4, Octaves: 17})
			return e
		}},
		{"curl gain 1", func() error {
			_, e := GenerateCurlFlowFloats(CurlFlowConfig{Width: 4, Height: 4, Gain: 1})
			return e
		}},
		{"curl negative MaxSpeed", func() error {
			_, e := GenerateCurlFlowFloats(CurlFlowConfig{Width: 4, Height: 4, MaxSpeed: -1})
			return e
		}},
		{"curl NaN MaxSpeed", func() error {
			_, e := GenerateCurlFlowFloats(CurlFlowConfig{Width: 4, Height: 4, MaxSpeed: math.NaN()})
			return e
		}},
		{"curl Inf MaxSpeed", func() error {
			_, e := GenerateCurlFlowFloats(CurlFlowConfig{Width: 4, Height: 4, MaxSpeed: math.Inf(1)})
			return e
		}},
		{"curl non-RGBA format", func() error {
			_, e := BuildCurlFlowDataTexture("k", 1, CurlFlowConfig{Width: 4, Height: 4}, TextureR32Float)
			return e
		}},
		{"curl bad format", func() error {
			_, e := BuildCurlFlowDataTexture("k", 1, CurlFlowConfig{Width: 4, Height: 4}, TextureFormat(99))
			return e
		}},
		{"decode empty", func() error { _, e := DecodeDataTextureFrame(nil); return e }},
		{"decode garbage", func() error { _, e := DecodeDataTextureFrame([]byte("not a frame at all........")); return e }},
		{"decode truncated", func() error {
			raw, err := BuildColorRampDataTexture("k", 1, 4, stops, TextureRGBA8Unorm)
			if err != nil {
				return err
			}
			_, e := DecodeDataTextureFrame(raw[:len(raw)-2])
			return e
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.run(); err == nil {
				t.Errorf("expected error, got nil")
			}
		})
	}
}

func TestProceduralORMDataTextureSamplerPacking(t *testing.T) {
	// AO=u, Roughness=v, Metallic=1-u, Height=u*v: every channel is
	// independently identifiable at (almost) every texel of a 3x2 grid.
	sample := func(u, v float64, _, _ int) (float64, float64, float64, float64) {
		return u, v, 1 - u, u * v
	}
	want := func(u, v float64) [4]float64 { return [4]float64{u, v, 1 - u, u * v} }
	cases := []struct {
		format TextureFormat
		tol    float64
	}{
		{TextureRGBA8Unorm, 1.0 / 255},
		{TextureRGBA16Float, 1e-3},
		{TextureRGBA32Float, 1e-6},
	}
	for _, tc := range cases {
		raw, err := BuildORMDataTexture("orm", 9, 3, 2, sample, tc.format)
		if err != nil {
			t.Fatalf("format %v: BuildORMDataTexture: %v", tc.format, err)
		}
		f, err := DecodeDataTextureFrame(raw)
		if err != nil {
			t.Fatalf("format %v: decode: %v", tc.format, err)
		}
		if f.Key != "orm" || f.Revision != 9 || f.Format != tc.format || f.Width != 3 || f.Height != 2 {
			t.Errorf("format %v: frame = key=%q rev=%d format=%v %dx%d, want orm/9/%v 3x2", tc.format, f.Key, f.Revision, f.Format, f.Width, f.Height, tc.format)
		}
		px := procTexRGBA(t, f)
		for y := 0; y < 2; y++ {
			for x := 0; x < 3; x++ {
				procTexClose(t, "orm texel", px[y*3+x], want(float64(x)/2, float64(y)), tc.tol)
			}
		}
		// Determinism: identical inputs produce identical frame bytes.
		again, err := BuildORMDataTexture("orm", 9, 3, 2, sample, tc.format)
		if err != nil {
			t.Fatalf("format %v: BuildORMDataTexture again: %v", tc.format, err)
		}
		if !bytes.Equal(raw, again) {
			t.Errorf("format %v: same sampler produced different ORM bytes", tc.format)
		}
	}
	// Out-of-range finite samples clamp into [0,1] per channel.
	raw, err := BuildORMDataTexture("orm-clamp", 1, 2, 1, func(_, _ float64, x, _ int) (float64, float64, float64, float64) {
		if x == 0 {
			return -2, 2, 0.5, 1.5
		}
		return 2, -1, 0.25, -0.5
	}, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("clamping ORM: %v", err)
	}
	f, err := DecodeDataTextureFrame(raw)
	if err != nil {
		t.Fatalf("decode clamping ORM: %v", err)
	}
	px := procTexRGBA(t, f)
	procTexClose(t, "clamped texel 0", px[0], [4]float64{0, 1, 0.5, 1}, 1e-6)
	procTexClose(t, "clamped texel 1", px[1], [4]float64{1, 0, 0.25, 0}, 1e-6)
	// 1x1: u=v=0 by convention.
	raw, err = BuildORMDataTexture("orm1", 1, 1, 1, sample, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("1x1 ORM: %v", err)
	}
	f1, err := DecodeDataTextureFrame(raw)
	if err != nil {
		t.Fatalf("decode 1x1 ORM: %v", err)
	}
	procTexClose(t, "1x1 texel", procTexRGBA(t, f1)[0], want(0, 0), 1e-6)
}

func TestProceduralORMDataTextureFromMaps(t *testing.T) {
	maps := ORMMaps{
		Width: 2, Height: 2,
		AmbientOcclusion: []float32{0, 0.25, 0.5, 1},
		Roughness:        []float32{1, 0.75, 0.5, 0},
		Metallic:         []float32{0, 0, 1, 1},
		HeightField:      []float32{0.1, 0.2, 0.3, 0.4},
	}
	raw, err := BuildORMDataTextureFromMaps("orm-maps", 2, maps, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("BuildORMDataTextureFromMaps: %v", err)
	}
	f, err := DecodeDataTextureFrame(raw)
	if err != nil {
		t.Fatalf("decode ORM maps: %v", err)
	}
	px := procTexRGBA(t, f)
	for i := range px {
		want := [4]float64{float64(maps.AmbientOcclusion[i]), float64(maps.Roughness[i]), float64(maps.Metallic[i]), float64(maps.HeightField[i])}
		procTexClose(t, "orm maps texel", px[i], want, 1e-6)
	}
	// Nil slices fall back to AO=1, Roughness=1, Metallic=0, Height=0.
	raw, err = BuildORMDataTextureFromMaps("orm-defaults", 1, ORMMaps{Width: 2, Height: 1, Metallic: []float32{0.3, 0.8}}, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("ORM maps defaults: %v", err)
	}
	fd, err := DecodeDataTextureFrame(raw)
	if err != nil {
		t.Fatalf("decode ORM defaults: %v", err)
	}
	pd := procTexRGBA(t, fd)
	procTexClose(t, "orm default texel 0", pd[0], [4]float64{1, 1, 0.3, 0}, 1e-6)
	procTexClose(t, "orm default texel 1", pd[1], [4]float64{1, 1, 0.8, 0}, 1e-6)
	// Determinism.
	again, err := BuildORMDataTextureFromMaps("orm-maps", 2, maps, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("ORM maps again: %v", err)
	}
	if !bytes.Equal(rawOfMaps(t, maps), again) {
		t.Errorf("same ORM maps produced different bytes")
	}
}

func rawOfMaps(t *testing.T, maps ORMMaps) []byte {
	t.Helper()
	raw, err := BuildORMDataTextureFromMaps("orm-maps", 2, maps, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("BuildORMDataTextureFromMaps: %v", err)
	}
	return raw
}

func TestProceduralCurlFlowFloatsDeterminismBoundsAndVariation(t *testing.T) {
	cfg := CurlFlowConfig{Width: 16, Height: 12, Seed: 42, Scale: 4, Octaves: 3, Lacunarity: 2, Gain: 0.5}
	vals, err := GenerateCurlFlowFloats(cfg)
	if err != nil {
		t.Fatalf("GenerateCurlFlowFloats: %v", err)
	}
	if len(vals) != 16*12*4 {
		t.Fatalf("curl flow len = %d, want %d", len(vals), 16*12*4)
	}
	for i, v := range vals {
		if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) || v < 0 || v > 1 {
			t.Errorf("curl[%d] = %v outside finite [0,1]", i, v)
		}
	}
	// A is reserved/opaque 1; B is speed/MaxSpeed with MaxSpeed defaulting to 1.
	var meanR, meanSpeed float64
	seen := map[[2]float32]bool{}
	for i := 0; i < 16*12; i++ {
		r, g, b, a := vals[i*4], vals[i*4+1], vals[i*4+2], vals[i*4+3]
		if a != 1 {
			t.Errorf("texel %d alpha = %v, want 1", i, a)
		}
		fx := (float64(r) - 0.5) * 2
		fy := (float64(g) - 0.5) * 2
		if math.Abs(math.Hypot(fx, fy)-float64(b)) > 1e-6 {
			t.Errorf("texel %d: hypot(%v,%v) disagrees with speed channel %v", i, fx, fy, b)
		}
		meanR += float64(r)
		meanSpeed += float64(b)
		seen[[2]float32{r, g}] = true
	}
	meanR /= float64(16 * 12)
	meanSpeed /= float64(16 * 12)
	if meanSpeed < 0.01 {
		t.Errorf("mean speed = %v, want a non-degenerate flow", meanSpeed)
	}
	if len(seen) < (16*12)/2 {
		t.Errorf("distinct (R,G) flow pairs = %d of %d texels, want variation across coordinates", len(seen), 16*12)
	}
	varR := 0.0
	for i := 0; i < 16*12; i++ {
		varR += (float64(vals[i*4]) - meanR) * (float64(vals[i*4]) - meanR)
	}
	if math.Sqrt(varR/float64(16*12)) < 0.01 {
		t.Errorf("R channel stddev too small, flow looks degenerate")
	}
	// Determinism and seed sensitivity.
	again, err := GenerateCurlFlowFloats(cfg)
	if err != nil {
		t.Fatalf("GenerateCurlFlowFloats again: %v", err)
	}
	if !bytes.Equal(appendFloat32sForTest(vals), appendFloat32sForTest(again)) {
		t.Errorf("same seed produced different curl flow")
	}
	otherCfg := cfg
	otherCfg.Seed = 43
	other, err := GenerateCurlFlowFloats(otherCfg)
	if err != nil {
		t.Fatalf("GenerateCurlFlowFloats other seed: %v", err)
	}
	if bytes.Equal(appendFloat32sForTest(vals), appendFloat32sForTest(other)) {
		t.Errorf("different seeds produced identical curl flow")
	}
	// MaxSpeed only rescales the encoding: doubling it halves R/G deviations
	// from 0.5 and halves B (same seed, same underlying vectors).
	scaledCfg := cfg
	scaledCfg.MaxSpeed = 2
	scaled, err := GenerateCurlFlowFloats(scaledCfg)
	if err != nil {
		t.Fatalf("GenerateCurlFlowFloats scaled: %v", err)
	}
	for i := range scaled {
		c := i % 4
		want := scaled[i]
		if c == 3 {
			continue
		}
		base := vals[i]
		if c < 2 {
			want = 0.5 + (base-0.5)/2
		} else {
			want = base / 2
		}
		if math.Abs(float64(scaled[i]-want)) > 1e-6 {
			t.Fatalf("scaled[%d] = %v, want %v from base %v", i, scaled[i], want, base)
		}
	}
}

func TestProceduralCurlFlowDivergenceFree(t *testing.T) {
	configs := []CurlFlowConfig{
		{Width: 16, Height: 16, Seed: 7, Scale: 4, Octaves: 2, Lacunarity: 2, Gain: 0.5},
		{Width: 16, Height: 16, Seed: 123, Scale: 3, Octaves: 3, Lacunarity: 2, Gain: 0.5, Tileable: true},
		{Width: 12, Height: 20, Seed: 99, Scale: 5, Octaves: 1},
	}
	for _, cfg := range configs {
		vals, err := GenerateCurlFlowFloats(cfg)
		if err != nil {
			t.Fatalf("GenerateCurlFlowFloats %+v: %v", cfg, err)
		}
		signed := func(x, y, c int) float64 {
			return (float64(vals[(y*cfg.Width+x)*4+c]) - 0.5) * 2
		}
		maxDiv, gradSum := 0.0, 0.0
		count := 0
		for y := 1; y < cfg.Height-1; y++ {
			for x := 1; x < cfg.Width-1; x++ {
				div := ((signed(x+1, y, 0) - signed(x-1, y, 0)) + (signed(x, y+1, 1) - signed(x, y-1, 1))) / 2
				if math.Abs(div) > maxDiv {
					maxDiv = math.Abs(div)
				}
				gradSum += math.Abs(signed(x+1, y, 0)-signed(x-1, y, 0)) + math.Abs(signed(x, y+1, 1)-signed(x, y-1, 1))
				count++
			}
		}
		if !(maxDiv < 1e-4) {
			t.Errorf("seed %d tileable=%v: max |divergence| = %v, want < 1e-4 for a curl field", cfg.Seed, cfg.Tileable, maxDiv)
		}
		// Non-degeneracy: the averaged component gradients are far larger
		// than the divergence residual, so the field genuinely varies.
		if meanGrad := gradSum / float64(2*count); meanGrad < 1e-3 {
			t.Errorf("seed %d: mean |gradient| = %v, want a varying field", cfg.Seed, meanGrad)
		}
	}
}

func TestProceduralCurlFlowDataTexture(t *testing.T) {
	cfg := CurlFlowConfig{Width: 8, Height: 8, Seed: 42, Scale: 4, Octaves: 2}
	vals, err := GenerateCurlFlowFloats(cfg)
	if err != nil {
		t.Fatalf("GenerateCurlFlowFloats: %v", err)
	}
	raw, err := BuildCurlFlowDataTexture("curl", 5, cfg, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("BuildCurlFlowDataTexture: %v", err)
	}
	f, err := DecodeDataTextureFrame(raw)
	if err != nil {
		t.Fatalf("decode curl: %v", err)
	}
	if f.Key != "curl" || f.Revision != 5 || f.Format != TextureRGBA32Float || f.Width != 8 || f.Height != 8 {
		t.Errorf("curl frame = %+v, want curl/5 rgba32float 8x8", f)
	}
	for i, p := range procTexRGBA(t, f) {
		want := [4]float64{float64(vals[i*4]), float64(vals[i*4+1]), float64(vals[i*4+2]), float64(vals[i*4+3])}
		procTexClose(t, "curl texel", p, want, 1e-6)
	}
	// Encoded bytes are seed-deterministic; a different seed differs.
	again, err := BuildCurlFlowDataTexture("curl", 5, cfg, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("BuildCurlFlowDataTexture again: %v", err)
	}
	if !bytes.Equal(raw, again) {
		t.Errorf("same-seed curl frames differ")
	}
	otherCfg := cfg
	otherCfg.Seed = 43
	other, err := BuildCurlFlowDataTexture("curl", 5, otherCfg, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("BuildCurlFlowDataTexture other seed: %v", err)
	}
	if bytes.Equal(raw, other) {
		t.Errorf("different-seed curl frames are identical")
	}
	// RGBA8: decoded channels stay in [0,1] and B still tracks hypot(R,G)
	// up to byte quantization.
	raw8, err := BuildCurlFlowDataTexture("curl8", 1, cfg, TextureRGBA8Unorm)
	if err != nil {
		t.Fatalf("BuildCurlFlowDataTexture RGBA8: %v", err)
	}
	f8, err := DecodeDataTextureFrame(raw8)
	if err != nil {
		t.Fatalf("decode curl8: %v", err)
	}
	for i, p := range procTexRGBA(t, f8) {
		fx := (p[0] - 0.5) * 2
		fy := (p[1] - 0.5) * 2
		if math.Abs(math.Hypot(fx, fy)-p[2]) > 0.01 {
			t.Errorf("curl8 texel %d: hypot(%v,%v) vs speed %v beyond quantization", i, fx, fy, p[2])
		}
		if p[3] != 1 {
			t.Errorf("curl8 texel %d alpha = %v, want 1", i, p[3])
		}
	}
}

func TestProceduralSDFShapeKindConstants(t *testing.T) {
	want := map[SDFShapeKind]string{
		SDFShapeCircle:     "circle",
		SDFShapeRing:       "ring",
		SDFShapeRoundedBox: "rounded-box",
		SDFShapeCapsule:    "capsule",
		SDFShapeCross:      "cross",
	}
	if len(want) != 5 {
		t.Fatalf("want 5 SDF shape kinds, got %d", len(want))
	}
	for kind, s := range want {
		if string(kind) != s {
			t.Errorf("kind constant = %q, want %q", string(kind), s)
		}
	}
}

func TestProceduralSDFShapesCenterEdgeSymmetryAndBounds(t *testing.T) {
	kinds := []SDFShapeKind{SDFShapeCircle, SDFShapeRing, SDFShapeRoundedBox, SDFShapeCapsule, SDFShapeCross}
	for _, kind := range kinds {
		cfg := SDFShapeConfig{Width: 17, Height: 17, Kind: kind}
		vals, err := GenerateSDFShapeFloats(cfg)
		if err != nil {
			t.Fatalf("kind %q defaults: %v", kind, err)
		}
		if len(vals) != 17*17 {
			t.Fatalf("kind %q len = %d, want %d", kind, len(vals), 17*17)
		}
		at := func(x, y int) float64 { return float64(vals[y*17+x]) }
		for i, v := range vals {
			if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) || v < 0 || v > 1 {
				t.Errorf("kind %q vals[%d] = %v outside finite [0,1]", kind, i, v)
			}
		}
		// Symmetry: every shape is centred, so the field is mirror-symmetric
		// in both axes (exact for odd sizes, where texel offsets are integers).
		for y := 0; y < 17; y++ {
			for x := 0; x < 17; x++ {
				if at(x, y) != at(16-x, y) {
					t.Errorf("kind %q left/right asymmetry at (%d,%d): %v vs %v", kind, x, y, at(x, y), at(16-x, y))
				}
				if at(x, y) != at(x, 16-y) {
					t.Errorf("kind %q up/down asymmetry at (%d,%d): %v vs %v", kind, x, y, at(x, y), at(x, 16-y))
				}
			}
		}
		// Corners and edge midpoints are outside every default shape.
		for _, p := range [][2]int{{0, 0}, {16, 0}, {0, 16}, {16, 16}, {8, 0}, {0, 8}} {
			if v := at(p[0], p[1]); v != 0 {
				t.Errorf("kind %q at corner/edge %v = %v, want 0", kind, p, v)
			}
		}
		center := at(8, 8)
		switch kind {
		case SDFShapeRing:
			if center != 0 {
				t.Errorf("ring center = %v, want 0 (hole)", center)
			}
			// Texel at distance 6 sits inside the default band (radius 5.95,
			// thickness 2.975); distance 2 is in the hole.
			if v := at(14, 8); v != 1 {
				t.Errorf("ring band texel (14,8) = %v, want 1", v)
			}
			if v := at(10, 8); v != 0 {
				t.Errorf("ring hole texel (10,8) = %v, want 0", v)
			}
		case SDFShapeCircle:
			if center != 1 {
				t.Errorf("circle center = %v, want 1", center)
			}
			if v := at(12, 8); v != 1 {
				t.Errorf("circle interior texel (12,8) = %v, want 1", v)
			}
			// Distance 6 vs radius 5.95 and softness 1: mask = smoothstep(0.45).
			if v := at(14, 8); math.Abs(v-0.42525) > 1e-3 {
				t.Errorf("circle boundary texel (14,8) = %v, want ~0.42525", v)
			}
			prev := center
			for x := 9; x < 17; x++ {
				if v := at(x, 8); v > prev+1e-7 {
					t.Errorf("circle center row increases at x=%d: %v after %v", x, v, prev)
				}
				prev = at(x, 8)
			}
		case SDFShapeRoundedBox:
			if center != 1 {
				t.Errorf("rounded-box center = %v, want 1", center)
			}
			// Offset (5,-5) is inside the rounded corner arc; (6,-6) is outside.
			if v := at(13, 3); v != 1 {
				t.Errorf("rounded-box corner-arc texel (13,3) = %v, want 1", v)
			}
			if v := at(14, 2); v != 0 {
				t.Errorf("rounded-box outside-corner texel (14,2) = %v, want 0", v)
			}
		case SDFShapeCapsule:
			if center != 1 {
				t.Errorf("capsule center = %v, want 1", center)
			}
			if v := at(13, 8); v != 1 {
				t.Errorf("capsule arm texel (13,8) = %v, want 1", v)
			}
			if v := at(8, 5); v >= 0.05 {
				t.Errorf("capsule above-arm texel (8,5) = %v, want ~0 (thin tube)", v)
			}
		case SDFShapeCross:
			if center != 1 {
				t.Errorf("cross center = %v, want 1", center)
			}
			if v := at(13, 8); v != 1 {
				t.Errorf("cross arm texel (13,8) = %v, want 1", v)
			}
			if v := at(12, 4); v >= 0.05 {
				t.Errorf("cross notch texel (12,4) = %v, want ~0", v)
			}
			if v := at(8, 13); v != 1 {
				t.Errorf("cross vertical arm texel (8,13) = %v, want 1", v)
			}
		}
		// Determinism.
		again, err := GenerateSDFShapeFloats(cfg)
		if err != nil {
			t.Fatalf("kind %q again: %v", kind, err)
		}
		if !bytes.Equal(appendFloat32sForTest(vals), appendFloat32sForTest(again)) {
			t.Errorf("kind %q: same config produced different floats", kind)
		}
	}
}

func TestProceduralSDFShapeBoundarySoftnessAndDefaults(t *testing.T) {
	// Explicit radius/softness: boundary at distance 4, softness 2.
	cfg := SDFShapeConfig{Width: 17, Height: 17, Kind: SDFShapeCircle, Radius: 4, Softness: 2}
	vals, err := GenerateSDFShapeFloats(cfg)
	if err != nil {
		t.Fatalf("explicit circle: %v", err)
	}
	at := func(v []float32, w, x, y int) float64 { return float64(v[y*w+x]) }
	if v := at(vals, 17, 12, 8); math.Abs(v-0.5) > 1e-6 {
		t.Errorf("boundary texel (12,8) = %v, want 0.5", v)
	}
	if v := at(vals, 17, 11, 8); v != 1 {
		t.Errorf("just-inside texel (11,8) = %v, want 1", v)
	}
	if v := at(vals, 17, 13, 8); v != 0 {
		t.Errorf("just-outside texel (13,8) = %v, want 0", v)
	}
	// Empty Kind defaults to circle.
	def, err := GenerateSDFShapeFloats(SDFShapeConfig{Width: 9, Height: 9})
	if err != nil {
		t.Fatalf("empty kind: %v", err)
	}
	circ, err := GenerateSDFShapeFloats(SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCircle})
	if err != nil {
		t.Fatalf("circle kind: %v", err)
	}
	if !bytes.Equal(appendFloat32sForTest(def), appendFloat32sForTest(circ)) {
		t.Errorf("empty Kind did not default to circle")
	}
	// Non-square bounds: default circle radius uses min(Width,Height).
	ns, err := GenerateSDFShapeFloats(SDFShapeConfig{Width: 21, Height: 9, Kind: SDFShapeCircle})
	if err != nil {
		t.Fatalf("non-square circle: %v", err)
	}
	if v := at(ns, 21, 10, 4); v != 1 {
		t.Errorf("non-square circle center = %v, want 1", v)
	}
	if v := at(ns, 21, 0, 4); v != 0 {
		t.Errorf("non-square circle left edge = %v, want 0", v)
	}
	// Explicit capsule segment/radius.
	capCfg := SDFShapeConfig{Width: 21, Height: 9, Kind: SDFShapeCapsule, Radius: 2, Softness: 1, HalfSize: [2]float64{6, 0}}
	capVals, err := GenerateSDFShapeFloats(capCfg)
	if err != nil {
		t.Fatalf("explicit capsule: %v", err)
	}
	if v := at(capVals, 21, 16, 4); v != 1 {
		t.Errorf("capsule segment-end texel (16,4) = %v, want 1", v)
	}
	if v := at(capVals, 21, 17, 4); v != 1 {
		t.Errorf("capsule round-cap texel (17,4) = %v, want 1", v)
	}
	if v := at(capVals, 21, 18, 4); math.Abs(v-0.5) > 1e-6 {
		t.Errorf("capsule cap boundary texel (18,4) = %v, want 0.5", v)
	}
	if v := at(capVals, 21, 8, 1); v != 0 {
		t.Errorf("capsule above-tube texel (8,1) = %v, want 0", v)
	}
	// Explicit rounded box: sharp-ish corners via a small CornerRadius.
	boxCfg := SDFShapeConfig{Width: 17, Height: 17, Kind: SDFShapeRoundedBox, Softness: 1, CornerRadius: 1, HalfSize: [2]float64{5, 5}}
	boxVals, err := GenerateSDFShapeFloats(boxCfg)
	if err != nil {
		t.Fatalf("explicit rounded box: %v", err)
	}
	if v := at(boxVals, 17, 8, 8); v != 1 {
		t.Errorf("explicit box center = %v, want 1", v)
	}
	if v := at(boxVals, 17, 12, 8); v != 1 {
		t.Errorf("explicit box edge texel (12,8) = %v, want 1", v)
	}
	if v := at(boxVals, 17, 13, 8); math.Abs(v-0.5) > 1e-6 {
		t.Errorf("explicit box boundary texel (13,8) = %v, want 0.5", v)
	}
	if v := at(boxVals, 17, 14, 8); v != 0 {
		t.Errorf("explicit box outside texel (14,8) = %v, want 0", v)
	}
}

func TestProceduralSDFShapeInversionAndDataTextureEncoding(t *testing.T) {
	kinds := []SDFShapeKind{SDFShapeCircle, SDFShapeRing, SDFShapeRoundedBox, SDFShapeCapsule, SDFShapeCross}
	for _, kind := range kinds {
		cfg := SDFShapeConfig{Width: 17, Height: 17, Kind: kind}
		inv := cfg
		inv.Inverted = true
		vals, err := GenerateSDFShapeFloats(cfg)
		if err != nil {
			t.Fatalf("kind %q: %v", kind, err)
		}
		invVals, err := GenerateSDFShapeFloats(inv)
		if err != nil {
			t.Fatalf("kind %q inverted: %v", kind, err)
		}
		for i := range vals {
			if s := float64(vals[i]) + float64(invVals[i]); math.Abs(s-1) > 1e-6 {
				t.Fatalf("kind %q texel %d: mask + inverted = %v, want 1", kind, i, s)
			}
		}
		raw, err := BuildSDFShapeDataTexture("sdf", 4, cfg, TextureRGBA32Float)
		if err != nil {
			t.Fatalf("kind %q build: %v", kind, err)
		}
		f, err := DecodeDataTextureFrame(raw)
		if err != nil {
			t.Fatalf("kind %q decode: %v", kind, err)
		}
		if f.Key != "sdf" || f.Revision != 4 || f.Format != TextureRGBA32Float || f.Width != 17 || f.Height != 17 {
			t.Fatalf("kind %q frame = %+v, want sdf/4 rgba32float 17x17", kind, f)
		}
		px := procTexRGBA(t, f)
		rawInv, err := BuildSDFShapeDataTexture("sdf-inv", 4, inv, TextureRGBA32Float)
		if err != nil {
			t.Fatalf("kind %q build inverted: %v", kind, err)
		}
		fi, err := DecodeDataTextureFrame(rawInv)
		if err != nil {
			t.Fatalf("kind %q decode inverted: %v", kind, err)
		}
		pxInv := procTexRGBA(t, fi)
		for i, p := range px {
			mask := float64(vals[i])
			if math.Abs(p[0]-mask) > 1e-6 || math.Abs(p[1]-mask) > 1e-6 || math.Abs(p[2]-mask) > 1e-6 {
				t.Errorf("kind %q texel %d RGB = %v,%v,%v, want mask %v replicated", kind, i, p[0], p[1], p[2], mask)
			}
			if p[3] < 0 || p[3] > 1 {
				t.Errorf("kind %q texel %d A = %v outside [0,1]", kind, i, p[3])
			}
			if s := p[3] + pxInv[i][3]; math.Abs(s-1) > 1e-6 {
				t.Errorf("kind %q texel %d: A + inverted A = %v, want 1", kind, i, s)
			}
			if s := p[0] + pxInv[i][0]; math.Abs(s-1) > 1e-6 {
				t.Errorf("kind %q texel %d: R + inverted R = %v, want 1", kind, i, s)
			}
		}
		centerA := px[8*17+8][3]
		cornerA := px[0][3]
		if kind == SDFShapeRing {
			if !(centerA > 0.5) {
				t.Errorf("ring center A = %v, want > 0.5 (outside band)", centerA)
			}
			if a := px[8*17+14][3]; !(a < 0.5) {
				t.Errorf("ring band A = %v, want < 0.5", a)
			}
		} else if !(centerA < 0.5) {
			t.Errorf("kind %q center A = %v, want < 0.5 (inside)", kind, centerA)
		}
		if !(cornerA > 0.5) {
			t.Errorf("kind %q corner A = %v, want > 0.5 (outside)", kind, cornerA)
		}
	}
	// Exact A encoding for the default circle: center distance is -Radius
	// (-0.35*17) and maxDim is 17, so A = 0.5 - 0.35 = 0.15. The corner
	// distance is hypot(8,8) - 5.95, so A = 0.5 + that/17.
	raw, err := BuildSDFShapeDataTexture("sdf-circle", 1, SDFShapeConfig{Width: 17, Height: 17, Kind: SDFShapeCircle}, TextureRGBA32Float)
	if err != nil {
		t.Fatalf("circle encoding build: %v", err)
	}
	f, err := DecodeDataTextureFrame(raw)
	if err != nil {
		t.Fatalf("circle encoding decode: %v", err)
	}
	px := procTexRGBA(t, f)
	if v := px[8*17+8][3]; math.Abs(v-0.15) > 1e-6 {
		t.Errorf("circle center A = %v, want 0.15", v)
	}
	wantCornerA := 0.5 + (math.Hypot(8, 8)-0.35*17)/17
	if v := px[0][3]; math.Abs(v-wantCornerA) > 1e-6 {
		t.Errorf("circle corner A = %v, want %v", v, wantCornerA)
	}
	// Other RGBA formats carry the same mask (within quantization).
	for _, tc := range []struct {
		format TextureFormat
		tol    float64
	}{
		{TextureRGBA8Unorm, 1.0 / 255},
		{TextureRGBA16Float, 1e-3},
	} {
		rawF, err := BuildSDFShapeDataTexture("sdf-fmt", 2, SDFShapeConfig{Width: 17, Height: 17, Kind: SDFShapeCircle}, tc.format)
		if err != nil {
			t.Fatalf("format %v: %v", tc.format, err)
		}
		ff, err := DecodeDataTextureFrame(rawF)
		if err != nil {
			t.Fatalf("format %v decode: %v", tc.format, err)
		}
		pf := procTexRGBA(t, ff)
		for i, p := range pf {
			if math.Abs(p[0]-p[1]) > tc.tol || math.Abs(p[1]-p[2]) > tc.tol {
				t.Errorf("format %v texel %d RGB not mask-replicated: %v", tc.format, i, p)
			}
			if p[3] < 0 || p[3] > 1 {
				t.Errorf("format %v texel %d A = %v outside [0,1]", tc.format, i, p[3])
			}
		}
		procTexClose(t, "format center", pf[8*17+8], [4]float64{1, 1, 1, 0.15}, tc.tol)
	}
}

func TestProceduralSDFShapeInvalidConfigs(t *testing.T) {
	valid := SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCircle}
	cases := []struct {
		name string
		cfg  SDFShapeConfig
	}{
		{"zero width", SDFShapeConfig{Width: 0, Height: 9, Kind: SDFShapeCircle}},
		{"zero height", SDFShapeConfig{Width: 9, Height: 0, Kind: SDFShapeCircle}},
		{"negative width", SDFShapeConfig{Width: -3, Height: 9, Kind: SDFShapeCircle}},
		{"negative height", SDFShapeConfig{Width: 9, Height: -1, Kind: SDFShapeCircle}},
		{"width too large", func() SDFShapeConfig { c := valid; c.Width = MaxDataTextureSize + 1; return c }()},
		{"height too large", func() SDFShapeConfig { c := valid; c.Height = MaxDataTextureSize + 1; return c }()},
		{"unknown kind", SDFShapeConfig{Width: 9, Height: 9, Kind: "triangle"}},
		{"kind is case-sensitive", SDFShapeConfig{Width: 9, Height: 9, Kind: "Circle"}},
		{"negative radius", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCircle, Radius: -1}},
		{"NaN radius", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCircle, Radius: math.NaN()}},
		{"Inf radius", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCircle, Radius: math.Inf(1)}},
		{"negative thickness", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeRing, Thickness: -1}},
		{"NaN thickness", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCross, Thickness: math.NaN()}},
		{"Inf thickness unused kind", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCircle, Thickness: math.Inf(-1)}},
		{"negative softness", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCircle, Softness: -0.5}},
		{"NaN softness", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCircle, Softness: math.NaN()}},
		{"Inf softness", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCircle, Softness: math.Inf(1)}},
		{"negative corner radius", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeRoundedBox, CornerRadius: -1}},
		{"NaN corner radius", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeRoundedBox, CornerRadius: math.NaN()}},
		{"corner radius exceeds half size", SDFShapeConfig{Width: 17, Height: 17, Kind: SDFShapeRoundedBox, HalfSize: [2]float64{4, 6}, CornerRadius: 5}},
		{"negative half size x", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeRoundedBox, HalfSize: [2]float64{-1, 3}}},
		{"negative half size capsule", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCapsule, HalfSize: [2]float64{-2, 0}}},
		{"NaN half size", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeCross, HalfSize: [2]float64{3, math.NaN()}}},
		{"Inf half size", SDFShapeConfig{Width: 9, Height: 9, Kind: SDFShapeRoundedBox, HalfSize: [2]float64{math.Inf(1), 3}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := GenerateSDFShapeFloats(tc.cfg); err == nil {
				t.Errorf("GenerateSDFShapeFloats(%+v): expected error, got nil", tc.cfg)
			}
			if _, err := BuildSDFShapeDataTexture("k", 1, tc.cfg, TextureRGBA32Float); err == nil {
				t.Errorf("BuildSDFShapeDataTexture(%+v): expected error, got nil", tc.cfg)
			}
		})
	}
	for _, format := range []TextureFormat{TextureR16Float, TextureR32Float, TextureFormat(99)} {
		if _, err := BuildSDFShapeDataTexture("k", 1, valid, format); err == nil {
			t.Errorf("BuildSDFShapeDataTexture format %v: expected error, got nil", format)
		}
	}
}

func TestProceduralBlueNoiseDataTextureDeterminismBoundsAndChannels(t *testing.T) {
	cases := []struct {
		format  TextureFormat
		meanTol float64
	}{
		{TextureRGBA8Unorm, 0.01},
		{TextureRGBA16Float, 0.002},
		{TextureRGBA32Float, 1e-4},
	}
	pearson := func(xs, ys []float64) float64 {
		n := float64(len(xs))
		var mx, my float64
		for i := range xs {
			mx += xs[i]
			my += ys[i]
		}
		mx /= n
		my /= n
		var num, dx, dy float64
		for i := range xs {
			num += (xs[i] - mx) * (ys[i] - my)
			dx += (xs[i] - mx) * (xs[i] - mx)
			dy += (ys[i] - my) * (ys[i] - my)
		}
		if dx == 0 || dy == 0 {
			return 0
		}
		return num / math.Sqrt(dx*dy)
	}
	for _, tc := range cases {
		raw, err := BuildBlueNoiseDataTexture("bn", 11, 64, 64, 42, tc.format)
		if err != nil {
			t.Fatalf("format %v: BuildBlueNoiseDataTexture: %v", tc.format, err)
		}
		f, err := DecodeDataTextureFrame(raw)
		if err != nil {
			t.Fatalf("format %v: decode: %v", tc.format, err)
		}
		if f.Key != "bn" || f.Revision != 11 || f.Op != DataTextureWrite || f.Format != tc.format || f.Width != 64 || f.Height != 64 {
			t.Fatalf("format %v: frame = %+v, want bn/11 write %v 64x64", tc.format, f, tc.format)
		}
		px := procTexRGBA(t, f)
		channels := [4][]float64{make([]float64, 64*64), make([]float64, 64*64), make([]float64, 64*64), make([]float64, 64*64)}
		for i, p := range px {
			for c := 0; c < 4; c++ {
				v := p[c]
				if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 1 {
					t.Errorf("format %v texel %d channel %d = %v outside finite [0,1]", tc.format, i, c, v)
				}
				channels[c][i] = v
			}
		}
		for c := 0; c < 4; c++ {
			var sum float64
			for _, v := range channels[c] {
				sum += v
			}
			mean := sum / float64(len(channels[c]))
			if math.Abs(mean-0.5) > tc.meanTol {
				t.Errorf("format %v channel %d mean = %v, want ~0.5 (tol %v)", tc.format, c, mean, tc.meanTol)
			}
		}
		if tc.format == TextureRGBA32Float {
			// Stratified ranks: every value in each channel is distinct.
			for c := 0; c < 4; c++ {
				seen := make(map[float64]bool, len(channels[c]))
				for _, v := range channels[c] {
					seen[v] = true
				}
				if len(seen) != len(channels[c]) {
					t.Errorf("channel %d has %d distinct values, want %d (permutation of ranks)", c, len(seen), len(channels[c]))
				}
			}
			// Channels are independent dither samples: cross-correlation ~0.
			for a := 0; a < 4; a++ {
				for b := a + 1; b < 4; b++ {
					if corr := pearson(channels[a], channels[b]); math.Abs(corr) > 0.2 {
						t.Errorf("channels %d,%d correlation = %v, want |corr| <= 0.2 (decorrelated)", a, b, corr)
					}
				}
			}
		}
		// Determinism; a different seed differs.
		again, err := BuildBlueNoiseDataTexture("bn", 11, 64, 64, 42, tc.format)
		if err != nil {
			t.Fatalf("format %v again: %v", tc.format, err)
		}
		if !bytes.Equal(raw, again) {
			t.Errorf("format %v: same seed produced different blue noise", tc.format)
		}
		other, err := BuildBlueNoiseDataTexture("bn", 11, 64, 64, 43, tc.format)
		if err != nil {
			t.Fatalf("format %v other seed: %v", tc.format, err)
		}
		if bytes.Equal(raw, other) {
			t.Errorf("format %v: different seeds produced identical blue noise", tc.format)
		}
	}
}

func TestProceduralBlueNoiseSpatialAntiClustering(t *testing.T) {
	const w, h = 64, 64
	pearson := func(xs, ys []float64) float64 {
		n := float64(len(xs))
		var mx, my float64
		for i := range xs {
			mx += xs[i]
			my += ys[i]
		}
		mx /= n
		my /= n
		var num, dx, dy float64
		for i := range xs {
			num += (xs[i] - mx) * (ys[i] - my)
			dx += (xs[i] - mx) * (xs[i] - mx)
			dy += (ys[i] - my) * (ys[i] - my)
		}
		if dx == 0 || dy == 0 {
			return 0
		}
		return num / math.Sqrt(dx*dy)
	}
	var wrapDiffSum float64
	var wrapDiffCount int
	for _, seed := range []uint64{7, 42, 2024} {
		raw, err := BuildBlueNoiseDataTexture("bn-spatial", 1, w, h, seed, TextureRGBA32Float)
		if err != nil {
			t.Fatalf("seed %d: %v", seed, err)
		}
		f, err := DecodeDataTextureFrame(raw)
		if err != nil {
			t.Fatalf("seed %d decode: %v", seed, err)
		}
		px := procTexRGBA(t, f)
		for c := 0; c < 4; c++ {
			vals := make([]float64, w*h)
			var sum float64
			for i, p := range px {
				vals[i] = p[c]
				sum += p[c]
			}
			if mean := sum / float64(len(vals)); math.Abs(mean-0.5) > 0.005 {
				t.Errorf("seed %d channel %d mean = %v, want ~0.5", seed, c, mean)
			}
			at := func(x, y int) float64 { return vals[y*w+x] }
			right := make([]float64, 0, w*h)
			down := make([]float64, 0, w*h)
			var rightAbsDiff float64
			lowPairs := 0 // Toroidal right/down neighbour pairs both below 0.1.
			for y := 0; y < h; y++ {
				for x := 0; x < w; x++ {
					r := at((x+1)%w, y)
					d := at(x, (y+1)%h)
					right = append(right, r)
					down = append(down, d)
					rightAbsDiff += math.Abs(at(x, y) - r)
					if at(x, y) < 0.1 && r < 0.1 {
						lowPairs++
					}
					if at(x, y) < 0.1 && d < 0.1 {
						lowPairs++
					}
					if x == w-1 { // Wrap pair col w-1 -> col 0 (tileability).
						wrapDiffSum += math.Abs(at(x, y) - r)
						wrapDiffCount++
					}
				}
			}
			// White noise scores ~0 correlation, ~0.333 mean |neighbour diff|
			// and ~82 low-low pairs (2*4096*0.1^2). Blue noise must beat all.
			if corr := pearson(vals, right); !(corr < -0.06) {
				t.Errorf("seed %d channel %d right-neighbour corr = %v, want < -0.06 (white noise ~0)", seed, c, corr)
			}
			if corr := pearson(vals, down); !(corr < -0.06) {
				t.Errorf("seed %d channel %d down-neighbour corr = %v, want < -0.06", seed, c, corr)
			}
			if mad := rightAbsDiff / float64(w*h); !(mad > 0.355) {
				t.Errorf("seed %d channel %d mean |right diff| = %v, want > 0.355 (white noise ~0.333)", seed, c, mad)
			}
			if !(lowPairs < 45) {
				t.Errorf("seed %d channel %d low-low neighbour pairs = %d, want < 45 (white noise ~82)", seed, c, lowPairs)
			}
		}
	}
	if wrapDiffCount == 0 {
		t.Fatalf("no wrap pairs measured")
	}
	if wrapMean := wrapDiffSum / float64(wrapDiffCount); !(wrapMean > 0.36) {
		t.Errorf("mean wrap |diff| across edges = %v, want > 0.36 (tileable, not white)", wrapMean)
	}
}

func TestProceduralBlueNoiseInvalidSizesFormatsAndSpeed(t *testing.T) {
	cases := []struct {
		name   string
		width  int
		height int
		format TextureFormat
	}{
		{"zero width", 0, 8, TextureRGBA32Float},
		{"zero height", 8, 0, TextureRGBA32Float},
		{"negative width", -2, 8, TextureRGBA32Float},
		{"negative height", 8, -2, TextureRGBA32Float},
		{"width too large", MaxDataTextureSize + 1, 8, TextureRGBA32Float},
		{"height too large", 8, MaxDataTextureSize + 1, TextureRGBA32Float},
		{"R16 format", 8, 8, TextureR16Float},
		{"R32 format", 8, 8, TextureR32Float},
		{"unknown format", 8, 8, TextureFormat(99)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := BuildBlueNoiseDataTexture("k", 1, tc.width, tc.height, 1, tc.format); err == nil {
				t.Errorf("expected error for %dx%d format %v, got nil", tc.width, tc.height, tc.format)
			}
		})
	}
	// Degenerate sizes are valid, bounded and (for 1x1) exactly 0.5.
	for _, size := range [][2]int{{1, 1}, {1, 7}, {7, 1}, {2, 2}, {3, 5}} {
		raw, err := BuildBlueNoiseDataTexture("bn-small", 1, size[0], size[1], 9, TextureRGBA32Float)
		if err != nil {
			t.Fatalf("size %v: %v", size, err)
		}
		f, err := DecodeDataTextureFrame(raw)
		if err != nil {
			t.Fatalf("size %v decode: %v", size, err)
		}
		px := procTexRGBA(t, f)
		for i, p := range px {
			for c := 0; c < 4; c++ {
				if p[c] < 0 || p[c] > 1 || math.IsNaN(p[c]) {
					t.Errorf("size %v texel %d channel %d = %v outside [0,1]", size, i, c, p[c])
				}
			}
		}
		if size[0] == 1 && size[1] == 1 {
			procTexClose(t, "1x1 blue noise", px[0], [4]float64{0.5, 0.5, 0.5, 0.5}, 1e-6)
		}
	}
	// Speed: ten 64x64 RGBA32 builds must be far inside any frame budget.
	// The bound is deliberately loose (the generator targets a few
	// milliseconds per build) while still excluding quadratic-or-worse
	// void-and-cluster implementations. Under the race detector the same work
	// has taken 10 s on a hosted runner, so only plain builds measure it.
	if raceDetectorEnabled {
		return
	}
	start := time.Now()
	for i := 0; i < 10; i++ {
		raw, err := BuildBlueNoiseDataTexture("bn-speed", 1, 64, 64, uint64(i), TextureRGBA32Float)
		if err != nil {
			t.Fatalf("speed build %d: %v", i, err)
		}
		if len(raw) == 0 {
			t.Fatalf("speed build %d: empty frame", i)
		}
	}
	elapsed := time.Since(start)
	t.Logf("10x 64x64 blue noise builds took %v (avg %v/build)", elapsed, elapsed/10)
	budget := 2 * time.Second
	if elapsed > budget {
		t.Errorf("10x 64x64 blue noise took %v, want < %v", elapsed, budget)
	}
}
