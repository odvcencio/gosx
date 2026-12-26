package bundle

import (
	"bytes"
	"cmp"
	"encoding/binary"
	"fmt"
	"math"

	"m31labs.dev/gosx/engine"
)

// The ground is drawn in square patches of 16 by 16 quads. A quadtree picks larger ones
// farther away, and the vertices of a patch slide onto the next coarser grid before it
// ends, so no crack opens between two sizes. Everything here follows terrain.ts of the
// browser.

const (
	terrainNodeQuads  = 32
	terrainPatchQuads = 16
	terrainMorph      = 0.3
	terrainMaxPatches = 4096
	// terrainMaxCasters bounds the patches of all shadow maps together.
	terrainMaxCasters = 65536
	terrainMaxLevels  = 12
	terrainMaxLayers  = 4
	terrainIndexCount = terrainPatchQuads * terrainPatchQuads * 6
)

// terrainModel is what the shape of a ground gives. Its place is not part of it, so a
// ground that moves needs no new one.
type terrainModel struct {
	shape    terrainShape
	source   []byte // as given
	copied   []byte // of source, for one that comes again in another slice
	heights  []float32
	texel    [2]float64
	nodes    []terrainNodes
	uploaded bool
}

// terrainShape holds the values that a model depends on, beside the heights.
type terrainShape struct {
	columns, rows, levels      int
	sizeX, sizeZ, scale, space float64
}

// terrainNodes are the nodes of one level of the quadtree, with the lowest and the
// highest point of each above the base.
type terrainNodes struct {
	size      float64
	count     int
	low, high []float32
	diagonal  float64
}

func terrainShapeOf(t *engine.RenderTerrain) terrainShape {
	s := terrainShape{columns: t.Columns, rows: t.Rows, levels: min(max(t.Levels, 1), terrainMaxLevels),
		sizeX: positive(t.SizeX, 256), scale: positive(t.HeightScale, 32)}
	s.sizeZ = positive(t.SizeZ, s.sizeX)
	s.space = positive(t.Spacing, max(s.sizeX, s.sizeZ)/float64(int(terrainNodeQuads)<<(s.levels-1)))
	return s
}

// positive returns v, or standard for zero and for what is no size.
func positive(v, standard float64) float64 {
	if v > 0 && !math.IsInf(v, 1) {
		return v
	}
	return standard
}

// fits reports whether the model was made from this ground.
func (m *terrainModel) fits(t *engine.RenderTerrain) bool {
	if m == nil || m.shape != terrainShapeOf(t) || len(m.source) != len(t.Heights) {
		return false
	}
	if &m.source[0] == &t.Heights[0] {
		return true
	}
	if !bytes.Equal(m.copied, t.Heights) {
		return false
	}
	m.source = t.Heights
	return true
}

func newTerrainModel(t *engine.RenderTerrain) (*terrainModel, error) {
	s := terrainShapeOf(t)
	if s.columns < 2 || s.rows < 2 || s.columns > 1<<15 || s.rows > 1<<15 || len(t.Heights) != 2*s.columns*s.rows {
		return nil, fmt.Errorf("a ground of %d by %d samples has %d bytes of heights", s.columns, s.rows, len(t.Heights))
	}
	if reach := s.space * float64(int(terrainNodeQuads)<<(s.levels-1)); reach < max(s.sizeX, s.sizeZ)*(1-1e-9) {
		return nil, fmt.Errorf("%d levels with a spacing of %g cover %g of %g units", s.levels, s.space, reach, max(s.sizeX, s.sizeZ))
	}
	m := &terrainModel{shape: s, source: t.Heights, copied: bytes.Clone(t.Heights), heights: make([]float32, s.columns*s.rows),
		texel: [2]float64{s.sizeX / float64(s.columns-1), s.sizeZ / float64(s.rows-1)}}
	for i := range m.heights {
		m.heights[i] = float32(float64(binary.LittleEndian.Uint16(t.Heights[2*i:])) / 65535)
	}
	m.measure()
	return m, nil
}

func (m *terrainModel) at(column, row int) float64 {
	return float64(m.heights[row*m.shape.columns+column])
}

// normal is the direction of the ground at a sample, from its neighbors.
func (m *terrainModel) normal(column, row int) [3]float64 {
	left, right := max(0, column-1), min(m.shape.columns-1, column+1)
	down, up := max(0, row-1), min(m.shape.rows-1, row+1)
	dx := (m.at(right, row) - m.at(left, row)) * m.shape.scale / (float64(right-left) * m.texel[0])
	dz := (m.at(column, up) - m.at(column, down)) * m.shape.scale / (float64(up-down) * m.texel[1])
	length := math.Sqrt(float64(dx*dx) + 1 + float64(dz*dz))
	return [3]float64{-dx / length, 1 / length, -dz / length}
}

