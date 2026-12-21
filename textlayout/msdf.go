package textlayout

// Dependency-free signed distance field rasterization for polygonal glyph
// contours. Contours are closed paths in bitmap pixel coordinates (positive Y
// downward or upward is equally valid as long as vertices use one convention).

import (
	"errors"
	"math"
)

var (
	ErrInvalidGlyphOutline = errors.New("textlayout: invalid glyph outline")
	ErrInvalidPixelRange   = errors.New("textlayout: pixel range must be positive and finite")
)

// Point is one point in an outline contour, in output-pixel coordinates.
type Point struct{ X, Y float64 }

// Contour is a closed polygon. The final point is connected back to the first.
type Contour []Point

// GlyphOutline describes the ink boundary of one glyph. Multiple contours can
// represent counters; the rasterizers use the even-odd fill rule.
type GlyphOutline struct{ Contours []Contour }

// GlyphBitmap stores a tightly packed, row-major distance texture. SDF uses one
// byte per pixel; MSDF uses RGB bytes per pixel. Pixels are encoded around 128,
// with values above the midpoint inside the glyph.
type GlyphBitmap struct {
	Width      int
	Height     int
	Channels   int
	Pixels     []byte
	PixelRange float64
}

// RasterizeSDF rasterizes a signed distance field with the requested pixel
// range. PixelRange is the distance, in pixels, represented by either side of
// the 0.5 threshold. A value of 4 is a common atlas setting.
func RasterizeSDF(outline GlyphOutline, width, height int, pixelRange float64) (GlyphBitmap, error) {
	return rasterizeDistance(outline, width, height, pixelRange, false)
}

// RasterizeMSDF builds an edge-colored RGB multi-channel signed distance field.
// Edge colors cycle through RGB per contour edge, yielding independent edge
// distance samples for median reconstruction in a shader.
func RasterizeMSDF(outline GlyphOutline, width, height int, pixelRange float64) (GlyphBitmap, error) {
	return rasterizeDistance(outline, width, height, pixelRange, true)
}

// RasterizeSDFWithRange and RasterizeMSDFWithRange are explicit-name aliases
// useful at call sites that also configure the output dimensions.
func RasterizeSDFWithRange(outline GlyphOutline, width, height int, pixelRange float64) (GlyphBitmap, error) {
	return RasterizeSDF(outline, width, height, pixelRange)
}
func RasterizeMSDFWithRange(outline GlyphOutline, width, height int, pixelRange float64) (GlyphBitmap, error) {
	return RasterizeMSDF(outline, width, height, pixelRange)
}

func rasterizeDistance(outline GlyphOutline, width, height int, pixelRange float64, multi bool) (GlyphBitmap, error) {
	if width <= 0 || height <= 0 || width > int(^uint(0)>>1)/height/3 || len(outline.Contours) == 0 {
		return GlyphBitmap{}, ErrInvalidGlyphOutline
	}
	if pixelRange <= 0 || math.IsNaN(pixelRange) || math.IsInf(pixelRange, 0) {
		return GlyphBitmap{}, ErrInvalidPixelRange
	}
	channels := 1
	if multi {
		channels = 3
	}
	bitmap := GlyphBitmap{Width: width, Height: height, Channels: channels, Pixels: make([]byte, width*height*channels), PixelRange: pixelRange}
	type edge struct {
		a, b  Point
		color int
	}
	edges := make([]edge, 0)
	for _, contour := range outline.Contours {
		if len(contour) < 3 {
			return GlyphBitmap{}, ErrInvalidGlyphOutline
		}
		for i, a := range contour {
			b := contour[(i+1)%len(contour)]
			if !finitePoint(a) || !finitePoint(b) {
				return GlyphBitmap{}, ErrInvalidGlyphOutline
			}
			if a != b {
				color := i % 3
				// Keep the last and first edge colors distinct at the closing
				// corner (the modulo-three pattern repeats for 4, 7, ... edges).
				if len(contour)%3 == 1 && i == len(contour)-1 {
					color = 1
				}
				edges = append(edges, edge{a: a, b: b, color: color})
			}
		}
	}
	if len(edges) == 0 {
		return GlyphBitmap{}, ErrInvalidGlyphOutline
	}
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			p := Point{float64(x) + 0.5, float64(y) + 0.5}
			inside := pointInOutline(p, outline.Contours)
			nearest := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
			all := math.Inf(1)
			for _, e := range edges {
				d := distanceToSegment(p, e.a, e.b)
				if d < all {
					all = d
				}
				if d < nearest[e.color] {
					nearest[e.color] = d
				}
			}
			sign := 1.0
			if !inside {
				sign = -1
			}
			idx := (y*width + x) * channels
			if multi {
				for c := 0; c < 3; c++ {
					if math.IsInf(nearest[c], 1) {
						nearest[c] = all
					}
					bitmap.Pixels[idx+c] = encodeDistance(sign*nearest[c], pixelRange)
				}
			} else {
				bitmap.Pixels[idx] = encodeDistance(sign*all, pixelRange)
			}
		}
	}
	return bitmap, nil
}

