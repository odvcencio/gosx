package headless

import (
	"math"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/gpu"
)

// depthSurface is the CPU copy of depthSurfaceWGSL in render/bundle.
type depthSurface struct {
	depth   *Texture
	invProj [16]float32
}

// reflectionTrace is the CPU copy of reflectionTraceWGSL in render/bundle.
type reflectionTrace struct {
	depthSurface
	normals              *Texture
	proj, view           [16]float32
	limits, steps, flags [4]float32
}

// traceReflections reports false when an input is missing.
func (r *RenderPassEncoder) traceReflections(dst postTarget) bool {
	t := reflectionTrace{depthSurface: depthSurface{depth: postBindTexture(r.bindGroup, 0)}, normals: postBindTexture(r.bindGroup, 1)}
	if t.depth == nil || t.normals == nil || dst.tex == nil || dst.tex.format != gpu.FormatRGBA16Float {
		return false
	}
	for i := range 4 {
		proj, invProj, view := postBindVec4At(r.bindGroup, 2, i*16), postBindVec4At(r.bindGroup, 2, 64+i*16), postBindVec4At(r.bindGroup, 2, 128+i*16)
		copy(t.proj[i*4:], proj[:])
		copy(t.invProj[i*4:], invProj[:])
		copy(t.view[i*4:], view[:])
	}
	t.limits, t.steps, t.flags = postBindVec4At(r.bindGroup, 2, 192), postBindVec4At(r.bindGroup, 2, 208), postBindVec4At(r.bindGroup, 2, 224)
	for y := range dst.h {
		for x := range dst.w {
			writeTextureHalf(dst.tex, -1, x, y, t.pixel(x, y))
		}
	}
	return true
}

func (t *depthSurface) depthAt(x, y int) float32 {
	return readDepth(t.depth, 0, clampIndex(x, t.depth.width), clampIndex(y, t.depth.height))
}

func (t *depthSurface) viewPosition(u, v, depth float32) [3]float32 {
	p := mulMat4Vec4(t.invProj, [4]float32{float32(u*2) - 1, 1 - float32(v*2), float32(depth*2) - 1, 1})
	w := max(absf(p[3]), 1e-6)
	if p[3] < 0 {
		w = -w
	}
	return [3]float32{p[0] / w, p[1] / w, p[2] / w}
}

func (t *reflectionTrace) project(p [3]float32) [3]float32 {
	clip := mulMat4Vec4(t.proj, [4]float32{p[0], p[1], p[2], 1})
	if clip[3] <= 0.0001 {
		return [3]float32{-1, -1, -1}
	}
	return [3]float32{float32(clip[0]/clip[3]*0.5) + 0.5, 0.5 - float32(clip[1]/clip[3]*0.5), float32(clip[2]/clip[3]*0.5) + 0.5}
}

func (t *reflectionTrace) behind(p, s [3]float32) float32 {
	depth := t.depthAt(int(math.Floor(float64(s[0]*float32(t.depth.width)))), int(math.Floor(float64(s[1]*float32(t.depth.height)))))
	if depth >= 0.99999 {
		return -1
	}
	return t.viewPosition(s[0], s[1], depth)[2] - p[2]
}

// surfaceStep is the CPU copy of the one in the shader.
func (t *depthSurface) surfaceStep(x, y, dx, dy int, p [3]float32) [3]float32 {
	neighbor := func(dx, dy int) [3]float32 {
		return t.viewPosition((float32(x+dx)+0.5)/float32(t.depth.width), (float32(y+dy)+0.5)/float32(t.depth.height), t.depthAt(x+dx, y+dy))
	}
	outside := func(x, y int) bool { return x < 0 || y < 0 || x >= t.depth.width || y >= t.depth.height }
	depth, before, after := t.depthAt(x, y), t.depthAt(x-dx, y-dy), t.depthAt(x+dx, y+dy)
	bendA := absf(float32(2*before) - t.depthAt(x-2*dx, y-2*dy) - depth)
	bendB := absf(float32(2*after) - t.depthAt(x+2*dx, y+2*dy) - depth)
	ahead := bendB < bendA
	if absf(bendA-bendB) <= float32(0.2*max(bendA, bendB)) {
		ahead = absf(after-depth) < absf(before-depth)
	}
	if outside(x-dx, y-dy) {
		ahead = true
	} else if outside(x+dx, y+dy) {
		ahead = false
	}
	if ahead {
		return subVec3(neighbor(dx, dy), p)
	}
	return subVec3(p, neighbor(-dx, -dy))
}

func (t *depthSurface) depthNormal(x, y int, p [3]float32) [3]float32 {
	n := crossVec3(t.surfaceStep(x, y, 1, 0, p), t.surfaceStep(x, y, 0, -1, p))
	size := float32(math.Sqrt(float64(dotVec3(n, n))))
	if size < 1e-6 {
		return [3]float32{0, 0, 1}
	}
	if dotVec3(n, p) > 0 {
		size = -size
	}
	return [3]float32{n[0] / size, n[1] / size, n[2] / size}
}

func along(start, ray [3]float32, t float32) [3]float32 {
	return [3]float32{start[0] + float32(ray[0]*t), start[1] + float32(ray[1]*t), start[2] + float32(ray[2]*t)}
}

func fractional(v float32) float32 { return v - float32(math.Floor(float64(v))) }

