//gosx:deterministic

package sceneaffine

import (
	"math"

	"m31labs.dev/gosx/det"
)

// Motion is how an object spins and floats by itself, without a parent.
type Motion struct {
	Spin, Shift            [3]float64
	DriftSpeed, DriftPhase float64
}

// At returns the position and the angles of an object at a time, as the browser
// draws it: the spin adds to the authored angles, and the shift moves the object
// along a loop around its authored position. It returns false, and the authored
// values, when the time takes one of them out of range.
func (m Motion) At(position, angles [3]float64, seconds float64) (at, turned [3]float64, ok bool) {
	at, turned = position, angles
	if m.Spin != ([3]float64{}) {
		for i, speed := range m.Spin {
			turned[i] += float64(speed * seconds)
		}
	}
	if m.Shift != ([3]float64{}) {
		angle := m.DriftPhase + float64(seconds*m.DriftSpeed)
		at[0] += float64(det.Cos(angle) * m.Shift[0])
		at[1] += float64(det.Sin(float64(angle*0.82)+float64(m.DriftPhase*0.35)) * m.Shift[1])
		at[2] += float64(det.Sin(angle) * m.Shift[2])
	}
	for _, value := range [...]float64{at[0], at[1], at[2], turned[0], turned[1], turned[2]} {
		if math.IsNaN(value) || math.IsInf(value, 0) {
			return position, angles, false
		}
	}
	return at, turned, true
}
