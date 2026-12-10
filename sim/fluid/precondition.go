package fluid

import "math"

const maxCoarsePressureNodes = 512

// coarsePreconditioner adds a Galerkin coarse solve to diagonal smoothing.
// The fine-to-coarse map and factor depend only on solids and block size.
type coarsePreconditioner struct {
	fineToCoarse  []int
	lower         []float64
	gauge         []bool
	rhs           []float64
	halfBandwidth int
}

func (g *Grid) coarsePreconditioner(blockSize int) *coarsePreconditioner {
	if blockSize == 0 {
		return nil
	}
	w := &g.pressure
	if w.coarseBlockSize == blockSize {
		return w.coarse
	}
	w.coarseBlockSize, w.coarse = blockSize, nil
	graph, err := (PressureProblem{g}).Coarsen(blockSize)
	if err != nil || len(graph.RHS) < 2 || len(graph.RHS) > maxCoarsePressureNodes {
		return nil
	}
	c := &coarsePreconditioner{
		fineToCoarse: graph.fineToCoarse,
		gauge:        pressureGauge(graph),
		rhs:          make([]float64, len(graph.RHS)),
	}
	if c.factor(graph) {
		w.coarse = c
	}
	return w.coarse
}

// Pin one pressure per connected component to remove the Neumann nullspace.
func pressureGauge(graph *CoarsePressure) []bool {
	gauge := make([]bool, len(graph.RHS))
	seen := make([]bool, len(gauge))
	var queue []int
	for row, visited := range seen {
		if visited {
			continue
		}
		seen[row], gauge[row] = true, true
		queue = append(queue[:0], row)
		for head := 0; head < len(queue); head++ {
			i := queue[head]
			for j := graph.RowPtr[i]; j < graph.RowPtr[i+1]; j++ {
				neighbor := graph.ColIdx[j]
				if !seen[neighbor] {
					seen[neighbor] = true
					queue = append(queue, int(neighbor))
				}
			}
		}
	}
	return gauge
}

func (c *coarsePreconditioner) factor(graph *CoarsePressure) bool {
	n := len(c.rhs)
	// Cholesky fill stays inside the symmetric matrix's band. The grid's
	// block order keeps the band much narrower than the full coarse graph.
	for i := range n {
		for k := graph.RowPtr[i]; k < graph.RowPtr[i+1]; k++ {
			c.halfBandwidth = max(c.halfBandwidth, i-int(graph.ColIdx[k]))
		}
	}
	band := c.halfBandwidth
	stride := band + 1
	// The diagonal is at column zero. Column d holds the subdiagonal d.
	l := make([]float64, n*stride)
	c.lower = l
	for i := range n {
		row := l[i*stride : (i+1)*stride]
		if c.gauge[i] {
			row[0] = 1
			continue
		}
		for k := graph.RowPtr[i]; k < graph.RowPtr[i+1]; k++ {
			j, weight := int(graph.ColIdx[k]), float64(graph.Conductance[k])
			row[0] += weight
			if j < i && !c.gauge[j] {
				row[i-j] = -weight
			}
		}
	}
	for i := range n {
		row := l[i*stride : (i+1)*stride]
		first := max(0, i-band)
		for j := first; j <= i; j++ {
			other := l[j*stride : (j+1)*stride]
			v := row[i-j]
			for k := first; k < j; k++ {
				v -= row[i-k] * other[j-k]
			}
			if i == j {
				if !(v > 0) || math.IsInf(v, 0) {
					return false
				}
				row[0] = math.Sqrt(v)
			} else {
				row[i-j] = v / other[0]
			}
		}
	}
	return true
}

func (c *coarsePreconditioner) addCorrection(dst, residual []float32, weight float32) {
	n, l, q := len(c.rhs), c.lower, c.rhs
	band := c.halfBandwidth
	stride := band + 1
	clear(q)
	for i, node := range c.fineToCoarse {
		if node >= 0 && !c.gauge[node] {
			q[node] += float64(residual[i])
		}
	}
	for i := range q {
		row := l[i*stride : (i+1)*stride]
		for j := max(0, i-band); j < i; j++ {
			q[i] -= row[i-j] * q[j]
		}
		q[i] /= row[0]
	}
	for i := n - 1; i >= 0; i-- {
		for j := i + 1; j < min(n, i+stride); j++ {
			q[i] -= l[j*stride+j-i] * q[j]
		}
		q[i] /= l[i*stride]
	}
	if weight != 1 {
		for i, value := range q {
			q[i] = float64(weight * float32(value))
		}
	}
	for i, node := range c.fineToCoarse {
		if node >= 0 {
			dst[i] += float32(q[node])
		}
	}
}
