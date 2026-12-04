// Frame scale ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package engine

import "math"

// FrameScale scales default lengths and counts for a logical pixel frame.
// Explicit caller sizes, single-pixel lines, dither cells, seconds, angles,
// ratios and colours should not be scaled. Construct with ScaleOf.
type FrameScale struct {
	Width, Height int
	K             float64 // Shorter side / 360.
	Area          float64 // Frame area / (640*360), for counts spread over the frame.
}

// ScaleOf returns the scale of a w*h frame, clamping dimensions to at least 1.
// K is 1 at 640x360, 0.5 at 320x180, 0.75 at 270x480, 1.5 at 960x540.
// It has no ambient state or allocation.
func ScaleOf(w, h int) FrameScale {
	w, h = max(1, w), max(1, h)
	return FrameScale{w, h, float64(min(w, h)) / 360, float64(w) * float64(h) / (640 * 360)}
}

// Px scales a length to whole pixels, with magnitude at least 1 for nonzero n.
// Zero stays zero; negative lengths keep their sign, as in pixelcore.
func (s FrameScale) Px(n float64) int {
	if n == 0 {
		return 0
	}
	v := max(1, int(math.Floor(math.Abs(n)*s.K+0.5)))
	if n < 0 {
		return -v
	}
	return v
}

// Len scales a length without rounding (for speeds and subpixel offsets).
func (s FrameScale) Len(n float64) float64 { return n * s.K }

// Count scales a count by frame area, rounds to whole items and returns at least 1.
func (s FrameScale) Count(n float64) int { return max(1, int(math.Floor(n*s.Area+0.5))) }

// Fx maps a fraction of the width to whole pixels. Halves round toward +infinity.
func (s FrameScale) Fx(f float64) int { return int(math.Floor(f*float64(s.Width) + 0.5)) }

// Fy maps a fraction of the height to whole pixels. Halves round toward +infinity.
func (s FrameScale) Fy(f float64) int { return int(math.Floor(f*float64(s.Height) + 0.5)) }
