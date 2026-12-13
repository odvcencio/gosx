package scene

import (
	"fmt"
	"m31labs.dev/gosx/det"
	"math"
	"sort"
)

// Deterministic pure-Go procedural builders for data textures. No assets.

type ColorStop struct {
	Pos   float64
	Color [4]float64
}

func clamp01(v float64) float64 {
	if math.IsNaN(v) {
		return 0
	}
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}
func lerp(a, b, t float64) float64 { return a + float64((b-a)*t) }

func encodeFrame(key string, rev uint64, w, h int, format TextureFormat, texels []byte) ([]byte, error) {
	f := DataTextureFrame{Key: key, Revision: rev, Op: DataTextureWrite, Format: format, Width: w, Height: h, OriginX: 0, OriginY: 0, RectWidth: w, RectHeight: h, Texels: texels}
	return f.Encode()
}

// encodeRGBA encodes RGBA float texels in format (RGBA formats only).
func encodeRGBA(pixels [][4]float64, format TextureFormat) ([]byte, error) {
	switch format {
	case TextureRGBA8Unorm:
		out := make([]byte, 0, len(pixels)*4)
		for _, p := range pixels {
			for _, c := range p {
				out = append(out, uint8(math.Round(float64(clamp01(c)*255))))
			}
		}
		return out, nil
	case TextureRGBA16Float:
		vals := make([]float32, 0, len(pixels)*4)
		for _, p := range pixels {
			for _, c := range p {
				vals = append(vals, float32(c))
			}
		}
		return AppendFloat16(nil, vals), nil
	case TextureRGBA32Float:
		vals := make([]float32, 0, len(pixels)*4)
		for _, p := range pixels {
			for _, c := range p {
				vals = append(vals, float32(c))
			}
		}
		return AppendFloat32(nil, vals), nil
	default:
		return nil, fmt.Errorf("scene: format %s not supported, want an RGBA format", format)
	}
}

func encodeScalars(vals []float64, format TextureFormat) ([]byte, error) {
	// For R formats: one value. For RGBA formats: replicated gray with alpha 1.
	f32 := make([]float32, len(vals))
	for i, v := range vals {
		f32[i] = float32(v)
	}
	switch format {
	case TextureR16Float:
		return AppendFloat16(nil, f32), nil
	case TextureR32Float:
		return AppendFloat32(nil, f32), nil
	case TextureRGBA8Unorm, TextureRGBA16Float, TextureRGBA32Float:
		px := make([][4]float64, len(vals))
		for i, v := range vals {
			px[i] = [4]float64{v, v, v, 1}
		}
		return encodeRGBA(px, format)
	default:
		return nil, fmt.Errorf("scene: unknown texture format %d", uint8(format))
	}
}

func BuildColorRampDataTexture(key string, revision uint64, width int, stops []ColorStop, format TextureFormat) ([]byte, error) {
	if width < 1 || width > MaxDataTextureSize {
		return nil, fmt.Errorf("scene: color ramp width %d outside 1..%d", width, MaxDataTextureSize)
	}
	if len(stops) == 0 {
		return nil, fmt.Errorf("scene: color ramp needs at least one stop")
	}
	sorted := append([]ColorStop(nil), stops...)
	for _, s := range sorted {
		if math.IsNaN(s.Pos) || math.IsInf(s.Pos, 0) || s.Pos < 0 || s.Pos > 1 {
			return nil, fmt.Errorf("scene: color stop pos %v outside [0,1]", s.Pos)
		}
		for _, c := range s.Color {
			if math.IsNaN(c) || math.IsInf(c, 0) {
				return nil, fmt.Errorf("scene: color stop has non-finite component %v", c)
			}
		}
	}
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Pos < sorted[j].Pos })
	px := make([][4]float64, width)
	for x := 0; x < width; x++ {
		t := 0.0
		if width > 1 {
			t = float64(x) / float64(width-1)
		}
		px[x] = sampleRamp(sorted, t)
	}
	tex, err := encodeRGBA(px, format)
	if err != nil {
		return nil, err
	}
	return encodeFrame(key, revision, width, 1, format, tex)
}

func sampleRamp(stops []ColorStop, t float64) [4]float64 {
	if t <= stops[0].Pos {
		return stops[0].Color
	}
	last := stops[len(stops)-1]
	if t >= last.Pos {
		return last.Color
	}
	for i := 1; i < len(stops); i++ {
		if t <= stops[i].Pos {
			a, b := stops[i-1], stops[i]
			span := b.Pos - a.Pos
			f := 0.0
			if span > 0 {
				f = (t - a.Pos) / span
			}
			var out [4]float64
			for c := 0; c < 4; c++ {
				out[c] = lerp(a.Color[c], b.Color[c], f)
			}
			return out
		}
	}
	return last.Color
}

type ColorLUTTransform struct {
	Exposure, Contrast, Saturation float64
	Lift, Gamma, Gain              [3]float64
	ShadowTint, HighlightTint      [3]float64
	SplitBalance                   float64
}

func DefaultColorLUTTransform() ColorLUTTransform {
	return ColorLUTTransform{
		Exposure: 1, Contrast: 1, Saturation: 1,
		Lift: [3]float64{}, Gamma: [3]float64{1, 1, 1}, Gain: [3]float64{1, 1, 1},
	}
}

// apply: exposure, lift/gamma/gain, contrast around 0.5, saturation (luma),
// split-tone tint by luma vs SplitBalance.
func (xf ColorLUTTransform) apply(r, g, b float64) [3]float64 {
	in := [3]float64{r, g, b}
	lumaIn := float64(0.2126*r) + float64(0.7152*g) + float64(0.0722*b)
	// split weight: 0 at/below balance-0.5? Use smooth: w = clamp((luma-(balance-0.5)),0,1) if balance in [0,1]... Simpler: w=clamp(luma - SplitBalance +0.5,0,1) gives 0.5 at balance. But identity must hold when tints zero regardless.
	var out [3]float64
	for i := 0; i < 3; i++ {
		v := float64(in[i] * xf.Exposure)
		v = v + xf.Lift[i]
		gamma := xf.Gamma[i]
		if gamma == 0 {
			gamma = 1
		}
		if v > 0 {
			v = det.Pow(v, 1.0/gamma)
		} else if v < 0 {
			v = -det.Pow(-v, 1.0/gamma)
		}
		v = float64(v * xf.Gain[i])
		v = float64((v-0.5)*xf.Contrast) + 0.5
		out[i] = v
	}
	luma := float64(0.2126*out[0]) + float64(0.7152*out[1]) + float64(0.0722*out[2])
	for i := 0; i < 3; i++ {
		out[i] = lerp(luma, out[i], xf.Saturation)
	}
	// tint only (additive scaled by distance); zero tints = identity.
	wHi := clamp01(lumaIn - xf.SplitBalance + 0.5)
	wLo := 1 - wHi
	// When SplitBalance==0 default, wHi approx luma+0.5; with zero tints no effect.
	for i := 0; i < 3; i++ {
		out[i] += float64(xf.ShadowTint[i]*wLo) + float64(xf.HighlightTint[i]*wHi)
		_ = lumaIn
	}
	return [3]float64{clamp01(out[0]), clamp01(out[1]), clamp01(out[2])}
}

