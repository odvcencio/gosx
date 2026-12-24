package headless

import "math"

// triangleBias is the depth bias of a triangle in clip space, where depth goes from
// minus one to one. It follows the rule of WebGPU for a 32-bit float depth buffer:
// a unit is the last bit of the largest depth, and the slope is the larger change of
// depth along x or y.
func (t *rasterTarget) triangleBias(pts [3][2]float32, depth [3]float32, area float32) float32 {
	if t.depthBias == 0 && t.depthSlope == 0 {
		return 0
	}
	var z [3]float64
	largest := 0.0
	for i := range z {
		z[i] = float64(ndcToDepth(depth[i]))
		largest = max(largest, z[i])
	}
	unit := math.SmallestNonzeroFloat32
	if largest > 0 {
		_, exponent := math.Frexp(largest)
		unit = math.Ldexp(1, exponent-24)
	}
	x1, y1 := float64(pts[1][0]-pts[0][0]), float64(pts[1][1]-pts[0][1])
	x2, y2 := float64(pts[2][0]-pts[0][0]), float64(pts[2][1]-pts[0][1])
	z1, z2 := z[1]-z[0], z[2]-z[0]
	alongX := math.Abs(float64(z1*y2)-float64(z2*y1)) / math.Abs(float64(area))
	alongY := math.Abs(float64(z2*x1)-float64(z1*x2)) / math.Abs(float64(area))
	return float32(2 * (float64(float64(t.depthBias)*unit) + float64(float64(t.depthSlope)*max(alongX, alongY))))
}
