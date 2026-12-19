package headless

import (
	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/internal/litmaps"
	"math"
)

// surfaceFactors mirrors native-lit.wgsl. Packed ORM takes one bilinear fetch.
func (m *materialState) surfaceFactors(uv [2]float32) (roughness, metalness, ao float32) {
	roughness, metalness, ao = m.roughness, m.metalness, 1
	if m.mapFlags&litmaps.ORM != 0 {
		orm := m.roughMap.sampleRGB(uv)
		roughness = float32(roughness * orm[1])
		metalness = float32(metalness * orm[2])
		ao = mix(1, clamp01f(orm[0]), m.occlusionStrength)
	} else {
		if m.hasRoughMap {
			roughness = float32(roughness * m.roughMap.sampleRGB(uv)[1])
		}
		if m.hasMetalMap {
			metalness = float32(metalness * m.metalMap.sampleRGB(uv)[2])
		}
		if m.mapFlags&litmaps.Occlusion != 0 && m.occlusionStrength > 0 {
			ao = mix(1, clamp01f(m.occlusionMap.sampleRGB(uv)[0]), m.occlusionStrength)
		}
	}
	return clampRange(roughness, roughnessFloor, 1), clamp01f(metalness), ao
}

func (m *materialState) dielectricAt(uv [2]float32) ([3]float32, float32) {
	if m.mapFlags&(litmaps.SpecularIntensity|litmaps.SpecularColor) == 0 {
		return m.specularF0, m.specularF90
	}
	scale := float32(1)
	if m.mapFlags&litmaps.SpecularIntensity != 0 {
		scale = m.specIntensityMap.sampleAlpha(uv)
	}
	f0 := m.specularF0
	if m.mapFlags&litmaps.SpecularColor != 0 {
		tint := m.specColorMap.sampleTint(uv)
		if m.mapFlags&litmaps.SharedSpecular != 0 {
			scale = tint[3]
		}
		for i := range f0 {
			// The reserved emissive lanes carry F0 before clamping a tint.
			if tint[i] != 1 {
				f0[i] = float32(clamp01f(float32(m.emissive[i]*tint[i])) * m.specularF90)
			}
		}
	}
	return scaleVec3(f0, scale), float32(m.specularF90 * scale)
}

// An sRGB texture decodes before filtering. The intensity in alpha stays linear.
var tintLinear = func() (a [256]float32) {
	for i := range a {
		v := float64(i) / 255
		if v <= .04045 {
			a[i] = float32(v / 12.92)
		} else {
			a[i] = float32(det.Pow((v+.055)/1.055, 2.4))
		}
	}
	return
}()

func (b textureBinding) sampleTint(uv [2]float32) [4]float32 {
	t := b.tex
	if t == nil || t.width < 1 || t.height < 1 {
		return [4]float32{1, 1, 1, 1}
	}
	if !isSRGBFormat(t.format) {
		c := b.sampleRGB(uv)
		return [4]float32{c[0], c[1], c[2], b.sampleAlpha(uv)}
	}
	pixel := func(x, y int) [4]float32 {
		c := readTextureRGBA(t, b.layer, wrapTextureIndex(x, t.width), wrapTextureIndex(y, t.height))
		return [4]float32{tintLinear[c.R], tintLinear[c.G], tintLinear[c.B], float32(c.A) / 255}
	}
	if t.width == 1 && t.height == 1 {
		return pixel(0, 0)
	}
	x, y := float32(fract32(uv[0])*float32(t.width))-.5, float32(fract32(uv[1])*float32(t.height))-.5
	x0, y0 := int(math.Floor(float64(x))), int(math.Floor(float64(y)))
	tx, ty := x-float32(x0), y-float32(y0)
	c00, c10, c01, c11 := pixel(x0, y0), pixel(x0+1, y0), pixel(x0, y0+1), pixel(x0+1, y0+1)
	for i := range c00 {
		c00[i] = mix(mix(c00[i], c10[i], tx), mix(c01[i], c11[i], tx), ty)
	}
	return c00
}

func (f tangentFrame) axes(n [3]float32) (t, b [3]float32, ok bool) {
	if !f.valid {
		return
	}
	t = subVec3(f.tangent, scaleVec3(n, dotVec3(n, f.tangent)))
	if !(dotVec3(t, t) > 1e-12) {
		return
	}
	t = normalize3(t)
	b = normalize3(crossVec3(n, t))
	if f.flip {
		b = scaleVec3(b, -1)
	}
	return t, b, true
}

func (f fragment) surfaceDirection(v [3]float32) [3]float32 {
	n := normalize3(f.normal)
	t, b, ok := f.frame.axes(n)
	if !ok {
		return [3]float32{}
	}
	return [3]float32{dotVec3(t, v), dotVec3(b, v), dotVec3(n, v)}
}

func (m *materialState) depthAt(uv [2]float32) float32 {
	if m.mapFlags&litmaps.Height != 0 {
		return 1 - m.heightMap.sampleRGB(uv)[0]
	}
	return 1 - m.roughMap.sampleAlpha(uv)
}

// displace intersects the view ray with the relief, refining the first
// crossing before the opacity test or any material maps are sampled.
func (p *litProgram) displace(f *fragment) {
	m := &p.material
	v := f.surfaceDirection(normalize3(subVec3(p.lighting.cameraPos, f.world)))
	if v[2] <= 0 {
		return
	}
	layers := float32(math.Ceil(float64(mix(28, 8, min(v[2], 1)))))
	scale := -m.parallaxScale / max(v[2], .15)
	step := [3]float32{v[0] * scale / layers, v[1] * scale / layers, 1 / layers}
	gap := m.depthAt(f.uv)
	for i := 0; i < 28 && gap > 0; i++ {
		last := gap
		f.uv[0] += step[0]
		f.uv[1] += step[1]
		f.reliefDepth += step[2]
		gap = m.depthAt(f.uv) - f.reliefDepth
		if gap <= 0 {
			weight := gap / max(last-gap, 1e-6)
			f.uv[0] += float32(step[0] * weight)
			f.uv[1] += float32(step[1] * weight)
			f.reliefDepth += float32(step[2] * weight)
			return
		}
	}
}

func (m *materialState) reliefShadow(f fragment, light [3]float32) float32 {
	if f.reliefDepth < .02 {
		return 1
	}
	l := f.surfaceDirection(light)
	if l[2] <= 0 {
		return 1
	}
	scale := m.parallaxScale / max(l[2], .15)
	dz := f.reliefDepth / 6
	dx, dy := float32(float32(l[0]*scale)*dz), float32(float32(l[1]*scale)*dz)
	visible := float32(1)
	for i := float32(1); i < 6 && visible > 0; i++ {
		uv := [2]float32{f.uv[0] + float32(dx*i), f.uv[1] + float32(dy*i)}
		above := f.reliefDepth - float32(i*dz) - m.depthAt(uv)
		visible = min(visible, 1-smoothstep(.025, .12, above))
	}
	return visible
}
