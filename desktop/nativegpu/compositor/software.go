package compositor

import (
	"image"
	"math"
	"sync"

	"m31labs.dev/gosx/desktop/nativegpu/displaylist"
)

// SoftwareCompositor is a pure-Go anti-aliased 2D + TrueType text Compositor.
type SoftwareCompositor struct {
	mu     sync.Mutex
	width  int
	height int
	scale  float32
	fonts  *fontCache
	atlas  *glyphAtlas
	last   *image.RGBA
	closed bool
}

// NewSoftware constructs a pure-Go anti-aliased Compositor implementing the
// same contract as the wgpu GPU compositor.
func NewSoftware(cfg Config) Compositor {
	cfg = normalizeConfig(cfg)
	return &SoftwareCompositor{
		width:  cfg.Width,
		height: cfg.Height,
		scale:  cfg.Scale,
		fonts:  defaultFontCache(),
		atlas:  newGlyphAtlas(defaultAtlasSize),
	}
}

func (s *SoftwareCompositor) BackendInfo() string {
	return "Software (Pure-Go Anti-Aliased SDF + OpenType)"
}

func (s *SoftwareCompositor) Resize(w, h int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if w > 0 {
		s.width = w
	}
	if h > 0 {
		s.height = h
	}
	return nil
}

func (s *SoftwareCompositor) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	s.last = nil
	return nil
}

func (s *SoftwareCompositor) Present(frame displaylist.Frame) error {
	img, err := s.RenderToImage(frame)
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.last = img
	s.mu.Unlock()
	return nil
}

func (s *SoftwareCompositor) RenderToImage(frame displaylist.Frame) (*image.RGBA, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	physW, physH, scale := resolveFrameSize(frame, s.width, s.height, s.scale)
	img := image.NewRGBA(image.Rect(0, 0, physW, physH))

	bg := frame.Background.ToRGBA8()
	for y := 0; y < physH; y++ {
		off := y * img.Stride
		for x := 0; x < physW; x++ {
			img.Pix[off+x*4+0] = bg[0]
			img.Pix[off+x*4+1] = bg[1]
			img.Pix[off+x*4+2] = bg[2]
			img.Pix[off+x*4+3] = bg[3]
		}
	}

	clips := newClipStack(physW, physH)

	for _, cmd := range frame.Commands {
		if cmd.Kind == displaylist.CmdPushClip {
			r := displaylist.Rect{
				X: cmd.Rect.X * scale,
				Y: cmd.Rect.Y * scale,
				W: cmd.Rect.W * scale,
				H: cmd.Rect.H * scale,
			}
			rad := normalizedRadii(displaylist.Radii{
				TL: cmd.Radii.TL * scale,
				TR: cmd.Radii.TR * scale,
				BR: cmd.Radii.BR * scale,
				BL: cmd.Radii.BL * scale,
			}, r.W, r.H)
			clips.push(r, rad)
			continue
		}
		if cmd.Kind == displaylist.CmdPopClip {
			clips.pop()
			continue
		}

		// BackdropBlur applies to the already-composited pixels behind cmd.Rect
		// before the rect's own fill/gradient/border is blended on top.
		if cmd.Kind == displaylist.CmdFillRect && cmd.BackdropBlur > 0 {
			s.drawBackdropBlur(img, cmd, scale, &clips)
		}

		if cmd.FilterBlur > 0 {
			s.drawCommandBlurred(img, cmd, scale, &clips)
			continue
		}

		s.drawCommandDirect(img, cmd, scale, &clips)
	}

	return img, nil
}

func (s *SoftwareCompositor) drawCommandDirect(img *image.RGBA, cmd displaylist.Command, scale float32, clips *clipStack) {
	switch cmd.Kind {
	case displaylist.CmdBoxShadow:
		s.drawBoxShadow(img, cmd, scale, clips)
	case displaylist.CmdFillRect:
		s.drawFillRect(img, cmd, scale, clips)
	case displaylist.CmdDrawLine:
		s.drawLine(img, cmd, scale, clips)
	case displaylist.CmdDrawImage:
		s.drawImage(img, cmd, scale, clips)
	case displaylist.CmdDrawText:
		s.drawText(img, cmd, scale, clips)
	}
}

func applyColorFilterRGB(r, g, b, brightness, grayscale float32) (float32, float32, float32) {
	if brightness != 0 {
		br := brightness
		if br < 0 {
			br = 0
		}
		r = clamp01f(r * br)
		g = clamp01f(g * br)
		b = clamp01f(b * br)
	}
	gs := clamp01f(grayscale)
	if gs > 0 {
		lum := 0.2126*r + 0.7152*g + 0.0722*b
		r = r + (lum-r)*gs
		g = g + (lum-g)*gs
		b = b + (lum-b)*gs
	}
	return r, g, b
}

