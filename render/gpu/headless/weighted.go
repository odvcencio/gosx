package headless

import (
	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/gpu"
)

// weightedProgram is the CPU copy of fs_weighted in render/bundle. It adds up the
// weighted colors in the first target and multiplies what the surfaces let through
// in this one.
type weightedProgram struct{ through rasterTarget }

func (r *RenderPassEncoder) weighted(target rasterTarget) *weightedProgram {
	if len(r.desc.ColorAttachments) < 3 || len(r.pipeline.desc.Fragment.Targets) < 3 {
		return nil
	}
	view, ok := r.desc.ColorAttachments[2].View.(*TextureView)
	if !ok || view == nil || view.owner == nil {
		return nil
	}
	return &weightedProgram{through: rasterTarget{
		tex: view.owner, texLayer: view.layer, blend: r.pipeline.desc.Fragment.Targets[2].Blend,
		writeMask: gpu.ColorWriteAll, width: target.width, height: target.height,
	}}
}

// weigh stores what a surface lets through and returns its weighted color.
func (p *weightedProgram) weigh(l *sceneLighting, x, y int, color [4]float32, world [3]float32) [4]float32 {
	a := color[3]
	writeRasterColor(p.through, x, y, [4]float32{a, a, a, a})
	away := [3]float32{world[0] - l.cameraPos[0], world[1] - l.cameraPos[1], world[2] - l.cameraPos[2]}
	far := clamp01f(float32(float32(length3(away)*l.staticParams[3]) * 0.01))
	solid := min(1, float32(a*10)) + 0.01
	near := float32(det.Pow(float64(max(0.05, 1-float32(far*0.9))), float64(l.staticParams[2])))
	weight := float32(float32(solid*solid) * float32(solid*a))
	weight = min(max(float32(float32(weight*10000)*near), 0.01), min(3000, 16000/max(color[0], color[1], color[2], 1)))
	return [4]float32{float32(color[0] * weight), float32(color[1] * weight), float32(color[2] * weight), float32(a * weight)}
}

// layWeightedOver is the CPU copy of weightedOverWGSL in render/bundle.
func (r *RenderPassEncoder) layWeightedOver(dst postTarget) bool {
	sums, through := postBindTexture(r.bindGroup, 0), postBindTexture(r.bindGroup, 1)
	blend := firstColorBlend(r.pipeline)
	if sums == nil || through == nil || dst.tex == nil || blend == nil {
		return false
	}
	opacity := postBindVec4At(r.bindGroup, 2, 0)[0]
	target := rasterTarget{tex: dst.tex, texLayer: -1, blend: blend, writeMask: gpu.ColorWriteAll, width: dst.w, height: dst.h}
	for y := range dst.h {
		for x := range dst.w {
			sum := readTextureHalf(sums, -1, x, y)
			passed := float32(readTextureRGBA(through, -1, x, y).R) / 255
			if passed >= 0.9999 || sum[3] <= 1e-5 {
				continue
			}
			for i := range sum {
				sum[i] = min(max(sum[i], 0), 65000)
			}
			writeRasterColor(target, x, y, [4]float32{sum[0] / sum[3], sum[1] / sum[3], sum[2] / sum[3], float32((1 - passed) * opacity)})
		}
	}
	return true
}
