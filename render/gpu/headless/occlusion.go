package headless

import (
	"math"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/gpu"
)

// occlusionUniforms is the block of OcclusionUniforms in render/bundle.
type occlusionUniforms struct {
	proj, invProj, view, before     [16]float32
	shape, quality, soften, ambient [4]float32
}

func readOcclusionUniforms(bg *BindGroup, binding int) (u occlusionUniforms) {
	for i := range 4 {
		for m, matrix := range [...]*[16]float32{&u.proj, &u.invProj, &u.view, &u.before} {
			column := postBindVec4At(bg, binding, m*64+i*16)
			copy(matrix[i*4:], column[:])
		}
	}
	u.shape, u.quality = postBindVec4At(bg, binding, 256), postBindVec4At(bg, binding, 272)
	u.soften, u.ambient = postBindVec4At(bg, binding, 288), postBindVec4At(bg, binding, 304)
	return u
}

func packDirection(d [3]float32) (float32, float32) {
	sum := max(absf(d[0])+absf(d[1])+absf(d[2]), 1e-5)
	x, y := d[0]/sum, d[1]/sum
	if d[2] < 0 {
		x, y = float32((1-absf(y))*signOf(x)), float32((1-absf(x))*signOf(y))
	}
	return float32(x*0.5) + 0.5, float32(y*0.5) + 0.5
}

func unpackDirection(a, b float32) [3]float32 {
	x, y := float32(a*2)-1, float32(b*2)-1
	z := 1 - absf(x) - absf(y)
	if z < 0 {
		x, y = float32((1-absf(y))*signOf(x)), float32((1-absf(x))*signOf(y))
	}
	return normalize3([3]float32{x, y, z})
}

func signOf(v float32) float32 {
	switch {
	case v > 0:
		return 1
	case v < 0:
		return -1
	}
	return 0
}

func arcCosine(v float32) float32 {
	if !(v > -1) { // a horizon with nothing in sight, or not a number
		return math.Pi
	}
	return float32(det.Acos(float64(min(v, 1))))
}

func sineOf(v float32) float32   { return float32(det.Sin(float64(v))) }
func cosineOf(v float32) float32 { return float32(det.Cos(float64(v))) }

// gatherOcclusion is the CPU copy of occlusionGatherWGSL in render/bundle. It
// reports false when an input is missing.
func (r *RenderPassEncoder) gatherOcclusion(dst postTarget) bool {
	depth, normals := postBindTexture(r.bindGroup, 0), postBindTexture(r.bindGroup, 1)
	if depth == nil || normals == nil || dst.tex == nil || dst.tex.format != gpu.FormatRGBA16Float {
		return false
	}
	u := readOcclusionUniforms(r.bindGroup, 2)
	g := occlusionGather{occlusionUniforms: u, depthSurface: depthSurface{depth: depth, invProj: u.invProj}, normals: normals}
	g.findPoints()
	halfPass(dst, g.pixel)
	return true
}

type occlusionGather struct {
	occlusionUniforms
	depthSurface
	normals *Texture
	points  []viewPoint // of every pixel
}

// viewPoint is what a pixel shows, in view space.
type viewPoint struct {
	at    [3]float32
	depth float32
}

// findPoints runs once, because each pixel is looked at from dozens of others.
func (g *occlusionGather) findPoints() {
	w, h := g.depth.width, g.depth.height
	g.points = make([]viewPoint, w*h)
	inRows(h, w*h, func(first, step int) {
		for y := first; y < h; y += step {
			for x := range w {
				depth := g.depthAt(x, y)
				g.points[y*w+x] = viewPoint{g.viewPosition((float32(x)+0.5)/float32(w), (float32(y)+0.5)/float32(h), depth), depth}
			}
		}
	})
}

func occlusionNoise(x, y, frame float32) float32 {
	shift := float32(5.588238 * frame)
	return fractional(float32(52.9829189 * fractional(float32((x+shift)*0.06711056)+float32((y+shift)*0.00583715))))
}

// occlusionArc takes the cosine and the sine of n as well.
func occlusionArc(h, n, cosN, sinN float32) float32 {
	return float32(0.25 * (-cosineOf(float32(2*h)-n) + cosN + float32(2*h*sinN)))
}