func applyColorFilter(c displaylist.Color, brightness, grayscale float32) displaylist.Color {
	r, g, b := applyColorFilterRGB(c.R, c.G, c.B, brightness, grayscale)
	return displaylist.Color{R: r, G: g, B: b, A: c.A}
}

func blurParams(blurPx float32) (sigma float32, radius int) {
	sigma = blurPx * 0.5
	if sigma < 0.5 {
		sigma = 0.5
	}
	radius = int(math.Ceil(float64(sigma * 3)))
	if radius < 1 {
		radius = 1
	}
	if radius > 32 {
		radius = 32
	}
	return sigma, radius
}

func gaussianWeights(sigma float32, radius int) []float32 {
	weights := make([]float32, 2*radius+1)
	inv2s2 := 1.0 / (2.0 * float64(sigma) * float64(sigma))
	var sum float64
	for i := -radius; i <= radius; i++ {
		w := math.Exp(-float64(i*i) * inv2s2)
		weights[i+radius] = float32(w)
		sum += w
	}
	inv := float32(1.0 / sum)
	for i := range weights {
		weights[i] *= inv
	}
	return weights
}

// separableBlurRGBA blurs a rectangular RGBA region [x0,y0,x1,y1) sampled from
// src with clamp-to-edge boundaries and premultiplied alpha weighting.
func separableBlurRGBA(src *image.RGBA, x0, y0, x1, y1 int, sigma float32, radius int) *image.RGBA {
	sw, sh := src.Bounds().Dx(), src.Bounds().Dy()
	w := x1 - x0
	h := y1 - y0
	if w <= 0 || h <= 0 || sw <= 0 || sh <= 0 {
		return nil
	}
	weights := gaussianWeights(sigma, radius)

	// Extract horizontal margin [x0, x1) × [y0-radius, y1+radius).
	hy0 := y0 - radius
	hy1 := y1 + radius
	if hy0 < 0 {
		hy0 = 0
	}
	if hy1 > sh {
		hy1 = sh
	}
	tmpH := hy1 - hy0
	// Store premultiplied float32 RGBA in tmp.
	tmp := make([]float32, w*tmpH*4)
	for ty := 0; ty < tmpH; ty++ {
		sy := hy0 + ty
		rowOff := sy * src.Stride
		for tx := 0; tx < w; tx++ {
			cx := x0 + tx
			var ar, ag, ab, aa float32
			for k := -radius; k <= radius; k++ {
				sx := cx + k
				if sx < 0 {
					sx = 0
				} else if sx >= sw {
					sx = sw - 1
				}
				wt := weights[k+radius]
				o := rowOff + sx*4
				a := float32(src.Pix[o+3]) / 255.0
				wa := a * wt
				ar += (float32(src.Pix[o+0]) / 255.0) * wa
				ag += (float32(src.Pix[o+1]) / 255.0) * wa
				ab += (float32(src.Pix[o+2]) / 255.0) * wa
				aa += wa
			}
			di := (ty*w + tx) * 4
			tmp[di+0] = ar
			tmp[di+1] = ag
			tmp[di+2] = ab
			tmp[di+3] = aa
		}
	}

	out := image.NewRGBA(image.Rect(0, 0, w, h))
	for dy := 0; dy < h; dy++ {
		cy := y0 + dy
		for dx := 0; dx < w; dx++ {
			var ar, ag, ab, aa float32
			for k := -radius; k <= radius; k++ {
				sy := cy + k
				if sy < hy0 {
					sy = hy0
				} else if sy >= hy1 {
					sy = hy1 - 1
				}
				wt := weights[k+radius]
				si := ((sy-hy0)*w + dx) * 4
				ar += tmp[si+0] * wt
				ag += tmp[si+1] * wt
				ab += tmp[si+2] * wt
				aa += tmp[si+3] * wt
			}
			o := dy*out.Stride + dx*4
			if aa > 1e-5 {
				out.Pix[o+0] = uint8(clamp01f(ar/aa)*255 + 0.5)
				out.Pix[o+1] = uint8(clamp01f(ag/aa)*255 + 0.5)
				out.Pix[o+2] = uint8(clamp01f(ab/aa)*255 + 0.5)
			}
			out.Pix[o+3] = uint8(clamp01f(aa)*255 + 0.5)
		}
	}
	return out
}

