package headless

import "m31labs.dev/gosx/det"

// newRayTrace is the CPU copy of rayTraceWGSL in render/bundle.
func newRayTrace(bg *BindGroup, dst postTarget) postFragment {
	depth := postBindTexture(bg, 0)
	if depth == nil {
		return nil
	}
	surface := depthSurface{depth: depth}
	sun, color := postBindVec4At(bg, 1, 0), postBindVec4At(bg, 1, 16)
	w, h := float32(depth.width), float32(depth.height)
	steps, reach := int(color[3]), sun[2]/max(color[3], 1)
	return func(uv [2]float32) [3]float32 {
		px, py := float32(uv[0]*float32(dst.w)), float32(uv[1]*float32(dst.h))
		dx, dy := float32((uv[0]-sun[0])*reach), float32((uv[1]-sun[1])*reach)
		start := 0.5 + float32(occlusionNoise(px, py, 0)*0.25)
		x, y := uv[0]-float32(dx*start), uv[1]-float32(dy*start)
		weight, sum, total := float32(1), float32(0), float32(0)
		for range min(steps, 64) {
			if x > 0 && y > 0 && x < 1 && y < 1 && surface.depthAt(int(x*w), int(y*h)) >= 0.999999 {
				ax, ay := x-sun[0], y-sun[1]
				sum += float32(weight * float32(det.Exp(-float64(float32(ax*ax)+float32(ay*ay))/0.012)))
			}
			total += weight
			weight = float32(weight * sun[3])
			x, y = x-dx, y-dy
		}
		return limitLight(scaleVec3([3]float32{color[0], color[1], color[2]}, sum/max(total, 1e-3)))
	}
}

// newRayAdd is the CPU copy of rayAddWGSL in render/bundle.
func newRayAdd(bg *BindGroup, dst postTarget) postFragment {
	source, shafts := postBindTexture(bg, 0), postBindTexture(bg, 1)
	if source == nil || shafts == nil {
		return nil
	}
	colors, light := newPostSampler(source, dst), newPostSampler(shafts, dst).filtered()
	return func(uv [2]float32) [3]float32 {
		color, more := colors.at(uv), light.at(uv)
		return limitLight([3]float32{color[0] + more[0], color[1] + more[1], color[2] + more[2]})
	}
}
