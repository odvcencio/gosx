package headless

import (
	"math"

	"m31labs.dev/gosx/det"
)

// copyMirror is the CPU copy of mirrorCopyWGSL in render/bundle/ocean_mirror.go.
func (r *RenderPassEncoder) copyMirror(dst postTarget) bool {
	entries := r.bindGroup.desc.Entries
	if len(entries) != 2 || dst.tex == nil || r.desc.DepthStencilAttachment == nil {
		return false
	}
	color, ok := entries[0].TextureView.(*TextureView)
	depth, ok2 := entries[1].TextureView.(*TextureView)
	into, ok3 := r.desc.DepthStencilAttachment.View.(*TextureView)
	if !ok || !ok2 || !ok3 {
		return false
	}
	target := rasterTarget{tex: dst.tex, width: dst.w, height: dst.h}
	from := color.owner
	for y := range dst.h {
		sy := min(int((float32(y)+0.5)/float32(dst.h)*float32(from.height)), from.height-1)
		for x := range dst.w {
			sx := min(int((float32(x)+0.5)/float32(dst.w)*float32(from.width)), from.width-1)
			light := from.levelTexel(0, 0, sx, sy)
			writeRasterColor(target, x, y, [4]float32{light[0], light[1], light[2], 1})
			writeDepth(into.owner, 0, x, y, readDepth(depth.owner, 0, sx, sy))
		}
	}
	return true
}

// seaMirror is the uniform and the textures of oceanfft/reflect.wgsl in render/bundle.
type seaMirror struct {
	drawn, inverse  [16]float64
	below           [16]float64 // the camera below the water
	strength, steps float64
	color           textureBinding
	planar          textureBinding // what that camera sees, or no texture
	depth           *Texture
	eye             [3]float64
	linear          bool
}

// seaMirrorOf reads the bind group of a sea. It returns nil for one without reflections.
func seaMirrorOf(group *BindGroup, eye [3]float64, linear bool) *seaMirror {
	m, hasPlanar := seaMirror{eye: eye, linear: linear}, false
	for _, entry := range group.desc.Entries {
		view, _ := entry.TextureView.(*TextureView)
		switch entry.Binding {
		case 3:
			uniform, ok := entry.Buffer.(*Buffer)
			if !ok || len(uniform.data) < 208 {
				return nil
			}
			drawn, inverse, below := readMat4At(uniform, 0), readMat4At(uniform, 64), readMat4At(uniform, 128)
			for i := range drawn {
				m.drawn[i], m.inverse[i], m.below[i] = float64(drawn[i]), float64(inverse[i]), float64(below[i])
			}
			settings := readVec4At(uniform.data, 192)
			m.strength, m.steps, hasPlanar = float64(settings[0]), float64(settings[1]), settings[2] > 0.5
		case 5:
			m.color = textureBinding{tex: view.owner, clamped: true}
		case 6:
			m.depth = view.owner
		case 7:
			m.planar = textureBinding{tex: view.owner, clamped: true}
		}
	}
	if !hasPlanar {
		m.planar.tex = nil
	}
	if m.strength <= 0 || m.depth == nil || m.color.tex == nil {
		return nil
	}
	return &m
}

func apply64(m *[16]float64, x, y, z float64) (out [4]float64) {
	for i := range out {
		out[i] = float64(m[i]*x) + float64(m[4+i]*y) + float64(m[8+i]*z) + m[12+i]
	}
	return out
}

// seen is where the picture shows a point, and how far in front of the camera it is.
func (m *seaMirror) seen(p [3]float64) (u, v, w float64) {
	return onScreen(&m.drawn, p)
}

func onScreen(camera *[16]float64, p [3]float64) (u, v, w float64) {
	c := apply64(camera, p[0], p[1], p[2])
	return float64(c[0]/c[3]*0.5) + 0.5, 0.5 - float64(c[1]/c[3]*0.5), c[3]
}

// behind is how far a point lies behind what the picture shows at u and v.
func (m *seaMirror) behind(p [3]float64, u, v float64) float64 {
	x := clampIndex(int(float64(u*float64(m.depth.width))), m.depth.width)
	y := clampIndex(int(float64(v*float64(m.depth.height))), m.depth.height)
	depth := float64(readDepth(m.depth, 0, x, y))
	if depth >= 0.999999 {
		return -1e6
	}
	q := apply64(&m.inverse, float64(u*2)-1, 1-float64(v*2), depth)
	_, far := toward64(m.eye, p)
	_, near := toward64(m.eye, [3]float64{q[0] / q[3], q[1] / q[3], q[2] / q[3]})
	return far - near
}