func (s *SoftwareCompositor) drawBackdropBlur(img *image.RGBA, cmd displaylist.Command, scale float32, clips *clipStack) {
	if cmd.Rect.Empty() || cmd.BackdropBlur <= 0 {
		return
	}
	rx := cmd.Rect.X * scale
	ry := cmd.Rect.Y * scale
	rw := cmd.Rect.W * scale
	rh := cmd.Rect.H * scale
	rad := normalizedRadii(displaylist.Radii{
		TL: cmd.Radii.TL * scale,
		TR: cmd.Radii.TR * scale,
		BR: cmd.Radii.BR * scale,
		BL: cmd.Radii.BL * scale,
	}, rw, rh)
	ix0, iy0, ix1, iy1, ok := clipIntBounds(rx-1.5, ry-1.5, rx+rw+1.5, ry+rh+1.5, clips, img.Bounds().Dx(), img.Bounds().Dy())
	if !ok {
		return
	}
	sigma, radius := blurParams(cmd.BackdropBlur * scale)
	blurred := separableBlurRGBA(img, ix0, iy0, ix1, iy1, sigma, radius)
	if blurred == nil {
		return
	}
	hw := rw * 0.5
	hh := rh * 0.5
	cx := rx + hw
	cy := ry + hh
	for y := iy0; y < iy1; y++ {
		py := float32(y) + 0.5
		by := y - iy0
		for x := ix0; x < ix1; x++ {
			px := float32(x) + 0.5
			cm := s.clipCoverage(px, py, clips)
			if cm <= 0.001 {
				continue
			}
			d := roundedBoxSDF(px-cx, py-cy, hw, hh, rad)
			outerCov := clamp01f(0.5 - d)
			if outerCov <= 0.001 {
				continue
			}
			bx := x - ix0
			o := by*blurred.Stride + bx*4
			r := float32(blurred.Pix[o+0]) / 255.0
			g := float32(blurred.Pix[o+1]) / 255.0
			b := float32(blurred.Pix[o+2]) / 255.0
			a := float32(blurred.Pix[o+3]) / 255.0
			blendPixel(img, x, y, r, g, b, a*outerCov*cm)
		}
	}
}

func (s *SoftwareCompositor) drawCommandBlurred(img *image.RGBA, cmd displaylist.Command, scale float32, clips *clipStack) {
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	sigma, radius := blurParams(cmd.FilterBlur * scale)
	pad := float32(radius) + 2

	var bx0, by0, bx1, by1 float32
	switch cmd.Kind {
	case displaylist.CmdBoxShadow:
		spread := cmd.ShadowSpread * scale
		spad := cmd.ShadowBlur*scale*2 + 2
		if cmd.InsetShadow {
			bx0 = cmd.Rect.X*scale - pad
			by0 = cmd.Rect.Y*scale - pad
			bx1 = (cmd.Rect.X+cmd.Rect.W)*scale + pad
			by1 = (cmd.Rect.Y+cmd.Rect.H)*scale + pad
		} else {
			bx0 = (cmd.Rect.X+cmd.ShadowOffsetX)*scale - spread - spad - pad
			by0 = (cmd.Rect.Y+cmd.ShadowOffsetY)*scale - spread - spad - pad
			bx1 = (cmd.Rect.X+cmd.ShadowOffsetX+cmd.Rect.W)*scale + spread + spad + pad
			by1 = (cmd.Rect.Y+cmd.ShadowOffsetY+cmd.Rect.H)*scale + spread + spad + pad
		}
	case displaylist.CmdDrawLine:
		minX, maxX := cmd.X1, cmd.X2
		if cmd.X2 < minX {
			minX, maxX = cmd.X2, cmd.X1
		}
		minY, maxY := cmd.Y1, cmd.Y2
		if cmd.Y2 < minY {
			minY, maxY = cmd.Y2, cmd.Y1
		}
		lp := cmd.LineWidth*scale*0.5 + 2 + pad
		bx0, by0 = minX*scale-lp, minY*scale-lp
		bx1, by1 = maxX*scale+lp, maxY*scale+lp
	case displaylist.CmdDrawText:
		// Estimate generous text bounds so blurred glyph strokes never clip.
		size := cmd.FontSize
		if size <= 0 {
			size = 14
		}
		tw, th := s.fonts.MeasureText(cmd.Text, cmd.FontFamily, size, cmd.FontWeight)
		bx0 = cmd.Rect.X*scale - pad - 4
		by0 = cmd.Rect.Y*scale - pad - 4
		bx1 = cmd.Rect.X*scale + tw*scale + size*scale*0.5 + pad + 8
		by1 = cmd.Rect.Y*scale + th*scale + size*scale*0.6 + pad + 8
	default:
		bx0 = cmd.Rect.X*scale - pad
		by0 = cmd.Rect.Y*scale - pad
		bx1 = (cmd.Rect.X+cmd.Rect.W)*scale + pad
		by1 = (cmd.Rect.Y+cmd.Rect.H)*scale + pad
	}

	ix0, iy0, ix1, iy1, ok := clipIntBounds(bx0, by0, bx1, by1, clips, w, h)
	if !ok {
		return
	}
	pw, ph := ix1-ix0, iy1-iy0
	patch := image.NewRGBA(image.Rect(0, 0, pw, ph))

	// Translate command into patch-local logical coordinates without double-filtering.
	shifted := cmd
	shifted.FilterBlur = 0
	oxLog := float32(ix0) / scale
	oyLog := float32(iy0) / scale
	shifted.Rect.X -= oxLog
	shifted.Rect.Y -= oyLog
	shifted.X1 -= oxLog
	shifted.X2 -= oxLog

	localClips := newClipStack(pw, ph)
	s.drawCommandDirect(patch, shifted, scale, &localClips)

	blurred := separableBlurRGBA(patch, 0, 0, pw, ph, sigma, radius)
	if blurred == nil {
		return
	}
	for y := 0; y < ph; y++ {
		dy := iy0 + y
		py := float32(dy) + 0.5
		for x := 0; x < pw; x++ {
			o := y*blurred.Stride + x*4
			a := float32(blurred.Pix[o+3]) / 255.0
			if a <= 0.001 {
				continue
			}
			dx := ix0 + x
			cm := s.clipCoverage(float32(dx)+0.5, py, clips)
			if cm <= 0.001 {
				continue
			}
			r := float32(blurred.Pix[o+0]) / 255.0
			g := float32(blurred.Pix[o+1]) / 255.0
			b := float32(blurred.Pix[o+2]) / 255.0
			blendPixel(img, dx, dy, r, g, b, a*cm)
		}
	}
}