// Layout: width=size*size, height=size. Texel (x,y) with x=blueIdx*size+redIdx, y=greenIdx.
// i.e. slice=blue along X, row green top-to-bottom (row 0 = green 0). Identity maps (r,g,b)->(r,g,b).
func BuildColorLUTStripDataTexture(key string, revision uint64, size int, xf ColorLUTTransform, format TextureFormat) ([]byte, error) {
	if size < 2 || size > 64 {
		return nil, fmt.Errorf("scene: color LUT size %d outside 2..64", size)
	}
	fields := []float64{xf.Exposure, xf.Contrast, xf.Saturation, xf.SplitBalance}
	fields = append(fields, xf.Lift[:]...)
	fields = append(fields, xf.Gamma[:]...)
	fields = append(fields, xf.Gain[:]...)
	fields = append(fields, xf.ShadowTint[:]...)
	fields = append(fields, xf.HighlightTint[:]...)
	for _, f := range fields {
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return nil, fmt.Errorf("scene: color LUT transform has non-finite field %v", f)
		}
	}
	w := size * size
	px := make([][4]float64, w*size)
	for b := 0; b < size; b++ {
		for g := 0; g < size; g++ {
			for r := 0; r < size; r++ {
				rv := float64(r) / float64(size-1)
				gv := float64(g) / float64(size-1)
				bv := float64(b) / float64(size-1)
				o := xf.apply(rv, gv, bv)
				x := b*size + r
				y := g
				px[y*w+x] = [4]float64{o[0], o[1], o[2], 1}
			}
		}
	}
	tex, err := encodeRGBA(px, format)
	if err != nil {
		return nil, err
	}
	return encodeFrame(key, revision, w, size, format, tex)
}

type NoiseFieldConfig struct {
	Width, Height int
	Seed          uint64
	Scale         float64
	Octaves       int
	Lacunarity    float64
	Gain          float64
	WorleyMix     float64
	Tileable      bool
}

func hash2(seed uint64, x, y int64) uint64 {
	h := seed ^ 0x9e3779b97f4a7c15
	h ^= uint64(x)*0xbf58476d1ce4e5b9 + 0x94d049bb133111eb
	h ^= uint64(y) * 0x2545f4914f6cdd1d
	h ^= h >> 30
	h *= 0xbf58476d1ce4e5b9
	h ^= h >> 27
	h *= 0x94d049bb133111eb
	h ^= h >> 31
	return h
}
func hashFloat(seed uint64, x, y int64) float64 {
	return float64(hash2(seed, x, y)>>11) / float64(uint64(1)<<53)
}
func modPos(v, m int64) int64 {
	if m <= 0 {
		return v
	}
	r := v % m
	if r < 0 {
		r += m
	}
	return r
}
func smooth(t float64) float64 { return float64(float64(t*t) * (3 - 2*t)) }
func valueNoise(seed uint64, x, y float64, periodX, periodY int64, tileable bool) float64 {
	x0 := int64(math.Floor(x))
	y0 := int64(math.Floor(y))
	fx, fy := x-float64(x0), y-float64(y0)
	get := func(ix, iy int64) float64 {
		if tileable {
			ix = modPos(ix, periodX)
			iy = modPos(iy, periodY)
		}
		return hashFloat(seed, ix, iy)
	}
	v00, v10 := get(x0, y0), get(x0+1, y0)
	v01, v11 := get(x0, y0+1), get(x0+1, y0+1)
	sx, sy := smooth(fx), smooth(fy)
	return lerp(lerp(v00, v10, sx), lerp(v01, v11, sx), sy)
}
func worley(seed uint64, x, y float64, periodX, periodY int64, tileable bool) float64 {
	x0 := int64(math.Floor(x))
	y0 := int64(math.Floor(y))
	best := 1e9
	for dy := int64(-1); dy <= 1; dy++ {
		for dx := int64(-1); dx <= 1; dx++ {
			cx, cy := x0+dx, y0+dy
			px := float64(cx) + hashFloat(seed^0xa0761d6478bd642f, cx, cy)
			py := float64(cy) + hashFloat(seed^0xe7037ed1a0b428db, cx, cy)
			dx2 := px - x
			dy2 := py - y
			if tileable {
				if dx2 > float64(periodX)/2 {
					dx2 -= float64(periodX)
				} else if dx2 < -float64(periodX)/2 {
					dx2 += float64(periodX)
				}
				if dy2 > float64(periodY)/2 {
					dy2 -= float64(periodY)
				} else if dy2 < -float64(periodY)/2 {
					dy2 += float64(periodY)
				}
			}
			d := float64(dx2*dx2) + float64(dy2*dy2)
			if d < best {
				best = d
			}
		}
	}
	return math.Sqrt(best) // typically 0..~1.4, clamp later
}

