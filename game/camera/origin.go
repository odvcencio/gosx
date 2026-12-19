package camera

import "math"

// FloatingOrigin keeps render-space coordinates close to zero while preserving
// world-space positions in float64. Its origin is snapped to a power-of-two grid.
type FloatingOrigin struct {
	step   float64
	origin [3]float64
}

// NewFloatingOrigin creates a floating origin with the requested cell size.
// Invalid sizes use the safe default of 1024; valid sizes are rounded to the
// nearest power of two.
func NewFloatingOrigin(step float64) FloatingOrigin {
	if !finite(step) || step <= 0 {
		step = 1024
	} else {
		fraction, exponent := math.Frexp(step)
		if fraction < .75 {
			exponent--
		}
		step = math.Ldexp(1, exponent)
		if !finite(step) || step <= 0 {
			step = 1024
		}
	}
	return FloatingOrigin{step: step}
}

func (f *FloatingOrigin) cellSize() float64 {
	if f == nil || !finite(f.step) || f.step <= 0 {
		return 1024
	}
	return f.step
}

// Update snaps to the nearest grid point. Ties round away from zero.
// Non-finite positions are ignored without changing the origin.
func (f *FloatingOrigin) Update(position [3]float64) (shift [3]float64, changed bool) {
	if f == nil || !finite(position[0], position[1], position[2]) {
		return shift, false
	}
	step := f.cellSize()
	var next [3]float64
	for i, p := range position {
		q := math.Round(p / step)
		next[i] = q * step
		if !finite(next[i]) {
			return shift, false
		}
	}
	for i := range next {
		shift[i] = next[i] - f.origin[i]
		if !finite(shift[i]) {
			return [3]float64{}, false
		}
	}
	changed = next != f.origin
	if changed {
		f.origin = next
	}
	return shift, changed
}

// Origin returns the current coarse world-space origin.
func (f *FloatingOrigin) Origin() [3]float64 {
	if f == nil {
		return [3]float64{}
	}
	return f.origin
}

// Relative converts a world-space point to stable float32 coordinates near the origin.
func (f *FloatingOrigin) Relative(point [3]float64) [3]float32 {
	o := f.Origin()
	return [3]float32{float32(point[0] - o[0]), float32(point[1] - o[1]), float32(point[2] - o[2])}
}

// Absolute converts render-space coordinates back to world space.
func (f *FloatingOrigin) Absolute(relative [3]float32) [3]float64 {
	o := f.Origin()
	return [3]float64{o[0] + float64(relative[0]), o[1] + float64(relative[1]), o[2] + float64(relative[2])}
}

// RelativeTransform converts a column-major affine transform to render space,
// changing only its translation while retaining rotation and the bottom row.
func (f *FloatingOrigin) RelativeTransform(transform [16]float64) [16]float32 {
	var result [16]float32
	for i, value := range transform {
		result[i] = float32(value)
	}
	o := f.Origin()
	result[12] = float32(transform[12] - o[0])
	result[13] = float32(transform[13] - o[1])
	result[14] = float32(transform[14] - o[2])
	return result
}