func (s *SoftwareCompositor) clipCoverage(px, py float32, clips *clipStack) float32 {
	if len(clips.entries) == 0 {
		return 1
	}
	cov := float32(1)
	for i := range clips.entries {
		e := clips.entries[i]
		hw := e.rect.W * 0.5
		hh := e.rect.H * 0.5
		if hw <= 0 || hh <= 0 {
			return 0
		}
		if e.radii[0] == 0 && e.radii[1] == 0 && e.radii[2] == 0 && e.radii[3] == 0 {
			if px < e.rect.X || px > e.rect.X+e.rect.W || py < e.rect.Y || py > e.rect.Y+e.rect.H {
				return 0
			}
			continue
		}
		d := roundedBoxSDF(px-(e.rect.X+hw), py-(e.rect.Y+hh), hw, hh, e.radii)
		m := clamp01f(0.5 - d)
		if m < cov {
			cov = m
		}
		if cov <= 0.001 {
			return 0
		}
	}
	return cov
}

func blendPixel(img *image.RGBA, x, y int, r, g, b, a float32) {
	if a <= 0.001 {
		return
	}
	if a > 1 {
		a = 1
	}
	off := y*img.Stride + x*4
	dr := float32(img.Pix[off+0]) / 255.0
	dg := float32(img.Pix[off+1]) / 255.0
	db := float32(img.Pix[off+2]) / 255.0
	da := float32(img.Pix[off+3]) / 255.0

	oa := a + da*(1-a)
	var or, og, ob float32
	if oa > 1e-5 {
		or = (r*a + dr*da*(1-a)) / oa
		og = (g*a + dg*da*(1-a)) / oa
		ob = (b*a + db*da*(1-a)) / oa
	}
	img.Pix[off+0] = uint8(clamp01f(or)*255 + 0.5)
	img.Pix[off+1] = uint8(clamp01f(og)*255 + 0.5)
	img.Pix[off+2] = uint8(clamp01f(ob)*255 + 0.5)
	img.Pix[off+3] = uint8(clamp01f(oa)*255 + 0.5)
}

func erfApprox(x float32) float32 {
	sign := float32(1)
	if x < 0 {
		sign = -1
		x = -x
	}
	t := float32(1.0 / (1.0 + 0.3275911*float64(x)))
	y := 1.0 - (((((1.061405429*t-1.453152027)*t)+1.421413741)*t-0.284496736)*t+0.254829592)*t*float32(math.Exp(float64(-x*x)))
	return sign * y
}

