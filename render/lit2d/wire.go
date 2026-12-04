package lit2d

import (
	"encoding/binary"
	"image"
	"image/color"
	"math"

	"m31labs.dev/gosx/det"
)

/*
Lit2d wire format v1 (little-endian, no implicit Go/JS struct layout).
See docs/lit2d-wire-format.md for field offsets, enums and update semantics.

Header: 128 bytes, magic L2DF, version u16, header size u16, total bytes u32,
index u32, time/camera x/y f64, zoom u32, shake x/y f32, tier/class count/sky
class/reserved u8, environment revision u32, counts (sprites/lights/layers/
casters/deltas/effects/UI bytes) u32, UI x/y/w/h i32, 24 reserved zero bytes.

Sections, in order (counts come from the header; no inter-section padding):

	classes: always 8 * 24 bytes; unused records zero
	sprites: 32 bytes each (32-bit atlas ID; raw GPU instance records)
	lights: 48 bytes each (three RGBA32F texels; raw texture upload)
	layers: 32 bytes each (registered ID, class, origin, dirty rect)
	casters: 16 bytes each (world x/y/w/h)
	environment deltas: 24 bytes each (field, components, four f32 values)
	effects: 32 bytes each (kind, blend, x/y/a/b/size, RGBA)
	UI: tightly packed premultiplied RGBA8 dirty rectangle

Static textures, palettes, materials and the full environment still use Sink
setup calls. Reserved bytes must be zero. Unknown versions/fields/flags, bad
counts, truncated/extra bytes, nonfinite numbers and invalid enums are errors.
The 128-byte header and 32-byte sprite record fix Appendix B's undersized
proposal while preserving G1's public types. No unsafe/native struct casts.
*/
const (
	WireVersion      = 1
	WireHeaderSize   = 128
	WireClassSize    = 24
	WireSpriteSize   = 32
	WireLightSize    = 48
	WireLayerSize    = 32
	WireCasterSize   = 16
	WireEnvDeltaSize = 24
	WireFXSize       = 32
	wireMagic        = 0x4644324c // L2DF
)

var little = binary.LittleEndian

// FrameHeader describes one complete frame. Time and camera retain float64;
// GPU records and shake are rounded to float32 by Encode.
type FrameHeader struct {
	Index                                                                 uint32
	Time                                                                  float64
	Camera                                                                Camera
	Shake                                                                 [2]float64
	Quality                                                               Quality
	ClassCount, SkyClass                                                  uint8
	EnvRevision                                                           uint32
	SpriteCount, LightCount, LayerCount, CasterCount, DeltaCount, FXCount uint32
	UIRect                                                                image.Rectangle
}

// WireClass is the oracle's decoded class definition and per-frame state.
type WireClass struct {
	ClassScroll
	Kind ScrollKind
	Z    float64
}

// DecodedFrame borrows the source buffer. Its byte sections are suitable for
// direct upload; accessor methods decode one record by value without allocation.
// Do not change source bytes while using this view. Accessor indexes must be in
// range. DecodeFrame validates all records before returning a view.
type DecodedFrame struct {
	Header                                                         FrameHeader
	Classes, Sprites, Lights, Layers, Casters, Deltas, Effects, UI []byte
}