func (g *occlusionGather) higher(horizon, u, v float32, p, n, eye [3]float32, reach float32) float32 {
	if u < 0 || v < 0 || u > 1 || v > 1 {
		return horizon
	}
	w, h := g.depth.width, g.depth.height
	x, y := int(u*float32(w)), int(v*float32(h))
	point := &g.points[clampIndex(y, h)*w+clampIndex(x, w)]
	if point.depth >= 0.99999 {
		return horizon
	}
	at := point.at
	if x == w || y == h { // on the last edge the shader takes the last depth, half a pixel outside
		at = g.viewPosition((float32(x)+0.5)/float32(w), (float32(y)+0.5)/float32(h), point.depth)
	}
	away := subVec3(at, p)
	above := float32(away[0]*n[0]) + float32(away[1]*n[1]) + float32(away[2]*n[2])
	if above <= 0 { // the test below would say the same, after a square root
		return horizon
	}
	far := length3(away)
	if above <= float32(g.shape[2]*far) || far >= reach {
		return horizon
	}
	height := dotVec3(away, eye)/max(far, 1e-5) - g.shape[2]
	if height <= horizon {
		return horizon
	}
	return mix(horizon, height, smoothstep(0, 1, 1-far/reach))
}

func (g *occlusionGather) pixel(x, y int) [4]float32 {
	point := &g.points[y*g.depth.width+x]
	if point.depth >= 0.99999 {
		return [4]float32{1, 1, 0, 1}
	}
	w, h := float32(g.depth.width), float32(g.depth.height)
	fx, fy := float32(x)+0.5, float32(y)+0.5
	p := point.at
	var n [3]float32
	if g.quality[3] > 0.5 {
		s := readTextureHalf(g.normals, 0, x, y)
		seen := mulMat4Vec4(g.view, [4]float32{float32(s[0]*2) - 1, float32(s[1]*2) - 1, float32(s[2]*2) - 1, 0})
		n = [3]float32{seen[0], seen[1], seen[2]}
	}
	if dotVec3(n, n) > 1e-4 {
		n = normalize3(n)
	} else {
		n = g.depthNormal(x, y, p)
	}
	eye := [3]float32{0, 0, 1}
	if absf(g.proj[11]) > 0.5 {
		eye = normalize3([3]float32{-p[0], -p[1], -p[2]})
	}
	reach := float32(max(0.15, float32(absf(float32(g.proj[11]*p[2])+g.proj[15])*g.shape[0])/float32(h*max(absf(g.proj[5]), 0.1))) * g.shape[3])
	turn := float32(occlusionNoise(fx, fy, g.quality[2]) * math.Pi)
	shift := occlusionNoise(fx+17, fy+31, g.quality[2])
	u, v := fx/w, fy/h
	var steps [12]float32
	count := min(int(g.quality[1]), len(steps))
	for k := range count {
		t := (float32(k) + shift) / g.quality[1]
		steps[k] = float32(mix(t, float32(t*t), 0.55) * g.shape[0])
	}
	var open, total, shares float32
	bent := n
	for slice := range int(g.quality[0]) {
		phi := turn + float32(float32(slice)/g.quality[0]*math.Pi)
		ax, ay := cosineOf(phi), sineOf(phi)
		axis := crossVec3([3]float32{ax, -ay, 0}, eye)
		if size := length3(axis); size > 1e-5 {
			axis = [3]float32{axis[0] / size, axis[1] / size, axis[2] / size}
		} else {
			axis = [3]float32{0, 1, 0}
		}
		flat := along(n, axis, -dotVec3(n, axis))
		weight := length3(flat)
		tangent := crossVec3(eye, axis)
		lean := float32(signOf(dotVec3(flat, tangent)) * arcCosine(dotVec3(flat, eye)/max(weight, 1e-5)))
		right, left := float32(-1), float32(-1)
		for _, step := range steps[:count] {
			dx, dy := float32(ax*step)/w, float32(ay*step)/h
			right = g.higher(right, u+dx, v+dy, p, n, eye, reach)
			left = g.higher(left, u-dx, v-dy, p, n, eye, reach)
		}
		from := lean + max(-arcCosine(left)-lean, -math.Pi/2)
		to := lean + min(arcCosine(right)-lean, math.Pi/2)
		cosLean, sinLean := cosineOf(lean), sineOf(lean)
		lowest, highest := lean-math.Pi/2, lean+math.Pi/2
		wholeFrom, wholeTo := occlusionArc(lowest, lean, cosLean, sinLean), occlusionArc(highest, lean, cosLean, sinLean)
		openFrom, openTo := wholeFrom, wholeTo // nothing in sight, as on most pixels
		if from != lowest {
			openFrom = occlusionArc(from, lean, cosLean, sinLean)
		}
		if to != highest {
			openTo = occlusionArc(to, lean, cosLean, sinLean)
		}
		share := clamp01f((openFrom + openTo) / max(wholeFrom+wholeTo, 1e-4))
		open += float32(share * weight)
		total += weight
		shares += share
		middle := float32((from + to) * 0.5)
		direction := normalize3(along(scaleVec3(eye, cosineOf(middle)), normalize3(tangent), sineOf(middle)))
		bent = along(bent, direction, share)
	}
	result := clampRange(1-float32((1-clamp01f(open/max(total, 1e-4)))*g.shape[1]), 0.04, 1)
	a, b := packDirection(normalize3(mix3(n, normalize3(bent), clamp01f(shares/g.quality[0]))))
	return [4]float32{result, a, b, -p[2]}
}