func clipIntBounds(x0, y0, x1, y1 float32, clips *clipStack, w, h int) (ix0, iy0, ix1, iy1 int, ok bool) {
	cb := clips.effectiveBounds(w, h)
	if cb.Empty() {
		return 0, 0, 0, 0, false
	}
	if x0 < cb.X {
		x0 = cb.X
	}
	if y0 < cb.Y {
		y0 = cb.Y
	}
	if x1 > cb.X+cb.W {
		x1 = cb.X + cb.W
	}
	if y1 > cb.Y+cb.H {
		y1 = cb.Y + cb.H
	}
	ix0 = int(math.Floor(float64(x0)))
	iy0 = int(math.Floor(float64(y0)))
	ix1 = int(math.Ceil(float64(x1)))
	iy1 = int(math.Ceil(float64(y1)))
	if ix0 < 0 {
		ix0 = 0
	}
	if iy0 < 0 {
		iy0 = 0
	}
	if ix1 > w {
		ix1 = w
	}
	if iy1 > h {
		iy1 = h
	}
	return ix0, iy0, ix1, iy1, ix1 > ix0 && iy1 > iy0
}

func (s *SoftwareCompositor) drawBoxShadow(img *image.RGBA, cmd displaylist.Command, scale float32, clips *clipStack) {
	if cmd.Color.IsTransparent() || cmd.Rect.Empty() {
		return
	}
	col := applyColorFilter(cmd.Color, cmd.FilterBrightness, cmd.FilterGrayscale)
	spread := cmd.ShadowSpread * scale
	blur := cmd.ShadowBlur * scale
	if blur < 0 {
		blur = 0
	}
	sigma := blur * 0.5
	if sigma < 0.5 {
		sigma = 0.5
	}
	invDenom := float32(1.0 / (float64(sigma) * 1.41421356))

	if cmd.InsetShadow {
		rx := cmd.Rect.X * scale
		ry := cmd.Rect.Y * scale
		rw := cmd.Rect.W * scale
		rh := cmd.Rect.H * scale
		outerRad := normalizedRadii(displaylist.Radii{
			TL: cmd.Radii.TL * scale,
			TR: cmd.Radii.TR * scale,
			BR: cmd.Radii.BR * scale,
			BL: cmd.Radii.BL * scale,
		}, rw, rh)
		ix0, iy0, ix1, iy1, ok := clipIntBounds(rx-1.5, ry-1.5, rx+rw+1.5, ry+rh+1.5, clips, img.Bounds().Dx(), img.Bounds().Dy())
		if !ok {
			return
		}
		ohw, ohh := rw*0.5, rh*0.5
		ocx, ocy := rx+ohw, ry+ohh

		inX := (cmd.Rect.X+cmd.ShadowOffsetX)*scale + spread
		inY := (cmd.Rect.Y+cmd.ShadowOffsetY)*scale + spread
		inW := cmd.Rect.W*scale - spread*2
		inH := cmd.Rect.H*scale - spread*2
		innerEmpty := inW <= 0 || inH <= 0
		var ihw, ihh, icx, icy float32
		var innerRad [4]float32
		if !innerEmpty {
			ihw, ihh = inW*0.5, inH*0.5
			icx, icy = inX+ihw, inY+ihh
			innerRad = normalizedRadii(displaylist.Radii{
				TL: cmd.Radii.TL*scale - spread,
				TR: cmd.Radii.TR*scale - spread,
				BR: cmd.Radii.BR*scale - spread,
				BL: cmd.Radii.BL*scale - spread,
			}, inW, inH)
		}

		for y := iy0; y < iy1; y++ {
			py := float32(y) + 0.5
			for x := ix0; x < ix1; x++ {
				px := float32(x) + 0.5
				cm := s.clipCoverage(px, py, clips)
				if cm <= 0.001 {
					continue
				}
				od := roundedBoxSDF(px-ocx, py-ocy, ohw, ohh, outerRad)
				outerCov := clamp01f(0.5 - od)
				if outerCov <= 0.001 {
					continue
				}
				shadowCov := outerCov
				if !innerEmpty {
					id := roundedBoxSDF(px-icx, py-icy, ihw, ihh, innerRad)
					var cutoutCov float32
					if blur <= 0.5 {
						cutoutCov = clamp01f(0.5 - id)
					} else {
						cutoutCov = 0.5 * (1.0 - erfApprox(id*invDenom))
					}
					shadowCov = clamp01f(1.0-cutoutCov) * outerCov
				}
				blendPixel(img, x, y, col.R, col.G, col.B, col.A*shadowCov*cm)
			}
		}
		return
	}

	sx := (cmd.Rect.X+cmd.ShadowOffsetX)*scale - spread
	sy := (cmd.Rect.Y+cmd.ShadowOffsetY)*scale - spread
	sw := cmd.Rect.W*scale + spread*2
	sh := cmd.Rect.H*scale + spread*2
	if sw <= 0 || sh <= 0 {
		return
	}
	rad := normalizedRadii(displaylist.Radii{
		TL: cmd.Radii.TL*scale + spread,
		TR: cmd.Radii.TR*scale + spread,
		BR: cmd.Radii.BR*scale + spread,
		BL: cmd.Radii.BL*scale + spread,
	}, sw, sh)
	pad := blur*2 + 2
	ix0, iy0, ix1, iy1, ok := clipIntBounds(sx-pad, sy-pad, sx+sw+pad, sy+sh+pad, clips, img.Bounds().Dx(), img.Bounds().Dy())
	if !ok {
		return
	}
	hw := sw * 0.5
	hh := sh * 0.5
	cx := sx + hw
	cy := sy + hh

	for y := iy0; y < iy1; y++ {
		py := float32(y) + 0.5
		for x := ix0; x < ix1; x++ {
			px := float32(x) + 0.5
			cm := s.clipCoverage(px, py, clips)
			if cm <= 0.001 {
				continue
			}
			d := roundedBoxSDF(px-cx, py-cy, hw, hh, rad)
			var cov float32
			if blur <= 0.5 {
				cov = clamp01f(0.5 - d)
			} else {
				cov = 0.5 * (1.0 - erfApprox(d*invDenom))
			}
			blendPixel(img, x, y, col.R, col.G, col.B, col.A*cov*cm)
		}
	}
}