// Encode packs one buffer, retained by the builder. Invalid input returns no
// bytes. Grow once to a workload's high-water mark, then reuse without allocation.
func (f *Frame) Encode() ([]byte, error) {
	if f.err != nil {
		return nil, f.err
	}
	if f.camera.Zoom < 1 || uint64(f.camera.Zoom) > math.MaxInt32 {
		return nil, ErrFrame
	}
	for _, c := range f.classes {
		if !finite(c.Z) || !finite(c.Parallax[0]) || !finite(c.Parallax[1]) {
			return nil, ErrFrame
		}
		for axis, cam := range [2]float64{f.camera.X, f.camera.Y} {
			position := float64(cam * c.Parallax[axis])
			if !finite(position) {
				return nil, ErrFrame
			}
			i := det.Floor(position)
			scroll := i - float64(c.Offset[axis]) - Padding
			if i < math.MinInt32 || i > math.MaxInt32 || scroll < math.MinInt32 || scroll > math.MaxInt32 {
				return nil, ErrFrame
			}
		}
	}
	for _, s := range f.sprites {
		if s.Src.Min.X < 0 || s.Src.Min.Y < 0 || s.Src.Min.X > math.MaxUint16 || s.Src.Min.Y > math.MaxUint16 || s.Src.Dx() < 1 || s.Src.Dy() < 1 || s.Src.Dx() > math.MaxUint16 || s.Src.Dy() > math.MaxUint16 {
			return nil, ErrFrame
		}
	}
	for _, l := range f.layers {
		if !validRect(l.Dirty, true) {
			return nil, ErrFrame
		}
	}
	for _, r := range f.casters {
		if !validRect(r, false) {
			return nil, ErrFrame
		}
	}
	total := uint64(WireHeaderSize+MaxScrollClasses*WireClassSize) + uint64(len(f.sprites))*WireSpriteSize + uint64(len(f.lights))*WireLightSize + uint64(len(f.layers))*WireLayerSize + uint64(len(f.casters))*WireCasterSize + uint64(len(f.deltas))*WireEnvDeltaSize + uint64(len(f.fx))*WireFXSize + uint64(len(f.ui))
	if total > math.MaxUint32 || total > uint64(int(^uint(0)>>1)) {
		return nil, ErrCapacity
	}
	if cap(f.wire) < int(total) {
		f.wire = make([]byte, int(total))
	}
	b := f.wire[:int(total)]
	clear(b)
	little.PutUint32(b, wireMagic)
	little.PutUint16(b[4:], WireVersion)
	little.PutUint16(b[6:], WireHeaderSize)
	little.PutUint32(b[8:], uint32(total))
	little.PutUint32(b[12:], f.Index)
	put64(b, 16, f.time)
	put64(b, 24, f.camera.X)
	put64(b, 32, f.camera.Y)
	little.PutUint32(b[40:], uint32(f.camera.Zoom))
	put32(b, 44, f.shake[0])
	put32(b, 48, f.shake[1])
	b[52], b[53], b[54] = byte(f.Quality), byte(len(f.classes)), f.SkyClass
	little.PutUint32(b[56:], f.EnvRevision)
	for i, n := range [7]int{len(f.sprites), len(f.lights), len(f.layers), len(f.casters), len(f.deltas), len(f.fx), len(f.ui)} {
		little.PutUint32(b[60+i*4:], uint32(n))
	}
	putRect(b[88:104], f.uiRect)
	o := WireHeaderSize
	for _, c := range f.classes {
		s := c.At(f.camera)
		little.PutUint32(b[o:], uint32(s.Scroll[0]))
		little.PutUint32(b[o+4:], uint32(s.Scroll[1]))
		b[o+8], b[o+9], b[o+10] = s.Anchor[0], s.Anchor[1], byte(c.Kind)
		put32(b, o+12, s.Remainder[0])
		put32(b, o+16, s.Remainder[1])
		put32(b, o+20, c.Z)
		o += WireClassSize
	}
	o = WireHeaderSize + MaxScrollClasses*WireClassSize
	for _, s := range f.sprites {
		little.PutUint32(b[o:], uint32(s.X))
		little.PutUint32(b[o+4:], uint32(s.Y))
		for i, v := range [4]int{s.Src.Min.X, s.Src.Min.Y, s.Src.Dx(), s.Src.Dy()} {
			little.PutUint16(b[o+8+i*2:], uint16(v))
		}
		little.PutUint32(b[o+16:], uint32(s.Atlas))
		b[o+20], b[o+21], b[o+22], b[o+23], b[o+24], b[o+25] = s.Z, byte(s.Flip), s.Material, s.Emission, s.EmitsGI, s.Occluder
		putColor(b[o+28:], s.Tint)
		o += WireSpriteSize
	}
	for _, l := range f.lights {
		flags := 0
		if l.Soft {
			flags |= 1
		}
		if l.Important {
			flags |= 2
		}
		for i, v := range [12]float64{l.X, l.Y, l.Radius, l.Intensity, l.Color[0], l.Color[1], l.Color[2], l.Aspect, float64(l.Kind), l.GI, float64(flags), 0} {
			put32(b, o+i*4, v)
		}
		o += WireLightSize
	}
	for _, l := range f.layers {
		little.PutUint32(b[o:], l.ID)
		b[o+4] = l.Class
		little.PutUint32(b[o+8:], uint32(l.Origin[0]))
		little.PutUint32(b[o+12:], uint32(l.Origin[1]))
		putRect(b[o+16:o+32], l.Dirty)
		o += WireLayerSize
	}
	for _, r := range f.casters {
		putRect(b[o:o+16], r)
		o += WireCasterSize
	}
	for _, d := range f.deltas {
		little.PutUint16(b[o:], uint16(d.Field))
		b[o+2] = byte(envComponents(d.Field))
		for i, v := range d.Value {
			put32(b, o+4+i*4, v)
		}
		o += WireEnvDeltaSize
	}
	for _, p := range f.fx {
		b[o] = byte(p.Kind)
		if p.Additive {
			b[o+1] = 1
		}
		for i, v := range [5]float64{p.X, p.Y, p.A, p.B, p.Size} {
			put32(b, o+4+i*4, v)
		}
		putColor(b[o+24:], p.Color)
		o += WireFXSize
	}
	copy(b[o:], f.ui)
	// Shared validation prevents the Go producer and oracle accepting different
	// numeric domains. It scans records without allocating or changing their bytes.
	if _, err := DecodeFrame(b); err != nil {
		return nil, err
	}
	return b, nil
}

