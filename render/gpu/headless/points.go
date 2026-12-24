package headless

import (
	"encoding/binary"
	"math"

	"m31labs.dev/gosx/det"
)

// pointCloud holds the uniforms of pointsWGSL in render/bundle/points.go.
type pointCloud struct {
	viewProj, view          [16]float32
	viewport, params, fog   [4]float32
	attenuation, focus, gas bool
}

// rasterizePoints is the CPU copy of pointsWGSL in render/bundle/points.go.
func (r *RenderPassEncoder) rasterizePoints(instanceCount, firstInstance int) {
	target, ok := r.colorRasterTarget()
	group, records := r.bindGroups[0], r.vertexBuffers[0]
	if !ok || group == nil || records == nil || len(group.desc.Entries) == 0 {
		return
	}
	uniform, ok := group.desc.Entries[0].Buffer.(*Buffer)
	if !ok || uniform == nil || len(uniform.data) < 192 {
		return
	}
	style := binary.LittleEndian.Uint32(uniform.data[156:])
	cloud := pointCloud{
		viewProj: readMat4At(uniform, 0), view: readMat4At(uniform, 64),
		viewport: readVec4At(uniform.data, 128), params: readVec4At(uniform.data, 160), fog: readVec4At(uniform.data, 176),
		attenuation: binary.LittleEndian.Uint32(uniform.data[152:]) != 0, focus: style == 1, gas: style == 2,
	}
	for i := firstInstance; i < firstInstance+instanceCount && (i+1)*32 <= len(records.data); i++ {
		at, color := readVec4At(records.data, i*32), readVec4At(records.data, i*32+16)
		cloud.draw(target, [3]float32{at[0], at[1], at[2]}, at[3], color)
	}
}

func (c *pointCloud) draw(target rasterTarget, position [3]float32, rawSize float32, color [4]float32) {
	x, y, depth, ok := projectClip(transformToClip(c.viewProj, position), target.width, target.height)
	if !ok || pointOutsideClip(depth) {
		return
	}
	viewPos := transformToClip(c.view, position)
	size := c.pixelSize(rawSize, -viewPos[2])
	fog := float32(1)
	if c.params[1] != 0 {
		square := float32(viewPos[0]*viewPos[0]) + float32(viewPos[1]*viewPos[1]) + float32(viewPos[2]*viewPos[2])
		fog = clamp01f(float32(det.Exp(-float64(float64(c.params[2]) * float64(c.params[2]) * float64(square)))))
	}
	color[3] = float32(color[3] * c.params[0])
	// A pixel belongs to the square when its center lies in it. The left and the
	// top edge count, the others do not.
	left, top := float64(x)-float64(size)/2, float64(y)-float64(size)/2
	span := func(low float64, limit int) (int, int) {
		return int(math.Max(0, math.Ceil(low-0.5))), int(math.Min(float64(limit), math.Ceil(low+float64(size)-0.5)))
	}
	x0, x1 := span(left, target.width)
	y0, y1 := span(top, target.height)
	for py := y0; py < y1; py++ {
		for px := x0; px < x1; px++ {
			if !depthPasses(target, px, py, depth) {
				continue
			}
			u, v := float32((float64(px)+0.5-left)/float64(size))-0.5, 0.5-float32((float64(py)+0.5-top)/float64(size))
			out, ok := c.shade(color, u, v, size, fog)
			if !ok {
				continue
			}
			writeRasterColor(target, px, py, out)
			if target.id != nil {
				writeTextureUint32(target.id, target.idLayer, px, py, 0)
			}
			if target.depthWrite {
				writeDepth(target.depth, target.depthLayer, px, py, ndcToDepth(depth))
			}
		}
	}
}

// decodeSRGBChannel is the inverse of encodeSRGBChannel.
func decodeSRGBChannel(v float32) float32 {
	if v <= 0.04045 {
		return v / 12.92
	}
	return float32(det.Pow(float64((v+0.055)/1.055), 2.4))
}

func (c *pointCloud) pixelSize(rawSize, distance float32) float32 {
	size := max(rawSize, 1)
	if c.attenuation {
		size = max(float32(rawSize*float32(c.viewport[1]*0.5))/max(distance, 0.001), 1)
	}
	if c.fog[3] > 0 {
		size = max(size, c.fog[3])
	}
	if c.params[3] > 0 {
		size = min(size, c.params[3])
	}
	return size
}

// shade returns false for a pixel that the shader discards. The offsets u and v
// from the center of the point run from -0.5 to 0.5.
func (c *pointCloud) shade(color [4]float32, u, v, size, fog float32) ([4]float32, bool) {
	radial := float32(det.Hypot(float64(u), float64(v)))
	alpha := color[3]
	switch {
	case c.focus:
		absU, absV := float32(math.Abs(float64(u))), float32(math.Abs(float64(v)))
		focus := clamp01f((size - 1) / 10)
		coreRadius := mix(0.49, 0.18, focus)
		core := 1 - smoothstep(coreRadius, coreRadius+0.05, max(absU, absV))
		halo := float32((1 - smoothstep(0.12, 0.72, radial)) * focus)
		streak := float32(max(1-smoothstep(0.02, 0.16, absU), 1-smoothstep(0.02, 0.16, absV)) * focus)
		alpha = float32(alpha * clamp01f(core+float32(halo*0.5)+float32(streak*0.2)))
		white := min(float32(focus*0.22)+float32(core*focus*0.28), 0.4)
		for i := range 3 {
			color[i] = mix(color[i], 1, white)
		}
	case c.gas:
		radial = float32(radial * 2)
		if radial > 1 {
			return color, false
		}
		falloff := mix(4.2, 3.2, clamp01f((size-4)/48))
		core := float32(det.Exp(-float64(float32(radial * radial * falloff))))
		alpha = float32(alpha * float32(core*(1-smoothstep(0.78, 1, radial))))
	}
	if alpha <= 0.003 {
		return color, false
	}
	for i := range 3 {
		if c.params[1] != 0 {
			color[i] = mix(c.fog[i], color[i], fog)
		}
		if c.viewport[2] > 0.5 {
			color[i] = decodeSRGBChannel(color[i])
		}
	}
	color[3] = alpha
	return color, true
}