func (s *SoftwareCompositor) drawFillRect(img *image.RGBA, cmd displaylist.Command, scale float32, clips *clipStack) {
	if cmd.Rect.Empty() {
		return
	}
	rx := cmd.Rect.X * scale
	ry := cmd.Rect.Y * scale
	rw := cmd.Rect.W * scale
	rh := cmd.Rect.H * scale
	rad := normalizedRadii(displaylist.Radii{
		TL: cmd.Radii.TL * scale,
		TR: cmd.Radii.TR * scale,
		BR: cmd.Radii.BR * scale,
		BL: cmd.Radii.BL * scale,
	}, rw, rh)
	borderW := cmd.BorderWidth * scale
	if borderW < 0 {
		borderW = 0
	}
	ix0, iy0, ix1, iy1, ok := clipIntBounds(rx-1.5, ry-1.5, rx+rw+1.5, ry+rh+1.5, clips, img.Bounds().Dx(), img.Bounds().Dy())
	if !ok {
		return
	}
	hw := rw * 0.5
	hh := rh * 0.5
	cx := rx + hw
	cy := ry + hh

	var dirX, dirY, projHalf, invSpan float32
	if cmd.Gradient.Enabled {
		ang := float64(cmd.Gradient.AngleDeg) * math.Pi / 180.0
		dirX = float32(math.Sin(ang))
		dirY = float32(-math.Cos(ang))
		projHalf = float32(math.Abs(float64(dirX)))*hw + float32(math.Abs(float64(dirY)))*hh
		span := projHalf * 2
		if span < 1e-5 {
			span = 1e-5
		}
		invSpan = 1.0 / span
	}

	hasBorder := borderW > 0 && !cmd.BorderColor.IsTransparent()
	for y := iy0; y < iy1; y++ {
		py := float32(y) + 0.5
		for x := ix0; x < ix1; x++ {
			px := float32(x) + 0.5
			cm := s.clipCoverage(px, py, clips)
			if cm <= 0.001 {
				continue
			}
			lx := px - cx
			ly := py - cy
			d := roundedBoxSDF(lx, ly, hw, hh, rad)
			outerCov := clamp01f(0.5 - d)
			if outerCov <= 0.001 {
				continue
			}

			col := cmd.Color
			if cmd.Gradient.Enabled {
				t := clamp01f((lx*dirX + ly*dirY + projHalf) * invSpan)
				col = displaylist.Color{
					R: cmd.Gradient.From.R + (cmd.Gradient.To.R-cmd.Gradient.From.R)*t,
					G: cmd.Gradient.From.G + (cmd.Gradient.To.G-cmd.Gradient.From.G)*t,
					B: cmd.Gradient.From.B + (cmd.Gradient.To.B-cmd.Gradient.From.B)*t,
					A: cmd.Gradient.From.A + (cmd.Gradient.To.A-cmd.Gradient.From.A)*t,
				}
			}

			if hasBorder {
				innerCov := clamp01f(0.5 - (d + borderW))
				borderMix := clamp01f(1 - innerCov)
				ba := cmd.BorderColor.A * borderMix
				fa := col.A
				oa := ba + fa*(1-ba)
				if oa > 1e-5 {
					col = displaylist.Color{
						R: (cmd.BorderColor.R*ba + col.R*fa*(1-ba)) / oa,
						G: (cmd.BorderColor.G*ba + col.G*fa*(1-ba)) / oa,
						B: (cmd.BorderColor.B*ba + col.B*fa*(1-ba)) / oa,
						A: oa,
					}
				} else {
					col = displaylist.Color{}
				}
			}

			col = applyColorFilter(col, cmd.FilterBrightness, cmd.FilterGrayscale)
			blendPixel(img, x, y, col.R, col.G, col.B, col.A*outerCov*cm)
		}
	}
}

