// Package fluid implements an incompressible Eulerian grid for fixed-step
// simulations. The grid owns its state and is intended to be stepped by one
// goroutine, such as the owner of a sim.Simulation.
package fluid

import (
	"errors"
	"fmt"
	"math"

	"m31labs.dev/gosx/field"
)

// MaxCells bounds the storage owned by one grid.
const MaxCells = 1 << 20

// Grid stores density at cell centers and one velocity component at each face
// (a staggered MAC grid). Coordinates use the corner of cell (0,0,0) as origin.
// The outside walls and solid cells have zero normal flux.
type Grid struct {
	size      [3]int
	cellWidth float32
	solid     []bool
	density   []float32
	nextDye   []float32
	velocity  [3]faceGrid
	pressure  pressureScratch
	planar    planarScratch
}

type faceGrid struct {
	size [3]int
	now  []float32
	next []float32
}

// New creates a closed box. A dimension of one is valid for planar flow.
func New(size [3]int, cellWidth float32) (*Grid, error) {
	if !finite(cellWidth) || cellWidth <= 0 || !finite(cellWidth*cellWidth) || !finite(1/(cellWidth*cellWidth)) {
		return nil, errors.New("fluid: cell width must be positive and finite")
	}
	n := 1
	for _, axis := range size {
		if axis < 1 || axis > MaxCells/n || !finite(float32(axis)*cellWidth) {
			return nil, fmt.Errorf("fluid: invalid grid dimensions %v", size)
		}
		n *= axis
	}
	g := &Grid{size: size, cellWidth: cellWidth, solid: make([]bool, n), density: make([]float32, n), nextDye: make([]float32, n)}
	for axis := range 3 {
		dims := size
		dims[axis]++
		count := dims[0] * dims[1] * dims[2]
		g.velocity[axis] = faceGrid{size: dims, now: make([]float32, count), next: make([]float32, count)}
	}
	g.pressure = newPressureScratch(n)
	return g, nil
}

// Dimensions returns the extent in cells.
func (g *Grid) Dimensions() [3]int { return g.size }

// CellWidth returns the world-space width of one grid cell.
func (g *Grid) CellWidth() float32 { return g.cellWidth }

func index(p, size [3]int) int { return (p[2]*size[1]+p[1])*size[0] + p[0] }

func coords(i int, size [3]int) [3]int {
	return [3]int{i % size[0], (i / size[0]) % size[1], i / (size[0] * size[1])}
}

func inside(p, size [3]int) bool {
	return p[0] >= 0 && p[1] >= 0 && p[2] >= 0 && p[0] < size[0] && p[1] < size[1] && p[2] < size[2]
}

func (g *Grid) openFace(axis int, p [3]int) bool {
	if p[axis] == 0 || p[axis] == g.size[axis] || g.solid[index(p, g.size)] {
		return false
	}
	p[axis]--
	return !g.solid[index(p, g.size)]
}

// SetSolid changes a cell boundary. Closing a cell clears its density and all
// six bordering face velocities immediately.
func (g *Grid) SetSolid(p [3]int, solid bool) bool {
	if !inside(p, g.size) {
		return false
	}
	i := index(p, g.size)
	if g.solid[i] == solid {
		return true
	}
	g.solid[i] = solid
	g.pressure.stencilValid = false
	g.pressure.coarseBlockSize = 0
	g.pressure.coarse = nil
	if solid {
		g.density[i] = 0
		for axis := range g.velocity {
			f := &g.velocity[axis]
			right := p
			right[axis]++
			f.now[index(p, f.size)] = 0
			f.now[index(right, f.size)] = 0
		}
	}
	return true
}

// SetDensity sets non-negative dye or smoke density in an open cell.
func (g *Grid) SetDensity(p [3]int, value float32) bool {
	if !inside(p, g.size) || !finite(value) || value < 0 {
		return false
	}
	i := index(p, g.size)
	if g.solid[i] {
		return false
	}
	g.density[i] = value
	return true
}

// SetFaceVelocity sets the normal component at a staggered face. The face
// coordinate along axis ranges from zero to the number of cells, inclusive.
func (g *Grid) SetFaceVelocity(axis int, p [3]int, value float32) bool {
	if axis < 0 || axis >= 3 || !finite(value) || !inside(p, g.velocity[axis].size) || !g.openFace(axis, p) {
		return false
	}
	f := &g.velocity[axis]
	f.now[index(p, f.size)] = value
	return true
}

// FaceVelocity returns the normal component at a face or zero outside the grid.
func (g *Grid) FaceVelocity(axis int, p [3]int) float32 {
	if axis < 0 || axis >= 3 || !inside(p, g.velocity[axis].size) {
		return 0
	}
	f := &g.velocity[axis]
	return f.now[index(p, f.size)]
}