func (t *reflectionTrace) pixel(x, y int) [4]float32 {
	depth := t.depthAt(x, y)
	if depth >= 0.99999 {
		return [4]float32{}
	}
	fx, fy := float32(x)+0.5, float32(y)+0.5
	p := t.viewPosition(fx/float32(t.depth.width), fy/float32(t.depth.height), depth)
	roughness := float32(0.2)
	var n [3]float32
	if t.flags[0] > 0.5 {
		s := readTextureHalf(t.normals, 0, x, y)
		roughness = s[3]
		world := mulMat4Vec4(t.view, [4]float32{float32(s[0]*2) - 1, float32(s[1]*2) - 1, float32(s[2]*2) - 1, 0})
		n = [3]float32{world[0], world[1], world[2]}
	} else {
		n = t.depthNormal(x, y, p)
	}
	if roughness >= t.limits[2] || dotVec3(n, n) < 1e-12 {
		return [4]float32{}
	}
	n = normalize3(n)
	eye := [3]float32{0, 0, -1}
	if absf(t.proj[11]) > 0.5 {
		eye = normalize3(p)
	}
	mirrored := normalize3(along(eye, n, float32(-2*dotVec3(eye, n))))
	if mirrored[2] >= 0.45 {
		return [4]float32{}
	}
	shift := float32(t.steps[3] * 7)
	noise := fractional(float32(52.9829189 * fractional(float32((fx+shift)*0.06711056)+float32((fy+shift)*0.00583715))))
	angle := float32(0.22 * roughness * roughness * float32(math.Sqrt(float64(noise))))
	phi := float64(float32(6.2831853 * fractional(noise+0.6180339)))
	helper := [3]float32{0, 0, 1}
	if absf(mirrored[2]) > 0.9 {
		helper = [3]float32{0, 1, 0}
	}
	side := normalize3(crossVec3(mirrored, helper))
	ray := along(mirrored, side, float32(angle*float32(det.Cos(phi))))
	ray = normalize3(along(ray, crossVec3(mirrored, side), float32(angle*float32(det.Sin(phi)))))
	start := along(p, n, 0.03)
	stride := t.limits[0] / t.steps[0]

	previous, visible := float32(0), true
	for i := range int(t.steps[0]) {
		at := float32(stride * (float32(i) + 0.5 + float32(0.5*noise)))
		point := along(start, ray, at)
		s := t.project(point)
		if min(s[0], s[1], s[2]) < 0 || max(s[0], s[1], s[2]) > 1 {
			break
		}
		gap := t.behind(point, s)
		if gap > 0 && visible {
			low, high, hit := previous, at, s
			for range int(t.steps[1]) {
				middle := float32(0.5 * (low + high))
				there := along(start, ray, middle)
				if seen := t.project(there); t.behind(there, seen) >= 0 {
					high, hit = middle, seen
				} else {
					low = middle
				}
			}
			if t.behind(along(start, ray, high), hit) < t.limits[1] {
				facing := 1 - clamp01f(-dotVec3(n, eye))
				square := float32(facing * facing)
				trust := smoothstep(0, max(t.steps[2], 0.01), min(hit[0], 1-hit[0], hit[1], 1-hit[1]))
				trust = float32(trust * (1 - smoothstep(float32(t.limits[0]*0.65), t.limits[0], high)))
				trust = float32(trust * (0.04 + float32(0.96*square*square*facing)))
				trust = float32(trust * (1 - smoothstep(float32(t.limits[2]*0.7), max(t.limits[2], 0.05), roughness)))
				trust = float32(trust * (1 - smoothstep(0.15, 0.45, mirrored[2])))
				return [4]float32{hit[0], hit[1], roughness, clamp01f(trust)}
			}
		}
		visible, previous = gap <= 0, at
	}
	return [4]float32{}
}

// newReflectionFragment is the CPU copy of reflectionResolveWGSL.
func newReflectionFragment(bg *BindGroup, dst postTarget) postFragment {
	src, hits := postBindTexture(bg, 0), postBindTexture(bg, 2)
	if src == nil || hits == nil {
		return nil
	}
	limits := postBindVec4At(bg, 3, 192)
	center := newPostSampler(src, dst)
	taps := center.filtered()
	return func(uv [2]float32) [3]float32 {
		base := center.at(uv)
		hit := readTextureHalf(hits, 0, int(uv[0]*float32(hits.width)), int(uv[1]*float32(hits.height)))
		if hit[3] <= 0.001 {
			return base
		}
		reach := float32(clampRange(float32(hit[2]*hit[2]*limits[2]*22), 0, 12) * 0.7)
		dx, dy := reach/float32(src.width), reach/float32(src.height)
		var sum [3]float32
		total := float32(0)
		for i, at := range [5][2]float32{{0, 0}, {dx, dy}, {-dx, dy}, {dx, -dy}, {-dx, -dy}} {
			tap := taps.at([2]float32{clamp01f(hit[0] + at[0]), clamp01f(hit[1] + at[1])})
			weight := float32(1)
			if i == 0 {
				weight = 2
			}
			weight /= 1 + float32(max(tap[0], 0)*0.2126) + float32(max(tap[1], 0)*0.7152) + float32(max(tap[2], 0)*0.0722)
			for c := range sum {
				sum[c] += float32(max(tap[c], 0) * weight)
			}
			total += weight
		}
		share := clampRange(float32(hit[3]*limits[3]), 0, 0.95)
		for c := range base {
			base[c] = mix(base[c], sum[c]/total, share)
		}
		return base
	}
}
