package headless

import (
	"encoding/binary"
	"math"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/gpu"
)

const (
	// glassEdgeFade is the part of the picture over which glass changes to the light
	// of the surroundings.
	glassEdgeFade = float32(0.025)
	// glassSpread is how far a dispersion of one moves the refractive index of red
	// and blue.
	glassSpread = float32(0.025)
)

// glassScale mirrors the function of that name in litWGSL.
func glassScale(model [16]float32) float32 {
	x := length3([3]float32{model[0], model[1], model[2]})
	y := length3([3]float32{model[4], model[5], model[6]})
	z := length3([3]float32{model[8], model[9], model[10]})
	if x+y+z < 0.00001 {
		return 1
	}
	return max(float32(det.Pow(max(float64(float64(float64(x)*float64(y))*float64(z)), 1e-12), 1.0/3)), 0.0001)
}

// surroundings mirrors the function of that name in litWGSL.
func (l *sceneLighting) surroundings(direction [3]float32, roughness float32) [3]float32 {
	hemi := clamp01f(float32(direction[1]*0.5) + 0.5)
	light := l.coatReflection(direction, roughness)
	for i := range light {
		light[i] += float32(l.ambientColor[i]*l.ambientColor[3]) + float32(l.skyColor[i]*hemi) + float32(l.groundColor[i]*(1-hemi))
	}
	return light
}

// behindGlass mirrors the function of that name in litWGSL.
func (l *sceneLighting) behindGlass(position, ray [3]float32, roughness, path float32) [3]float32 {
	if dotVec3(ray, ray) < 0.0001 {
		return [3]float32{}
	}
	light := l.surroundings(ray, roughness)
	exit := transformToClip(l.viewProj, add3(position, scaleVec3(ray, path)))
	if l.behindLevels <= 0 || !l.behind.bound() || exit[3] <= 0 || exit[2] < -exit[3] {
		return light
	}
	u, v := float32(exit[0]/exit[3]*0.5)+0.5, 0.5-float32(exit[1]/exit[3]*0.5)
	inside := clamp01f(min(u, v, 1-u, 1-v) / glassEdgeFade)
	inside = float32(inside * inside * (3 - 2*inside))
	shown := l.behind.sampleLevel(clamp01f(u), clamp01f(v), float32(roughness*(l.behindLevels-1)))
	for i := range light {
		light[i] = mix(light[i], shown[i], inside)
	}
	return light
}

// throughGlass mirrors the function of that name in litWGSL.
func (p *litProgram) throughGlass(position, N, V [3]float32, roughness, thickness float32) [3]float32 {
	m, l := &p.material, &p.lighting
	ior, path := m.glass[1], float32(thickness*p.glassScale)
	if ior == 0 {
		return [3]float32{}
	}
	eye := scaleVec3(V, -1)
	light := l.behindGlass(position, refract3(eye, N, 1/ior), roughness, path)
	if m.glass[3] > 0.0001 {
		spread := float32((ior - 1) * glassSpread * m.glass[3])
		light[0] = l.behindGlass(position, refract3(eye, N, 1/max(1, ior-spread)), roughness, path)[0]
		light[2] = l.behindGlass(position, refract3(eye, N, 1/(ior+spread)), roughness, path)[2]
	}
	if path > 0 && m.glass[2] > 0 {
		for i := range light {
			light[i] = float32(light[i] * float32(det.Pow(float64(m.glassColor[i]), float64(path*m.glass[2]))))
		}
	}
	return light
}

// refract3 is refract of WGSL. It returns zero when all light is reflected.
func refract3(eye, normal [3]float32, eta float32) [3]float32 {
	facing := dotVec3(normal, eye)
	k := 1 - float32(eta*eta*(1-float32(facing*facing)))
	if k < 0 {
		return [3]float32{}
	}
	along := float32(eta*facing) + float32(math.Sqrt(float64(k)))
	return subVec3(scaleVec3(eye, eta), scaleVec3(normal, along))
}

// copyGlassLevel fills one level of the copy of the scene from the level above it.
func (r *RenderPassEncoder) copyGlassLevel(dst postTarget) bool {
	entries := r.bindGroup.desc.Entries
	if len(entries) == 0 || dst.tex == nil || dst.tex.format != gpu.FormatRGBA16Float {
		return false
	}
	from, ok := entries[0].TextureView.(*TextureView)
	into, ok2 := r.desc.ColorAttachments[0].View.(*TextureView)
	if !ok || !ok2 || from.owner == nil {
		return false
	}
	source, level := textureBinding{tex: from.owner, layer: -1, clamped: true}, from.desc.BaseMipLevel
	width, height := mipSize(dst.w, dst.h, into.desc.BaseMipLevel)
	data := dst.tex.levelData(into.desc.BaseMipLevel)
	if len(data) < width*height*8 {
		return false
	}
	for y := range height {
		v := (float32(y) + 0.5) / float32(height)
		for x := range width {
			light := source.sampleOneLevel((float32(x)+0.5)/float32(width), v, level)
			at := data[(y*width+x)*8:]
			for i, c := range light {
				binary.LittleEndian.PutUint16(at[i*2:], float32ToHalf(c))
			}
			binary.LittleEndian.PutUint16(at[6:], float32ToHalf(1))
		}
	}
	return true
}