// look is oceanGeometryReflection of the shader.
func (m *seaMirror) look(world, ray, normal [3]float64, rough float64, sky [3]float64) [3]float64 {
	along := func(t float64) (p [3]float64) {
		for i := range p {
			p[i] = world[i] + float64(normal[i]*0.15) + float64(ray[i]*t)
		}
		return p
	}
	random := float32(float32(world[0])*127.1) + float32(float32(world[2])*311.7)
	jitter := float64(float32(det.Sin(float64(random))) * 43758.5453)
	jitter -= math.Floor(jitter)
	result, previous := m.lookBelow(world, normal, sky), 0.35
	for i := range int(m.steps) {
		step := float64(i)
		t := 0.6 + float64((step+jitter)*0.7) + float64(step*step*0.65)
		p := along(t)
		u, v, w := m.seen(p)
		if w <= 0 || u < 0.015 || v < 0.015 || u > 0.985 || v > 0.985 {
			break
		}
		if m.behind(p, u, v) < 0 {
			previous = t
			continue
		}
		low, high := previous, t
		for range 5 {
			middle := float64((low + high) * 0.5)
			q := along(middle)
			qu, qv, _ := m.seen(q)
			if m.behind(q, qu, qv) > 0 {
				high = middle
			} else {
				low = middle
			}
		}
		p = along(high)
		u, v, _ = m.seen(p)
		thickness := 0.35 + float64(high*0.012)
		edge := smoothstep64(0.015, 0.12, math.Min(math.Min(u, v), math.Min(1-u, 1-v)))
		hit := float64(edge * (1 - smoothstep64(float64(thickness*0.5), thickness, m.behind(p, u, v))))
		for j, light := range m.color.sampleOneLevel(float32(u), float32(v), 0) {
			result[j] = float64(result[j]*(1-hit)) + float64(m.decoded(light)*hit)
		}
		break
	}
	share := float64(m.strength * (1 - smoothstep64(0.18, 0.5, rough)))
	for i := range result {
		result[i] = float64(sky[i]*(1-share)) + float64(result[i]*share)
	}
	return result
}

// lookBelow is the part of oceanGeometryReflection that reads the picture from below the
// water. The waves shift it a little.
func (m *seaMirror) lookBelow(world, normal, sky [3]float64) [3]float64 {
	if m.planar.tex == nil {
		return sky
	}
	u, v, w := onScreen(&m.below, world)
	shift := float64(0.018 * smoothstep64(0, 0.12, math.Min(math.Min(u, v), math.Min(1-u, 1-v))))
	u, v = u+float64(normal[0]*shift), v+float64(normal[2]*shift)
	if w <= 0 || u <= 0 || v <= 0 || u >= 1 || v >= 1 {
		return sky
	}
	// sampleAlpha repeats the picture, so the half texel at its border stays out.
	edgeU, edgeV := 0.5/float64(m.planar.tex.width), 0.5/float64(m.planar.tex.height)
	inside := [2]float32{float32(min(max(u, edgeU), 1-edgeU)), float32(min(max(v, edgeV), 1-edgeV))}
	seen, alpha := m.planar.sampleOneLevel(float32(u), float32(v), 0), m.planar.sampleAlpha(inside)
	for i := range sky {
		sky[i] = float64(sky[i]*(1-float64(alpha))) + float64(m.decoded(seen[i])*float64(alpha))
	}
	return sky
}

func (m *seaMirror) decoded(light float32) float64 {
	if m.linear {
		return float64(light)
	}
	return float64(decodeSRGBChannel(max(light, 0)))
}

// sunPath is oceanSunPath of the shader, for a sun of brightness one.
func (o *ocean) sunPath(normal, half, light, view [3]float64, rough float64) float64 {
	x, z := float64(o.p[9][0]), float64(o.p[9][1])
	length := math.Sqrt(float64(x*x) + float64(z*z))
	x, z = x/length, z/length
	slopeX := half[0]/math.Max(half[1], 0.08) - normal[0]/math.Max(normal[1], 0.15)
	slopeZ := half[2]/math.Max(half[1], 0.08) - normal[2]/math.Max(normal[1], 0.15)
	along, across := 0.025+float64(rough*rough*1.8), 0.012+float64(rough*rough*0.8)
	with, against := float64(slopeX*x)+float64(slopeZ*z), float64(slopeZ*x)-float64(slopeX*z)
	exponent := float64(with*with)/along + float64(against*against)/across
	up := math.Max(half[1], 0.08)
	d := det.Exp(-math.Min(exponent, 80)) / float64(3.14159265*math.Sqrt(float64(along*across))*up*up*up*up)
	fresnel := 0.02 + float64(0.98*fifth(1-math.Max(dot64(half, view), 0)))
	high := math.Max(light[1], 0)
	visible := float64(high / (high + 0.12) * smoothstep64(-0.01, 0.02, light[1]))
	return float64(d*fresnel*visible) / math.Max(float64(4*math.Max(dot64(normal, view), 0.05)), 0.2)
}
