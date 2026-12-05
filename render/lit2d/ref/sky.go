// Sky evaluation in whole numbers. The gradient and glow follow pixelcore
// shaders/gbuffer.glsl.js:34-47 and the home view of shaders/common.glsl.js:161-166.

package ref

import (
	"math/bits"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/lit2d"
)

const (
	skyFixed     = 16    // position fixed point: 1/16 px
	skyLinOne    = 65536 // linear colour 1.0
	skyWeightOne = 4096  // glow weight 1.0
	skyEncSize   = 4096  // sRGB encode table covers linear 0..1 in 1/4096 steps
	skyMaxR16    = 16384 // glow radius cap: 1024 px, keeps d^2 inside int32
	skyWeights   = 1026  // glow weight table entries
)

// SkyTables is everything the sky needs for one frame, as whole numbers. The
// CPU fills it once per frame; the GPU sky pass reads the same tables, so both
// produce the same bytes. For buffer pixel (x, y):
//
//	w   = GlowOn && |dx| <= GlowR16 && |dy| <= GlowR16 && d2 <= GlowR2
//	      ? GlowW[d2 >> GlowShift] : 0
//	      with dx = ColX[x] - GlowX, dy = RowY[y] - GlowY, d2 = dx*dx + dy*dy
//	lin = min(65536, Base[y][c] + (GlowColor[c]*w + 2048) >> 12)
//	out = Enc[(lin + 8) >> 4]
//
// Positions are in 1/16 px, linear colours in 1/65536, weights in 1/4096.
type SkyTables struct {
	// ColX and RowY hold the home-view pixel centre of each buffer column and
	// row, in 1/16 px (hv*16 + 8, hv rounded to 1/16).
	ColX, RowY []int32
	// Base holds the gradient colour of each buffer row, linear, 0..65536.
	Base [][3]int32
	// GlowOn is false when the glow is disabled or has no colour.
	GlowOn bool
	// GlowX, GlowY and GlowR16 are the glow centre and radius in 1/16 px.
	GlowX, GlowY, GlowR16 int32
	// GlowR2 is GlowR16 squared; GlowShift is the right shift that maps d2
	// into GlowW.
	GlowR2    int32
	GlowShift uint
	// GlowColor is the linear glow colour, 0..65536 per channel.
	GlowColor [3]int32
	// GlowW is the smoothstep weight, 0..4096, indexed by d2 >> GlowShift.
	GlowW [skyWeights]uint16
	// Enc maps linear 0..4096 (1/4096 steps) to an sRGB byte.
	Enc [skyEncSize + 1]uint8
}

func newSkyTables(bw, bh int) *SkyTables {
	t := &SkyTables{ColX: make([]int32, bw), RowY: make([]int32, bh), Base: make([][3]int32, bh)}
	for i := range t.Enc {
		c := float64(i) / skyEncSize
		v := float64(12.92 * c)
		if c > 0.0031308 {
			v = float64(1.055*det.Pow(c, 1/2.4)) - 0.055
		}
		t.Enc[i] = uint8(det.Round(float64(255 * min(1, max(0, v)))))
	}
	return t
}

// setEnv fills the parts that depend only on the environment and view size.
func (t *SkyTables) setEnv(e *lit2d.SkyEnv, viewW, viewH int) {
	g := e.Glow
	t.GlowOn = false
	t.GlowW = [skyWeights]uint16{}
	if !g.Enabled {
		return
	}
	for c := 0; c < 3; c++ {
		t.GlowColor[c] = int32(det.Round(skyLinOne * min(1, max(0, g.Color[c]))))
		t.GlowOn = t.GlowOn || t.GlowColor[c] > 0
	}
	if !t.GlowOn {
		return
	}
	fw, fh := float64(viewW), float64(viewH)
	t.GlowX = int32(det.Round(skyFixed * float64(g.X*fw)))
	t.GlowY = int32(det.Round(skyFixed * float64(g.Y*fh)))
	r := det.Round(skyFixed * max(1, float64(g.Radius*fh)))
	t.GlowR16 = int32(min(skyMaxR16, r))
	t.GlowR2 = t.GlowR16 * t.GlowR16
	t.GlowShift = uint(max(0, bits.Len32(uint32(t.GlowR2))-10))
	n := int(t.GlowR2>>t.GlowShift) + 1
	for i := 0; i < n && i < skyWeights; i++ {
		s := float64(int64(i)<<t.GlowShift) / float64(t.GlowR2)
		d := min(1, max(0, 1-det.Sqrt(s)))
		w := float64(float64(d*d) * (3 - 2*d))
		t.GlowW[i] = uint16(det.Round(skyWeightOne * w))
	}
}

// homeView returns the home-view position of layer pixel lp on one axis.
func homeView(lp int64, half, par, rng float64) float64 {
	p := max(par, 1e-3)
	hc := min(rng, max(0, (float64(lp)-half)/p))
	return float64(lp) - float64(hc*p)
}

// setFrame fills the per-frame tables. scroll is the sky class's integer
// scroll; par and rng are the home-view parallax and camera travel per axis.
func (t *SkyTables) setFrame(e *lit2d.SkyEnv, viewW, viewH int, scroll [2]int32, par, rng [2]float64) {
	halfX, halfY := float64(viewW)/2, float64(viewH)/2
	for x := range t.ColX {
		hv := homeView(int64(x)+int64(scroll[0]), halfX, par[0], rng[0])
		t.ColX[x] = int32(det.Round(skyFixed*hv)) + skyFixed/2
	}
	for y := range t.RowY {
		hv := homeView(int64(y)+int64(scroll[1]), halfY, par[1], rng[1])
		t.RowY[y] = int32(det.Round(skyFixed*hv)) + skyFixed/2
		v := hv + 0.5
		tt := min(1, max(0, v/float64(viewH)))
		for c := 0; c < 3; c++ {
			m := float64(e.Top[c]*(1-tt)) + float64(e.Bottom[c]*tt)
			t.Base[y][c] = int32(det.Round(skyLinOne * min(1, max(0, m))))
		}
	}
}

// Pixel returns the sky colour of buffer pixel (x, y).
func (t *SkyTables) Pixel(x, y int) (r, g, b uint8) {
	var w int32
	if t.GlowOn {
		dx, dy := t.ColX[x]-t.GlowX, t.RowY[y]-t.GlowY
		if dx < 0 {
			dx = -dx
		}
		if dy < 0 {
			dy = -dy
		}
		if dx <= t.GlowR16 && dy <= t.GlowR16 {
			if d2 := dx*dx + dy*dy; d2 <= t.GlowR2 {
				w = int32(t.GlowW[d2>>t.GlowShift])
			}
		}
	}
	base := &t.Base[y]
	var out [3]uint8
	for c := 0; c < 3; c++ {
		lin := min(skyLinOne, base[c]+(t.GlowColor[c]*w+skyWeightOne/2)>>12)
		out[c] = t.Enc[(lin+8)>>4]
	}
	return out[0], out[1], out[2]
}