// DecodeFrame checks the entire message before exposing any borrowed sections.
// All size arithmetic precedes slicing, using uint64 so malicious counts cannot
// overflow native int (including wasm32). Malformed data does not allocate.
func DecodeFrame(b []byte) (DecodedFrame, error) {
	var d DecodedFrame
	if len(b) < WireHeaderSize || little.Uint32(b) != wireMagic {
		return d, ErrFrame
	}
	if little.Uint16(b[4:]) != WireVersion {
		return d, ErrVersion
	}
	if little.Uint16(b[6:]) != WireHeaderSize || uint64(little.Uint32(b[8:])) != uint64(len(b)) || b[55] != 0 || !zeros(b[104:128]) {
		return d, ErrFrame
	}
	n := [7]uint32{}
	for i := range n {
		n[i] = little.Uint32(b[60+i*4:])
	}
	total := uint64(WireHeaderSize + MaxScrollClasses*WireClassSize)
	for i, size := range [7]uint64{WireSpriteSize, WireLightSize, WireLayerSize, WireCasterSize, WireEnvDeltaSize, WireFXSize, 1} {
		total += uint64(n[i]) * size
	}
	if total != uint64(len(b)) || n[1] > MaxLights || n[3] > MaxCasters {
		return d, ErrFrame
	}
	r, ok := getRect(b[88:104])
	if !ok || r.Min.X < 0 || r.Min.Y < 0 || uint64(r.Dx())*uint64(r.Dy())*4 != uint64(n[6]) || (n[6] == 0 && r != (image.Rectangle{})) {
		return d, ErrFrame
	}
	d.Header = FrameHeader{Index: little.Uint32(b[12:]), Time: get64(b, 16), Camera: Camera{X: get64(b, 24), Y: get64(b, 32), Zoom: int(little.Uint32(b[40:]))}, Shake: [2]float64{get32(b, 44), get32(b, 48)}, Quality: Quality(b[52]), ClassCount: b[53], SkyClass: b[54], EnvRevision: little.Uint32(b[56:]), SpriteCount: n[0], LightCount: n[1], LayerCount: n[2], CasterCount: n[3], DeltaCount: n[4], FXCount: n[5], UIRect: r}
	h := d.Header
	if !finite(h.Time) || !finite(h.Camera.X) || !finite(h.Camera.Y) || !finite(h.Shake[0]) || !finite(h.Shake[1]) || h.Camera.Zoom < 1 || little.Uint32(b[40:]) > math.MaxInt32 || h.Quality < QualityHigh || h.Quality > QualityFlat || h.ClassCount < 1 || h.ClassCount > MaxScrollClasses || h.SkyClass >= h.ClassCount {
		return DecodedFrame{}, ErrFrame
	}
	o := WireHeaderSize
	d.Classes = b[o : o+MaxScrollClasses*WireClassSize]
	o += len(d.Classes)
	take := func(count uint32, size int) []byte { end := o + int(count)*size; out := b[o:end]; o = end; return out }
	d.Sprites = take(n[0], WireSpriteSize)
	d.Lights = take(n[1], WireLightSize)
	d.Layers = take(n[2], WireLayerSize)
	d.Casters = take(n[3], WireCasterSize)
	d.Deltas = take(n[4], WireEnvDeltaSize)
	d.Effects = take(n[5], WireFXSize)
	d.UI = take(n[6], 1)
	if !d.valid() {
		return DecodedFrame{}, ErrFrame
	}
	return d, nil
}

