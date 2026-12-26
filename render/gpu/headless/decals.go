package headless

import (
	"math"

	"m31labs.dev/gosx/det"
)

// decalPass is the CPU copy of decalsWGSL in render/bundle/decals.go.
type decalPass struct {
	depth                                     *Texture
	viewProj, inverse                         [16]float32
	eye, toSun, sun, ambient                  [4]float32
	fade, surface, emissive, color            [4]float32
	albedoMap, normalMap, roughMap, emitImage *Texture
}

type decalInstance struct {
	axes, scaled [3][3]float32 // unit edges, and edges divided by their squared length
	center       [3]float32
	cell, tint   [4]float32
}

func (r *RenderPassEncoder) rasterizeDecals(instanceCount, firstInstance int) {
	target, ok := r.colorRasterTarget()
	frame, look, records := r.bindGroups[0], r.bindGroups[1], r.vertexBuffers[0]
	if !ok || frame == nil || look == nil || records == nil {
		return
	}
	d := decalPass{
		depth: postBindTexture(frame, 1),
		eye:   postBindVec4At(frame, 0, 128), toSun: postBindVec4At(frame, 0, 144), sun: postBindVec4At(frame, 0, 160), ambient: postBindVec4At(frame, 0, 176),
		fade: postBindVec4At(look, 0, 0), surface: postBindVec4At(look, 0, 16), emissive: postBindVec4At(look, 0, 32), color: postBindVec4At(look, 0, 48),
		albedoMap: postBindTexture(look, 1), normalMap: postBindTexture(look, 2), roughMap: postBindTexture(look, 3), emitImage: postBindTexture(look, 4),
	}
	if d.depth == nil || d.albedoMap == nil || d.normalMap == nil || d.roughMap == nil || d.emitImage == nil {
		return
	}
	for i := range 4 {
		viewProj, inverse := postBindVec4At(frame, 0, i*16), postBindVec4At(frame, 0, 64+i*16)
		copy(d.viewProj[i*4:], viewProj[:])
		copy(d.inverse[i*4:], inverse[:])
	}
	for i := firstInstance; i < firstInstance+instanceCount && (i+1)*80 <= len(records.data); i++ {
		box := decalInstance{cell: readVec4At(records.data, i*80+48), tint: readVec4At(records.data, i*80+64)}
		var edges [3][3]float32
		for a := range 3 {
			row := readVec4At(records.data, i*80+a*16)
			edges[a] = [3]float32{row[0], row[1], row[2]}
			square := dotVec3(edges[a], edges[a])
			box.center[a] = row[3]
			box.axes[a] = normalize3(edges[a])
			box.scaled[a] = scaleVec3(edges[a], 1/square)
		}
		x0, y0, x1, y1 := d.bounds(box.center, edges, target.width, target.height)
		for y := y0; y < y1; y++ {
			for x := x0; x < x1; x++ {
				if color, painted := d.shade(&box, x, y); painted {
					writeRasterColor(target, x, y, color)
				}
			}
		}
	}
}

// bounds returns the pixels that the box can cover. It takes the whole picture when
// a corner lies behind the camera.
func (d *decalPass) bounds(center [3]float32, edges [3][3]float32, width, height int) (x0, y0, x1, y1 int) {
	left, top, right, bottom := math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(-1)
	for corner := range 8 {
		p := center
		for a := range 3 {
			side := float32(corner>>a&1) - 0.5
			p = along(p, edges[a], side)
		}
		clip := mulMat4Vec4(d.viewProj, [4]float32{p[0], p[1], p[2], 1})
		if clip[3] <= 1e-4 {
			return 0, 0, width, height
		}
		x := float64((float64(clip[0]/clip[3]) + 1) * float64(width) / 2)
		y := float64((1 - float64(clip[1]/clip[3])) * float64(height) / 2)
		left, right = min(left, x), max(right, x)
		top, bottom = min(top, y), max(bottom, y)
	}
	pixel := func(v float64, size int) int { return int(max(0, min(float64(size), v))) }
	return pixel(left, width), pixel(top, height), pixel(right+1, width), pixel(bottom+1, height)
}

func (d *decalPass) depthAt(x, y int) float32 {
	return readDepth(d.depth, 0, clampIndex(x, d.depth.width), clampIndex(y, d.depth.height))
}

func (d *decalPass) worldAt(x, y int, depth float32) [3]float32 {
	u, v := (float32(x)+0.5)/float32(d.depth.width), (float32(y)+0.5)/float32(d.depth.height)
	p := mulMat4Vec4(d.inverse, [4]float32{float32(u*2) - 1, 1 - float32(v*2), float32(depth*2) - 1, 1})
	return [3]float32{p[0] / p[3], p[1] / p[3], p[2] / p[3]}
}

func (d *decalPass) surfaceStep(x, y, dx, dy int, p [3]float32, depth float32) [3]float32 {
	before, after := d.depthAt(x-dx, y-dy), d.depthAt(x+dx, y+dy)
	hasBefore, hasAfter := before < 0.999999, after < 0.999999
	if !hasBefore {
		before = depth
	}
	if !hasAfter {
		after = depth
	}
	back := subVec3(p, d.worldAt(x-dx, y-dy, before))
	forth := subVec3(d.worldAt(x+dx, y+dy, after), p)
	if hasAfter && (!hasBefore || dotVec3(forth, forth) < dotVec3(back, back)) {
		return forth
	}
	return back
}

func (b *decalInstance) inBox(v [3]float32) [3]float32 {
	return [3]float32{dotVec3(b.scaled[0], v), dotVec3(b.scaled[1], v), dotVec3(b.scaled[2], v)}
}