func mix3(a, b [3]float32, t float32) [3]float32 {
	return [3]float32{mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)}
}

// blendOcclusion is the CPU copy of occlusionBlendWGSL.
func (r *RenderPassEncoder) blendOcclusion(dst postTarget) bool {
	gathered, history := postBindTexture(r.bindGroup, 0), postBindTexture(r.bindGroup, 1)
	if gathered == nil || history == nil || dst.tex == nil || dst.tex.format != gpu.FormatRGBA16Float {
		return false
	}
	u := readOcclusionUniforms(r.bindGroup, 2)
	if u.soften[2] < 0.5 && len(gathered.data) == len(dst.tex.data) {
		copy(dst.tex.data, gathered.data) // the first frame has nothing to blend with
		return true
	}
	halfPass(dst, func(x, y int) [4]float32 { return u.blend(gathered, history, x, y) })
	return true
}

func (u *occlusionUniforms) blend(gathered, history *Texture, x, y int) [4]float32 {
	current := readTextureHalf(gathered, 0, x, y)
	if u.soften[2] < 0.5 {
		return current
	}
	w, h := gathered.width, gathered.height
	unproject := func(z float32) [3]float32 {
		p := mulMat4Vec4(u.invProj, [4]float32{float32((float32(x)+0.5)/float32(w)*2) - 1, 1 - float32((float32(y)+0.5)/float32(h)*2), z, 1})
		return [3]float32{p[0] / p[3], p[1] / p[3], p[2] / p[3]}
	}
	front, back := unproject(-1), unproject(1)
	p := mix3(front, back, (-current[3]-front[2])/(back[2]-front[2]))
	clip := mulMat4Vec4(u.before, [4]float32{p[0], p[1], p[2], 1})
	if clip[3] <= 0 {
		return current
	}
	there := [2]float32{float32(clip[0]/clip[3]*0.5) + 0.5, 0.5 - float32(clip[1]/clip[3]*0.5)}
	if min(there[0], there[1]) < 0 || max(there[0], there[1]) > 1 {
		return current
	}
	old := readTextureHalf(history, 0, clampIndex(int(there[0]*float32(w)), w), clampIndex(int(there[1]*float32(h)), h))
	moved := absf(old[3] - current[3])
	direction, before := unpackDirection(current[1], current[2]), unpackDirection(old[1], old[2])
	same := clamp01f(float32((dotVec3(before, direction) - 0.5) * 2))
	if moved > max(0.03, float32(current[3]*0.025)) || same <= 0 {
		return current
	}
	low, high := current[0], current[0]
	for dy := -1; dy <= 1; dy++ {
		for dx := -1; dx <= 1; dx++ {
			near := readTextureHalf(gathered, 0, clampIndex(x+dx, w), clampIndex(y+dy, h))[0]
			low, high = min(low, near), max(high, near)
		}
	}
	change := clamp01f(moved / max(current[3], 0.1))
	room := float32(0.08 * (1 + change))
	kept := clampRange(old[0], max(0.04, low-room), min(1, high+room))
	weight := float32(0.88 * same * (1 - float32(change*0.75)))
	a, b := packDirection(normalize3(mix3(direction, before, weight)))
	return [4]float32{mix(current[0], kept, weight), a, b, current[3]}
}

// sampleHalf reads all four channels of a half-float texture between its pixels.
func sampleHalf(t *Texture, x, y float32) (out [4]float32) {
	x, y = clampRange(x, 0, float32(t.width))-0.5, clampRange(y, 0, float32(t.height))-0.5
	x0, y0 := int(math.Floor(float64(x))), int(math.Floor(float64(y)))
	tx, ty := x-float32(x0), y-float32(y0)
	left, right := clampIndex(x0, t.width), clampIndex(x0+1, t.width)
	top, bottom := clampIndex(y0, t.height), clampIndex(y0+1, t.height)
	a, b := readTextureHalf(t, 0, left, top), readTextureHalf(t, 0, right, top)
	c, d := readTextureHalf(t, 0, left, bottom), readTextureHalf(t, 0, right, bottom)
	for i := range out {
		out[i] = mix(mix(a[i], b[i], tx), mix(c[i], d[i], tx), ty)
	}
	return out
}