func finitePoint(p Point) bool {
	return !math.IsNaN(p.X) && !math.IsNaN(p.Y) && !math.IsInf(p.X, 0) && !math.IsInf(p.Y, 0)
}
func distanceToSegment(p, a, b Point) float64 {
	dx, dy := b.X-a.X, b.Y-a.Y
	l2 := dx*dx + dy*dy
	if l2 == 0 {
		return math.Hypot(p.X-a.X, p.Y-a.Y)
	}
	t := ((p.X-a.X)*dx + (p.Y-a.Y)*dy) / l2
	if t < 0 {
		t = 0
	} else if t > 1 {
		t = 1
	}
	return math.Hypot(p.X-(a.X+t*dx), p.Y-(a.Y+t*dy))
}
func pointInOutline(p Point, contours []Contour) bool {
	inside := false
	for _, contour := range contours {
		for i, a := range contour {
			b := contour[(i+1)%len(contour)]
			if (a.Y > p.Y) != (b.Y > p.Y) && p.X < (b.X-a.X)*(p.Y-a.Y)/(b.Y-a.Y)+a.X {
				inside = !inside
			}
		}
	}
	return inside
}
func encodeDistance(distance, pixelRange float64) byte {
	v := 128.0 + distance*127.0/pixelRange
	if v < 0 {
		v = 0
	} else if v > 255 {
		v = 255
	}
	return byte(math.Round(v))
}

// Median3 returns the median component, the standard MSDF reconstruction
// operation. It intentionally does not clamp so it works for normalized float
// shader values as well as integer-like scalar data.
func Median3(a, b, c float64) float64 {
	if a > b {
		a, b = b, a
	}
	if b > c {
		b, c = c, b
	}
	if a > b {
		a, b = b, a
	}
	return b
}

// MedianMSDF computes the median of three normalized (0..1) RGB distance
// channels. DecodeMSDF is provided as a synonym for shader-oriented call sites.
func MedianMSDF(r, g, b float64) float64 { return Median3(r, g, b) }
func DecodeMSDF(r, g, b float64) float64 { return Median3(r, g, b) }

// Median3Bytes is the byte-valued form of Median3.
func Median3Bytes(r, g, b byte) byte {
	if r > g {
		r, g = g, r
	}
	if g > b {
		g, b = b, g
	}
	if r > g {
		r, g = g, r
	}
	return g
}

// DecodeMSDFByte returns the reconstructed 8-bit coverage-distance sample.
func DecodeMSDFByte(r, g, b byte) byte { return Median3Bytes(r, g, b) }

// SignedDistance decodes one SDF/MSDF normalized sample into signed pixel
// distance using the pixel range used during rasterization.
func SignedDistance(encoded float64, pixelRange float64) float64 {
	return (encoded - 0.5) * 2 * pixelRange
}
