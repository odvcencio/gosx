package headless

import (
	"math"

	"m31labs.dev/gosx/det"
)

// rasterizeSprite is the CPU copy of spritesWGSL in render/bundle/sprites.go.
func (r *RenderPassEncoder) rasterizeSprite(instanceCount, firstInstance int) {
	target, ok := r.colorRasterTarget()
	group, records := r.bindGroups[0], r.vertexBuffers[0]
	if !ok || group == nil || records == nil || len(group.desc.Entries) == 0 {
		return
	}
	image := boundTexture(group.desc.Entries[0])
	if image.tex == nil {
		return
	}
	for i := firstInstance; i < firstInstance+instanceCount && (i+1)*48 <= len(records.data); i++ {
		drawSprite(target, image.tex, readVec4At(records.data, i*48), readVec4At(records.data, i*48+16), readVec4At(records.data, i*48+32))
	}
}

func drawSprite(target rasterTarget, image *Texture, rect, part, look [4]float32) {
	halfW, halfH := float64(target.width)/2, float64(target.height)/2
	left, right := float64(float64(rect[0]+1)*halfW), float64(float64(rect[2]+1)*halfW)
	top, bottom := float64(float64(1-rect[1])*halfH), float64(float64(1-rect[3])*halfH)
	if !(right > left && bottom > top) {
		return
	}
	// The step through the image from one pixel to the next picks the mip level,
	// as on a GPU.
	stepU, stepV := float64(part[2]-part[0])/(right-left), float64(part[3]-part[1])/(bottom-top)
	texels := max(math.Abs(float64(stepU*float64(image.width))), math.Abs(float64(stepV*float64(image.height))))
	lod := float32(0)
	if texels > 1 {
		lod = min(float32(det.Log2(texels)), float32(image.mipLevels-1))
	}
	// A pixel belongs to the rectangle when its center lies in it.
	first := func(edge float64) int { return int(math.Max(0, math.Ceil(edge-0.5))) }
	x1, y1 := min(target.width, first(right)), min(target.height, first(bottom))
	for y := first(top); y < y1; y++ {
		v := float32(float64(part[1]) + float64((float64(y)+0.5-top)*stepV))
		for x := first(left); x < x1; x++ {
			u := float32(float64(part[0]) + float64((float64(x)+0.5-left)*stepU))
			color := sampleSprite(image, u, v, lod)
			if color[3] <= 0 {
				continue
			}
			for c := range 3 {
				if look[1]+look[2] > 0 {
					straight := clamp01f(color[c] / color[3])
					if look[1] > 0.5 {
						straight = decodeSRGBChannel(straight)
					}
					color[c] = float32(straight * color[3])
				}
				color[c] = float32(color[c] * look[0])
			}
			color[3] = float32(color[3] * look[0])
			writeRasterColor(target, x, y, color)
		}
	}
}

// sampleSprite reads an image with linear filters between texels and mip levels.
func sampleSprite(image *Texture, u, v, lod float32) [4]float32 {
	level := int(lod)
	color := sampleSpriteLevel(image, u, v, level)
	if t := lod - float32(level); t > 0 {
		next := sampleSpriteLevel(image, u, v, level+1)
		for i := range color {
			color[i] = mix(color[i], next[i], t)
		}
	}
	return color
}

func sampleSpriteLevel(image *Texture, u, v float32, level int) [4]float32 {
	width, height := mipSize(image.width, image.height, level)
	x, y := float32(u*float32(width))-0.5, float32(v*float32(height))-0.5
	x0, y0 := math.Floor(float64(x)), math.Floor(float64(y))
	tx, ty := x-float32(x0), y-float32(y0)
	texel := func(dx, dy int) [4]float32 {
		c, _ := image.SampleTexelFloat32(level, 0, clampIndex(int(x0)+dx, width), clampIndex(int(y0)+dy, height))
		if isSRGBFormat(image.format) {
			c[0], c[1], c[2] = decodeSRGBChannel(c[0]), decodeSRGBChannel(c[1]), decodeSRGBChannel(c[2])
		}
		return c
	}
	c00, c10, c01, c11 := texel(0, 0), texel(1, 0), texel(0, 1), texel(1, 1)
	var out [4]float32
	for i := range out {
		out[i] = mix(mix(c00[i], c10[i], tx), mix(c01[i], c11[i], tx), ty)
	}
	return out
}
