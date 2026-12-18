package fluid

import (
	"errors"
	"math"
	"math/bits"
)

const maxProjectionIterations = 4096

// PressureProblem is a read-only view of Lp = rhs for the current velocity,
// where L is the graph Laplacian over open cells. Pressure is scaled by
// timestep and density, and has an arbitrary constant per connected region.
// The view is valid only during the predictor callback.
type PressureProblem struct {
	grid *Grid
}

// Dimensions returns the pressure grid size.
func (p PressureProblem) Dimensions() [3]int { return p.grid.size }

// CellWidth returns the spacing used by the divergence operator.
func (p PressureProblem) CellWidth() float32 { return p.grid.cellWidth }

// Cell returns the right-hand side and open-face count at a cell. Outside and
// solid cells return zero, zero, false.
func (p PressureProblem) Cell(cell [3]int) (rhs float32, degree int, open bool) {
	g := p.grid
	if !inside(cell, g.size) || g.solid[index(cell, g.size)] {
		return 0, 0, false
	}
	i := index(cell, g.size)
	return g.pressure.rhs[i], int(g.pressure.degree[i]), true
}

// Residual writes rhs - Lp to dst in x-fastest cell order, with zero in solid
// cells. dst and candidate must be distinct, each with one element per cell.
// The residual divided by cellWidth² is the predicted negative divergence.
func (p PressureProblem) Residual(dst, candidate []float32) bool {
	g := p.grid
	if len(dst) != len(g.solid) || len(candidate) != len(dst) {
		return false
	}
	g.applyPressure(dst, candidate)
	for i := range dst {
		dst[i] = g.pressure.rhs[i] - dst[i]
	}
	return true
}

// Smooth applies damped Jacobi to a pressure guess, often useful after
// prolongating a coarse solution. Scratch must be distinct and the same size.
func (p PressureProblem) Smooth(guess, scratch []float32, iterations int) bool {
	if iterations < 0 || iterations > maxProjectionIterations || len(guess) != len(p.grid.solid) || len(scratch) != len(guess) {
		return false
	}
	for range iterations {
		p.Residual(scratch, guess)
		for i, degree := range p.grid.pressure.degree {
			if degree > 0 {
				guess[i] += (2.0 / 3.0) * (scratch[i] / float32(degree))
			}
		}
	}
	return allFinite(guess)
}

// PressurePredictor fills a pressure warm start in x-fastest cell order.
// Returning false, writing a non-finite value, or increasing the measured
// residual rejects the guess. Predictors must be deterministic for replay.
type PressurePredictor func(problem PressureProblem, pressure []float32) bool

// ProjectionOptions configures residual-checked conjugate gradient.
type ProjectionOptions struct {
	// Iterations is the maximum iteration count, with a default of 128.
	Iterations int
	// Tolerance is the absolute RMS divergence target, default 1e-5.
	Tolerance float32
	// CoarseBlockSize enables a cached geometric coarse correction. If the
	// coarse graph exceeds 512 nodes, the solver increases the block size
	// deterministically until the coarse solve fits.
	CoarseBlockSize int
	// FineRelaxation selects symmetric successive over-relaxation (SSOR)
	// for a value strictly between zero and two. Zero uses the diagonal.
	FineRelaxation float32
	// CoarseWeight scales the Galerkin correction. Zero defaults to one.
	// Positive weights keep the combined preconditioner symmetric positive.
	CoarseWeight float32
	Predict      PressurePredictor
}

func (o ProjectionOptions) validate() error {
	if o.Iterations < 0 || o.Iterations > maxProjectionIterations || !finite(o.Tolerance) || o.Tolerance < 0 || o.CoarseBlockSize < 0 || o.CoarseBlockSize == 1 {
		return errors.New("fluid: invalid pressure projection options")
	}
	if !finite(o.FineRelaxation) || o.FineRelaxation < 0 || o.FineRelaxation >= 2 ||
		!finite(o.CoarseWeight) || o.CoarseWeight < 0 {
		return errors.New("fluid: invalid pressure preconditioner weights")
	}
	return nil
}

