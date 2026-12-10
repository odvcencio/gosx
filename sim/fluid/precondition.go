package fluid

import "math"

const maxCoarsePressureNodes = 512

// coarsePreconditioner adds a Galerkin coarse solve to diagonal smoothing.
// The fine-to-coarse map and factor depend only on solids and block size.
type coarsePreconditioner struct {
	fineToCoarse []int
	lower        []float64
	gauge        []bool
	rhs          []float64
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
		lower:        make([]float64, len(graph.RHS)*len(graph.RHS)),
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
	n, l := len(c.rhs), c.lower
	for i := range n {
		if c.gauge[i] {
			l[i*n+i] = 1
			continue
		}
		for k := graph.RowPtr[i]; k < graph.RowPtr[i+1]; k++ {
			j, weight := int(graph.ColIdx[k]), float64(graph.Conductance[k])
			l[i*n+i] += weight
			if j < i && !c.gauge[j] {
				l[i*n+j] = -weight
			}
		}
	}
	for i := range n {
		for j := 0; j <= i; j++ {
			v := l[i*n+j]
			for k := 0; k < j; k++ {
				v -= l[i*n+k] * l[j*n+k]
			}
			if i == j {
				if !(v > 0) || math.IsInf(v, 0) {
					return false
				}
				l[i*n+i] = math.Sqrt(v)
			} else {
				l[i*n+j] = v / l[j*n+j]
			}
		}
	}
	return true
}

func (c *coarsePreconditioner) addCorrection(dst, residual []float32, weight float32) {
	n, l, q := len(c.rhs), c.lower, c.rhs
	clear(q)
	for i, node := range c.fineToCoarse {
		if node >= 0 && !c.gauge[node] {
			q[node] += float64(residual[i])
		}
	}
	for i := range q {
		for j := 0; j < i; j++ {
			q[i] -= l[i*n+j] * q[j]
		}
		q[i] /= l[i*n+i]
	}
	for i := n - 1; i >= 0; i-- {
		for j := i + 1; j < n; j++ {
			q[i] -= l[j*n+i] * q[j]
		}
		q[i] /= l[i*n+i]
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
