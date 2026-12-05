package ref

import (
	"image"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/lit2d"
)

// Submit renders one frame: the G-buffer (sky, layers, sprites) and then the
// unlit path into Targets().Final. It encodes and decodes f, so a frame that
// the wire format rejects is rejected here too. It returns ErrAtlas for a
// sprite whose atlas is not registered and ErrLayers for an unknown layer ID,
// before it draws anything. After warm-up it allocates nothing.
func (o *Oracle) Submit(f *lit2d.Frame) (lit2d.Stats, error) {
	wire, err := f.Encode()
	if err != nil {
		return lit2d.Stats{}, err
	}
	d, err := lit2d.DecodeFrame(wire)
	if err != nil {
		return lit2d.Stats{}, err
	}
	h := d.Header
	for i := 0; i < int(h.SpriteCount); i++ {
		if o.atlases[d.Sprite(i).Atlas] == nil {
			return lit2d.Stats{}, ErrAtlas
		}
	}
	for i := 0; i < int(h.LayerCount); i++ {
		if int64(d.Layer(i).ID) >= int64(len(o.layers)) {
			return lit2d.Stats{}, ErrLayers
		}
	}
	var cls [lit2d.MaxScrollClasses]lit2d.WireClass
	for i := 0; i < int(h.ClassCount); i++ {
		cls[i] = d.Class(i)
	}
	for i := 0; i < int(h.LayerCount); i++ {
		if l := d.Layer(i); !l.Dirty.Empty() {
			if err := o.UpdateLayerRect(int(l.ID), l.Dirty); err != nil {
				return lit2d.Stats{}, err
			}
		}
	}
	o.applyUI(&d)
	o.classTable(&cls, h.ClassCount, h.SkyClass)

	o.drawSky(&d, &cls)
	for i := 0; i < int(h.LayerCount); i++ {
		l := d.Layer(i)
		o.drawLayer(&o.layers[l.ID], cls[l.Class].Scroll, l.Origin)
	}
	camX, camY := int64(det.Floor(h.Camera.X)), int64(det.Floor(h.Camera.Y))
	for i := 0; i < int(h.SpriteCount); i++ {
		s := d.Sprite(i)
		o.drawSprite(&s, o.atlases[s.Atlas], camX, camY)
	}
	o.unlit(&cls)
	o.frames++
	t := &o.t
	return lit2d.Stats{GPUBytes: uint64(len(t.Albedo) + len(t.Aux) + len(t.Mat) + len(t.Depth) + len(t.Final))}, nil
}

// applyUI copies the frame's UI dirty rectangle into the oracle's UI surface.
func (o *Oracle) applyUI(d *lit2d.DecodedFrame) {
	r := d.Header.UIRect
	if len(d.UI) == 0 {
		return
	}
	r = r.Intersect(image.Rect(0, 0, o.ui.W, o.ui.H))
	sw := d.Header.UIRect.Dx()
	for y := r.Min.Y; y < r.Max.Y; y++ {
		src := ((y-d.Header.UIRect.Min.Y)*sw + (r.Min.X - d.Header.UIRect.Min.X)) * 4
		dst := (y*o.ui.W + r.Min.X) * 4
		copy(o.ui.Pixels[dst:dst+r.Dx()*4], d.UI[src:src+r.Dx()*4])
	}
}

// classTable fills the depth byte to scroll class table (package comment,
// "Scroll class of a pixel").
func (o *Oracle) classTable(cls *[lit2d.MaxScrollClasses]lit2d.WireClass, n, sky uint8) {
	world := 0
	for i := 0; i < int(n); i++ {
		if cls[i].Kind == lit2d.ScrollWorld {
			world = i
			break
		}
	}
	for zb := 0; zb < 256; zb++ {
		if zb == 255 {
			o.classLUT[zb] = sky
			continue
		}
		best, bd := world, o.tolBytes+1
		for i := 0; i < int(n); i++ {
			if cls[i].Kind != lit2d.ScrollParallax {
				continue
			}
			dist := zb - int(lit2d.DepthByte(cls[i].Z))
			if dist < 0 {
				dist = -dist
			}
			if dist < bd {
				best, bd = i, dist
			}
		}
		o.classLUT[zb] = uint8(best)
	}
}

