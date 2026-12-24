package headless

import (
	"math"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/gpu"
)

// resolveTemporal is the CPU copy of temporalResolveWGSL in render/bundle. It
// reports false when an input is missing.
func (r *RenderPassEncoder) resolveTemporal(dst postTarget) bool {
	color, depth, history := postBindTexture(r.bindGroup, 0), postBindTexture(r.bindGroup, 1), postBindTexture(r.bindGroup, 2)
	if color == nil || depth == nil || history == nil || dst.tex == nil || dst.tex.format != gpu.FormatRGBA16Float {
		return false
	}
	var rows [10][4]float32
	for i := range rows {
		rows[i] = postBindVec4At(r.bindGroup, 4, i*16)
	}
	t := temporalResolve{color: color, depth: depth, history: history, vectors: postBindTexture(r.bindGroup, 5), w: dst.w, h: dst.h,
		inverseW: rows[4], current: rows[5], previous: rows[6], jitter: rows[7], params: rows[8]}
	copy(t.toPrevious[:], rows[:4])
	for y := range dst.h {
		for x := range dst.w {
			writeTextureHalf(dst.tex, -1, x, y, t.pixel(x, y))
		}
	}
	return true
}

type temporalResolve struct {
	color, depth, history, vectors              *Texture
	w, h                                        int
	toPrevious                                  [4][4]float32 // columns
	inverseW, current, previous, jitter, params [4]float32
}

func toYCoCg(c [3]float32) [3]float32 {
	return [3]float32{
		float32(c[0]*0.25) + float32(c[1]*0.5) + float32(c[2]*0.25),
		float32(c[0]*0.5) - float32(c[2]*0.5),
		float32(c[1]*0.5) - float32(c[0]*0.25) - float32(c[2]*0.25),
	}
}

func fromYCoCg(c [3]float32) [3]float32 {
	return [3]float32{c[0] + c[1] - c[2], c[0] + c[2], c[0] - c[1] - c[2]}
}

func (t *temporalResolve) clip(x, y int, depth float32) [4]float32 {
	u, v := (float32(x)+0.5)/float32(t.w), (float32(y)+0.5)/float32(t.h)
	return [4]float32{float32(u*2) - 1, 1 - float32(v*2), float32(depth*2) - 1, 1}
}

func (t *temporalResolve) distance(clip, row [4]float32) float32 {
	return clampRange(dot4(row, clip)/dot4(t.inverseW, clip), 0, 60000)
}

func dot4(a, b [4]float32) float32 {
	return float32(a[0]*b[0]) + float32(a[1]*b[1]) + float32(a[2]*b[2]) + float32(a[3]*b[3])
}

func (t *temporalResolve) pixel(x, y int) [4]float32 {
	color := postTexelRGB(t.color, x, y)
	nearDepth, farDepth := float32(2), float32(-1)
	near, far := [2]int{x, y}, [2]int{x, y}
	low, high := [3]float32{1e20, 1e20, 1e20}, [3]float32{-1e20, -1e20, -1e20}
	var mean, square [3]float32
	for dy := -1; dy <= 1; dy++ {
		for dx := -1; dx <= 1; dx++ {
			at := [2]int{clampIndex(x+dx, t.w), clampIndex(y+dy, t.h)}
			depth := readDepth(t.depth, 0, at[0], at[1])
			if depth < nearDepth {
				nearDepth, near = depth, at
			}
			if depth > farDepth {
				farDepth, far = depth, at
			}
			c := toYCoCg(postTexelRGB(t.color, at[0], at[1]))
			for i, v := range c {
				low[i], high[i] = min(low[i], v), max(high[i], v)
				mean[i] += v / 9
				square[i] += float32(v*v) / 9
			}
		}
	}
	nearClip := t.clip(near[0], near[1], nearDepth)
	nearest := t.distance(nearClip, t.current)
	fresh := [4]float32{color[0], color[1], color[2], nearest}
	if t.params[3] < 0.5 {
		return fresh
	}

	w, h := float32(t.w), float32(t.h)
	var vector [4]float32
	covered := false
	if t.jitter[2] > 0.5 && t.vectors != nil {
		vector = readTextureHalf(t.vectors, 0, near[0], near[1])
		covered = readTextureHalf(t.vectors, 0, x, y)[3] < 0
	}
	way, expected := [2]float32{vector[0], vector[1]}, vector[3]
	if expected <= 0 || absf(vector[2]-nearest) > float32(0.02*nearest)+0.02 {
		var previous [4]float32
		for column, value := range nearClip {
			for i := range previous {
				previous[i] += float32(t.toPrevious[column][i] * value)
			}
		}
		if previous[3]/dot4(t.inverseW, nearClip) <= 0 {
			return fresh
		}
		way = [2]float32{
			float32(previous[0]/previous[3]*0.5) + 0.5 - (float32(near[0])+0.5)/w,
			0.5 - float32(previous[1]/previous[3]*0.5) - (float32(near[1])+0.5)/h,
		}
		expected = t.distance(nearClip, t.previous)
	}
	u := (float32(x)+0.5)/w + way[0] + t.jitter[0]
	v := (float32(y)+0.5)/h + way[1] + t.jitter[1]
	if u < 0 || v < 0 || u > 1 || v > 1 {
		return fresh
	}

	baseX := int(math.Floor(float64(float32(u*w) - 0.5)))
	baseY := int(math.Floor(float64(float32(v*h) - 0.5)))
	closest, farthest := float32(1e20), float32(0)
	for i := range 4 {
		old := readTextureHalf(t.history, 0, clampIndex(baseX+i%2, t.w), clampIndex(baseY+i/2, t.h))[3]
		closest, farthest = min(closest, old), max(farthest, old)
	}
	slack := float32(max(t.params[2], 0.001) * max(expected, 1))
	if expected < closest-slack || expected > farthest+slack {
		return fresh
	}

	old := toYCoCg(samplePostRGB(t.history, [2]float32{u, v}))
	for i := range old {
		sigma := float32(float32(math.Sqrt(float64(max(square[i]-float32(mean[i]*mean[i]), 0)))) * t.params[1])
		old[i] = min(max(old[i], max(low[i], mean[i]-sigma)), min(high[i], mean[i]+sigma))
	}
	motionX, motionY := float32(u*w)-(float32(x)+0.5), float32(v*h)-(float32(y)+0.5)
	motion := math.Sqrt(float64(float32(motionX*motionX) + float32(motionY*motionY)))
	weight := float32(t.params[0] * float32(det.Exp(float64(-0.05*motion))))
	if t.distance(t.clip(far[0], far[1], farDepth), t.current) <= float32(nearest*1.05) {
		weight /= 1 + float32(absf(old[0]-toYCoCg(color)[0])*8)
	}
	if covered {
		weight = float32(weight * 0.15)
	}
	kept := fromYCoCg(old)
	return [4]float32{mix(color[0], kept[0], weight), mix(color[1], kept[1], weight), mix(color[2], kept[2], weight), nearest}
}