// terrainMip is one level of the map of the normals, as RGBA8.
type terrainMip struct {
	width, height int
	data          []byte
}

// normalMap returns the normals of all samples with smaller copies, so that slopes far
// away do not shimmer.
func (m *terrainModel) normalMap() (mips []terrainMip) {
	width, height := m.shape.columns, m.shape.rows
	level := make([]float32, 3*width*height)
	for row := range height {
		for column := range width {
			for k, v := range m.normal(column, row) {
				level[3*(row*width+column)+k] = float32(v)
			}
		}
	}
	for {
		data := make([]byte, 4*width*height)
		for i := range width * height {
			x, y, z := float64(level[3*i]), float64(level[3*i+1]), float64(level[3*i+2])
			length := cmp.Or(math.Sqrt(float64(x*x)+float64(y*y)+float64(z*z)), 1)
			for k, v := range [3]float64{x, y, z} {
				data[4*i+k] = byte(math.Floor(float64((float64(v/length*0.5)+0.5)*255) + 0.5))
			}
			data[4*i+3] = 255
		}
		mips = append(mips, terrainMip{width, height, data})
		if width == 1 && height == 1 {
			return mips
		}
		w, h := max(1, width/2), max(1, height/2)
		next := make([]float32, 3*w*h)
		for row := range h {
			for column := range w {
				for corner := range 4 {
					c, r := min(width-1, column*2+corner&1), min(height-1, row*2+corner>>1)
					for k := range 3 {
						next[3*(row*w+column)+k] += level[3*(r*width+c)+k] * 0.25
					}
				}
			}
		}
		level, width, height = next, w, h
	}
}

// measure finds the heights of all nodes. A node of the finest level counts every sample
// that touches its square, so its box holds the surface that is drawn in it.
func (m *terrainModel) measure() {
	s := &m.shape
	inf := float32(math.Inf(1))
	m.nodes = make([]terrainNodes, s.levels)
	for level := range m.nodes {
		n := &m.nodes[level]
		n.size, n.count = float64(int(terrainNodeQuads)<<level)*s.space, 1<<(s.levels-1-level)
		n.low, n.high = make([]float32, n.count*n.count), make([]float32, n.count*n.count)
		for i := range n.low {
			n.low[i], n.high[i] = inf, -inf
		}
	}
	finest := &m.nodes[0]
	span := func(node int, texel float64, samples int) (first, last int) {
		start := float64(node) * finest.size
		return max(0, int(math.Floor(start/texel))), int(min(float64(samples-1), math.Ceil((start+finest.size)/texel)))
	}
	for b := range finest.count {
		if float64(b)*finest.size > s.sizeZ {
			break
		}
		r0, r1 := span(b, m.texel[1], s.rows)
		for a := range finest.count {
			if float64(a)*finest.size > s.sizeX {
				break
			}
			c0, c1 := span(a, m.texel[0], s.columns)
			low, high := inf, -inf
			for r := r0; r <= r1; r++ {
				for _, h := range m.heights[r*s.columns+c0 : r*s.columns+max(c0, c1+1)] {
					low, high = min(low, h), max(high, h)
				}
			}
			finest.low[b*finest.count+a] = float32(float64(low) * s.scale)
			finest.high[b*finest.count+a] = float32(float64(high) * s.scale)
		}
	}
	for level := range m.nodes {
		n := &m.nodes[level]
		var tallest float64
		for i := range n.low {
			if level > 0 {
				child := &m.nodes[level-1]
				a, b := i%n.count, i/n.count
				for q := range 4 {
					at := (2*b+q>>1)*child.count + 2*a + q&1
					n.low[i], n.high[i] = min(n.low[i], child.low[at]), max(n.high[i], child.high[at])
				}
			}
			if n.high[i] >= n.low[i] {
				tallest = max(tallest, float64(n.high[i])-float64(n.low[i]))
			}
		}
		n.diagonal = math.Sqrt(float64(2*n.size*n.size) + float64(tallest*tallest))
	}
}

// terrainRanges is how far from the camera each level reaches.
type terrainRanges [terrainMaxLevels]float64