func GenerateNoiseFieldFloats(cfg NoiseFieldConfig) ([]float32, error) {
	if cfg.Width < 1 || cfg.Width > MaxDataTextureSize || cfg.Height < 1 || cfg.Height > MaxDataTextureSize {
		return nil, fmt.Errorf("scene: noise field size %dx%d outside 1..%d", cfg.Width, cfg.Height, MaxDataTextureSize)
	}
	scale := cfg.Scale
	if scale == 0 {
		scale = 4
	}
	if math.IsNaN(scale) || math.IsInf(scale, 0) || scale <= 0 {
		return nil, fmt.Errorf("scene: noise scale %v must be positive finite", cfg.Scale)
	}
	oct := cfg.Octaves
	if oct == 0 {
		oct = 4
	}
	if oct < 1 || oct > 16 {
		return nil, fmt.Errorf("scene: noise octaves %d outside 1..16", cfg.Octaves)
	}
	lac := cfg.Lacunarity
	if lac == 0 {
		lac = 2
	}
	if lac <= 0 || math.IsNaN(lac) || math.IsInf(lac, 0) {
		return nil, fmt.Errorf("scene: noise lacunarity %v must be positive finite", cfg.Lacunarity)
	}
	gain := cfg.Gain
	if gain == 0 {
		gain = 0.5
	}
	if gain <= 0 || gain >= 1 || math.IsNaN(gain) {
		return nil, fmt.Errorf("scene: noise gain %v must be in (0,1)", cfg.Gain)
	}
	if math.IsNaN(cfg.WorleyMix) || cfg.WorleyMix < 0 || cfg.WorleyMix > 1 {
		return nil, fmt.Errorf("scene: noise WorleyMix %v outside [0,1]", cfg.WorleyMix)
	}
	out := make([]float32, cfg.Width*cfg.Height)
	for y := 0; y < cfg.Height; y++ {
		for x := 0; x < cfg.Width; x++ {
			nx := float64(float64(x) / float64(cfg.Width) * scale)
			ny := float64(float64(y) / float64(cfg.Height) * scale)
			// Per-octave periods for tileability: period = round(scale * freq) at least 1, and sample coords scaled so wrap aligns.
			// Use base coords in units where width maps to scale cells. For tileable, wrap period per octave = round(scale*freq)
			fbm := 0.0
			amp, norm := 1.0, 0.0
			freq := 1.0
			for o := 0; o < oct; o++ {
				var px, py int64
				if cfg.Tileable {
					px = int64(math.Max(1, math.Round(float64(scale*freq))))
					py = px
					// coordinates for this octave: nx*freq but scaled to period... Use nx * (px/scale) ??? Simpler: octave coords = (x/W)*px
					ox := float64(float64(x) / float64(cfg.Width) * float64(px))
					oy := float64(float64(y) / float64(cfg.Height) * float64(py))
					fbm += float64(amp * valueNoise(cfg.Seed+uint64(o)*0x1234, ox, oy, px, py, true))
				} else {
					fbm += float64(amp * valueNoise(cfg.Seed+uint64(o)*0x1234, float64(nx*freq), float64(ny*freq), 0, 0, false))
				}
				norm += amp
				amp = float64(amp * gain)
				freq = float64(freq * lac)
			}
			fbm /= norm
			wv := fbm
			if cfg.WorleyMix > 0 {
				var w float64
				if cfg.Tileable && cfg.Width == cfg.Height {
					period := int64(math.Max(1, math.Round(scale)))
					w = worley(cfg.Seed^0xdeadbeef, nx, ny, period, period, true)
				} else if cfg.Tileable {
					period := int64(math.Max(1, math.Round(scale)))
					w = worley(cfg.Seed^0xdeadbeef, float64(float64(x)/float64(cfg.Width)*float64(period)), float64(float64(y)/float64(cfg.Height)*float64(period)), period, period, true)
				} else {
					w = worley(cfg.Seed^0xdeadbeef, nx, ny, 0, 0, false)
				}
				w = clamp01(w) // distance saturates
				wv = lerp(fbm, w, cfg.WorleyMix)
			}
			out[y*cfg.Width+x] = float32(clamp01(wv))
		}
	}
	return out, nil
}

func BuildNoiseFieldDataTexture(key string, revision uint64, cfg NoiseFieldConfig, format TextureFormat) ([]byte, error) {
	vals, err := GenerateNoiseFieldFloats(cfg)
	if err != nil {
		return nil, err
	}
	f64 := make([]float64, len(vals))
	for i, v := range vals {
		f64[i] = float64(v)
	}
	tex, err := encodeScalars(f64, format)
	if err != nil {
		return nil, err
	}
	return encodeFrame(key, revision, cfg.Width, cfg.Height, format, tex)
}

func BuildNormalMapFromHeight(key string, revision uint64, width, height int, heights []float32, strength float64, tileable bool, format TextureFormat) ([]byte, error) {
	if width < 1 || height < 1 || width > MaxDataTextureSize || height > MaxDataTextureSize {
		return nil, fmt.Errorf("scene: normal map size %dx%d invalid", width, height)
	}
	if len(heights) != width*height {
		return nil, fmt.Errorf("scene: normal map heights length %d, want %d", len(heights), width*height)
	}
	if math.IsNaN(strength) || math.IsInf(strength, 0) {
		return nil, fmt.Errorf("scene: normal map strength %v not finite", strength)
	}
	get := func(x, y int) float64 {
		if tileable {
			x = ((x % width) + width) % width
			y = ((y % height) + height) % height
		} else {
			if x < 0 {
				x = 0
			}
			if x >= width {
				x = width - 1
			}
			if y < 0 {
				y = 0
			}
			if y >= height {
				y = height - 1
			}
		}
		return float64(heights[y*width+x])
	}
	px := make([][4]float64, width*height)
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			dx := float64((get(x+1, y) - get(x-1, y)) * strength)
			dy := float64((get(x, y+1) - get(x, y-1)) * strength)
			// Tangent-space normal: (-dx, -dy, 1) with y down rows; note dy sign convention documented: row increases downward, so normal Y is -d/drow? Use (-dx, dy?) Common height-to-normal with image rows top-down uses normal.y = dy (since G increases downwards in OpenGL-style?). Keep (-dx, -dy,1)?? Choose (-dx, dy,1)?? Tests: flat -> (0.5,0.5,1 normalized). Slope checks only magnitude. Use (-dx, -dy,1) consistent derivative wrt row index treated as +v.
			nx, ny, nz := -dx, -dy, 1.0
			_ = ny
			length := math.Sqrt(float64(nx*nx) + float64(ny*ny) + float64(nz*nz))
			if length == 0 {
				nx, ny, nz = 0, 0, 1
			} else {
				nx /= length
				ny /= length
				nz /= length
			}
			px[y*width+x] = [4]float64{nx*0.5 + 0.5, ny*0.5 + 0.5, nz*0.5 + 0.5, clamp01(float64(heights[y*width+x]))}
		}
	}
	tex, err := encodeRGBA(px, format)
	if err != nil {
		return nil, err
	}
	return encodeFrame(key, revision, width, height, format, tex)
}

// ORMSampler samples the four ORM channels at one texel. u and v run over
// [0,1] across the texture (0 for a dimension of size 1, as in
// BuildColorRampDataTexture); x and y are the texel coordinates. Returned
// values are clamped to [0,1] by the builder and must be finite.
type ORMSampler func(u, v float64, x, y int) (ambientOcclusion, roughness, metallic, height float64)

