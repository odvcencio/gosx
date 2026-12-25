package preview

import (
	"m31labs.dev/gosx/internal/sceneaffine"
	"m31labs.dev/gosx/scene"
)

// moveObject places a spinning or floating object where it is at a time. A time
// that takes it out of range leaves it where it was authored.
func moveObject(o *scene.ObjectIR, seconds float64) {
	position, angles, ok := sceneaffine.Motion{
		Spin:       [3]float64{o.SpinX, o.SpinY, o.SpinZ},
		Shift:      [3]float64{o.ShiftX, o.ShiftY, o.ShiftZ},
		DriftSpeed: o.DriftSpeed, DriftPhase: o.DriftPhase,
	}.At([3]float64{o.X, o.Y, o.Z}, [3]float64{o.RotationX, o.RotationY, o.RotationZ}, seconds)
	if !ok {
		return
	}
	o.X, o.Y, o.Z = position[0], position[1], position[2]
	o.RotationX, o.RotationY, o.RotationZ = angles[0], angles[1], angles[2]
}