func (d *decalPass) shade(box *decalInstance, x, y int) (out [4]float32, painted bool) {
	depth := d.depthAt(x, y)
	if depth >= 0.999999 {
		return out, false
	}
	p := d.worldAt(x, y, depth)
	at := box.inBox(subVec3(p, box.center))
	if max(absf(at[0]), absf(at[1]), absf(at[2])) > 0.5 {
		return out, false
	}
	dx, dy := d.surfaceStep(x, y, 1, 0, p, depth), d.surfaceStep(x, y, 0, 1, p, depth)
	toEye := subVec3([3]float32{d.eye[0], d.eye[1], d.eye[2]}, p)
	n := normalize3(crossVec3(dx, dy))
	if dotVec3(n, toEye) < 0 {
		n = scaleVec3(n, -1)
	}
	cover := smoothstep(d.fade[1], d.fade[0], dotVec3(n, box.axes[2]))
	for _, v := range at {
		cover = float32(cover * (1 - smoothstep(0.5-d.fade[2], 0.5, absf(v))))
	}
	stepX, stepY := box.inBox(dx), box.inBox(dy)
	uv, ddx, ddy := [2]float32{at[0] + 0.5, 0.5 - at[1]}, [2]float32{stepX[0], -stepX[1]}, [2]float32{stepY[0], -stepY[1]}
	for i, size := range [2]int{d.albedoMap.width, d.albedoMap.height} {
		inset := 0.5 / float32(size)
		uv[i] = min(max(float32(uv[i]*box.cell[2+i])+box.cell[i], box.cell[i]+inset), box.cell[i]+box.cell[2+i]-inset)
		ddx[i], ddy[i] = float32(ddx[i]*box.cell[2+i]), float32(ddy[i]*box.cell[2+i])
	}
	albedo := sampleGrad(d.albedoMap, uv, ddx, ddy)
	alpha := float32(float32(albedo[3]*box.tint[3]) * cover)
	if !(alpha > 0.002) {
		return out, false
	}
	var base [3]float32
	for c := range base {
		base[c] = float32(float32(albedo[c]*box.tint[c]) * d.color[c])
	}
	if d.color[3] > 0.5 {
		for c := range base {
			out[c] = mix(1, base[c], alpha)
		}
		return out, true
	}
	if d.surface[2] > 0.5 {
		tilt := sampleGrad(d.normalMap, uv, ddx, ddy)
		n = along(n, box.axes[0], float32((float32(tilt[0]*2)-1)*d.fade[3]))
		n = normalize3(along(n, box.axes[1], float32((float32(tilt[1]*2)-1)*d.fade[3])))
	}
	roughness := d.surface[0]
	if d.surface[3] > 0.5 {
		roughness = float32(roughness * sampleGrad(d.roughMap, uv, ddx, ddy)[1])
	}
	roughness = clampRange(roughness, 0.04, 1)
	toSun := [3]float32{d.toSun[0], d.toSun[1], d.toSun[2]}
	facing := max(dotVec3(n, toSun), 0)
	shine := float32(0)
	if facing > 0 {
		half := normalize3(along(toSun, normalize3(toEye), 1))
		power := 2/float64(float32(roughness*roughness)) - 2
		shine = float32(float32(float32(det.Pow(float64(max(dotVec3(n, half), 0)), power))*(1-roughness)) * 0.25)
	}
	glow := [4]float32{1, 1, 1, 1}
	if d.emissive[3] > 0.5 {
		glow = sampleGrad(d.emitImage, uv, ddx, ddy)
	}
	for c := range base {
		light := float32(base[c]*(d.ambient[c]+float32(d.sun[c]*facing))) + float32(d.sun[c]*shine) + float32(float32(glow[c]*d.emissive[c])*d.surface[1])
		out[c] = float32(min(light, maxLight) * alpha)
	}
	out[3] = alpha
	return out, true
}

// sampleGrad reads an image as textureSampleGrad does with up to four samples along
// the longer step.
func sampleGrad(image *Texture, uv, ddx, ddy [2]float32) [4]float32 {
	taps, step, lod := footprint(image, ddx, ddy)
	if taps == 1 {
		return sampleSprite(image, uv[0], uv[1], lod)
	}
	var out [4]float32
	for i := range taps {
		t := (float32(i)+0.5)/float32(taps) - 0.5
		color := sampleSprite(image, uv[0]+float32(step[0]*t), uv[1]+float32(step[1]*t), lod)
		for c := range out {
			out[c] += color[c] / float32(taps)
		}
	}
	return out
}

// footprint is how often and in which mip level an image has to be read for a pixel, and
// the way from the first reading to the last.
func footprint(image *Texture, ddx, ddy [2]float32) (taps int, step [2]float32, lod float32) {
	size := [2]float64{float64(image.width), float64(image.height)}
	length := func(d [2]float32) float64 {
		x, y := float64(float64(d[0])*size[0]), float64(float64(d[1])*size[1])
		return math.Sqrt(float64(x*x) + float64(y*y))
	}
	long, short := length(ddx), length(ddy)
	step = ddx
	if short > long {
		long, short, step = short, long, ddy
	}
	taps = int(min(4, math.Ceil(long/max(short, 1e-6))))
	if taps < 1 {
		taps = 1
	}
	if texels := max(short, long/4); texels > 1 {
		lod = min(float32(det.Log2(texels)), float32(image.mipLevels-1))
	}
	if long <= 1 {
		taps = 1
	}
	return taps, step, lod
}