// ProjectionStats measures normalized divergence over open cells.
type ProjectionStats struct {
	Before, After float64
	Iterations    int  // total across the warm start and any cold retry
	UsedPredictor bool // the accepted solve used the proposed initial iterate
	UsedCoarse    bool // the solve used a cached Galerkin coarse correction
	Converged     bool
}

type pressureScratch struct {
	rhs, p, residual, direction, product []float32
	degree, openFaceMask                 []uint8
	stencilValid                         bool
	coarseBlockSize                      int
	strideY, strideZ                     int
	inverseDegree                        []float32
	coarse                               *coarsePreconditioner
}

func newPressureScratch(n int) pressureScratch {
	return pressureScratch{
		rhs: make([]float32, n), p: make([]float32, n), residual: make([]float32, n),
		direction: make([]float32, n), product: make([]float32, n), degree: make([]uint8, n), openFaceMask: make([]uint8, n),
	}
}

func (g *Grid) forEachNeighbor(p [3]int, visit func(int)) {
	for axis := range p {
		for _, offset := range [2]int{-1, 1} {
			q := p
			q[axis] += offset
			if q[axis] >= 0 && q[axis] < g.size[axis] {
				j := index(q, g.size)
				if !g.solid[j] {
					visit(j)
				}
			}
		}
	}
}

func (g *Grid) rebuildPressureStencil() {
	w := &g.pressure
	if w.stencilValid {
		return
	}
	clear(w.openFaceMask)
	clear(w.degree)
	w.inverseDegree = w.inverseDegree[:0]
	w.strideY, w.strideZ = g.size[0], g.size[0]*g.size[1]
	for i, solid := range g.solid {
		if solid {
			continue
		}
		p := coords(i, g.size)
		var mask uint8
		for axis := range p {
			lo := p
			lo[axis]--
			hi := p
			hi[axis]++
			if lo[axis] >= 0 && !g.solid[index(lo, g.size)] {
				mask |= 1 << (2 * axis)
			}
			if hi[axis] < g.size[axis] && !g.solid[index(hi, g.size)] {
				mask |= 1 << (2*axis + 1)
			}
		}
		w.openFaceMask[i] = mask
		w.degree[i] = uint8(bits.OnesCount8(mask))
	}
	w.stencilValid = true
}

func (g *Grid) applyPressure(dst, pressure []float32) {
	x, xy := g.size[0], g.size[0]*g.size[1]
	offsets := [6]int{-1, 1, -x, x, -xy, xy}
	for i, mask := range g.pressure.openFaceMask {
		p := float64(pressure[i])
		if mask == planarPressureFaces {
			v := (p - float64(pressure[i-1])) + (p - float64(pressure[i+1]))
			v += p - float64(pressure[i-x])
			v += p - float64(pressure[i+x])
			dst[i] = float32(v)
			continue
		}
		var v float64
		for mask != 0 {
			offset := offsets[bits.TrailingZeros8(mask)]
			v += p - float64(pressure[i+offset])
			mask &= mask - 1
		}
		dst[i] = float32(v)
	}
}

