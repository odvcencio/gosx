package headless

// Match depthAt in render/bundle/native_postfx.go. Clamping the integer
// address is important for the outer taps on the first and last pixels.
func postDepth(tex *Texture, uv [2]float32) float32 {
	x := clampIndex(int(uv[0]*float32(tex.width)), tex.width)
	y := clampIndex(int(uv[1]*float32(tex.height)), tex.height)
	return readDepth(tex, 0, x, y)
}

func newDepthPostFragment(bg *BindGroup, dst postTarget, ao bool) postFragment {
	src := postBindTexture(bg, 0)
	depth := postBindTexture(bg, 2)
	if src == nil || depth == nil || src.width <= 0 || src.height <= 0 || depth.width <= 0 || depth.height <= 0 {
		return nil
	}
	params := postBindVec4(bg, 3)
	center := newPostSampler(src, dst)
	invW, invH := 1/float32(src.width), 1/float32(src.height)
	if ao {
		return newOcclusionFragment(center, depth, params, invW, invH)
	}
	focus, aperture, limit := clamp01f(params[0]), maxF(0, params[1]), maxF(0, params[2])
	taps := center.filtered()
	return func(uv [2]float32) [3]float32 {
		rgb := center.at(uv)
		radius := minF(float32(float32(absf(postDepth(depth, uv)-focus)*aperture)*limit), limit)
		if radius <= 0 {
			return rgb
		}
		dx, dy := float32(radius*invW), float32(radius*invH)
		for i := range rgb {
			rgb[i] = float32(float64(rgb[i]) * 0.22)
		}
		for i, off := range [6][2]float32{{dx, 0}, {-dx, 0}, {0, dy}, {0, -dy}, {dx, dy}, {-dx, -dy}} {
			sample := taps.at([2]float32{uv[0] + off[0], uv[1] + off[1]})
			weight := float32(0.14)
			if i >= 4 {
				weight = 0.11
			}
			for c := range rgb {
				rgb[c] = float32(float64(rgb[c]) + float64(float64(sample[c])*float64(weight)))
			}
		}
		return rgb
	}
}

func newOcclusionFragment(src postSampler, depth *Texture, params [4]float32, invW, invH float32) postFragment {
	radius, intensity, bias := maxF(1, params[0]), maxF(0, params[1]), maxF(0, params[2])
	offsets := [8][2]float32{{1, 0}, {-1, 0}, {0, 1}, {0, -1}, {.707, .707}, {-.707, .707}, {.707, -.707}, {-.707, -.707}}
	for i := range offsets {
		offsets[i][0] = float32(float64(offsets[i][0]) * float64(invW*radius))
		offsets[i][1] = float32(float64(offsets[i][1]) * float64(invH*radius))
	}
	return func(uv [2]float32) [3]float32 {
		color := src.at(uv)
		if intensity == 0 {
			return color
		}
		z := postDepth(depth, uv) - bias
		covered := 0
		for _, o := range offsets {
			if postDepth(depth, [2]float32{uv[0] + o[0], uv[1] + o[1]}) < z {
				covered++
			}
		}
		scale := 1 - minF(0.85, float32(float32(float32(covered)*0.125)*intensity))
		for i := range color {
			color[i] = float32(float64(color[i]) * float64(scale))
		}
		return color
	}
}

// newFXAAFragment mirrors the SDR path of fxaa311WGSLTemplate. The green
// channel supplies luminance. Diagonal taps are one texel from the center,
// while the directional samples require bilinear filtering.
func newFXAAFragment(bg *BindGroup, dst postTarget) postFragment {
	t := postBindTexture(bg, 0)
	if t == nil || t.width < 1 || t.height < 1 {
		return nil
	}
	center := newPostSampler(t, dst)
	taps := center.filtered()
	w, h := 1/float32(t.width), 1/float32(t.height)
	return func(uv [2]float32) [3]float32 {
		x, y := uv[0], uv[1]
		nw := center.at([2]float32{x - w, y - h})[1]
		ne := center.at([2]float32{x + w, y - h})[1]
		sw := center.at([2]float32{x - w, y + h})[1]
		se := center.at([2]float32{x + w, y + h})[1]
		mid := center.at(uv)
		dx, dy := (sw+se)-(nw+ne), (nw+sw)-(ne+se)
		if dx == 0 && dy == 0 {
			return mid
		}
		reduce := maxF((nw+ne+sw+se)/32, 1.0/128)
		inv := 1 / (minF(absf(dx), absf(dy)) + reduce)
		dx, dy = float32(clampRange(float32(dx*inv), -8, 8)*w), float32(clampRange(float32(dy*inv), -8, 8)*h)
		sample := func(a float32) [3]float32 { return taps.at([2]float32{x + float32(dx*a), y + float32(dy*a)}) }
		a0, a1 := sample(-1.0/6), sample(1.0/6)
		b0, b1 := sample(-0.5), sample(0.5)
		var a, b [3]float32
		for c := range a {
			a[c] = float32(float64(a0[c]+a1[c]) * 0.5)
			b[c] = float32(float64(a[c])*0.5 + float64(b0[c]+b1[c])*0.25)
		}
		if b[1] < min(mid[1], nw, ne, sw, se) || b[1] > max(mid[1], nw, ne, sw, se) {
			return a
		}
		return b
	}
}
