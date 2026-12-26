// Package compositor implements a cross-platform 2D + TrueType text compositor
// consuming displaylist.Frame commands. It uses github.com/gogpu/wgpu (Vulkan,
// Metal, DX12) when available and provides a matching pure-Go anti-aliased
// software fallback.
package compositor

import (
	"image"
	"math"

	"m31labs.dev/gosx/desktop/nativegpu/displaylist"
	"m31labs.dev/gosx/desktop/nativegpu/input"
)

// Config configures a Compositor instance.
type Config struct {
	// Width and Height specify the initial logical pixel dimensions.
	Width  int
	Height int
	// Scale is the HiDPI scale factor (logical to physical pixels). Defaults to 1.
	Scale float32
	// Surface is the optional native OS window/surface handle for Present.
	// Leave Kind empty or "headless" for offscreen rendering.
	Surface input.NativeSurfaceHandle
	// PreferSoftware forces the pure-Go software compositor even if a GPU exists.
	PreferSoftware bool
}

// Compositor renders displaylist.Frame values either to an RGBA image or to a
// configured native window surface.
type Compositor interface {
	RenderToImage(frame displaylist.Frame) (*image.RGBA, error)
	Present(frame displaylist.Frame) error
	Resize(w, h int) error
	BackendInfo() string
	Close() error
}

// TextMeasurer measures text strings using the compositor's loaded fonts.
type TextMeasurer interface {
	MeasureText(text, family string, size float32, weight int) (width, height float32)
}

// New returns a real wgpu GPU compositor when available (unless
// cfg.PreferSoftware is true), falling back gracefully to NewSoftware only if
// GPU initialization fails.
func New(cfg Config) (Compositor, error) {
	cfg = normalizeConfig(cfg)
	if cfg.PreferSoftware {
		return NewSoftware(cfg), nil
	}
	c, err := NewWGPU(cfg)
	if err != nil {
		return NewSoftware(cfg), nil
	}
	return c, nil
}

// NewTextMeasurer returns a TextMeasurer backed by loaded system TrueType fonts
// (with deterministic fallback metrics if no fonts are installed).
func NewTextMeasurer() TextMeasurer {
	return defaultFontCache()
}

// MeasureText measures text using the shared system font cache.
func MeasureText(text, family string, size float32, weight int) (width, height float32) {
	return defaultFontCache().MeasureText(text, family, size, weight)
}

func normalizeConfig(cfg Config) Config {
	if cfg.Width <= 0 {
		cfg.Width = 1
	}
	if cfg.Height <= 0 {
		cfg.Height = 1
	}
	if cfg.Scale <= 0 || math.IsNaN(float64(cfg.Scale)) || math.IsInf(float64(cfg.Scale), 0) {
		cfg.Scale = 1
	}
	return cfg
}

func resolveFrameSize(frame displaylist.Frame, fallbackW, fallbackH int, fallbackScale float32) (physW, physH int, scale float32) {
	scale = frame.Scale
	if scale <= 0 || math.IsNaN(float64(scale)) || math.IsInf(float64(scale), 0) {
		scale = fallbackScale
	}
	if scale <= 0 {
		scale = 1
	}
	w := frame.Width
	if w <= 0 {
		w = fallbackW
	}
	h := frame.Height
	if h <= 0 {
		h = fallbackH
	}
	if w <= 0 {
		w = 1
	}
	if h <= 0 {
		h = 1
	}
	physW = int(math.Round(float64(w) * float64(scale)))
	physH = int(math.Round(float64(h) * float64(scale)))
	if physW < 1 {
		physW = 1
	}
	if physH < 1 {
		physH = 1
	}
	return physW, physH, scale
}

func clamp01f(v float32) float32 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func clampf(v, lo, hi float32) float32 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func isHeadlessSurface(h input.NativeSurfaceHandle) bool {
	return h.Kind == "" || h.Kind == "headless"
}