// Project removes divergence from the face velocities. If a warm start fails
// to converge in budget, the solver retries from zero and keeps the cold result.
func (g *Grid) Project(opts ProjectionOptions) (ProjectionStats, error) {
	if err := opts.validate(); err != nil {
		return ProjectionStats{}, err
	}
	if opts.Iterations == 0 {
		opts.Iterations = 128
	}
	if opts.Tolerance == 0 {
		opts.Tolerance = 1e-5
	}
	w := &g.pressure
	g.rebuildPressureStencil()
	var open int
	for i := range w.rhs {
		w.rhs[i] = 0
		if g.solid[i] {
			continue
		}
		open++
		p := coords(i, g.size)
		w.rhs[i] = float32(-g.flux(p) * float64(g.cellWidth))
		if !finite(w.rhs[i]) {
			return ProjectionStats{}, errors.New("fluid: divergence overflow")
		}
	}
	if open == 0 {
		return ProjectionStats{Converged: true}, nil
	}
	units := float64(g.cellWidth) * float64(g.cellWidth) * math.Sqrt(float64(open))
	before := norm(w.rhs)
	stats := ProjectionStats{Before: before / units, After: before / units}
	if stats.Before <= float64(opts.Tolerance) {
		stats.Converged = true
		return stats, nil
	}
	threshold := float64(opts.Tolerance) * units
	clear(w.p)
	copy(w.residual, w.rhs)
	problem := PressureProblem{g}
	if opts.Predict != nil && opts.Predict(problem, w.p) && allFinite(w.p) {
		problem.Residual(w.residual, w.p)
		stats.UsedPredictor = norm(w.residual) < before
	}
	if !stats.UsedPredictor {
		clear(w.p)
		copy(w.residual, w.rhs)
	}

	if opts.FineRelaxation > 0 && len(w.inverseDegree) == 0 {
		if cap(w.inverseDegree) < len(w.degree) {
			w.inverseDegree = make([]float32, len(w.degree))
		} else {
			w.inverseDegree = w.inverseDegree[:len(w.degree)]
		}
		for i, degree := range w.degree {
			w.inverseDegree[i] = 1 / float32(max(degree, 1))
		}
	}
	if opts.CoarseWeight == 0 {
		opts.CoarseWeight = 1
	}
	coarse := g.coarsePreconditioner(opts.CoarseBlockSize)
	// Keep the Galerkin solve bounded, but do not silently drop the coarse
	// correction for large grids. Larger geometric blocks deterministically
	// reduce its node count below the direct-solve limit.
	if coarse == nil && opts.CoarseBlockSize > 0 {
		blockSize := opts.CoarseBlockSize
		for blockSize <= int(^uint(0)>>1)/2 {
			blockSize *= 2
			coarse = g.coarsePreconditioner(blockSize)
			if coarse != nil {
				break
			}
		}
	}
	stats.UsedCoarse = coarse != nil
	// Solve below the published threshold to leave room for cancellation
	// when pressure gradients are rounded back to float32 face velocities.
	stats.Iterations = g.solvePressure(opts.Iterations, threshold*0.5, coarse, opts.FineRelaxation, opts.CoarseWeight)
	problem.Residual(w.residual, w.p)
	after := norm(w.residual)
	if stats.UsedPredictor && !(after <= threshold && g.correctionFits()) {
		clear(w.p)
		copy(w.residual, w.rhs)
		stats.Iterations += g.solvePressure(opts.Iterations, threshold*0.5, coarse, opts.FineRelaxation, opts.CoarseWeight)
		problem.Residual(w.residual, w.p)
		after = norm(w.residual)
		stats.UsedPredictor = false
	}
	if !(after < before && g.correctionFits()) {
		return stats, nil
	}
	for axis := range g.velocity {
		f := &g.velocity[axis]
		for i := range f.now {
			p := coords(i, f.size)
			if g.openFace(axis, p) {
				f.now[i] = g.correctedFace(w.p, axis, p, f.now[i])
			}
		}
	}
	var sum float64
	for i := range g.solid {
		if !g.solid[i] {
			d := g.flux(coords(i, g.size)) / float64(g.cellWidth)
			sum += d * d
		}
	}
	stats.After = math.Sqrt(sum / float64(open))
	stats.Converged = stats.After <= float64(opts.Tolerance)
	return stats, nil
}

func (g *Grid) correctedFace(pressure []float32, axis int, p [3]int, velocity float32) float32 {
	r := pressure[index(p, g.size)]
	p[axis]--
	l := pressure[index(p, g.size)]
	return float32(float64(velocity) - (float64(r)-float64(l))/float64(g.cellWidth))
}

func (g *Grid) correctionFits() bool {
	if !allFinite(g.pressure.p) {
		return false
	}
	for axis, f := range g.velocity {
		for i, v := range f.now {
			p := coords(i, f.size)
			if g.openFace(axis, p) && !finite(g.correctedFace(g.pressure.p, axis, p, v)) {
				return false
			}
		}
	}
	return true
}

func (g *Grid) flux(p [3]int) float64 {
	var flux float64
	for axis, f := range g.velocity {
		q := p
		q[axis]++
		flux += float64(f.now[index(q, f.size)]) - float64(f.now[index(p, f.size)])
	}
	return flux
}

const (
	allPressureFaces    = 0b111111
	planarPressureFaces = 0b001111
)