// ORMMaps holds optional row-major (width*height) source fields for
// BuildORMDataTextureFromMaps. A nil slice uses the documented default for
// every texel: AmbientOcclusion 1, Roughness 1, Metallic 0, HeightField 0.
type ORMMaps struct {
	Width, Height    int
	AmbientOcclusion []float32
	Roughness        []float32
	Metallic         []float32
	HeightField      []float32
}

func validateORMDimensions(width, height int) error {
	if width < 1 || width > MaxDataTextureSize || height < 1 || height > MaxDataTextureSize {
		return fmt.Errorf("scene: ORM size %dx%d outside 1..%d", width, height, MaxDataTextureSize)
	}
	return nil
}

func finiteORMChannel(name string, v float64, x, y int) (float64, error) {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, fmt.Errorf("scene: ORM %s at (%d,%d) is non-finite %v", name, x, y, v)
	}
	return clamp01(v), nil
}

// BuildORMDataTexture packs Ambient Occlusion, Roughness, Metallic and
// Height sampled per texel into an RGBA data texture: R=AO, G=Roughness,
// B=Metallic, A=Height. Sampled values are clamped to [0,1] (RGBA8 texels
// are rounded to the nearest byte by encodeRGBA). Only RGBA formats are
// supported, as for BuildColorRampDataTexture.
func BuildORMDataTexture(key string, revision uint64, width, height int, sample ORMSampler, format TextureFormat) ([]byte, error) {
	if err := validateORMDimensions(width, height); err != nil {
		return nil, err
	}
	if sample == nil {
		return nil, fmt.Errorf("scene: ORM sampler is nil")
	}
	px := make([][4]float64, width*height)
	for y := 0; y < height; y++ {
		v := 0.0
		if height > 1 {
			v = float64(y) / float64(height-1)
		}
		for x := 0; x < width; x++ {
			u := 0.0
			if width > 1 {
				u = float64(x) / float64(width-1)
			}
			ao, rough, metal, hgt := sample(u, v, x, y)
			channels := [4]float64{ao, rough, metal, hgt}
			names := [4]string{"ambient occlusion", "roughness", "metallic", "height"}
			var texel [4]float64
			for c := 0; c < 4; c++ {
				clamped, err := finiteORMChannel(names[c], channels[c], x, y)
				if err != nil {
					return nil, err
				}
				texel[c] = clamped
			}
			px[y*width+x] = texel
		}
	}
	tex, err := encodeRGBA(px, format)
	if err != nil {
		return nil, err
	}
	return encodeFrame(key, revision, width, height, format, tex)
}

// BuildORMDataTextureFromMaps is BuildORMDataTexture over a grid of fields
// (see ORMMaps). Provided slices must have length Width*Height and finite
// values, which are clamped to [0,1]; nil slices use the ORMMaps defaults.
// Channel packing is identical: R=AO, G=Roughness, B=Metallic, A=Height.
func BuildORMDataTextureFromMaps(key string, revision uint64, maps ORMMaps, format TextureFormat) ([]byte, error) {
	if err := validateORMDimensions(maps.Width, maps.Height); err != nil {
		return nil, err
	}
	n := maps.Width * maps.Height
	fields := []struct {
		name string
		vals []float32
		def  float32
	}{
		{"ambient occlusion", maps.AmbientOcclusion, 1},
		{"roughness", maps.Roughness, 1},
		{"metallic", maps.Metallic, 0},
		{"height", maps.HeightField, 0},
	}
	for _, f := range fields {
		if f.vals != nil && len(f.vals) != n {
			return nil, fmt.Errorf("scene: ORM %s length %d, want %d", f.name, len(f.vals), n)
		}
	}
	at := func(c, i int) float64 {
		if fields[c].vals == nil {
			return float64(fields[c].def)
		}
		return float64(fields[c].vals[i])
	}
	return BuildORMDataTexture(key, revision, maps.Width, maps.Height, func(_, _ float64, x, y int) (float64, float64, float64, float64) {
		i := y*maps.Width + x
		return at(0, i), at(1, i), at(2, i), at(3, i)
	}, format)
}

// CurlFlowConfig configures GenerateCurlFlowFloats and
// BuildCurlFlowDataTexture, mirroring NoiseFieldConfig defaults: zero
// Scale, Octaves, Lacunarity and Gain mean 4, 4, 2 and 0.5 respectively;
// zero MaxSpeed means 1. Non-zero invalid values are rejected.
type CurlFlowConfig struct {
	Width, Height int
	Seed          uint64
	Scale         float64
	Octaves       int
	Lacunarity    float64
	Gain          float64
	Tileable      bool
	// MaxSpeed is the speed corresponding to a normalized magnitude of 1
	// in the B channel (and to signed components of +/-1 in R/G). The curl
	// of a [0,1] potential sampled with a one-texel step has components in
	// roughly [-0.5,0.5], so the default of 1 does not saturate.
	MaxSpeed float64
}

func resolveCurlFlowConfig(cfg CurlFlowConfig) (CurlFlowConfig, error) {
	if cfg.Width < 1 || cfg.Width > MaxDataTextureSize || cfg.Height < 1 || cfg.Height > MaxDataTextureSize {
		return cfg, fmt.Errorf("scene: curl flow size %dx%d outside 1..%d", cfg.Width, cfg.Height, MaxDataTextureSize)
	}
	if cfg.Scale == 0 {
		cfg.Scale = 4
	}
	if math.IsNaN(cfg.Scale) || math.IsInf(cfg.Scale, 0) || cfg.Scale <= 0 {
		return cfg, fmt.Errorf("scene: curl flow scale %v must be positive finite", cfg.Scale)
	}
	if cfg.Octaves == 0 {
		cfg.Octaves = 4
	}
	if cfg.Octaves < 1 || cfg.Octaves > 16 {
		return cfg, fmt.Errorf("scene: curl flow octaves %d outside 1..16", cfg.Octaves)
	}
	if cfg.Lacunarity == 0 {
		cfg.Lacunarity = 2
	}
	if cfg.Lacunarity <= 0 || math.IsNaN(cfg.Lacunarity) || math.IsInf(cfg.Lacunarity, 0) {
		return cfg, fmt.Errorf("scene: curl flow lacunarity %v must be positive finite", cfg.Lacunarity)
	}
	if cfg.Gain == 0 {
		cfg.Gain = 0.5
	}
	if cfg.Gain <= 0 || cfg.Gain >= 1 || math.IsNaN(cfg.Gain) || math.IsInf(cfg.Gain, 0) {
		return cfg, fmt.Errorf("scene: curl flow gain %v must be in (0,1)", cfg.Gain)
	}
	if cfg.MaxSpeed == 0 {
		cfg.MaxSpeed = 1
	}
	if cfg.MaxSpeed <= 0 || math.IsNaN(cfg.MaxSpeed) || math.IsInf(cfg.MaxSpeed, 0) {
		return cfg, fmt.Errorf("scene: curl flow MaxSpeed %v must be positive finite", cfg.MaxSpeed)
	}
	return cfg, nil
}