// normalizedRadii scales and clamps per-corner radii so adjacent corners never
// exceed the rectangle dimensions (CSS Backgrounds & Borders corner overlap rule).
func normalizedRadii(r displaylist.Radii, w, h float32) [4]float32 {
	tl := r.TL
	tr := r.TR
	br := r.BR
	bl := r.BL
	if tl < 0 {
		tl = 0
	}
	if tr < 0 {
		tr = 0
	}
	if br < 0 {
		br = 0
	}
	if bl < 0 {
		bl = 0
	}
	if w <= 0 || h <= 0 {
		return [4]float32{}
	}
	f := float32(1)
	if s := tl + tr; s > w && s > 0 {
		if k := w / s; k < f {
			f = k
		}
	}
	if s := bl + br; s > w && s > 0 {
		if k := w / s; k < f {
			f = k
		}
	}
	if s := tl + bl; s > h && s > 0 {
		if k := h / s; k < f {
			f = k
		}
	}
	if s := tr + br; s > h && s > 0 {
		if k := h / s; k < f {
			f = k
		}
	}
	return [4]float32{tl * f, tr * f, br * f, bl * f}
}

// clipEntry represents a single pushed rounded clip region in physical pixels.
type clipEntry struct {
	rect  displaylist.Rect
	radii [4]float32
}

// clipStack tracks nested clip regions. The bounding box is the intersection of
// all pushed rects (used for scissor rects and early culling); entries retains
// rounded clips for accurate corner masking.
type clipStack struct {
	bounds  displaylist.Rect
	entries []clipEntry
}

func newClipStack(physW, physH int) clipStack {
	return clipStack{
		bounds: displaylist.Rect{X: 0, Y: 0, W: float32(physW), H: float32(physH)},
	}
}

func (s *clipStack) push(rect displaylist.Rect, radii [4]float32) {
	s.entries = append(s.entries, clipEntry{rect: rect, radii: radii})
	s.recomputeBounds()
}

func (s *clipStack) pop() {
	if len(s.entries) == 0 {
		return
	}
	s.entries = s.entries[:len(s.entries)-1]
	s.recomputeBounds()
}

func (s *clipStack) reset(physW, physH int) {
	s.bounds = displaylist.Rect{X: 0, Y: 0, W: float32(physW), H: float32(physH)}
	s.entries = s.entries[:0]
}

func (s *clipStack) recomputeBounds() {
	if len(s.entries) == 0 {
		return
	}
	cur := s.entries[0].rect
	for i := 1; i < len(s.entries); i++ {
		cur = cur.Intersect(s.entries[i].rect)
	}
	s.bounds = cur
}

func (s *clipStack) effectiveBounds(physW, physH int) displaylist.Rect {
	vp := displaylist.Rect{X: 0, Y: 0, W: float32(physW), H: float32(physH)}
	if len(s.entries) == 0 {
		return vp
	}
	return vp.Intersect(s.bounds)
}

// activeRoundedClip returns the innermost clip entry with any non-zero radius,
// or zero-width rect if none is active.
func (s *clipStack) activeRoundedClip() (cx, cy, hw, hh float32, radii [4]float32) {
	for i := len(s.entries) - 1; i >= 0; i-- {
		e := s.entries[i]
		if e.radii[0] > 0 || e.radii[1] > 0 || e.radii[2] > 0 || e.radii[3] > 0 {
			hw = e.rect.W * 0.5
			hh = e.rect.H * 0.5
			return e.rect.X + hw, e.rect.Y + hh, hw, hh, e.radii
		}
	}
	return 0, 0, -1, -1, [4]float32{}
}

// roundedBoxSDF returns the signed distance from p (relative to box center) to
// a rounded box with half-extents (hw, hh) and corner radii [TL, TR, BR, BL].
// Negative inside, positive outside. Coordinates are Y-down.
func roundedBoxSDF(px, py, hw, hh float32, r [4]float32) float32 {
	var cr float32
	if px >= 0 {
		if py < 0 {
			cr = r[1] // TR
		} else {
			cr = r[2] // BR
		}
	} else {
		if py < 0 {
			cr = r[0] // TL
		} else {
			cr = r[3] // BL
		}
	}
	qx := float32(math.Abs(float64(px))) - hw + cr
	qy := float32(math.Abs(float64(py))) - hh + cr
	mqx := qx
	if mqx < 0 {
		mqx = 0
	}
	mqy := qy
	if mqy < 0 {
		mqy = 0
	}
	outside := float32(math.Hypot(float64(mqx), float64(mqy)))
	inside := qx
	if qy > inside {
		inside = qy
	}
	if inside > 0 {
		inside = 0
	}
	return outside + inside - cr
}