// DensityField copies the current density into a GoSX field for sampling,
// volume rendering, or binary field streaming.
func (g *Grid) DensityField() *field.Field {
	f := field.New(g.size, 1, g.fieldBounds())
	g.CopyDensity(f.Data)
	return f
}

// CopyDensity writes the current density in x-fastest cell order into dst.
// It returns the number of cells copied.
func (g *Grid) CopyDensity(dst []float32) int {
	return copy(dst, g.density)
}

// VelocityField reconstructs the cell-centered velocity for GoSX field
// streaming and visualization. Use FaceVelocity for pressure diagnostics.
func (g *Grid) VelocityField() *field.Field {
	f := field.New(g.size, 3, g.fieldBounds())
	for i, solid := range g.solid {
		if solid {
			continue
		}
		p := coords(i, g.size)
		for axis := range g.velocity {
			q := p
			q[axis]++
			f.Data[3*i+axis] = .5*g.FaceVelocity(axis, p) + .5*g.FaceVelocity(axis, q)
		}
	}
	return f
}

func (g *Grid) fieldBounds() field.AABB {
	// Outer faces, not cell centers: field sampling expects the full
	// extent (and a one-cell axis would otherwise have zero extent).
	var bounds field.AABB
	for axis, n := range g.size {
		bounds.Min[axis] = 0
		bounds.Max[axis] = float32(n) * g.cellWidth
	}
	return bounds
}

func finite(v float32) bool { return v == v && v <= math.MaxFloat32 && v >= -math.MaxFloat32 }

// StepOptions controls body forces and the pressure solve. Accelerations and
// buoyancy use world units. DyeDecay is a per-second exponential decay.
type StepOptions struct {
	Acceleration [3]float32
	Buoyancy     float32
	DyeDecay     float32
	Projection   ProjectionOptions
	// DyeMacCormack limits second-order density advection to its source
	// range. VorticityConfinement counters dissipation of rotation. Both
	// are available on XY grids with one Z cell.
	DyeMacCormack        bool
	VorticityConfinement float32
}

// Step advects velocity, applies forces, projects it to near-zero divergence,
// then advects density with the projected velocity. dt is in seconds.
func (g *Grid) Step(dt float32, opts StepOptions) (ProjectionStats, error) {
	if !finite(dt) || dt <= 0 || !finite(opts.DyeDecay) || opts.DyeDecay < 0 || !finite(opts.Buoyancy) {
		return ProjectionStats{}, errors.New("fluid: invalid timestep, decay, or buoyancy")
	}
	for _, force := range opts.Acceleration {
		if !finite(force) {
			return ProjectionStats{}, errors.New("fluid: acceleration must be finite")
		}
	}
	if err := opts.Projection.validate(); err != nil {
		return ProjectionStats{}, err
	}
	if !finite(opts.VorticityConfinement) || opts.VorticityConfinement < 0 ||
		(g.size[2] != 1 && (opts.DyeMacCormack || opts.VorticityConfinement > 0)) {
		return ProjectionStats{}, errors.New("fluid: invalid planar advection or vorticity confinement")
	}
	if opts.VorticityConfinement > 0 {
		g.computeVorticityForces(opts.VorticityConfinement)
	}

	// Advect the old velocity first. Force injection then shares the same
	// pressure projection so new forcing cannot leave a divergent field.
	scale := float64(dt) / float64(g.cellWidth)
	for axis := range g.velocity {
		if g.size[axis] == 1 {
			continue // Both faces along a collapsed axis are closed.
		}
		f := &g.velocity[axis]
		for i := range f.next {
			p := coords(i, f.size)
			if !g.openFace(axis, p) {
				f.next[i] = 0
				continue
			}
			previous := p
			previous[axis]--
			force := opts.Acceleration[axis]
			if axis == 1 {
				force += opts.Buoyancy * (.5*g.density[index(p, g.size)] + .5*g.density[index(previous, g.size)])
			}
			if opts.VorticityConfinement > 0 {
				force += .5*g.planar.force[index(p, g.size)][axis] + .5*g.planar.force[index(previous, g.size)][axis]
			}
			back := g.traceScaled(g.facePoint(axis, p), scale)
			f.next[i] = f.sample(axis, back) + dt*force
			if !finite(f.next[i]) {
				return ProjectionStats{}, errors.New("fluid: forcing overflow")
			}
		}
	}
	for axis := range g.velocity {
		f := &g.velocity[axis]
		f.now, f.next = f.next, f.now
	}
	stats, err := g.Project(opts.Projection)
	if err != nil {
		for axis := range g.velocity {
			f := &g.velocity[axis]
			f.now, f.next = f.next, f.now
		}
		return ProjectionStats{}, err
	}
	decay := float32(math.Exp(-float64(opts.DyeDecay) * float64(dt)))
	if opts.DyeMacCormack {
		g.advectPlanarDye(scale, decay)
		return stats, nil
	}
	for i := range g.density {
		if g.solid[i] {
			g.nextDye[i] = 0
			continue
		}
		p := coords(i, g.size)
		center := [3]float32{float32(p[0]) + .5, float32(p[1]) + .5, float32(p[2]) + .5}
		x := g.traceScaled(center, scale)
		for axis := range x {
			x[axis] -= .5
		}
		g.nextDye[i] = decay * sample(g.density, g.size, x)
	}
	g.density, g.nextDye = g.nextDye, g.density
	return stats, nil
}