func (d DecodedFrame) valid() bool {
	for i := 0; i < MaxScrollClasses; i++ {
		b := d.Classes[i*WireClassSize : (i+1)*WireClassSize]
		if i >= int(d.Header.ClassCount) {
			if !zeros(b) {
				return false
			}
			continue
		}
		c := d.Class(i)
		if b[11] != 0 || c.Kind > ScrollScreen || c.Anchor[0] > 3 || c.Anchor[1] > 3 || !finite(c.Z) || c.Z < 0 || c.Z > 1 {
			return false
		}
		for _, r := range c.Remainder {
			if !finite(r) || r < 0 || r > 1 || r*ScrollSubpixels != det.Floor(r*ScrollSubpixels) {
				return false
			}
		}
		if c.Kind == ScrollScreen && c.ClassScroll != (ClassScroll{Scroll: [2]int32{-Padding, -Padding}}) {
			return false
		}
	}
	for i := 0; i < int(d.Header.SpriteCount); i++ {
		s := d.Sprite(i)
		b := d.Sprites[i*WireSpriteSize:]
		if s.Src.Empty() || s.Z < 1 || s.Z > 254 || s.Flip & ^(FlipX|FlipY|Rotate90|Rotate180) != 0 || s.Material >= MaxMaterials || s.EmitsGI > EmissionSteps || b[26] != 0 || b[27] != 0 {
			return false
		}
	}
	for i := 0; i < int(d.Header.LightCount); i++ {
		b := d.Lights[i*WireLightSize:]
		l := d.Light(i)
		for j := 0; j < 12; j++ {
			if !finite(get32(b, j*4)) {
				return false
			}
		}
		kind, flags := get32(b, 32), get32(b, 40)
		if l.Radius <= 0 || l.Intensity < 0 || l.Color[0] < 0 || l.Color[1] < 0 || l.Color[2] < 0 || l.Aspect < 0.125 || l.Aspect > 8 || l.GI < 0 || l.GI > 4 || kind != float64(l.Kind) || l.Kind > LightGlow || math.Signbit(kind) || flags != float64(int(flags)) || flags < 0 || flags > 3 || math.Signbit(flags) || !zeros(b[44:48]) {
			return false
		}
	}
	for i := 0; i < int(d.Header.LayerCount); i++ {
		b := d.Layers[i*WireLayerSize:]
		_, ok := getRect(b[16:32])
		if !ok || b[4] >= d.Header.ClassCount || !zeros(b[5:8]) {
			return false
		}
	}
	for i := 0; i < int(d.Header.CasterCount); i++ {
		r, ok := getRect(d.Casters[i*WireCasterSize:])
		if !ok || r.Empty() {
			return false
		}
	}
	for i := 0; i < int(d.Header.DeltaCount); i++ {
		b := d.Deltas[i*WireEnvDeltaSize:]
		v := d.EnvDelta(i)
		n := envComponents(v.Field)
		if n == 0 || int(b[2]) != n || b[3] != 0 || !zeros(b[20:24]) {
			return false
		}
		for j, x := range v.Value {
			if !finite(x) || (j >= n && x != 0) {
				return false
			}
		}
	}
	for i := 0; i < int(d.Header.FXCount); i++ {
		b := d.Effects[i*WireFXSize:]
		p := d.FX(i)
		if p.Kind > FXLine || b[1] > 1 || !zeros(b[2:4]) || !zeros(b[28:32]) {
			return false
		}
		for _, x := range [5]float64{p.X, p.Y, p.A, p.B, p.Size} {
			if !finite(x) {
				return false
			}
		}
		if (p.Kind == FXRect && (p.A <= 0 || p.B <= 0 || p.Size != 0)) || (p.Kind == FXDisc && (p.A <= 0 || p.B != 0 || p.Size != 0)) || (p.Kind == FXLine && p.Size <= 0) {
			return false
		}
	}
	return true
}

