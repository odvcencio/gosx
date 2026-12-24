package headless

import "math"

// newSharpen is the CPU copy of sharpenWGSL in render/bundle.
func newSharpen(bg *BindGroup, dst postTarget) postFragment {
	source, settings := postBindTexture(bg, 0), postBindVec4At(bg, 1, 0)
	if source == nil {
		return nil
	}
	limit := clampRange(0.25-float32(0.18*settings[1]), 0.04, 0.25)
	return func(uv [2]float32) [3]float32 {
		x, y := int(uv[0]*float32(dst.w)), int(uv[1]*float32(dst.h))
		whole := postTexelRGB(source, x, y)
		scale := max(1, whole[0], whole[1], whole[2])
		at := func(dx, dy int) [3]float32 {
			color := postTexelRGB(source, x+dx, y+dy)
			for i := range color {
				color[i] = clampRange(color[i]/scale, 0, 1)
			}
			return color
		}
		color, up, down, left, right := at(0, 0), at(0, -1), at(0, 1), at(-1, 0), at(1, 0)
		room := float32(1)
		for i := range color {
			low, high := min(up[i], down[i], left[i], right[i]), max(up[i], down[i], left[i], right[i])
			room = min(room, min(low, color[i])/max(float32(4*high), 1e-4), (1-max(high, color[i]))/max(float32(4*(1-low)), 1e-4))
		}
		weight := clampRange(float32(max(-limit, -room)*settings[0]), -0.24, 0)
		for i := range color {
			sharp := (color[i] + float32(weight*(up[i]+down[i]+left[i]+right[i]))) / (1 + float32(4*weight))
			color[i] = max(float32(sharp*scale), 0)
		}
		return color
	}
}

// newGrain is the CPU copy of grainWGSL in render/bundle.
func newGrain(bg *BindGroup, dst postTarget) postFragment {
	source, intensity := postBindTexture(bg, 0), postBindVec4At(bg, 1, 0)[0]
	if source == nil {
		return nil
	}
	return func(uv [2]float32) [3]float32 {
		x, y := int(uv[0]*float32(dst.w)), int(uv[1]*float32(dst.h))
		color := postTexelRGB(source, x, y)
		noise := occlusionNoise(float32(x)+0.5, float32(y)+0.5, 0) - 0.5
		luma := max(dotVec3(color, [3]float32{0.2126, 0.7152, 0.0722}), 0)
		more := float32(float32(noise*intensity) * (0.4 + float32(0.6*float32(math.Sqrt(float64(luma))))))
		for i := range color {
			color[i] = max(color[i]+more, 0) + noise/255
		}
		return color
	}
}