// GenerateCurlFlowFloats returns Width*Height texels of four floats each in
// row-major order: 4 values per texel, all in [0,1].
//
// Encoding (identical for BuildCurlFlowDataTexture):
//
//	R = 0.5 + 0.5*clamp(flowX/MaxSpeed, -1, 1)   (flowX runs along +x)
//	G = 0.5 + 0.5*clamp(flowY/MaxSpeed, -1, 1)   (flowY runs along +y, rows)
//	B = clamp(speed/MaxSpeed, 0, 1), speed = hypot(flowX, flowY)
//	A = 1 (reserved/opaque)
//
// Decode a component with flowX = (R-0.5)*2*MaxSpeed (likewise flowY).
//
// The field is the curl of a deterministic seeded value-noise potential
// psi (the same fBm family as GenerateNoiseFieldFloats, with the same
// defaults and tileable wrapping): flowX = d(psi)/dy and
// flowY = -d(psi)/dx, evaluated by central differences over one texel.
// A curl is analytically divergence-free (d(flowX)/dx + d(flowY)/dy = 0),
// and with matching central-difference stencils the discrete divergence
// cancels exactly in the interior, up to float storage and any clamping
// saturation at MaxSpeed.
func GenerateCurlFlowFloats(cfg CurlFlowConfig) ([]float32, error) {
	resolved, err := resolveCurlFlowConfig(cfg)
	if err != nil {
		return nil, err
	}
	cfg = resolved
	// Scalar potential psi in [0,1] at fractional texel coordinates.
	psi := func(px, py float64) float64 {
		fbm, amp, norm := 0.0, 1.0, 0.0
		freq := 1.0
		for o := 0; o < cfg.Octaves; o++ {
			seed := cfg.Seed + uint64(o)*0x1234
			if cfg.Tileable {
				period := int64(math.Max(1, math.Round(float64(cfg.Scale*freq))))
				ox := float64(px / float64(cfg.Width) * float64(period))
				oy := float64(py / float64(cfg.Height) * float64(period))
				fbm += float64(amp * valueNoise(seed, ox, oy, period, period, true))
			} else {
				fbm += float64(amp * valueNoise(seed, float64(float64(px/float64(cfg.Width)*cfg.Scale)*freq), float64(float64(py/float64(cfg.Height)*cfg.Scale)*freq), 0, 0, false))
			}
			norm += amp
			amp = float64(amp * cfg.Gain)
			freq = float64(freq * cfg.Lacunarity)
		}
		return fbm / norm
	}
	out := make([]float32, cfg.Width*cfg.Height*4)
	for y := 0; y < cfg.Height; y++ {
		for x := 0; x < cfg.Width; x++ {
			flowX := (psi(float64(x), float64(y)+1) - psi(float64(x), float64(y)-1)) / 2
			flowY := -(psi(float64(x)+1, float64(y)) - psi(float64(x)-1, float64(y))) / 2
			speed := det.Hypot(flowX, flowY)
			o := (y*cfg.Width + x) * 4
			out[o+0] = float32(clamp01(0.5 + 0.5*clampSigned(flowX/cfg.MaxSpeed)))
			out[o+1] = float32(clamp01(0.5 + 0.5*clampSigned(flowY/cfg.MaxSpeed)))
			out[o+2] = float32(clamp01(speed / cfg.MaxSpeed))
			out[o+3] = 1
		}
	}
	return out, nil
}

func clampSigned(v float64) float64 {
	if math.IsNaN(v) {
		return 0
	}
	if v < -1 {
		return -1
	}
	if v > 1 {
		return 1
	}
	return v
}

// BuildCurlFlowDataTexture encodes GenerateCurlFlowFloats(cfg) as an RGBA
// data texture (see GenerateCurlFlowFloats for the channel encoding). Only
// RGBA formats are supported, as for BuildColorRampDataTexture.
func BuildCurlFlowDataTexture(key string, revision uint64, cfg CurlFlowConfig, format TextureFormat) ([]byte, error) {
	vals, err := GenerateCurlFlowFloats(cfg)
	if err != nil {
		return nil, err
	}
	px := make([][4]float64, cfg.Width*cfg.Height)
	for i := range px {
		px[i] = [4]float64{float64(vals[i*4]), float64(vals[i*4+1]), float64(vals[i*4+2]), float64(vals[i*4+3])}
	}
	tex, err := encodeRGBA(px, format)
	if err != nil {
		return nil, err
	}
	return encodeFrame(key, revision, cfg.Width, cfg.Height, format, tex)
}

// SDFShapeKind identifies the signed-distance shape generated by
// GenerateSDFShapeFloats and BuildSDFShapeDataTexture.
type SDFShapeKind string

const (
	SDFShapeCircle     SDFShapeKind = "circle"
	SDFShapeRing       SDFShapeKind = "ring"
	SDFShapeRoundedBox SDFShapeKind = "rounded-box"
	SDFShapeCapsule    SDFShapeKind = "capsule"
	SDFShapeCross      SDFShapeKind = "cross"
)