func (o *Oracle) drawSky(d *lit2d.DecodedFrame, cls *[lit2d.MaxScrollClasses]lit2d.WireClass) {
	h := d.Header
	sc := cls[h.SkyClass]
	par, rng := [2]float64{1, 1}, [2]float64{}
	if sc.Kind != lit2d.ScrollScreen {
		best := -1
		for i := 0; i < int(h.LayerCount); i++ {
			l := d.Layer(i)
			if l.Class == h.SkyClass && (best < 0 || o.layers[l.ID].z >= o.layers[best].z) {
				best = int(l.ID)
			}
		}
		if best >= 0 {
			a := &o.layers[best]
			par = a.par
			sizes := [2]int{o.viewW, o.viewH}
			art := [2]int{a.w, a.h}
			for ax := 0; ax < 2; ax++ {
				if par[ax] > 0 {
					rng[ax] = max(0, det.Round(float64(art[ax]-sizes[ax])/par[ax]))
				}
			}
		}
	}
	o.sky.setFrame(&o.env.Sky, o.viewW, o.viewH, sc.Scroll, par, rng)
	t := &o.t
	for y := 0; y < t.BH; y++ {
		for x := 0; x < t.BW; x++ {
			i := y*t.BW + x
			r, g, b := o.sky.Pixel(x, y)
			t.Albedo[i*4], t.Albedo[i*4+1], t.Albedo[i*4+2], t.Albedo[i*4+3] = r, g, b, 0
			t.Aux[i*4], t.Aux[i*4+1], t.Aux[i*4+2], t.Aux[i*4+3] = 255, 0, lit2d.NormalZero, lit2d.NormalZero
			t.Mat[i*2], t.Mat[i*2+1] = 0, 0
			t.Depth[i] = 255
		}
	}
}

// clipSpan returns the buffer columns [lo, hi) of a span that starts at x0 and
// is n long, clipped to [0, limit).
func clipSpan(x0 int64, n, limit int) (lo, hi int) {
	l, h := max(x0, 0), min(x0+int64(n), int64(limit))
	if l >= h {
		return 0, 0
	}
	return int(l), int(h)
}

func (o *Oracle) drawLayer(l *layerArt, scroll [2]int32, frameOrigin [2]int32) {
	t := &o.t
	// Buffer pixel bx shows texel bx + scroll - origin, so texel 0 is at
	// x0 = origin - scroll.
	x0 := int64(l.origin.X) + int64(frameOrigin[0]) - int64(scroll[0])
	y0 := int64(l.origin.Y) + int64(frameOrigin[1]) - int64(scroll[1])
	bx0, bx1 := clipSpan(x0, l.w, t.BW)
	by0, by1 := clipSpan(y0, l.h, t.BH)
	for by := by0; by < by1; by++ {
		ty := int(int64(by) - y0)
		for bx := bx0; bx < bx1; bx++ {
			ti := ty*l.w + int(int64(bx)-x0)
			zb := l.aux[ti*4]
			if zb == 0 {
				continue
			}
			i := by*t.BW + bx
			if zb > t.Depth[i] {
				continue
			}
			copy(t.Albedo[i*4:i*4+4], l.albedo[ti*4:ti*4+4])
			copy(t.Aux[i*4:i*4+4], l.aux[ti*4:ti*4+4])
			if l.mat != nil {
				t.Mat[i*2], t.Mat[i*2+1] = l.mat[ti*2], l.mat[ti*2+1]
			} else {
				t.Mat[i*2], t.Mat[i*2+1] = 0, 0
			}
			t.Depth[i] = zb
		}
	}
}

// mirror reflects a normal byte: 128 stays 128, and the result stays in 1..255.
func mirror(n uint8) uint8 { return uint8(min(255, 256-int(n))) }

// turns returns the quarter turns of a sprite's flip bits.
func turns(f lit2d.Flip) int {
	q := 0
	if f&lit2d.Rotate90 != 0 {
		q++
	}
	if f&lit2d.Rotate180 != 0 {
		q += 2
	}
	return q & 3
}

// SpriteSource returns the source texel offset (within the Src rectangle of
// size sw x sh) that destination texel (dx, dy) reads, for the flip bits. It is
// the inverse in the package comment, exported so the runtime tests can share it.
func SpriteSource(dx, dy, sw, sh int, f lit2d.Flip) (sx, sy int) {
	var u, v int
	switch turns(f) {
	case 0:
		u, v = dx, dy
	case 1:
		u, v = dy, sh-1-dx
	case 2:
		u, v = sw-1-dx, sh-1-dy
	default:
		u, v = sw-1-dy, dx
	}
	if f&lit2d.FlipX != 0 {
		u = sw - 1 - u
	}
	if f&lit2d.FlipY != 0 {
		v = sh - 1 - v
	}
	return u, v
}

