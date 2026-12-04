// Ported in part from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Source: assets/engine/gfx/arealight.js (spacing and perimeter sampling).
// Changes: caller-owned Go frame storage; polygon outlines; versioned transport.

package lit2d

import (
	"errors"
	"image"
	"image/color"
	"math"

	"m31labs.dev/gosx/det"
)

var (
	ErrFrame    = errors.New("lit2d: invalid frame or wire data")
	ErrVersion  = errors.New("lit2d: unsupported wire version")
	ErrCapacity = errors.New("lit2d: frame capacity exceeded")
)

// LayerState references art registered by Sink.SetLayers. Dirty is an optional
// rectangle in layer texels; an empty rectangle means no texture update. Origin
// is in layer pixels. Class indexes the frame's scroll classes.
type LayerState struct {
	ID     uint32
	Class  uint8
	Origin [2]int32
	Dirty  image.Rectangle
}

// EnvField identifies the numeric environment properties supported by v1 deltas.
// Other properties, optional blocks and resources use Sink.SetEnv at scene load.
type EnvField uint16

const (
	EnvExposure EnvField = iota + 1
	EnvContrast
	EnvSaturation
	EnvTint
	EnvAmbientNear
	EnvAmbientFar
	EnvSunDirection
	EnvSunColor
	EnvSunIntensity
	EnvGIIntensity
	EnvBloomIntensity
	EnvFogDensity
	EnvPaletteMix
)

// EnvDelta sets one property. Scalar fields use Value[0]; tint/ambient/sun color
// use three components; sun direction uses two. Unused components must be zero.
type EnvDelta struct {
	Field EnvField
	Value [4]float64
}

// FXKind selects a transport primitive; the effects renderer is separate work.
type FXKind uint8

const (
	FXRect FXKind = iota // A, B are width and height; Size is zero
	FXDisc               // A is radius; B and Size are zero
	FXLine               // A, B are the other endpoint; Size is stroke width
)

// FXPrim is an HDR-overlay primitive in world pixels. Color is straight RGBA8;
// Additive selects additive rather than source-over blending.
type FXPrim struct {
	Kind             FXKind
	Additive         bool
	X, Y, A, B, Size float64
	Color            color.RGBA
}

// Frame owns reusable staging and transport storage. Reset starts a new tick
// and clears every section and error; Index, Quality and EnvRevision are set by
// the caller after Reset. Encode's bytes remain valid until the next Encode.
// It is not safe for concurrent use. Appends can grow storage during warm-up;
// repeated frames at or below warmed section sizes allocate nothing.
type Frame struct {
	Index       uint32
	Quality     Quality
	EnvRevision uint32
	SkyClass    uint8
	camera      Camera
	time        float64
	shake       [2]float64
	classes     []ScrollClass
	layers      []LayerState
	sprites     []Sprite
	lights      []Light
	casters     []image.Rectangle
	deltas      []EnvDelta
	fx          []FXPrim
	uiRect      image.Rectangle
	ui          []byte
	wire        []byte
	err         error
}

// NewFrame reserves the hot sections. Nonpositive capacities reserve no records;
// lights are capped at MaxLights. Other sections grow once to their high-water
// mark. The zero Frame is also usable after Reset.
func NewFrame(maxSprites, maxLights, maxFX int) *Frame {
	return &Frame{
		classes: make([]ScrollClass, 0, MaxScrollClasses),
		layers:  make([]LayerState, 0, MaxScrollClasses),
		sprites: make([]Sprite, 0, max(0, maxSprites)),
		lights:  make([]Light, 0, min(MaxLights, max(0, maxLights))),
		casters: make([]image.Rectangle, 0, MaxCasters),
		deltas:  make([]EnvDelta, 0, int(EnvPaletteMix)),
		fx:      make([]FXPrim, 0, max(0, maxFX)),
	}
}

func (f *Frame) Reset(cam Camera, timeSec float64) {
	f.Index, f.Quality, f.EnvRevision, f.SkyClass = 0, QualityHigh, 0, 0
	f.camera, f.time, f.shake = cam, timeSec, [2]float64{}
	f.classes, f.layers, f.sprites, f.lights = f.classes[:0], f.layers[:0], f.sprites[:0], f.lights[:0]
	f.casters, f.deltas, f.fx, f.ui = f.casters[:0], f.deltas[:0], f.fx[:0], f.ui[:0]
	f.uiRect, f.err = image.Rectangle{}, nil
}

