//go:build !js || !wasm

package bundle

import "math"

// glyphPath fills outlines with smooth edges. A pixel gets the share of it that
// the outline covers. It stands in for golang.org/x/image/vector, which links
// golang.org/x/sys, a module that MODULES.md keeps out of the server.
//
// A cell holds how much more its pixel is covered than the one to its left, so
// an edge changes only the cells that it crosses.
type glyphPath struct {
	width, height  int
	cells          []float64
	startX, startY float64
	x, y           float64
}

func newGlyphPath(width, height int) *glyphPath {
	return &glyphPath{width: width, height: height, cells: make([]float64, width*height)}
}

func (p *glyphPath) moveTo(x, y float64) { p.startX, p.startY, p.x, p.y = x, y, x, y }

func (p *glyphPath) close() { p.lineTo(p.startX, p.startY) }

// quadTo draws a curve as lines that stay within a fiftieth of a pixel of it.
func (p *glyphPath) quadTo(cx, cy, x, y float64) {
	fromX, fromY := p.x, p.y
	bend := math.Hypot(fromX-2*cx+x, fromY-2*cy+y)
	steps := math.Ceil(min(math.Sqrt(bend/0.08), 64))
	for i := 1.0; i < steps; i++ {
		t := i / steps
		a, b, c := (1-t)*(1-t), 2*t*(1-t), t*t
		p.lineTo(float64(a*fromX)+float64(b*cx)+float64(c*x), float64(a*fromY)+float64(b*cy)+float64(c*y))
	}
	p.lineTo(x, y)
}

func (p *glyphPath) lineTo(x, y float64) {
	topX, top, bottomX, bottom, sign := p.x, p.y, x, y, 1.0
	p.x, p.y = x, y
	if bottom < top {
		topX, top, bottomX, bottom, sign = bottomX, bottom, topX, top, -1
	}
	first, last := max(top, 0), min(bottom, float64(p.height))
	if !(first < last) { // also when one is not a number
		return
	}
	slope := (bottomX - topX) / (bottom - top)
	for row := int(first); row < p.height && float64(row) < last; row++ {
		from, to := max(first, float64(row)), min(last, float64(row+1))
		p.fillRow(row, topX+float64((from-top)*slope), topX+float64((to-top)*slope), sign*(to-from))
	}
}

// fillRow covers what lies to the right of an edge that crosses a part of a row
// from one x to the other.
func (p *glyphPath) fillRow(row int, left, right, amount float64) {
	if right < left {
		left, right = right, left
	}
	// A broken font can give any number, or none.
	if !(left > -1e30 && right < 1e30 && left < float64(p.width)) {
		return
	}
	// The integral of the covered width of a pixel, by the distance from the edge
	// to the right side of the pixel.
	integral := func(distance float64) float64 {
		if distance >= 1 {
			return distance - 0.5
		}
		distance = max(distance, 0)
		return float64(distance*distance) / 2
	}
	before := 0.0
	for column := int(max(left, 0)); column < p.width && before < 1; column++ {
		side := float64(column + 1)
		covered := min(max(side-(left+right)/2, 0), 1)
		if right-left > 1e-6 {
			covered = (integral(side-left) - integral(side-right)) / (right - left)
		}
		if side > right+1 {
			covered = 1
		}
		p.cells[row*p.width+column] += float64(amount * (covered - before))
		before = covered
	}
}

// coverage returns the covered share of each pixel. Contours that run the other
// way around cut a hole, and those that overlap count once.
func (p *glyphPath) coverage() []float64 {
	out := make([]float64, len(p.cells))
	for row := range p.height {
		sum := 0.0
		for i := row * p.width; i < (row+1)*p.width; i++ {
			sum += p.cells[i]
			out[i] = min(math.Abs(sum), 1)
		}
	}
	return out
}