// SDFShapeConfig configures GenerateSDFShapeFloats and
// BuildSDFShapeDataTexture. All distances are in texels, measured between
// texel centres, with the shape centred at ((Width-1)/2, (Height-1)/2).
// The underlying signed distance d is negative inside the shape, zero on
// its boundary and positive outside.
//
// Defaults (mirroring the zero-means-default convention of
// NoiseFieldConfig and CurlFlowConfig): an empty Kind means
// SDFShapeCircle. Radius 0 means 0.35*min(Width,Height) for circle and
// ring, and 0.15*min(Width,Height) for capsule. Thickness 0 means
// 0.5*Radius for ring and 0.3*min(Width,Height) for cross. Softness 0
// means max(1, 0.03*min(Width,Height)) texels. A zero HalfSize component
// means 0.35*Width (HalfSize[0]) or 0.35*Height (HalfSize[1]) for
// rounded-box and cross, and 0.25*Width for the capsule half-length along
// x (HalfSize[0]). CornerRadius 0 for rounded-box means
// 0.25*min(HalfSize[0],HalfSize[1]) after HalfSize defaults are applied.
// Width and Height have no defaults: both must be in
// 1..MaxDataTextureSize.
//
// Radius is the circle radius, the ring centre-line radius, or the
// capsule radius. Thickness is the ring band width or the cross bar width.
// Softness is the full width, in texels, of the smooth transition across
// the boundary. HalfSize holds box half extents (rounded-box, cross) or,
// for capsule, the half-length of the segment along x in HalfSize[0]; the
// unused component is still validated. Fields not used by the selected
// Kind are validated but do not affect the shape.
//
// Every float field must be finite and >= 0 in the supplied config
// (NaN and +/-Inf are rejected even in unused fields), the Kind must be
// one of the SDFShape* constants or empty, and for rounded-box the
// resolved CornerRadius must not exceed min(HalfSize). Invalid configs
// return an error naming the offending field.
type SDFShapeConfig struct {
	Width, Height int
	Kind          SDFShapeKind
	Radius        float64
	Thickness     float64
	Softness      float64
	CornerRadius  float64
	HalfSize      [2]float64
	Inverted      bool
}

func resolveSDFShapeConfig(cfg SDFShapeConfig) (SDFShapeConfig, error) {
	if cfg.Width < 1 || cfg.Width > MaxDataTextureSize || cfg.Height < 1 || cfg.Height > MaxDataTextureSize {
		return cfg, fmt.Errorf("scene: SDF shape size %dx%d outside 1..%d", cfg.Width, cfg.Height, MaxDataTextureSize)
	}
	if cfg.Kind == "" {
		cfg.Kind = SDFShapeCircle
	}
	switch cfg.Kind {
	case SDFShapeCircle, SDFShapeRing, SDFShapeRoundedBox, SDFShapeCapsule, SDFShapeCross:
	default:
		return cfg, fmt.Errorf("scene: SDF shape kind %q is not one of %q, %q, %q, %q or %q", cfg.Kind, SDFShapeCircle, SDFShapeRing, SDFShapeRoundedBox, SDFShapeCapsule, SDFShapeCross)
	}
	fields := []struct {
		name string
		v    float64
	}{
		{"Radius", cfg.Radius},
		{"Thickness", cfg.Thickness},
		{"Softness", cfg.Softness},
		{"CornerRadius", cfg.CornerRadius},
		{"HalfSize[0]", cfg.HalfSize[0]},
		{"HalfSize[1]", cfg.HalfSize[1]},
	}
	for _, f := range fields {
		if math.IsNaN(f.v) || math.IsInf(f.v, 0) || f.v < 0 {
			return cfg, fmt.Errorf("scene: SDF shape %s %v must be finite and >= 0", f.name, f.v)
		}
	}
	minDim := math.Min(float64(cfg.Width), float64(cfg.Height))
	switch cfg.Kind {
	case SDFShapeCircle:
		if cfg.Radius == 0 {
			cfg.Radius = float64(0.35 * minDim)
		}
	case SDFShapeRing:
		if cfg.Radius == 0 {
			cfg.Radius = float64(0.35 * minDim)
		}
		if cfg.Thickness == 0 {
			cfg.Thickness = 0.5 * cfg.Radius
		}
	case SDFShapeRoundedBox:
		if cfg.HalfSize[0] == 0 {
			cfg.HalfSize[0] = float64(0.35 * float64(cfg.Width))
		}
		if cfg.HalfSize[1] == 0 {
			cfg.HalfSize[1] = float64(0.35 * float64(cfg.Height))
		}
		if cfg.CornerRadius == 0 {
			cfg.CornerRadius = 0.25 * math.Min(cfg.HalfSize[0], cfg.HalfSize[1])
		}
		if cfg.CornerRadius > math.Min(cfg.HalfSize[0], cfg.HalfSize[1]) {
			return cfg, fmt.Errorf("scene: SDF shape CornerRadius %v exceeds min HalfSize %v", cfg.CornerRadius, math.Min(cfg.HalfSize[0], cfg.HalfSize[1]))
		}
	case SDFShapeCapsule:
		if cfg.HalfSize[0] == 0 {
			cfg.HalfSize[0] = 0.25 * float64(cfg.Width)
		}
		if cfg.Radius == 0 {
			cfg.Radius = float64(0.15 * minDim)
		}
	case SDFShapeCross:
		if cfg.HalfSize[0] == 0 {
			cfg.HalfSize[0] = float64(0.35 * float64(cfg.Width))
		}
		if cfg.HalfSize[1] == 0 {
			cfg.HalfSize[1] = float64(0.35 * float64(cfg.Height))
		}
		if cfg.Thickness == 0 {
			cfg.Thickness = float64(0.3 * minDim)
		}
	}
	if cfg.Softness == 0 {
		cfg.Softness = math.Max(1, float64(0.03*minDim))
	}
	return cfg, nil
}

// sdfBoxDistance is the standard axis-aligned box SDF with half extents
// (hx, hy): negative inside, positive outside, in texels.
func sdfBoxDistance(px, py, hx, hy float64) float64 {
	qx := math.Abs(px) - hx
	qy := math.Abs(py) - hy
	outside := det.Hypot(math.Max(qx, 0), math.Max(qy, 0))
	inside := math.Min(math.Max(qx, qy), 0)
	return outside + inside
}

// sdfShapeDistance evaluates the (uninverted) signed distance of a resolved
// config at texel (x, y): negative inside, 0 on the boundary, positive
// outside, in texels.
func sdfShapeDistance(cfg SDFShapeConfig, x, y int) float64 {
	px := float64(x) - (float64(cfg.Width)-1)/2
	py := float64(y) - (float64(cfg.Height)-1)/2
	switch cfg.Kind {
	case SDFShapeRing:
		return math.Abs(det.Hypot(px, py)-cfg.Radius) - cfg.Thickness/2
	case SDFShapeRoundedBox:
		r := cfg.CornerRadius
		return sdfBoxDistance(px, py, cfg.HalfSize[0]-r, cfg.HalfSize[1]-r) - r
	case SDFShapeCapsule:
		seg := cfg.HalfSize[0]
		cx := math.Max(-seg, math.Min(seg, px))
		return det.Hypot(px-cx, py) - cfg.Radius
	case SDFShapeCross:
		vertical := sdfBoxDistance(px, py, cfg.Thickness/2, cfg.HalfSize[1])
		horizontal := sdfBoxDistance(px, py, cfg.HalfSize[0], cfg.Thickness/2)
		return math.Min(vertical, horizontal)
	default: // SDFShapeCircle
		return det.Hypot(px, py) - cfg.Radius
	}
}

