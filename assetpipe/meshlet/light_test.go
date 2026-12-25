package meshlet

import (
	"math"
	"testing"
)

// Ripples that are too flat to notice in the outline are plain to see in the
// light, on a triangle that covers enough pixels.
func TestBuildDAGErrorCoversTheLight(t *testing.T) {
	const cells = 64
	slope := func(x float64) float64 { return 0.06 * math.Cos(x) }
	normal := func(x float64) [3]float64 { return unitVector([3]float64{-slope(x), 0, 1}) }
	var m Mesh
	for j := range cells + 1 {
		for i := range cells + 1 {
			x, n := float64(i)/2, normal(float64(i)/2)
			m.Positions = append(m.Positions, float32(x), float32(j)/2, float32(0.06*math.Sin(x)))
			m.Normals = append(m.Normals, float32(n[0]), float32(n[1]), float32(n[2]))
			if i < cells && j < cells {
				a := uint32(j*(cells+1) + i)
				m.Indices = append(m.Indices, a, a+1, a+cells+2, a, a+cells+2, a+cells+1)
			}
		}
	}
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	vector := func(from []float32, v uint32) [3]float64 {
		return [3]float64{float64(from[v*3]), float64(from[v*3+1]), float64(from[v*3+2])}
	}
	for _, allowed := range []float64{0.15, 0.3, 0.6, 1.2} {
		cut := triangles(d, SelectDAGCut(d, float32(allowed)))
		var worst float64
		for _, tri := range cut {
			c := [3][3]float64{vector(m.Positions, tri[0]), vector(m.Positions, tri[1]), vector(m.Positions, tri[2])}
			eachPlace(8, func(w [3]float64) {
				var x float64
				var n [3]float64
				for k, v := range tri {
					x += w[k] * c[k][0]
					for i, y := range vector(m.Normals, v) {
						n[i] += w[k] * y
					}
				}
				n = unitVector(n)
				real := normal(x)
				off := math.Hypot(n[0]-real[0], n[2]-real[2])
				worst = max(worst, lightWeight*off*math.Sqrt(lightSize(&c)))
			})
		}
		// The mesh isn't as smooth as the ripples themselves.
		if worst > allowed*1.1 {
			t.Errorf("%d triangles for an error of %.2f, but the light is %.2f off", len(cut), allowed, worst)
		}
		if allowed == 1.2 && len(cut) > 2*cells*cells/8 {
			t.Errorf("%d of %d triangles are left for an error of %.1f", len(cut), 2*cells*cells, allowed)
		}
	}
}

// box is a cube of side 1 whose sides are lit on their own.
func box(cells int) (m Mesh) {
	for side := range 6 {
		axis, away := side%3, float32(side/3)
		first := uint32(m.VertexCount())
		for j := range cells + 1 {
			for i := range cells + 1 {
				p, n := [3]float32{}, [3]float32{}
				p[axis], n[axis] = away, 2*away-1
				p[(axis+1)%3], p[(axis+2)%3] = float32(i)/float32(cells), float32(j)/float32(cells)
				m.Positions, m.Normals = append(m.Positions, p[:]...), append(m.Normals, n[:]...)
				if i == cells || j == cells {
					continue
				}
				a := first + uint32(j*(cells+1)+i)
				b, c, d := a+1, a+uint32(cells)+2, a+uint32(cells)+1
				if side < 3 {
					b, d = d, b
				}
				m.Indices = append(m.Indices, a, b, c, a, c, d)
			}
		}
	}
	return m
}

