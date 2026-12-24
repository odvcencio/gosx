package scene

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
)

// VisBufferPlacement puts one copy of the mesh at VisBufferConfig.DAGURL in the
// scene. Rotation and Scale apply before Position. A Scale of zero means 1. It
// can't be negative.
type VisBufferPlacement struct {
	Position Vector3
	Rotation Euler
	Scale    float64
}

// VisBufferPlacements travels as one flat list with seven numbers for each
// copy, because a scene may hold tens of thousands of them.
type VisBufferPlacements []VisBufferPlacement

const visBufferPlacementNumbers = 7

// MarshalJSON writes position, rotation and scale of each placement in single
// precision, which is what the GPU gets. A negative scale is an error, and so is
// a number that is not finite. A nil list is written as an empty one: both have
// no copies, and only a config without a list has the mesh drawn once.
func (p VisBufferPlacements) MarshalJSON() ([]byte, error) {
	out := make([]byte, 0, 2+len(p)*visBufferPlacementNumbers*6)
	out = append(out, '[')
	for i, c := range p {
		scale := c.Scale
		if scale == 0 {
			scale = 1
		}
		if scale < 0 {
			return nil, fmt.Errorf("scene: VisBuffer placement %d has the negative scale %g", i, scale)
		}
		for _, v := range [visBufferPlacementNumbers]float64{
			c.Position.X, c.Position.Y, c.Position.Z, c.Rotation.X, c.Rotation.Y, c.Rotation.Z, scale,
		} {
			if f := float64(float32(v)); math.IsNaN(f) || math.IsInf(f, 0) {
				return nil, fmt.Errorf("scene: VisBuffer placement %d has a number that is not finite", i)
			}
			if len(out) > 1 {
				out = append(out, ',')
			}
			out = strconv.AppendFloat(out, v, 'g', -1, 32)
		}
	}
	return append(out, ']'), nil
}

// UnmarshalJSON reads what MarshalJSON writes.
func (p *VisBufferPlacements) UnmarshalJSON(data []byte) error {
	var numbers []float64
	if err := json.Unmarshal(data, &numbers); err != nil {
		return err
	}
	if len(numbers)%visBufferPlacementNumbers != 0 {
		return fmt.Errorf("scene: %d numbers for VisBuffer placements, want a multiple of %d", len(numbers), visBufferPlacementNumbers)
	}
	if numbers == nil {
		*p = nil
		return nil
	}
	out := make(VisBufferPlacements, 0, len(numbers)/visBufferPlacementNumbers)
	for ; len(numbers) > 0; numbers = numbers[visBufferPlacementNumbers:] {
		out = append(out, VisBufferPlacement{
			Position: Vector3{X: numbers[0], Y: numbers[1], Z: numbers[2]},
			Rotation: Euler{X: numbers[3], Y: numbers[4], Z: numbers[5]},
			Scale:    numbers[6],
		})
	}
	*p = out
	return nil
}
