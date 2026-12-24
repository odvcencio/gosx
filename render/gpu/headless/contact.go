package headless

// newContactFragment is the CPU copy of contactWGSL in render/bundle.
func newContactFragment(bg *BindGroup, dst postTarget) postFragment {
	src, depth := postBindTexture(bg, 0), postBindTexture(bg, 1)
	if src == nil || depth == nil {
		return nil
	}
	c := contactShadows{depthSurface: depthSurface{depth: depth}, light: postBindVec4At(bg, 2, 128), settings: postBindVec4At(bg, 2, 144)}
	for i := range 4 {
		proj, invProj := postBindVec4At(bg, 2, i*16), postBindVec4At(bg, 2, 64+i*16)
		copy(c.proj[i*4:], proj[:])
		copy(c.invProj[i*4:], invProj[:])
	}
	colors := newPostSampler(src, dst)
	return func(uv [2]float32) [3]float32 {
		color := colors.at(uv)
		if left := c.kept(int(uv[0]*float32(depth.width)), int(uv[1]*float32(depth.height))); left < 1 {
			return scaleVec3(color, left)
		}
		return color
	}
}

type contactShadows struct {
	depthSurface
	proj            [16]float32
	light, settings [4]float32
}

// kept is the share of the light that a pixel keeps.
func (c *contactShadows) kept(x, y int) float32 {
	depth := c.depthAt(x, y)
	if depth >= 0.999999 {
		return 1
	}
	w, h := float32(c.depth.width), float32(c.depth.height)
	fx, fy := float32(x)+0.5, float32(y)+0.5
	p := c.viewPosition(fx/w, fy/h, depth)
	n := c.depthNormal(x, y, p)
	if c.light[3] > 0.5 && n[2] < 0 {
		n = [3]float32{-n[0], -n[1], -n[2]}
	}
	light := [3]float32{c.light[0], c.light[1], c.light[2]}
	facing := dotVec3(n, light)
	if facing <= 0 {
		return 1
	}
	reach, thickness, bias := c.settings[0], c.settings[1], c.settings[2]
	from := along(p, n, bias)
	noise := occlusionNoise(fx, fy, 0)
	var shadow float32
	for i := range 16 {
		t := (float32(i) + noise) / 16
		far := float32(reach * (float32(0.35*t) + float32(0.65*t*t)))
		q := along(from, light, far)
		clip := mulMat4Vec4(c.proj, [4]float32{q[0], q[1], q[2], 1})
		if clip[3] <= 0 {
			break
		}
		u, v := float32(clip[0]/clip[3]*0.5)+0.5, 0.5-float32(clip[1]/clip[3]*0.5)
		inside := min(u, 1-u, v, 1-v)
		if inside < 0 {
			break
		}
		there := c.depthAt(int(u*w), int(v*h))
		if there >= 0.999999 {
			continue
		}
		above := c.viewPosition(u, v, there)[2] - q[2]
		hit := float32(smoothstep(bias, float32(bias*3), above) * (1 - smoothstep(float32(thickness*0.5), thickness, above)))
		shadow = max(shadow, float32(hit*smoothstep(0, 0.05, inside)*(1-smoothstep(0, reach, far))))
	}
	return 1 - float32(shadow*c.settings[3]*facing)
}