// Class returns a stable index for this frame, reusing identical definitions.
// Define at least one class before Encode; SkyClass selects the sky's class.
func (f *Frame) Class(c ScrollClass) uint8 {
	for i, old := range f.classes {
		if old == c {
			return uint8(i)
		}
	}
	if len(f.classes) == MaxScrollClasses {
		f.err = ErrCapacity
		return 0
	}
	f.classes = append(f.classes, c)
	return uint8(len(f.classes) - 1)
}

func (f *Frame) Layer(l LayerState) { f.layers = append(f.layers, l) }
func (f *Frame) Sprite(s Sprite)    { f.sprites = append(f.sprites, s) }
func (f *Frame) Light(l Light) {
	if len(f.lights) == MaxLights {
		f.err = ErrCapacity
		return
	}
	f.lights = append(f.lights, l)
}
func (f *Frame) Occluder(r image.Rectangle) {
	if len(f.casters) == MaxCasters {
		f.err = ErrCapacity
		return
	}
	f.casters = append(f.casters, r)
}
func (f *Frame) EnvDelta(d EnvDelta)  { f.deltas = append(f.deltas, d) }
func (f *Frame) FX(p FXPrim)          { f.fx = append(f.fx, p) }
func (f *Frame) Shake(dx, dy float64) { f.shake = [2]float64{dx, dy} }

// UI copies a tightly packed premultiplied RGBA8 dirty rectangle. Omit this call
// to retain the UI texture; send transparent pixels to erase it. The final call
// in a frame replaces earlier UI updates. Pixels are never shaken or scrolled.
func (f *Frame) UI(r image.Rectangle, pixels []byte) {
	if !validRect(r, false) || r.Min.X < 0 || r.Min.Y < 0 || uint64(r.Dx())*uint64(r.Dy())*4 != uint64(len(pixels)) {
		f.err = ErrFrame
		return
	}
	f.uiRect = r
	f.ui = append(f.ui[:0], pixels...)
}

// AreaLight expands a closed outline into equal-perimeter samples at segment
// centers. Intensity is per sample. Expansion is atomic on capacity failure.
// Samples 0 uses pixelcore's radius-based 3..12 spacing rule.
func (f *Frame) AreaLight(a AreaLight) {
	if len(a.Outline) < 2 {
		f.err = ErrFrame
		return
	}
	perimeter := 0.0
	for i, p := range a.Outline {
		q := a.Outline[(i+1)%len(a.Outline)]
		perimeter += det.Hypot(q.X-p.X, q.Y-p.Y)
	}
	if !finite(perimeter) || perimeter <= 0 || !finite(a.Radius) {
		f.err = ErrFrame
		return
	}
	n := a.Samples
	if n == 0 {
		factor := 0.3
		if !a.Soft {
			factor = 0.15
		}
		n = int(min(12, max(3, det.Round(perimeter/max(4, float64(a.Radius*factor))))))
	}
	if n < 3 || n > 12 {
		f.err = ErrFrame
		return
	}
	if len(f.lights)+n > MaxLights {
		f.err = ErrCapacity
		return
	}
	edge, start := 0, 0.0
	for i := 0; i < n; i++ {
		distance := float64(((float64(i) + 0.5) / float64(n)) * perimeter)
		for edge < len(a.Outline) {
			p, q := a.Outline[edge], a.Outline[(edge+1)%len(a.Outline)]
			length := det.Hypot(q.X-p.X, q.Y-p.Y)
			if length > 0 && distance < start+length {
				t := (distance - start) / length
				l := a.Light
				l.X, l.Y = p.X+float64((q.X-p.X)*t), p.Y+float64((q.Y-p.Y)*t)
				f.Light(l)
				break
			}
			start += length
			edge++
		}
	}
}

func finite(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

func validRect(r image.Rectangle, empty bool) bool {
	for _, v := range [4]int{r.Min.X, r.Min.Y, r.Max.X, r.Max.Y} {
		if int64(v) < math.MinInt32 || int64(v) > math.MaxInt32 {
			return false
		}
	}
	return r.Dx() >= 0 && r.Dy() >= 0 && r.Dx() <= math.MaxInt32 && r.Dy() <= math.MaxInt32 && (empty || !r.Empty())
}

func envComponents(field EnvField) int {
	switch field {
	case EnvTint, EnvAmbientNear, EnvAmbientFar, EnvSunColor:
		return 3
	case EnvSunDirection:
		return 2
	case EnvExposure, EnvContrast, EnvSaturation, EnvSunIntensity, EnvGIIntensity, EnvBloomIntensity, EnvFogDensity, EnvPaletteMix:
		return 1
	}
	return 0
}