// SpriteSize returns the destination size of a sprite with source size sw x sh.
func SpriteSize(sw, sh int, f lit2d.Flip) (dw, dh int) {
	if turns(f)&1 == 1 {
		return sh, sw
	}
	return sw, sh
}

func (o *Oracle) drawSprite(s *lit2d.Sprite, a *lit2d.Buffer, camX, camY int64) {
	t := &o.t
	sw, sh := s.Src.Dx(), s.Src.Dy()
	dw, dh := SpriteSize(sw, sh, s.Flip)
	x0 := int64(s.X) - camX + lit2d.Padding
	y0 := int64(s.Y) - camY + lit2d.Padding
	bx0, bx1 := clipSpan(x0, dw, t.BW)
	by0, by1 := clipSpan(y0, dh, t.BH)
	q := turns(s.Flip)
	tinted := s.Tint.A != 0
	for by := by0; by < by1; by++ {
		dy := int(int64(by) - y0)
		for bx := bx0; bx < bx1; bx++ {
			dx := int(int64(bx) - x0)
			u, v := SpriteSource(dx, dy, sw, sh, s.Flip)
			ax, ay := s.Src.Min.X+u, s.Src.Min.Y+v
			if ax < 0 || ay < 0 || ax >= a.W || ay >= a.H {
				continue
			}
			ai := ay*a.W + ax
			if a.Aux[ai*4] == 0 || s.Z > t.Depth[by*t.BW+bx] {
				continue
			}
			i := by*t.BW + bx
			r, g, b, alpha := a.Albedo[ai*4], a.Albedo[ai*4+1], a.Albedo[ai*4+2], a.Albedo[ai*4+3]
			if tinted {
				r = uint8((int(r)*int(s.Tint.R) + 127) / 255)
				g = uint8((int(g)*int(s.Tint.G) + 127) / 255)
				b = uint8((int(b)*int(s.Tint.B) + 127) / 255)
			}
			switch {
			case s.EmitsGI > 0:
				alpha = 1 + s.EmitsGI
			case s.Occluder != 0:
				alpha = s.Occluder
			}
			nx, ny := a.Aux[ai*4+2], a.Aux[ai*4+3]
			if s.Flip&lit2d.FlipX != 0 {
				nx = mirror(nx)
			}
			if s.Flip&lit2d.FlipY != 0 {
				ny = mirror(ny)
			}
			for k := 0; k < q; k++ {
				nx, ny = mirror(ny), nx
			}
			var mat, ao uint8
			if len(a.Mat) > 0 {
				mat, ao = a.Mat[ai*2], a.Mat[ai*2+1]
			}
			if s.Material != 0 {
				mat = s.Material
			}
			t.Albedo[i*4], t.Albedo[i*4+1], t.Albedo[i*4+2], t.Albedo[i*4+3] = r, g, b, alpha
			t.Aux[i*4], t.Aux[i*4+1], t.Aux[i*4+2], t.Aux[i*4+3] = s.Z, uint8((int(a.Aux[ai*4+1])*int(s.Emission)+127)/255), nx, ny
			t.Mat[i*2], t.Mat[i*2+1] = mat, ao
			t.Depth[i] = s.Z
		}
	}
}

// unlit is mode D: albedo through the (identity) grade and the palette snap.
func (o *Oracle) unlit(cls *[lit2d.MaxScrollClasses]lit2d.WireClass) {
	t := &o.t
	for y := 0; y < t.BH; y++ {
		for x := 0; x < t.BW; x++ {
			i := y*t.BW + x
			c := o.classLUT[t.Aux[i*4]]
			r, g, b := t.Albedo[i*4], t.Albedo[i*4+1], t.Albedo[i*4+2]
			if o.snap != nil {
				an := cls[c].Anchor
				k := int((y+int(an[1]))&3)*4 + int((x+int(an[0]))&3)
				r, g, b = o.snap.Pixel(r, g, b, k)
			}
			t.Final[i*4], t.Final[i*4+1], t.Final[i*4+2], t.Final[i*4+3] = r, g, b, c
		}
	}
}
