//gosx:deterministic

package geom

import (
	"math"

	"m31labs.dev/gosx/det"
)

// Segment is one straight line in the local space of a shape.
type Segment [2][3]float64

// Wire returns the outline that a wireframe material draws for a shape, or nil
// for a kind that Build does not know. It follows sceneObjectSegments in the
// browser runtime: the outline shows the edges of the shape and a few rings, not
// the edges of every triangle.
func Wire(params Params) []Segment {
	params = Normalize(params)
	switch params.Kind {
	case KindCube:
		return wireBox(params.Size, params.Size, params.Size)
	case KindBox:
		return wireBox(params.Width, params.Height, params.Depth)
	case KindPlane:
		x, z := params.Width/2, params.Height/2
		return wireLoop([][3]float64{{-x, 0, -z}, {x, 0, -z}, {x, 0, z}, {-x, 0, z}})
	case KindPyramid:
		x, y, z := params.Width/2, params.Height/2, params.Depth/2
		return wireSpokes([][3]float64{{-x, -y, -z}, {x, -y, -z}, {x, -y, z}, {-x, -y, z}}, [3]float64{0, y, 0})
	case KindSphere:
		out := wireLoop(wireRing(params.Segments, func(cos, sin float64) [3]float64 {
			return [3]float64{float64(cos * params.Radius), float64(sin * params.Radius), 0}
		}))
		out = append(out, wireLoop(wireRing(params.Segments, func(cos, sin float64) [3]float64 {
			return [3]float64{float64(cos * params.Radius), 0, float64(sin * params.Radius)}
		}))...)
		return append(out, wireLoop(wireRing(params.Segments, func(cos, sin float64) [3]float64 {
			return [3]float64{0, float64(cos * params.Radius), float64(sin * params.Radius)}
		}))...)
	case KindCylinder:
		return wireCylinder(params)
	case KindCone:
		y := params.Height / 2
		return wireSpokes(wireRing(params.Segments, func(cos, sin float64) [3]float64 {
			return [3]float64{float64(cos * params.RadiusBottom), -y, float64(sin * params.RadiusBottom)}
		}), [3]float64{0, y, 0})
	case KindTorus:
		return wireTorus(params)
	case KindTorusKnot:
		return wireTorusKnot(params)
	}
	return nil
}

func wireBox(width, height, depth float64) []Segment {
	x, y, z := width/2, height/2, depth/2
	back := [][3]float64{{-x, -y, -z}, {x, -y, -z}, {x, y, -z}, {-x, y, -z}}
	front := [][3]float64{{-x, -y, z}, {x, -y, z}, {x, y, z}, {-x, y, z}}
	out := append(wireLoop(back), wireLoop(front)...)
	for i := range back {
		out = append(out, Segment{back[i], front[i]})
	}
	return out
}

func wireCylinder(params Params) []Segment {
	y := params.Height / 2
	ring := func(radius, y float64) [][3]float64 {
		return wireRing(params.Segments, func(cos, sin float64) [3]float64 {
			return [3]float64{float64(cos * radius), y, float64(sin * radius)}
		})
	}
	bottom, top := ring(params.RadiusBottom, -y), ring(params.RadiusTop, y)
	out := append(wireLoop(bottom), wireLoop(top)...)
	for i := range bottom {
		out = append(out, Segment{bottom[i], top[i]})
	}
	return out
}

// wireTorus draws the outer ring, the inner ring and about eight cross sections.
func wireTorus(params Params) []Segment {
	point := func(i, j int) [3]float64 {
		u, v := wireAngle(i, params.RadialSegments), wireAngle(j, params.TubularSegments)
		r := params.Radius + float64(params.Tube*det.Cos(v))
		return [3]float64{float64(r * det.Cos(u)), float64(params.Tube * det.Sin(v)), float64(r * det.Sin(u))}
	}
	var out []Segment
	half := params.TubularSegments / 2
	for i := range params.RadialSegments {
		next := (i + 1) % params.RadialSegments
		out = append(out, Segment{point(i, 0), point(next, 0)}, Segment{point(i, half), point(next, half)})
	}
	for i := 0; i < params.RadialSegments; i += maxInt(1, params.RadialSegments/8) {
		for j := range params.TubularSegments {
			out = append(out, Segment{point(i, j), point(i, (j+1)%params.TubularSegments)})
		}
	}
	return out
}

// wireTorusKnot draws the center line of the tube.
func wireTorusKnot(params Params) []Segment {
	points := make([][3]float64, params.TubularSegments)
	for i := range points {
		around, along := wireAngle(2*i, params.TubularSegments), wireAngle(3*i, params.TubularSegments)
		r := float64(params.Radius*(2+det.Cos(along))) / 2
		z := float64(params.Radius*det.Sin(along)) / 2
		points[i] = [3]float64{float64(r * det.Cos(around)), float64(r * det.Sin(around)), z}
	}
	return wireLoop(points)
}

func wireAngle(i, count int) float64 { return float64(math.Pi*2*float64(i)) / float64(count) }

func wireRing(count int, at func(cos, sin float64) [3]float64) [][3]float64 {
	points := make([][3]float64, count)
	for i := range points {
		angle := wireAngle(i, count)
		points[i] = at(det.Cos(angle), det.Sin(angle))
	}
	return points
}

// wireLoop joins the points in order and closes the ring.
func wireLoop(points [][3]float64) []Segment {
	out := make([]Segment, len(points))
	for i := range points {
		out[i] = Segment{points[i], points[(i+1)%len(points)]}
	}
	return out
}

// wireSpokes draws the ring and joins each point of it to the tip.
func wireSpokes(ring [][3]float64, tip [3]float64) []Segment {
	out := wireLoop(ring)
	for _, point := range ring {
		out = append(out, Segment{point, tip})
	}
	return out
}