// At a hard edge two triangles are lit in different ways and touch. Neither is
// wrong.
func TestBuildDAGErrorOfHardEdges(t *testing.T) {
	nan := float32(math.NaN())
	for name, spoil := range map[string]func(m Mesh){
		"clean":                    func(Mesh) {},
		"normals without a length": func(m Mesh) { copy(m.Normals[300:], make([]float32, 30)) },
		"normals that are no number": func(m Mesh) {
			copy(m.Normals[300:], []float32{nan, nan, nan, nan, 0, 1})
		},
	} {
		m := box(24)
		spoil(m)
		d, err := BuildDAG(m, DAGOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if left := len(triangles(d, SelectDAGCut(d, 0.001))); left > 300 {
			t.Errorf("%s: %d of %d triangles are left on flat sides", name, left, m.TriangleCount())
		}
	}
}

// boards is a row of boxes, 1 by 0.04 by 0.4, with rounded edges. The flat faces
// have no vertex but their corners.
func boards(count int) (m Mesh) {
	const steps, radius = 3, 0.004
	half := [3]float64{0.5 - radius, 0.02 - radius, 0.2 - radius}
	for board := range count {
		first := uint32(m.VertexCount())
		vertex := func(row, col int) uint32 { return first + uint32(row*4*steps+col%(4*steps)) }
		face := func(corners ...uint32) {
			m.Indices = append(m.Indices, corners[0], corners[1], corners[2], corners[0], corners[2], corners[3])
		}
		for row := range 2 * steps {
			up := (float64(row/steps) + float64(row%steps)/(steps-1) - 1) * math.Pi / 2
			for col := range 4 * steps {
				turn := (float64(col/steps) + float64(col%steps)/(steps-1)) * math.Pi / 2
				n := [3]float64{math.Cos(up) * math.Cos(turn), math.Sin(up), math.Cos(up) * math.Sin(turn)}
				side := [3]float64{1, float64(2*(row/steps) - 1), 1}
				if q := col / steps; q == 1 || q == 2 {
					side[0] = -1
				}
				if col/steps > 1 {
					side[2] = -1
				}
				p := [3]float64{0, float64(board) * 0.3, 0}
				for k := range p {
					p[k] += side[k]*half[k] + radius*n[k]
					m.Positions, m.Normals = append(m.Positions, float32(p[k])), append(m.Normals, float32(n[k]))
				}
				if row > 0 {
					face(vertex(row-1, col), vertex(row, col), vertex(row, col+1), vertex(row-1, col+1))
				}
			}
		}
		top := 2*steps - 1
		face(vertex(0, 0), vertex(0, steps), vertex(0, 2*steps), vertex(0, 3*steps))
		face(vertex(top, 3*steps), vertex(top, 2*steps), vertex(top, steps), vertex(top, 0))
	}
	return m
}

// If a corner of a flat face gets the normal of the rounding beside it, light
// falls across the whole face.
func TestBuildDAGErrorOfRoundedEdges(t *testing.T) {
	m := boards(40)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	tested := map[float32]bool{}
	for _, g := range d.Groups {
		if tested[g.Error] {
			continue
		}
		tested[g.Error] = true
		cut := triangles(d, SelectDAGCut(d, g.Error))
		var worst float64
		for _, tri := range cut {
			var c [3][3]float64
			for k, v := range tri {
				c[k] = [3]float64{float64(m.Positions[v*3]), float64(m.Positions[v*3+1]), float64(m.Positions[v*3+2])}
			}
			eachPlace(8, func(w [3]float64) {
				var p, n [3]float64
				for k, v := range tri {
					for i := range p {
						p[i] += w[k] * c[k][i]
						n[i] += w[k] * float64(m.Normals[int(v)*3+i])
					}
				}
				above := p[1] + 0.02 - 0.3*math.Round(p[1]/0.3)
				if above > 0.034 && math.Abs(p[0]) < 0.45 && math.Abs(p[2]) < 0.15 {
					n = unitVector(n)
					n[1]--
					worst = max(worst, lightWeight*math.Sqrt(dot3(n, n)*lightSize(&c)))
				}
			})
		}
		// Half as much counts if a rounding nearby has that light.
		if worst > 2*float64(g.Error) {
			t.Errorf("%d of %d triangles for an error of %.4f, but the light on a face is %.4f off", len(cut), m.TriangleCount(), g.Error, worst)
		}
	}
	if left := len(triangles(d, SelectDAGCut(d, 0.2))); left > m.TriangleCount()/4 {
		t.Errorf("%d of %d triangles are left for an error of a fifth of a board", left, m.TriangleCount())
	}
}

// A wire is too thin for anyone to see from which side it is lit.
func TestBuildDAGErrorOfWires(t *testing.T) {
	const radius = 0.01
	var m Mesh
	for i := range 40 {
		first := uint32(m.VertexCount())
		for ring := range 21 {
			for side := range 6 {
				x, z := math.Cos(float64(side)*math.Pi/3), math.Sin(float64(side)*math.Pi/3)
				m.Positions = append(m.Positions, float32(float64(i)+radius*x), 0.4*float32(ring), float32(radius*z))
				m.Normals = append(m.Normals, float32(x), 0, float32(z))
				if ring < 20 {
					a, b := first+uint32(6*ring+side), first+uint32(6*ring+(side+1)%6)
					m.Indices = append(m.Indices, a, a+6, b, b, a+6, b+6)
				}
			}
		}
	}
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if left := len(triangles(d, SelectDAGCut(d, 4*radius))); left > m.TriangleCount()/32 {
		t.Errorf("%d of %d triangles are left for an error of two wires' width", left, m.TriangleCount())
	}
}
