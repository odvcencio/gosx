package preview

import (
	"math"
	"slices"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/scene"
)

// moveObject places a spinning or floating object where it is at a time, as the
// browser does: the spin adds to the angles of the object, and a drift moves it
// along a loop around its position. A time that takes an angle out of range leaves
// the object where it was authored.
func moveObject(o *scene.ObjectIR, seconds float64) {
	turnX, turnY, turnZ := float64(o.SpinX*seconds), float64(o.SpinY*seconds), float64(o.SpinZ*seconds)
	if total := turnX + turnY + turnZ; !math.IsNaN(total) && !math.IsInf(total, 0) {
		o.RotationX, o.RotationY, o.RotationZ = o.RotationX+turnX, o.RotationY+turnY, o.RotationZ+turnZ
		o.SpinX, o.SpinY, o.SpinZ = 0, 0, 0
	}
	if o.ShiftX != 0 || o.ShiftY != 0 || o.ShiftZ != 0 {
		x, y, z := driftOffset(o.ShiftX, o.ShiftY, o.ShiftZ, o.DriftSpeed, o.DriftPhase, seconds)
		o.X, o.Y, o.Z = o.X+x, o.Y+y, o.Z+z
		o.ShiftX, o.ShiftY, o.ShiftZ = 0, 0, 0
	}
}

// driftOffset is how far a floating object, sprite or label is from its position.
func driftOffset(shiftX, shiftY, shiftZ, speed, phase, seconds float64) (x, y, z float64) {
	angle := phase + float64(seconds*speed)
	return float64(det.Cos(angle) * shiftX), float64(det.Sin(float64(angle*0.82)+float64(phase*0.35)) * shiftY), float64(det.Sin(angle) * shiftZ)
}

func moves(o *scene.ObjectIR) bool {
	return o.SpinX != 0 || o.SpinY != 0 || o.SpinZ != 0 || o.ShiftX != 0 || o.ShiftY != 0 || o.ShiftZ != 0
}

// parentMatrices returns the matrices of all parents at a time. The children of a
// mesh that moves hang on a group that follows it, so the group takes its place.
func parentMatrices(ir scene.SceneIR, seconds float64) (map[string][16]float64, error) {
	if slices.ContainsFunc(ir.Objects, func(o scene.ObjectIR) bool { return moves(&o) }) {
		ir.Objects, ir.Groups = slices.Clone(ir.Objects), slices.Clone(ir.Groups)
		moved := map[string]*scene.ObjectIR{}
		for i := range ir.Objects {
			o := &ir.Objects[i]
			moveObject(o, seconds)
			if moved[o.ID] == nil {
				moved[o.ID] = o
			}
		}
		for i := range ir.Groups {
			group := &ir.Groups[i]
			if o := moved[group.Follow]; group.Follow != "" && o != nil {
				group.X, group.Y, group.Z = o.X, o.Y, o.Z
				group.RotationX, group.RotationY, group.RotationZ = o.RotationX, o.RotationY, o.RotationZ
				group.SpinX, group.SpinY, group.SpinZ = o.SpinX, o.SpinY, o.SpinZ
			}
		}
	}
	return ir.ParentWorldMatrices(seconds)
}