func (w *pressureScratch) relaxPressure(dst []float32, omega float32) {
	sy, sz := w.strideY, w.strideZ

	// Forward solve with (D - omega L), followed by a backward solve with
	// its transpose. The omega*(2-omega) factor is positive for valid
	// relaxation weights and keeps the SSOR inverse symmetric positive.
	for i, mask := range w.openFaceMask {
		// A planar interior has diagonal four and no Z neighbors.
		if mask == planarPressureFaces {
			dst[i] = (w.residual[i] + omega*(dst[i-1]+dst[i-sy])) * .25
			continue
		}
		var sum float32
		if mask == allPressureFaces {
			sum = dst[i-1] + dst[i-sy] + dst[i-sz]
		} else {
			if mask&1 != 0 {
				sum += dst[i-1]
			}
			if mask&4 != 0 {
				sum += dst[i-sy]
			}
			if mask&16 != 0 {
				sum += dst[i-sz]
			}
		}
		dst[i] = (w.residual[i] + omega*sum) * w.inverseDegree[i]
	}
	symmetricScale := omega * (2 - omega)
	for i := len(dst) - 1; i >= 0; i-- {
		mask := w.openFaceMask[i]
		if mask == planarPressureFaces {
			dst[i] = symmetricScale*dst[i] + omega*(dst[i+1]+dst[i+sy])*.25
			continue
		}
		var sum float32
		if mask == allPressureFaces {
			sum = dst[i+1] + dst[i+sy] + dst[i+sz]
		} else {
			if mask&2 != 0 {
				sum += dst[i+1]
			}
			if mask&8 != 0 {
				sum += dst[i+sy]
			}
			if mask&32 != 0 {
				sum += dst[i+sz]
			}
		}
		dst[i] = symmetricScale*dst[i] + omega*sum*w.inverseDegree[i]
	}
}

func (w *pressureScratch) precondition(dst []float32, coarse *coarsePreconditioner, omega, coarseWeight float32) float64 {
	var rz float64
	if omega > 0 {
		w.relaxPressure(dst, omega)
		if coarse == nil {
			return dot(w.residual, dst)
		}
	} else {
		for i, r := range w.residual {
			dst[i] = r / float32(max(w.degree[i], 1))
			rz += float64(r) * float64(dst[i])
		}
	}
	if coarse != nil {
		coarse.addCorrection(dst, w.residual, coarseWeight)
		return dot(w.residual, dst)
	}
	return rz
}

func (g *Grid) solvePressure(iterations int, threshold float64, coarse *coarsePreconditioner, omega, coarseWeight float32) int {
	w := &g.pressure
	// Check the initial guess before running the preconditioner.
	if norm(w.residual) <= threshold {
		return 0
	}
	rz := w.precondition(w.direction, coarse, omega, coarseWeight)
	for step := range iterations {
		g.applyPressure(w.product, w.direction)
		pap := dot(w.direction, w.product)
		if !(pap > 0 && rz > 0) || math.IsInf(pap, 0) || math.IsInf(rz, 0) {
			return step
		}
		alpha := rz / pap
		// Accumulate the squared residual from the committed float32
		// residual values, in the same order dot would sum them after
		// the update, instead of a second full pass for norm.
		var residualSquared float64
		for i, d := range w.direction {
			w.p[i] += float32(alpha * float64(d))
			w.residual[i] -= float32(alpha * float64(w.product[i]))
			r := float64(w.residual[i])
			residualSquared += r * r
		}
		if math.Sqrt(residualSquared) <= threshold {
			return step + 1
		}
		if step == iterations-1 {
			break
		}
		nextRZ := w.precondition(w.product, coarse, omega, coarseWeight)
		beta := nextRZ / rz
		for i := range w.direction {
			w.direction[i] = w.product[i] + float32(beta*float64(w.direction[i]))
		}
		rz = nextRZ
	}
	return iterations
}

func dot(a, b []float32) float64 {
	var sum float64
	for i := range a {
		sum += float64(a[i]) * float64(b[i])
	}
	return sum
}

func norm(v []float32) float64 { return math.Sqrt(dot(v, v)) }

func allFinite(values []float32) bool {
	for _, v := range values {
		if !finite(v) {
			return false
		}
	}
	return true
}