// openTexel is a pixel of the gathered occlusion.
type openTexel struct {
	value     [4]float32
	direction [3]float32 // unpacked
}

func openTexels(t *Texture) []openTexel {
	texels := make([]openTexel, t.width*t.height)
	inRows(t.height, len(texels), func(first, step int) {
		for y := first; y < t.height; y += step {
			for x := range t.width {
				value := readTextureHalf(t, 0, x, y)
				texels[y*t.width+x] = openTexel{value, unpackDirection(value[1], value[2])}
			}
		}
	})
	return texels
}

// blurWeight falls with the squared distance on the screen and the gap in depth.
func blurWeight(square int, gap float32) float32 {
	return float32(det.Exp(float64(-float32(0.5*float32(square)) - float32(gap*24))))
}

// newGroundTruthFragment is the CPU copy of occlusionApplyWGSL.
func newGroundTruthFragment(bg *BindGroup, dst postTarget) postFragment {
	src, occlusion, normals := postBindTexture(bg, 0), postBindTexture(bg, 1), postBindTexture(bg, 3)
	if src == nil || occlusion == nil || normals == nil {
		return nil
	}
	u := readOcclusionUniforms(bg, 4)
	colors := newPostSampler(src, dst)
	w, h := occlusion.width, occlusion.height
	texels := openTexels(occlusion)
	beside, across := blurWeight(1, 0), blurWeight(2, 0)
	return func(uv [2]float32) [3]float32 {
		x, y := int(uv[0]*float32(w)), int(uv[1]*float32(h))
		texel := &texels[clampIndex(y, h)*w+clampIndex(x, w)]
		center, direction := texel.value, texel.direction
		sum, total := center, float32(1)
		if u.soften[0] > 0.01 {
			for dy := -1; dy <= 1; dy++ {
				for dx := -1; dx <= 1; dx++ {
					if dx == 0 && dy == 0 {
						continue
					}
					// The default blur reaches the middle of the next pixel, where a
					// sample is that pixel.
					texel := &texels[clampIndex(y+dy, h)*w+clampIndex(x+dx, w)]
					if u.soften[0] != 1 {
						value := sampleHalf(occlusion, float32(x)+0.5+float32(float32(dx)*u.soften[0]), float32(y)+0.5+float32(float32(dy)*u.soften[0]))
						texel = &openTexel{value, unpackDirection(value[1], value[2])}
					}
					near := &texel.value
					gap := absf(near[3]-center[3]) / max(center[3], 0.25)
					agree := max(dotVec3(texel.direction, direction), 0)
					weight := beside
					switch {
					case gap != 0:
						weight = blurWeight(dx*dx+dy*dy, gap)
					case dx*dy != 0:
						weight = across
					}
					weight = float32(weight * agree * agree * agree * agree)
					for c := range 3 {
						sum[c] += float32(near[c] * weight)
					}
					total += weight
				}
			}
		}
		open := clampRange(sum[0]/total, 0.04, 1)
		bent := unpackDirection(sum[1]/total, sum[2]/total)
		mirrored := open
		if seen := clamp01f(direction[2]) + open; seen != 1 { // one to any power is one
			roughness := float32(1)
			if u.quality[3] > 0.5 {
				roughness = readTextureHalf(normals, 0, x, y)[3]
			}
			exponent := det.Exp2(float64(-float32(16*roughness) - 1))
			mirrored = clamp01f(float32(det.Pow(float64(seen), exponent)) - 1 + open)
		}
		color := colors.at(uv)
		for i, channel := range color {
			ambient := min(channel, u.ambient[i])
			albedo := clampRange(float32(ambient*clamp01f(0.5+float32(0.5*bent[i]))), 0, 0.95)
			a, b, c := float32(2.0404*albedo)-0.3324, float32(-4.7951*albedo)+0.6417, float32(2.7552*albedo)+0.6903
			bounced := clampRange(float32((float32((float32(open*a)+b)*open)+c)*open), 0.04, 1)
			color[i] = max(channel-ambient, 0) + float32(mix(ambient, float32(ambient*bounced), u.soften[1])*min(1, mirrored/open))
		}
		return color
	}
}