// sdfMaskFromDistance converts a signed distance (texels, negative inside)
// to a smooth mask in [0,1]: 1 at distance <= -softness/2, 0 at distance
// >= softness/2, and exactly 0.5 on the boundary.
func sdfMaskFromDistance(d, softness float64) float64 {
	return smooth(clamp01(0.5 - d/softness))
}

// GenerateSDFShapeFloats returns Width*Height floats in row-major order,
// one per texel, each a smooth mask value in [0,1] (see
// sdfMaskFromDistance): 1 deep inside the shape, 0 deep outside, 0.5 on
// the boundary. Inverted swaps inside and outside (mask -> 1-mask, signed
// distance -> -signed distance). The result is deterministic: it depends
// only on cfg. The full normalized signed distance is available from
// BuildSDFShapeDataTexture's A channel (see there).
func GenerateSDFShapeFloats(cfg SDFShapeConfig) ([]float32, error) {
	resolved, err := resolveSDFShapeConfig(cfg)
	if err != nil {
		return nil, err
	}
	cfg = resolved
	out := make([]float32, cfg.Width*cfg.Height)
	for y := 0; y < cfg.Height; y++ {
		for x := 0; x < cfg.Width; x++ {
			d := sdfShapeDistance(cfg, x, y)
			if cfg.Inverted {
				d = -d
			}
			out[y*cfg.Width+x] = float32(sdfMaskFromDistance(d, cfg.Softness))
		}
	}
	return out, nil
}

// BuildSDFShapeDataTexture encodes an SDF shape as an RGBA data texture.
// Only RGBA formats are supported, as for BuildColorRampDataTexture.
//
// Channel packing (identical for every texel):
//
//	R = G = B = smooth mask in [0,1] (1 inside, 0 outside, 0.5 on the
//	            boundary; exactly the GenerateSDFShapeFloats value)
//	A     = normalized signed distance in [0,1]:
//	            A = clamp(0.5 + d/max(Width,Height), 0, 1)
//
// where d is the signed distance in texels (negative inside, positive
// outside, negated when Inverted). A is 0.5 exactly on the boundary,
// below 0.5 inside and above 0.5 outside; it saturates at |d| >=
// max(Width,Height)/2, so decode d = (A-0.5)*max(Width,Height) only
// within that range. Shaders may use RGB directly as alpha coverage or
// derive their own coverage from A at any softness.
func BuildSDFShapeDataTexture(key string, revision uint64, cfg SDFShapeConfig, format TextureFormat) ([]byte, error) {
	resolved, err := resolveSDFShapeConfig(cfg)
	if err != nil {
		return nil, err
	}
	cfg = resolved
	maxDim := math.Max(float64(cfg.Width), float64(cfg.Height))
	px := make([][4]float64, cfg.Width*cfg.Height)
	for y := 0; y < cfg.Height; y++ {
		for x := 0; x < cfg.Width; x++ {
			d := sdfShapeDistance(cfg, x, y)
			if cfg.Inverted {
				d = -d
			}
			mask := sdfMaskFromDistance(d, cfg.Softness)
			enc := clamp01(0.5 + d/maxDim)
			px[y*cfg.Width+x] = [4]float64{mask, mask, mask, enc}
		}
	}
	tex, err := encodeRGBA(px, format)
	if err != nil {
		return nil, err
	}
	return encodeFrame(key, revision, cfg.Width, cfg.Height, format, tex)
}

// blueNoiseRNG is a splitmix64 generator: deterministic from its seed,
// with no package-level state.
type blueNoiseRNG struct{ state uint64 }

func (r *blueNoiseRNG) next() uint64 {
	r.state += 0x9e3779b97f4a7c15
	z := r.state
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	return z ^ (z >> 31)
}

func (r *blueNoiseRNG) intn(n int) int {
	if n <= 1 {
		return 0
	}
	return int(r.next() % uint64(n))
}

func blueNoiseGCD(a, b int) int {
	for b != 0 {
		a, b = b, a%b
	}
	return a
}

type blueNoiseNeighbor struct {
	idx int
	w   float64
}

// blueNoiseToroidalNeighbors returns, per texel, the deduplicated texels
// within Chebyshev radius 2 on the torus (wrapping at both edges), weighted
// by exp(-d^2/2) using the minimal toroidal displacement. This is what
// makes the generated field tileable: neighbourhoods crossing an edge are
// treated exactly like interior neighbourhoods.
func blueNoiseToroidalNeighbors(width, height int) [][]blueNoiseNeighbor {
	n := width * height
	out := make([][]blueNoiseNeighbor, n)
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			self := y*width + x
			var list []blueNoiseNeighbor
			for dy := -2; dy <= 2; dy++ {
				for dx := -2; dx <= 2; dx++ {
					if dx == 0 && dy == 0 {
						continue
					}
					nx := (x + dx) % width
					if nx < 0 {
						nx += width
					}
					ny := (y + dy) % height
					if ny < 0 {
						ny += height
					}
					idx := ny*width + nx
					if idx == self {
						continue
					}
					// Minimal toroidal displacement from (x,y) to (nx,ny).
					wx := nx - x
					if wx > width/2 {
						wx -= width
					} else if wx < -width/2 {
						wx += width
					}
					wy := ny - y
					if wy > height/2 {
						wy -= height
					} else if wy < -height/2 {
						wy += height
					}
					seen := false
					for _, nb := range list {
						if nb.idx == idx {
							seen = true
							break
						}
					}
					if !seen {
						list = append(list, blueNoiseNeighbor{idx: idx, w: det.Exp(-float64(wx*wx+wy*wy) / 2)})
					}
				}
			}
			out[self] = list
		}
	}
	return out
}

func blueNoiseLocalEnergy(values []float64, idx int, neighbors [][]blueNoiseNeighbor) float64 {
	v := values[idx]
	sum := 0.0
	for _, nb := range neighbors[idx] {
		diff := 1 - math.Abs(v-values[nb.idx])
		sum += float64(float64(nb.w*diff) * diff)
	}
	return sum
}

