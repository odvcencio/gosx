// Ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Sources: renderer.js, pixelbuf.js, batch.js, arealight.js.
// Changes: typed Go scene API; all continuous values use float64.

package lit2d

import (
	"image"
	"image/color"
)

// Quality selects lighting passes. Auto delegates to the future governor.
type Quality uint8

const (
	QualityAuto Quality = iota
	QualityHigh
	QualityMed
	QualityLow
	QualityFlat
)

const (
	// Padding surrounds each full-resolution target, in pixels.
	Padding = 1
	// DefaultGuardPx keeps offscreen emitters in the high-tier GI scene.
	DefaultGuardPx = 48
	// MaxLights is the per-frame light limit, including area-light samples.
	MaxLights = 256
	// PointBudget is the default number of fully shaded lights per view.
	PointBudget = 12
	// MaxCasters is the number of world-space sun caster rectangles.
	MaxCasters = 64
	// MaxAreas is the number of background environment areas.
	MaxAreas = 8
	// OccCast marks a form caster that retains its own light.
	OccCast uint8 = 176
	// EmissionSteps is the largest independent GI emission step.
	EmissionSteps uint8 = 14
	// NormalZero is the byte encoding of a zero normal component.
	NormalZero uint8 = 128
)

// Config is fixed for the life of a mount. Width and Height are internal pixels.
// A zero Depth selects DefaultDepth; GuardPx 0 selects DefaultGuardPx.
// Floor 0 selects QualityFlat. Quality 0 selects QualityAuto.
type Config struct {
	Width, Height int
	Depth         DepthModel
	GuardPx       int
	Quality       Quality
	Floor         Quality
}

// Sink accepts static scene data and frames. Its implementations belong to the
// browser bridge and the reference renderer, not this core package.
type Sink interface {
	SetPalette(p Palette) error
	SetMaterials(t MaterialTable) error
	SetAtlas(id AtlasID, pix *Buffer) error
	SetLayers(layers []Layer) error
	UpdateLayerRect(layer int, r image.Rectangle) error
	SetEnv(e *Env) error
	Submit(f *Frame) (Stats, error)
	UI() *UILayer
	Settle() error
}

// Palette carries palette-lane LUT bytes without importing its builder.
// The LUT cell order and palette indices will be fixed by the palette adapter.
type Palette struct {
	Colors []color.RGBA
	LUT    []byte
}

// AtlasID identifies an atlas within one mounted renderer. Its wire encoding is
// deliberately left to the frame transport.
type AtlasID uint32

// Buffer is art in G-buffer byte encoding, in top-to-bottom row order.
type Buffer struct {
	W, H   int
	Albedo []byte // RGBA8: sRGB r, g, b, occluder
	Aux    []byte // RGBA8: depth (0 empty, 255 sky), emissive, normal x/y
	Mat    []byte // optional RG8: material id 0..31, baked occlusion
}

// Layer is static art. Origin is an offset in its own layer pixels.
// Parallax {1,1} selects the play plane; an explicit {0,0} is screen-fixed.
type Layer struct {
	Pix      *Buffer
	Z        float64
	Parallax [2]float64
	Origin   image.Point
}

// Flip describes sprite reflections and clockwise quarter turns. These flags
// are GoSX API values; the transport does not yet assign their wire bits.
type Flip uint8

const (
	FlipX Flip = 1 << iota
	FlipY
	Rotate90
	Rotate180
)

// Sprite places atlas texels in world pixels. Rotations compose in quarter
// turns; reflections are applied before rotation.
type Sprite struct {
	Atlas    AtlasID
	Src      image.Rectangle
	X, Y     int32
	Z        uint8 // 1..254
	Flip     Flip
	Material uint8 // 0..31
	Emission uint8 // scale on atlas emissive byte
	EmitsGI  uint8 // 0..EmissionSteps; interpretation fixed by the frame builder
	Occluder uint8 // 0 none, OccCast form caster, 255 solid
	Tint     color.RGBA
}

// LightKind identifies the analytic light model.
type LightKind uint8

const (
	LightPlain LightKind = iota
	LightPoint
	LightSpark
	LightGlow
)

// Light is a world-space light. Color is linear RGB. Aspect is 0.125..8 and
// GI is 0..4. There is no depth field in pixelcore's light contract.
type Light struct {
	X, Y      float64
	Radius    float64
	Color     [3]float64
	Intensity float64
	Aspect    float64
	GI        float64
	Kind      LightKind
	Soft      bool
	Important bool
}

// Point is a continuous world-space position in pixels.
type Point struct{ X, Y float64 }

// AreaLight distributes soft point samples along Outline. Samples 0 selects
// automatic spacing; explicit counts are 3..12. Light values are per sample.
type AreaLight struct {
	Outline []Point
	Samples int
	Light
}

// Frame reserves the frame-builder type. Its storage and operations are added
// by G2; the empty core declaration makes no allocation or transport promise.
type Frame struct{}

// FXPrim reserves the effect-primitive type referenced by the planned frame
// API. Primitive variants and their storage are added with the effect pass.
type FXPrim struct{}

// Camera is a fractional world-pixel position. Zoom is an integer scale;
// 1 disables punch-in. Scroll calculations do not depend on Zoom.
type Camera struct {
	X, Y float64
	Zoom int
}

// UILayer is a W x H premultiplied RGBA8 surface with exact output colours.
// It is composed after grading and never scrolls, snaps, or shakes.
type UILayer struct {
	W, H   int
	Pixels []byte
}

// Stats reserves the submission statistics contract. GPUBytes is target memory
// in bytes; runtime timing and governor statistics are added with those systems.
type Stats struct{ GPUBytes uint64 }