func (d DecodedFrame) Class(i int) WireClass {
	b := d.Classes[i*WireClassSize : (i+1)*WireClassSize]
	return WireClass{ClassScroll: ClassScroll{Scroll: [2]int32{int32(little.Uint32(b)), int32(little.Uint32(b[4:]))}, Anchor: [2]uint8{b[8], b[9]}, Remainder: [2]float64{get32(b, 12), get32(b, 16)}}, Kind: ScrollKind(b[10]), Z: get32(b, 20)}
}
func (d DecodedFrame) Sprite(i int) Sprite {
	b := d.Sprites[i*WireSpriteSize : (i+1)*WireSpriteSize]
	x, y, w, h := int(little.Uint16(b[8:])), int(little.Uint16(b[10:])), int(little.Uint16(b[12:])), int(little.Uint16(b[14:]))
	return Sprite{Atlas: AtlasID(little.Uint32(b[16:])), Src: image.Rect(x, y, x+w, y+h), X: int32(little.Uint32(b)), Y: int32(little.Uint32(b[4:])), Z: b[20], Flip: Flip(b[21]), Material: b[22], Emission: b[23], EmitsGI: b[24], Occluder: b[25], Tint: getColor(b[28:])}
}
func (d DecodedFrame) Light(i int) Light {
	b := d.Lights[i*WireLightSize : (i+1)*WireLightSize]
	flags := int(get32(b, 40))
	return Light{X: get32(b, 0), Y: get32(b, 4), Radius: get32(b, 8), Intensity: get32(b, 12), Color: [3]float64{get32(b, 16), get32(b, 20), get32(b, 24)}, Aspect: get32(b, 28), Kind: LightKind(get32(b, 32)), GI: get32(b, 36), Soft: flags&1 != 0, Important: flags&2 != 0}
}
func (d DecodedFrame) Layer(i int) LayerState {
	b := d.Layers[i*WireLayerSize : (i+1)*WireLayerSize]
	r, _ := getRect(b[16:])
	return LayerState{ID: little.Uint32(b), Class: b[4], Origin: [2]int32{int32(little.Uint32(b[8:])), int32(little.Uint32(b[12:]))}, Dirty: r}
}
func (d DecodedFrame) Occluder(i int) image.Rectangle {
	r, _ := getRect(d.Casters[i*WireCasterSize : (i+1)*WireCasterSize])
	return r
}
func (d DecodedFrame) EnvDelta(i int) EnvDelta {
	b := d.Deltas[i*WireEnvDeltaSize : (i+1)*WireEnvDeltaSize]
	return EnvDelta{Field: EnvField(little.Uint16(b)), Value: [4]float64{get32(b, 4), get32(b, 8), get32(b, 12), get32(b, 16)}}
}
func (d DecodedFrame) FX(i int) FXPrim {
	b := d.Effects[i*WireFXSize : (i+1)*WireFXSize]
	return FXPrim{Kind: FXKind(b[0]), Additive: b[1] != 0, X: get32(b, 4), Y: get32(b, 8), A: get32(b, 12), B: get32(b, 16), Size: get32(b, 20), Color: getColor(b[24:])}
}
func put32(b []byte, o int, v float64) { little.PutUint32(b[o:], math.Float32bits(float32(v))) }
func get32(b []byte, o int) float64    { return float64(math.Float32frombits(little.Uint32(b[o:]))) }
func put64(b []byte, o int, v float64) { little.PutUint64(b[o:], math.Float64bits(v)) }
func get64(b []byte, o int) float64    { return math.Float64frombits(little.Uint64(b[o:])) }
func putColor(b []byte, c color.RGBA)  { b[0], b[1], b[2], b[3] = c.R, c.G, c.B, c.A }
func getColor(b []byte) color.RGBA     { return color.RGBA{R: b[0], G: b[1], B: b[2], A: b[3]} }
func putRect(b []byte, r image.Rectangle) {
	for i, v := range [4]int{r.Min.X, r.Min.Y, r.Dx(), r.Dy()} {
		little.PutUint32(b[i*4:], uint32(v))
	}
}
func getRect(b []byte) (image.Rectangle, bool) {
	x, y, w, h := int64(int32(little.Uint32(b))), int64(int32(little.Uint32(b[4:]))), int64(int32(little.Uint32(b[8:]))), int64(int32(little.Uint32(b[12:])))
	if w < 0 || h < 0 || x+w > math.MaxInt32 || y+h > math.MaxInt32 {
		return image.Rectangle{}, false
	}
	return image.Rectangle{Min: image.Pt(int(x), int(y)), Max: image.Pt(int(x+w), int(y+h))}, true
}
func zeros(b []byte) bool {
	for _, v := range b {
		if v != 0 {
			return false
		}
	}
	return true
}
