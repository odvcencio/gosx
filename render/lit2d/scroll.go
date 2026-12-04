// Ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Source: assets/engine/gfx/passes/gbuffer.js:43,100-118,461-476.
// Changes: pure class calculation with explicit int32 scroll and uint8 anchor.

package lit2d

import "m31labs.dev/gosx/det"

const (
	// MaxScrollClasses includes the play plane, parallax layers and sky.
	MaxScrollClasses = 8
	// ScrollSubpixels is the number of remainder steps per internal pixel.
	ScrollSubpixels = 4096
)

// ScrollKind describes the coordinate space of a scroll class.
type ScrollKind uint8

const (
	ScrollWorld ScrollKind = iota
	ScrollParallax
	ScrollScreen
)

// ScrollClass is a class definition. Parallax must be {1,1} for the play plane.
// Offset is the source's cls.lx/cls.ly (the class offset, not the camera).
// Assigning layers to classes, including the farthest layer's sky, belongs to G2.
type ScrollClass struct {
	Kind     ScrollKind
	Z        float64
	Parallax [2]float64
	Offset   [2]int32
}

// ClassScroll is one frame's class state. Layer pixel = buffer pixel + Scroll.
// Remainder is in [0,1], including 1 when rounding carries at a pixel boundary.
// Anchor is the nonnegative Bayer phase, 0..3 on each axis.
type ClassScroll struct {
	Scroll    [2]int32
	Anchor    [2]uint8
	Remainder [2]float64
}

// At calculates the class scroll for a finite camera. Each floor(camera*parallax)
// and its offset-adjusted scroll must fit int32, matching pixelcore's Int32Array
// domain. No float32 rounding occurs before remainder quantization.
func (c ScrollClass) At(cam Camera) ClassScroll {
	if c.Kind == ScrollScreen {
		return ClassScroll{Scroll: [2]int32{-Padding, -Padding}}
	}
	var out ClassScroll
	for axis, camera := range [2]float64{cam.X, cam.Y} {
		f := float64(camera * c.Parallax[axis])
		i := det.Floor(f)
		out.Scroll[axis] = int32(i) - c.Offset[axis] - Padding
		out.Anchor[axis] = uint8(uint32(out.Scroll[axis]) & 3)
		out.Remainder[axis] = det.Round((f-i)*ScrollSubpixels) / ScrollSubpixels
	}
	return out
}