func (g *Grid) facePoint(axis int, p [3]int) [3]float32 {
	point := [3]float32{float32(p[0]) + .5, float32(p[1]) + .5, float32(p[2]) + .5}
	point[axis] -= .5
	return point
}

func (f faceGrid) sample(axis int, p [3]float32) float32 {
	for direction := range p {
		if direction != axis {
			p[direction] -= .5
		}
	}
	return sample(f.now, f.size, p)
}

func (g *Grid) trace(p [3]float32, dt float32) [3]float32 {
	return g.traceScaled(p, float64(dt)/float64(g.cellWidth))
}

// traceScaled is trace with the invariant dt/cellWidth already hoisted by Step.
func (g *Grid) traceScaled(p [3]float32, scale float64) [3]float32 {
	if g.size[2] == 1 {
		return g.tracePlanar(p, scale)
	}
	// Midpoint backtrace in grid coordinates. Clamping each component
	// handles degenerate planar grids and keeps traces within the box.
	var mid, end [3]float32
	for axis, f := range g.velocity {
		mid[axis] = float32(max(0, min(float64(g.size[axis]), float64(p[axis])-.5*scale*float64(f.sample(axis, p)))))
	}
	for axis, f := range g.velocity {
		end[axis] = float32(max(0, min(float64(g.size[axis]), float64(p[axis])-scale*float64(f.sample(axis, mid)))))
	}
	return g.clipTrace(p, end)
}

// Walk the backtrace through grid faces to prevent advection through a wall
// even when the endpoint lies in fluid on the other side.
func (g *Grid) clipTrace(from, to [3]float32) [3]float32 {
	var cell, step [3]int
	var next, interval [3]float32
	for axis := range from {
		cell[axis] = min(int(from[axis]), g.size[axis]-1)
		delta := to[axis] - from[axis]
		switch {
		case delta > 0:
			step[axis] = 1
			next[axis] = (float32(cell[axis]+1) - from[axis]) / delta
			interval[axis] = 1 / delta
		case delta < 0:
			step[axis] = -1
			next[axis] = (float32(cell[axis]) - from[axis]) / delta
			interval[axis] = -1 / delta
		default:
			next[axis] = math.MaxFloat32
		}
	}
	for {
		a := 0
		if next[1] < next[a] {
			a = 1
		}
		if next[2] < next[a] {
			a = 2
		}
		t := next[a]
		if t >= 1 {
			return to
		}
		cell[a] += step[a]
		if !inside(cell, g.size) || g.solid[index(cell, g.size)] {
			for axis := range from {
				to[axis] = from[axis] + max(0, t-1e-5)*(to[axis]-from[axis])
			}
			return to
		}
		next[a] += interval[a]
	}
}

func sample(data []float32, size [3]int, p [3]float32) float32 {
	if size[2] == 1 {
		base, dx, dy, tx, ty := planarFootprint(size, p[0], p[1])
		return samplePlanar(data, base, dx, dy, tx, ty)
	}
	vx := max(0, min(float32(size[0]-1), p[0]))
	vy := max(0, min(float32(size[1]-1), p[1]))
	vz := max(0, min(float32(size[2]-1), p[2]))
	ax, ay, az := int(vx), int(vy), int(vz)
	bx := min(ax+1, size[0]-1)
	by := min(ay+1, size[1]-1)
	bz := min(az+1, size[2]-1)
	tx := vx - float32(ax)
	ty := vy - float32(ay)
	tz := vz - float32(az)
	mix := func(u, v, t float32) float32 { return (1-t)*u + t*v }
	// Flat x-fastest offsets are exactly index(p, size) expanded; when a
	// clamped coordinate is on the last cell the offset is zero, matching
	// the previous a == b behaviour on boundaries and size-one axes.
	strideY := size[0]
	strideZ := size[0] * size[1]
	base := ax + ay*strideY + az*strideZ
	dx := bx - ax
	dy := (by - ay) * strideY
	dz := (bz - az) * strideZ
	x0 := mix(data[base], data[base+dx], tx)
	x1 := mix(data[base+dy], data[base+dy+dx], tx)
	y0 := mix(x0, x1, ty)
	x2 := mix(data[base+dz], data[base+dz+dx], tx)
	x3 := mix(data[base+dz+dy], data[base+dz+dy+dx], tx)
	y1 := mix(x2, x3, ty)
	return mix(y0, y1, tz)
}
