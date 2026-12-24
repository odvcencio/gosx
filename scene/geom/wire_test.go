package geom

import (
	"math"
	"testing"
)

// TestWireDrawsEveryShape checks the number of lines of each outline against
// sceneObjectSegments in the browser runtime, and that each outline fits the box
// of the solid shape.
func TestWireDrawsEveryShape(t *testing.T) {
	for _, tc := range []struct {
		params Params
		lines  int
		// inside allows an outline that is smaller than the solid shape.
		inside bool
	}{
		{Params{Kind: KindCube, Size: 3}, 12, false},
		{Params{Kind: KindBox, Width: 1, Height: 2, Depth: 3}, 12, false},
		{Params{Kind: KindPlane, Width: 2, Height: 4}, 4, false},
		{Params{Kind: KindPyramid, Width: 1, Height: 2, Depth: 3}, 8, false},
		{Params{Kind: KindSphere, Radius: 2, Segments: 12}, 36, false},
		{Params{Kind: KindCylinder, RadiusTop: 1, RadiusBottom: 2, Height: 3, Segments: 8}, 24, false},
		{Params{Kind: KindCone, Radius: 2, Height: 3, Segments: 8}, 16, false},
		{Params{Kind: KindTorus, Radius: 2, Tube: 0.5, RadialSegments: 16, TubularSegments: 8}, 96, false},
		{Params{Kind: KindTorusKnot, TubularSegments: 64}, 64, true},
	} {
		lines := Wire(tc.params)
		if len(lines) != tc.lines {
			t.Errorf("%s: %d lines, want %d", tc.params.Kind, len(lines), tc.lines)
		}
		var wire []float64
		for _, line := range lines {
			if line[0] == line[1] {
				t.Errorf("%s: a line has no length: %v", tc.params.Kind, line)
			}
			wire = append(append(wire, line[0][:]...), line[1][:]...)
		}
		lowWire, highWire := boundsOf(wire)
		low, high := boundsOf(Build(tc.params, PositionsOnly).Positions)
		for axis := range 3 {
			under, over := lowWire[axis]-low[axis], high[axis]-highWire[axis]
			if under < -1e-9 || over < -1e-9 || (!tc.inside && (under > 1e-9 || over > 1e-9)) {
				t.Errorf("%s axis %d: outline spans %v to %v, solid %v to %v", tc.params.Kind, axis, lowWire[axis], highWire[axis], low[axis], high[axis])
			}
		}
	}
	if Wire(Params{Kind: "gltf-mesh"}) != nil {
		t.Error("a kind without geometry has an outline")
	}
}

func boundsOf(positions []float64) (low, high [3]float64) {
	for axis := range 3 {
		low[axis], high[axis] = math.Inf(1), math.Inf(-1)
	}
	for i, v := range positions {
		low[i%3], high[i%3] = math.Min(low[i%3], v), math.Max(high[i%3], v)
	}
	return low, high
}