// ranges keeps the error of the next coarser level under pixelError pixels. Every band
// is wider than a node and its morph zone, so a patch has fully taken the coarser grid
// where the next level starts.
func (m *terrainModel) ranges(viewportHeight int, fov, pixelError float64, errors []float64) (out terrainRanges) {
	pixels := float64(max(1, viewportHeight)) / (2 * math.Tan(math.Max(math.Pi/180, math.Min(170*math.Pi/180, fov))/2))
	var previous float64
	last := len(m.nodes) - 1
	for level := range last {
		var byError float64
		if level+1 < len(errors) {
			byError = errors[level+1] * pixels / math.Max(0.05, pixelError)
		}
		bySize := m.nodes[0].diagonal
		if level > 0 {
			bySize = previous + m.nodes[level-1].diagonal/(1-terrainMorph)
		}
		previous = math.Max(byError, bySize)
		out[level] = previous
	}
	out[last] = 1e30
	return out
}

// terrainSelection walks the quadtree and appends the patches to draw. Each is the first
// column and row in steps of the finest grid, the size of a quad in the same steps, and
// the level.
type terrainSelection struct {
	model    *terrainModel
	origin   [3]float64 // of the ground
	eye      [3]float64
	planes   *[6][4]float32
	ranges   *terrainRanges
	mark     float32 // added to the level
	limit    int     // of patches
	overflow bool
	patches  []float32
}

func (s *terrainSelection) run() { s.node(len(s.model.nodes)-1, 0, 0) }

func (s *terrainSelection) box(level, a, b int) (lo, hi [3]float64) {
	n := &s.model.nodes[level]
	at := b*n.count + a
	lo = [3]float64{s.origin[0] + float64(float64(a)*n.size), s.origin[1] + float64(n.low[at]), s.origin[2] + float64(float64(b)*n.size)}
	return lo, [3]float64{lo[0] + n.size, s.origin[1] + float64(n.high[at]), lo[2] + n.size}
}

// near reports whether a box comes closer to the eye than a distance.
func (s *terrainSelection) near(distance float64, lo, hi [3]float64) bool {
	var square float64
	for i, eye := range s.eye {
		d := math.Max(math.Max(lo[i]-eye, 0), eye-hi[i])
		square += float64(d * d)
	}
	return square <= float64(distance*distance)
}

func (s *terrainSelection) visible(lo, hi [3]float64) bool {
	for _, plane := range s.planes {
		distance := float64(plane[3])
		for i := range 3 {
			corner := lo[i]
			if plane[i] >= 0 {
				corner = hi[i]
			}
			distance += float64(float64(plane[i]) * corner)
		}
		if distance < 0 {
			return false
		}
	}
	return true
}

func (s *terrainSelection) emit(level, a, b, quarter int) {
	half := s.model.nodes[level].size / 2
	column, row := 2*a+quarter&1, 2*b+quarter>>1
	if float64(column)*half >= s.model.shape.sizeX || float64(row)*half >= s.model.shape.sizeZ {
		return
	}
	if len(s.patches)/4 >= s.limit {
		s.overflow = true
		return
	}
	step := 1 << level
	s.patches = append(s.patches, float32(column*terrainPatchQuads*step), float32(row*terrainPatchQuads*step), float32(step), float32(level)+s.mark)
}

// node reports false when the node is too far away for its level, and the parent has to
// draw its place.
func (s *terrainSelection) node(level, a, b int) bool {
	n := &s.model.nodes[level]
	if float64(a)*n.size >= s.model.shape.sizeX || float64(b)*n.size >= s.model.shape.sizeZ {
		return true
	}
	lo, hi := s.box(level, a, b)
	if level < len(s.model.nodes)-1 && !s.near(s.ranges[level], lo, hi) {
		return false
	}
	if !s.visible(lo, hi) {
		return true
	}
	whole := level == 0 || !s.near(s.ranges[level-1], lo, hi)
	for q := range 4 {
		if whole || !s.node(level-1, 2*a+q&1, 2*b+q>>1) {
			s.emit(level, a, b, q)
		}
	}
	return true
}

// terrainIndices is the grid of a patch. Its quads are split on the diagonal that
// scene.Terrain.HeightAt uses, and its triangles turn counterclockwise seen from above.
func terrainIndices() []byte {
	out := make([]byte, 0, 2*terrainIndexCount)
	for j := range terrainPatchQuads {
		for i := range terrainPatchQuads {
			v00 := j*(terrainPatchQuads+1) + i
			v01 := v00 + terrainPatchQuads + 1
			for _, v := range [6]int{v00, v01 + 1, v00 + 1, v00, v01, v01 + 1} {
				out = binary.LittleEndian.AppendUint16(out, uint16(v))
			}
		}
	}
	return out
}