func (s *SoftwareCompositor) drawLine(img *image.RGBA, cmd displaylist.Command, scale float32, clips *clipStack) {
	if cmd.Color.IsTransparent() || cmd.LineWidth <= 0 {
		return
	}
	col := applyColorFilter(cmd.Color, cmd.FilterBrightness, cmd.FilterGrayscale)
	x1, y1 := cmd.X1*scale, cmd.Y1*scale
	x2, y2 := cmd.X2*scale, cmd.Y2*scale
	halfW := cmd.LineWidth * scale * 0.5
	pad := halfW + 1.5
	minX, maxX := x1, x2
	if x2 < x1 {
		minX, maxX = x2, x1
	}
	minY, maxY := y1, y2
	if y2 < y1 {
		minY, maxY = y2, y1
	}
	ix0, iy0, ix1, iy1, ok := clipIntBounds(minX-pad, minY-pad, maxX+pad, maxY+pad, clips, img.Bounds().Dx(), img.Bounds().Dy())
	if !ok {
		return
	}
	bax, bay := x2-x1, y2-y1
	denom := bax*bax + bay*bay
	if denom < 1e-6 {
		denom = 1e-6
	}
	for y := iy0; y < iy1; y++ {
		py := float32(y) + 0.5
		for x := ix0; x < ix1; x++ {
			px := float32(x) + 0.5
			cm := s.clipCoverage(px, py, clips)
			if cm <= 0.001 {
				continue
			}
			pax, pay := px-x1, py-y1
			h := clamp01f((pax*bax + pay*bay) / denom)
			dx, dy := pax-bax*h, pay-bay*h
			d := float32(math.Hypot(float64(dx), float64(dy))) - halfW
			cov := clamp01f(0.5 - d)
			blendPixel(img, x, y, col.R, col.G, col.B, col.A*cov*cm)
		}
	}
}

func (s *SoftwareCompositor) drawImage(img *image.RGBA, cmd displaylist.Command, scale float32, clips *clipStack) {
	if cmd.Rect.Empty() || cmd.ImageWidth <= 0 || cmd.ImageHeight <= 0 || len(cmd.ImageRGBA) < cmd.ImageWidth*cmd.ImageHeight*4 {
		return
	}
	opacity := cmd.Opacity
	if opacity <= 0 {
		return
	}
	if opacity > 1 {
		opacity = 1
	}
	rx := cmd.Rect.X * scale
	ry := cmd.Rect.Y * scale
	rw := cmd.Rect.W * scale
	rh := cmd.Rect.H * scale
	rad := normalizedRadii(displaylist.Radii{
		TL: cmd.Radii.TL * scale,
		TR: cmd.Radii.TR * scale,
		BR: cmd.Radii.BR * scale,
		BL: cmd.Radii.BL * scale,
	}, rw, rh)
	ix0, iy0, ix1, iy1, ok := clipIntBounds(rx-1.5, ry-1.5, rx+rw+1.5, ry+rh+1.5, clips, img.Bounds().Dx(), img.Bounds().Dy())
	if !ok {
		return
	}
	hw := rw * 0.5
	hh := rh * 0.5
	cx := rx + hw
	cy := ry + hh
	sw := cmd.ImageWidth
	sh := cmd.ImageHeight
	src := cmd.ImageRGBA

	sampleBilinear := func(u, v float32) (r, g, b, a float32) {
		fx := clampf(u*float32(sw)-0.5, 0, float32(sw-1))
		fy := clampf(v*float32(sh)-0.5, 0, float32(sh-1))
		x0 := int(fx)
		y0 := int(fy)
		x1 := x0 + 1
		if x1 >= sw {
			x1 = sw - 1
		}
		y1 := y0 + 1
		if y1 >= sh {
			y1 = sh - 1
		}
		tx := fx - float32(x0)
		ty := fy - float32(y0)
		px := func(x, y int) (float32, float32, float32, float32) {
			i := (y*sw + x) * 4
			return float32(src[i]) / 255.0, float32(src[i+1]) / 255.0, float32(src[i+2]) / 255.0, float32(src[i+3]) / 255.0
		}
		r00, g00, b00, a00 := px(x0, y0)
		r10, g10, b10, a10 := px(x1, y0)
		r01, g01, b01, a01 := px(x0, y1)
		r11, g11, b11, a11 := px(x1, y1)
		lerp := func(a, b, t float32) float32 { return a + (b-a)*t }
		r = lerp(lerp(r00, r10, tx), lerp(r01, r11, tx), ty)
		g = lerp(lerp(g00, g10, tx), lerp(g01, g11, tx), ty)
		b = lerp(lerp(b00, b10, tx), lerp(b01, b11, tx), ty)
		a = lerp(lerp(a00, a10, tx), lerp(a01, a11, tx), ty)
		return r, g, b, a
	}

	for y := iy0; y < iy1; y++ {
		py := float32(y) + 0.5
		v := (py - ry) / rh
		for x := ix0; x < ix1; x++ {
			px := float32(x) + 0.5
			cm := s.clipCoverage(px, py, clips)
			if cm <= 0.001 {
				continue
			}
			d := roundedBoxSDF(px-cx, py-cy, hw, hh, rad)
			mask := clamp01f(0.5 - d)
			if mask <= 0.001 {
				continue
			}
			u := (px - rx) / rw
			sr, sg, sb, sa := sampleBilinear(u, v)
			sr, sg, sb = applyColorFilterRGB(sr, sg, sb, cmd.FilterBrightness, cmd.FilterGrayscale)
			blendPixel(img, x, y, sr, sg, sb, sa*mask*cm*opacity)
		}
	}
}