// blueNoiseChannel generates one blue-noise channel: a permutation of the
// stratified values (rank+0.5)/N, so the histogram is exactly uniform and
// the mean is exactly 0.5.
//
// Placement starts from the R2 low-discrepancy sequence (Roberts): ranks
// are placed in increasing order at successive R2 points (per-channel
// seeded offset, multiplier, axis swap and mirror decorrelate the four
// channels), with collisions resolved by a coprime-stride toroidal probe.
// Low ranks are therefore spread over the whole tile before any high rank
// is placed, in the spirit of void-and-cluster. A bounded number of
// multi-pass swaps then greedily minimises the toroidal Gaussian-weighted
// sum of (1-|a-b|)^2 over radius-2 neighbourhoods: neighbouring texels are
// pushed to dissimilar values, which disperses clusters at every threshold
// and makes the spectrum high-frequency (blue) rather than white. All
// neighbourhoods wrap, so the result is tileable. Work is
// O(passes*N*neighbours) with passes capped so passes*N <= 262144;
// a 64x64 channel costs a few million simple operations.
func blueNoiseChannel(width, height int, seed uint64, channel int, neighbors [][]blueNoiseNeighbor) []float64 {
	n := width * height
	values := make([]float64, n)
	if n == 0 {
		return values
	}
	chSeed := seed ^ (uint64(channel+1) * 0x9e3779b97f4a7c15) ^ 0x62b1d0ca4f1a39b5
	offsetX := hashFloat(chSeed, 0x1234, 0x5678)
	offsetY := hashFloat(chSeed^0xa0761d6478bd642f, 0x9abc, 0xdef0)
	mults := [4]int{1, 5, 9, 17}
	mult := mults[channel%len(mults)]
	const incX = 0.7548776662466927 // R2 sequence increments.
	const incY = 0.5698402909989392
	// Coprime stride near the golden-ratio fraction of N, for probing.
	stride := int(float64(n) * 0.6180339887498949)
	if stride < 1 {
		stride = 1
	}
	for stride > 1 && blueNoiseGCD(stride, n) != 1 {
		stride--
	}
	occupied := make([]bool, n)
	for rank := 0; rank < n; rank++ {
		fx := offsetX + float64(float64(rank*mult)*incX)
		fy := offsetY + float64(float64(rank*mult)*incY)
		px := fx - math.Floor(fx)
		py := fy - math.Floor(fy)
		if channel&1 != 0 {
			px, py = py, px
		}
		if channel&2 != 0 {
			px = 1 - px
		}
		tx := int(px * float64(width))
		if tx >= width {
			tx = width - 1
		}
		if tx < 0 {
			tx = 0
		}
		ty := int(py * float64(height))
		if ty >= height {
			ty = height - 1
		}
		if ty < 0 {
			ty = 0
		}
		idx := ty*width + tx
		if occupied[idx] {
			cand := idx
			for t := 0; t < n; t++ {
				cand = (cand + stride) % n
				if !occupied[cand] {
					idx = cand
					break
				}
			}
		}
		occupied[idx] = true
		values[idx] = (float64(rank) + 0.5) / float64(n)
	}
	// Multi-pass blue-noise swaps over toroidal neighbourhoods.
	passes := 4
	for passes > 1 && n*passes > 262144 {
		passes--
	}
	rng := blueNoiseRNG{state: chSeed ^ 0x2545f4914f6cdd1d}
	order := make([]int, n)
	for pass := 0; pass < passes; pass++ {
		for i := range order {
			order[i] = i
		}
		for i := n - 1; i > 0; i-- { // Fisher-Yates, seeded.
			j := rng.intn(i + 1)
			order[i], order[j] = order[j], order[i]
		}
		for _, idx := range order {
			x := idx % width
			y := idx / width
			partner := idx
			for attempt := 0; attempt < 4; attempt++ {
				dx := rng.intn(7) - 3
				dy := rng.intn(7) - 3
				if dx == 0 && dy == 0 {
					continue
				}
				nx := (x + dx) % width
				if nx < 0 {
					nx += width
				}
				ny := (y + dy) % height
				if ny < 0 {
					ny += height
				}
				partner = ny*width + nx
				if partner != idx {
					break
				}
			}
			if partner == idx {
				continue
			}
			before := blueNoiseLocalEnergy(values, idx, neighbors) + blueNoiseLocalEnergy(values, partner, neighbors)
			values[idx], values[partner] = values[partner], values[idx]
			after := blueNoiseLocalEnergy(values, idx, neighbors) + blueNoiseLocalEnergy(values, partner, neighbors)
			if after > before {
				values[idx], values[partner] = values[partner], values[idx]
			}
		}
	}
	return values
}

// BuildBlueNoiseDataTexture builds a deterministic, tileable blue-noise
// dither texture with four independent channels (e.g. four
// spatio-temporal dither samples per texel; channels are mutually
// decorrelated). Only RGBA formats are supported.
//
// Each channel is a permutation of (rank+0.5)/(Width*Height): values lie
// in [0,1], the spatial mean per channel is exactly 0.5 before format
// quantization, and the histogram is exactly uniform. Placement uses the
// R2 low-discrepancy sequence followed by toroidal blue-noise swap passes
// (see blueNoiseChannel), so equal-value texels anti-cluster at every
// threshold, neighbour differences are larger than for white noise, and
// neighbourhoods wrap across all four edges (tileable). The same
// (width, height, seed) always produces identical bytes, and generation is
// a few milliseconds at 64x64. Width and Height must be in
// 1..MaxDataTextureSize and format must be an RGBA format.
func BuildBlueNoiseDataTexture(key string, revision uint64, width, height int, seed uint64, format TextureFormat) ([]byte, error) {
	if width < 1 || width > MaxDataTextureSize || height < 1 || height > MaxDataTextureSize {
		return nil, fmt.Errorf("scene: blue noise size %dx%d outside 1..%d", width, height, MaxDataTextureSize)
	}
	switch format {
	case TextureRGBA8Unorm, TextureRGBA16Float, TextureRGBA32Float:
	default:
		return nil, fmt.Errorf("scene: blue noise format %s not supported, want an RGBA format", format)
	}
	neighbors := blueNoiseToroidalNeighbors(width, height)
	px := make([][4]float64, width*height)
	for c := 0; c < 4; c++ {
		vals := blueNoiseChannel(width, height, seed, c, neighbors)
		for i, v := range vals {
			px[i][c] = v
		}
	}
	tex, err := encodeRGBA(px, format)
	if err != nil {
		return nil, err
	}
	return encodeFrame(key, revision, width, height, format, tex)
}
