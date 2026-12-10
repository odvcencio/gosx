package fluid

import (
	"errors"
	"slices"
)

// CoarsePressure is a weighted Poisson graph with one node per connected
// fluid region inside each grid block. Conductance counts the open fine faces
// between regions. Rows and neighbors are in ascending deterministic order.
type CoarsePressure struct {
	RowPtr, ColIdx []uint32
	Conductance    []float32
	RHS            []float32
	fineToCoarse   []int
	nodeCount      int
}

// Coarsen constructs the Galerkin operator PᵀLP for piecewise-constant
// prolongation. Obstacles inside a block can split it into multiple nodes.
// The returned arrays are independent of the original pressure callback.
func (p PressureProblem) Coarsen(blockSize int) (*CoarsePressure, error) {
	if blockSize < 2 {
		return nil, errors.New("fluid: pressure blocks must span at least two cells")
	}
	g := p.grid
	out := &CoarsePressure{fineToCoarse: make([]int, len(g.solid))}
	for i := range out.fineToCoarse {
		out.fineToCoarse[i] = -1
	}
	block := func(i int) [3]int {
		q := coords(i, g.size)
		for axis := range q {
			q[axis] /= blockSize
		}
		return q
	}
	var queue []int
	for i, solid := range g.solid {
		if solid || out.fineToCoarse[i] >= 0 {
			continue
		}
		coarseID := len(out.RHS)
		var rhs float64
		owner := block(i)
		queue = append(queue[:0], i)
		out.fineToCoarse[i] = coarseID
		for head := 0; head < len(queue); head++ {
			cell := queue[head]
			rhs += float64(g.pressure.rhs[cell])
			g.forEachNeighbor(coords(cell, g.size), func(j int) {
				if out.fineToCoarse[j] < 0 && block(j) == owner {
					out.fineToCoarse[j] = coarseID
					queue = append(queue, j)
				}
			})
		}
		out.RHS = append(out.RHS, float32(rhs))
	}
	out.nodeCount = len(out.RHS)
	touches := make([]map[int]int, out.nodeCount)
	for i, id := range out.fineToCoarse {
		if id < 0 {
			continue
		}
		g.forEachNeighbor(coords(i, g.size), func(j int) {
			if other := out.fineToCoarse[j]; other != id {
				if touches[id] == nil {
					touches[id] = make(map[int]int)
				}
				touches[id][other]++
			}
		})
	}
	out.RowPtr = make([]uint32, len(out.RHS)+1)
	var neighbors []int
	for i, row := range touches {
		neighbors = neighbors[:0]
		for j := range row {
			neighbors = append(neighbors, j)
		}
		slices.Sort(neighbors)
		for _, j := range neighbors {
			out.ColIdx = append(out.ColIdx, uint32(j))
			out.Conductance = append(out.Conductance, float32(row[j]))
		}
		out.RowPtr[i+1] = uint32(len(out.ColIdx))
	}
	return out, nil
}

// Prolong writes the coarse pressure guess to the fine grid. Solid cells
// receive zero. dst must have one element per fine cell.
func (c *CoarsePressure) Prolong(dst, coarse []float32) bool {
	if len(dst) != len(c.fineToCoarse) || len(coarse) != c.nodeCount || !allFinite(coarse) {
		return false
	}
	for i, id := range c.fineToCoarse {
		dst[i] = 0
		if id >= 0 {
			dst[i] = coarse[id]
		}
	}
	return true
}