func (s *SoftwareCompositor) drawText(img *image.RGBA, cmd displaylist.Command, scale float32, clips *clipStack) {
	if cmd.Text == "" || cmd.Color.IsTransparent() {
		return
	}
	col := applyColorFilter(cmd.Color, cmd.FilterBrightness, cmd.FilterGrayscale)
	size := cmd.FontSize
	if size <= 0 {
		size = 14
	}
	pxSize := int(math.Round(float64(size * scale)))
	if pxSize < 6 {
		pxSize = 6
	}
	v := s.fonts.resolveVariant(cmd.FontFamily, cmd.FontWeight, cmd.Italic)
	ascent, _ := s.fonts.fontMetricsPx(v, pxSize)
	startX := cmd.Rect.X * scale
	penX := startX
	baselineY := cmd.Rect.Y*scale + ascent
	w := img.Bounds().Dx()
	h := img.Bounds().Dy()

	var prev rune
	for _, r := range cmd.Text {
		if r == '\n' {
			penX = startX
			baselineY += float32(pxSize) * 1.25
			prev = 0
			continue
		}
		penX += s.fonts.kernPx(v, pxSize, prev, r)
		prev = r
		g, synthetic, ok := s.atlas.getOrRasterize(s.fonts, v, pxSize, r)
		if !ok {
			continue
		}
		if !g.empty {
			gx0 := int(math.Round(float64(penX))) + g.bearingX
			gy0 := int(math.Round(float64(baselineY))) + g.bearingY
			for row := 0; row < g.height; row++ {
				py := gy0 + row
				if py < 0 || py >= h {
					continue
				}
				shear := 0
				if synthetic {
					shear = int(math.Round(float64(g.height-row) * 0.2))
				}
				for colIdx := 0; colIdx < g.width; colIdx++ {
					px := gx0 + colIdx + shear
					if px < 0 || px >= w {
						continue
					}
					cov := float32(s.atlas.pixels[(g.rect.Y+row)*s.atlas.width+g.rect.X+colIdx]) / 255.0
					if cov <= 0.001 {
						continue
					}
					cm := s.clipCoverage(float32(px)+0.5, float32(py)+0.5, clips)
					blendPixel(img, px, py, col.R, col.G, col.B, col.A*cov*cm)
				}
			}
		}
		penX += g.advance
	}

	// Underline and strike-through decorations.
	endX := penX
	thickness := float32(pxSize) * 0.075
	if thickness < 1 {
		thickness = 1
	}
	if cmd.Underline && endX > startX {
		uy := baselineY + float32(pxSize)*0.12
		s.drawLine(img, displaylist.Command{
			X1:        startX / scale,
			Y1:        uy / scale,
			X2:        endX / scale,
			Y2:        uy / scale,
			LineWidth: thickness / scale,
			Color:     col,
		}, scale, clips)
	}
	if cmd.Strike && endX > startX {
		sy := baselineY - ascent*0.33
		s.drawLine(img, displaylist.Command{
			X1:        startX / scale,
			Y1:        sy / scale,
			X2:        endX / scale,
			Y2:        sy / scale,
			LineWidth: thickness / scale,
			Color:     col,
		}, scale, clips)
	}
}
