package headless

import (
	"image/color"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/gpu"
)

// markEdges is the CPU copy of fs_edges in smaaWGSL.
func (r *RenderPassEncoder) markEdges(dst postTarget) bool {
	picture := postBindTexture(r.bindGroup, 0)
	if picture == nil || dst.tex == nil || dst.tex.format != gpu.FormatRGBA8Unorm {
		return false
	}
	threshold := postBindVec4At(r.bindGroup, 1, 0)[0]
	w := dst.w
	luma := make([]float32, w*dst.h)
	for i := range luma {
		c := postTexelRGB(picture, i%w, i/w)
		luma[i] = float32(c[0]*0.2126) + float32(c[1]*0.7152) + float32(c[2]*0.0722)
	}
	at := func(x, y int) float32 { return luma[clampIndex(y, dst.h)*w+clampIndex(x, w)] }
	mark := func(d, largest float32) byte {
		if d >= threshold && 2*d >= largest {
			return 255
		}
		return 0
	}
	for y := range dst.h {
		for x := range w {
			c, left, top := at(x, y), at(x-1, y), at(x, y-1)
			dx, dy := absf(c-left), absf(c-top)
			if dx < threshold && dy < threshold {
				writeTextureRGBA(dst.tex, -1, x, y, color.RGBA{})
				continue
			}
			largest := max(dx, dy, absf(c-at(x+1, y)), absf(c-at(x, y+1)), absf(left-at(x-2, y)), absf(top-at(x, y-2)))
			writeTextureRGBA(dst.tex, -1, x, y, color.RGBA{R: mark(dx, largest), G: mark(dy, largest), A: 255})
		}
	}
	return true
}

type smaaWalker struct {
	edges  *Texture
	steps  int
	corner float32
}

// weighEdges is the CPU copy of fs_weights in smaaWGSL.
func (r *RenderPassEncoder) weighEdges(dst postTarget) bool {
	edges := postBindTexture(r.bindGroup, 2)
	if edges == nil || edges.format != gpu.FormatRGBA8Unorm || dst.tex == nil || dst.tex.format != gpu.FormatRGBA8Unorm {
		return false
	}
	settings := postBindVec4At(r.bindGroup, 1, 0)
	s := smaaWalker{edges: edges, steps: int(settings[1]), corner: settings[2]}
	for y := range dst.h {
		for x := range dst.w {
			var above, left [2]float32
			if s.edge(x, y, 1) {
				above = s.covered(x, y, true)
			}
			if s.edge(x, y, 0) {
				left = s.covered(x, y, false)
			}
			writeTextureRGBA(dst.tex, -1, x, y, color.RGBA{R: clampByte(above[0]), G: clampByte(above[1]), B: clampByte(left[0]), A: clampByte(left[1])})
		}
	}
	return true
}

func (s *smaaWalker) edge(x, y, channel int) bool {
	if x < 0 || y < 0 || x >= s.edges.width || y >= s.edges.height {
		return false
	}
	return s.edges.data[texturePixelIndex(s.edges, 0, x, y)*4+channel] > 0
}

// walk returns the distance to the end of an edge and the height of the line there.
func (s *smaaWalker) walk(x, y int, forward, flat bool) (float32, float32) {
	aheadX, aheadY, acrossX, acrossY, along := 0, 1, -1, 0, 0
	if flat {
		aheadX, aheadY, acrossX, acrossY, along = 1, 0, 0, -1, 1
	}
	sign, first := -1, 0
	if forward {
		sign, first = 1, 1
	}
	rounding := func(goesOn bool) float32 {
		if goesOn {
			return s.corner
		}
		return 1
	}
	for d := 0; ; d++ {
		bx, by := x+aheadX*(sign*d+first), y+aheadY*(sign*d+first)
		own, other := s.edge(bx, by, 1-along), s.edge(bx+acrossX, by+acrossY, 1-along)
		switch {
		case own && other:
			return float32(d), 0
		case own:
			return float32(d), -0.5 * rounding(s.edge(bx-acrossX, by-acrossY, 1-along))
		case other:
			return float32(d), 0.5 * rounding(s.edge(bx+2*acrossX, by+2*acrossY, 1-along))
		}
		if d >= s.steps || !s.edge(x+aheadX*sign*(d+1), y+aheadY*sign*(d+1), along) {
			return float32(d), 0
		}
	}
}

func (s *smaaWalker) covered(x, y int, flat bool) [2]float32 {
	back, h1 := s.walk(x, y, false, flat)
	on, h2 := s.walk(x, y, true, flat)
	middle := float32(0.5 * (on + 1 - back))
	below1, above1 := smaaSpan(-back, middle, h1, 0)
	below2, above2 := smaaSpan(middle, on+1, 0, h2)
	return [2]float32{below1 + below2, above1 + above2}
}

func smaaSpan(x0, x1, h0, h1 float32) (float32, float32) {
	a, b := max(x0, 0), min(x1, 1)
	if b <= a {
		return 0, 0
	}
	middle := float32(0.5*(a+b)) - x0
	height := h0 + float32((h1-h0)*middle)/(x1-x0)
	v := float32((b - a) * height)
	return max(-v, 0), max(v, 0)
}

// newSMAABlend is the CPU copy of fs_blend in smaaWGSL.
func newSMAABlend(bg *BindGroup, dst postTarget) postFragment {
	picture, weights := postBindTexture(bg, 0), postBindTexture(bg, 3)
	if picture == nil || weights == nil {
		return nil
	}
	w, h := float32(picture.width), float32(picture.height)
	light := func(x, y int) [3]float32 {
		c := postTexelRGB(picture, x, y)
		for i := range c {
			c[i] = float32(det.Pow(float64(c[i]), 2.2))
		}
		return c
	}
	return func(uv [2]float32) [3]float32 {
		x, y := int(uv[0]*w), int(uv[1]*h)
		own := readTextureRGBA(weights, 0, x, y)
		down, right := readTextureRGBA(weights, 0, x, y+1).G, readTextureRGBA(weights, 0, x+1, y).A
		if own.R|own.B|down|right == 0 {
			return postTexelRGB(picture, x, y)
		}
		tx, ty, before, behind := 0, -1, float32(own.R)/255, float32(down)/255
		if max(own.B, right) > max(own.R, down) {
			tx, ty, before, behind = -1, 0, float32(own.B)/255, float32(right)/255
		}
		c, one, two := light(x, y), light(x+tx, y+ty), light(x-tx, y-ty)
		for i := range c {
			mixed := float32(c[i]*(1-before-behind)) + float32(one[i]*before) + float32(two[i]*behind)
			c[i] = float32(det.Pow(float64(mixed), 1/2.2))
		}
		return c
	}
}
