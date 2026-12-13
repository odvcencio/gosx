package scenelens

import "math"

// OrthoBounds resolves effective orthographic edges matching
// sceneOrthographicBounds in the TS runtime: a degenerate axis falls back
// to a centered half-height of 3 (width from aspect), zoom == 0 means 1,
// and zoom shrinks the frustum about its center.
func OrthoBounds(left, right, bottom, top, zoom, width, height float64) (float64, float64, float64, float64) {
	aspect := math.Max(0.0001, width/math.Max(1, height))
	if math.Abs(right-left) <= 0.000001 || math.Abs(top-bottom) <= 0.000001 {
		halfHeight := 3.0
		halfWidth := halfHeight * aspect
		left, right, top, bottom = -halfWidth, halfWidth, halfHeight, -halfHeight
	}
	if zoom == 0 {
		zoom = 1
	}
	zoom = math.Max(0.0001, zoom)
	centerX := (left + right) * 0.5
	centerY := (top + bottom) * 0.5
	halfWidth := math.Max(0.000001, math.Abs(right-left)*0.5/zoom)
	halfHeight := math.Max(0.000001, math.Abs(top-bottom)*0.5/zoom)
	return centerX - halfWidth, centerX + halfWidth, centerY - halfHeight, centerY + halfHeight
}
