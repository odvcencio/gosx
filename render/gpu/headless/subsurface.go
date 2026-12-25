package headless

import "m31labs.dev/gosx/det"

// subsurfaceStrength mirrors fs_subsurface in litWGSL.
func (m *materialState) subsurfaceStrength() [4]float32 {
	if m.look&lookUnlit != 0 {
		return [4]float32{3: 1}
	}
	return [4]float32{float32(m.subsurface) / 255, 0, 0, 1}
}

// newSubsurface is the CPU copy of subsurfaceWGSL in render/bundle.
func newSubsurface(bg *BindGroup, dst postTarget) postFragment {
	src, depths, strengths := postBindTexture(bg, 0), postBindTexture(bg, 2), postBindTexture(bg, 3)
	if src == nil || depths == nil || strengths == nil {
		return nil
	}
	setup := postBindVec4At(bg, 4, 0)
	kernel := make([][4]float32, int(clampRange(setup[3], 0, 15)))
	for i := range kernel {
		kernel[i] = postBindVec4At(bg, 4, 16+i*16)
	}
	distanceOf := func(depth float32) float32 { return 0.1 / max(1-depth, 1e-4) }
	center := newPostSampler(src, dst)
	taps := center.filtered()
	w, h := float32(src.width), float32(src.height)
	return func(uv [2]float32) [3]float32 {
		color := center.at(uv)
		x, y := int(uv[0]*w), int(uv[1]*h)
		strength := float32(readTextureRGBA(strengths, 0, x, y).R) / 255
		depth := readDepth(depths, 0, x, y)
		if strength <= 0.001 || depth >= 0.99999 {
			return color
		}
		z := distanceOf(depth)
		reach := clampRange(float32(setup[2]*strength*4)/max(z, 0.2), 0.25, 24)
		var sum, total [3]float32
		for _, k := range kernel {
			at := [2]float32{clamp01f(uv[0] + float32(setup[0]/w*reach*k[3])), clamp01f(uv[1] + float32(setup[1]/h*reach*k[3]))}
			tx, ty := clampIndex(int(at[0]*w), src.width), clampIndex(int(at[1]*h), src.height)
			there := float32(readTextureRGBA(strengths, 0, tx, ty).R) / 255
			if there <= 0 {
				continue
			}
			depthThere := readDepth(depths, 0, tx, ty)
			same := float32(det.Exp(float64(-absf(z-distanceOf(depthThere)) / max(z, 0.2) * 250)))
			behind := float32(max(depthThere-depth, 0)*250) / max(there, 0.05)
			light := taps.at(at)
			for c, fades := range [3]float32{1.8, 4.5, 9} {
				through := float32(det.Exp(float64(float32(-behind * fades))))
				sum[c] += float32(mix(float32(color[c]*through), light[c], same) * k[c])
				total[c] += max(k[c], 1e-5)
			}
		}
		for c := range color {
			color[c] = max(sum[c]/max(total[c], 1e-4), 0)
		}
		return color
	}
}
