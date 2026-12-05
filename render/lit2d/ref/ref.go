package ref

import (
	"errors"
	"fmt"
	"image"
	"math"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/lit2d"
)

// Errors returned by the oracle.
var (
	ErrConfig = errors.New("lit2d/ref: invalid config")
	ErrAtlas  = errors.New("lit2d/ref: invalid or unknown atlas")
	ErrLayers = errors.New("lit2d/ref: invalid layer art or layer id")
	ErrEnv    = errors.New("lit2d/ref: invalid environment")
	ErrArgs   = errors.New("lit2d/ref: invalid argument")
)

const maxSide = 8192 // largest Width or Height the oracle accepts

// Targets are the oracle's render targets. Every slice is tightly packed,
// row 0 on top, BW x BH pixels with BW = Width+2 and BH = Height+2. The slices
// alias the oracle: they stay valid, and change, until the next Submit.
type Targets struct {
	BW, BH int
	// Albedo is gAlbedo, RGBA8: sRGB r, g, b; a = occluder.
	Albedo []byte
	// Aux is gAux, RGBA8: depth byte, emissive, normal x, normal y.
	Aux []byte
	// Mat is gMat, RG8: material id, baked occlusion.
	Mat []byte
	// Depth is gDepth, one depth byte per pixel.
	Depth []byte
	// Final is the unlit path's output, RGBA8: palette colour; a = class index.
	Final []byte
}

type layerArt struct {
	src              *lit2d.Buffer
	w, h             int
	albedo, aux, mat []byte // private copies; mat is nil without material bytes
	z                float64
	par              [2]float64
	origin           image.Point
}

// Oracle is the CPU reference renderer. It implements lit2d.Sink. It is not
// safe for concurrent use. After warm-up, Submit allocates nothing as long as
// the Frame's own Encode does not grow.
type Oracle struct {
	cfg      lit2d.Config
	tolBytes int
	viewW    int
	viewH    int
	t        Targets
	env      lit2d.Env
	sky      *SkyTables
	snap     Snapper
	raw      *rawSnap
	atlases  map[lit2d.AtlasID]*lit2d.Buffer
	layers   []layerArt
	ui       lit2d.UILayer
	classLUT [256]uint8
	frames   uint64
}

var _ lit2d.Sink = (*Oracle)(nil)

// New returns an oracle for cfg. Width and Height are the view size in pixels
// (1..8192); the targets are two pixels larger on each axis. A zero Depth
// selects lit2d.DefaultDepth. The environment starts as lit2d.DefaultEnv.
func New(cfg lit2d.Config) (*Oracle, error) {
	if cfg.Width < 1 || cfg.Height < 1 || cfg.Width > maxSide || cfg.Height > maxSide {
		return nil, ErrConfig
	}
	if cfg.Depth.Tol == 0 && len(cfg.Depth.Bands) == 0 {
		cfg.Depth = lit2d.DefaultDepth()
	}
	if !(cfg.Depth.Tol >= 0) || cfg.Depth.Tol > 1 {
		return nil, ErrConfig
	}
	bw, bh := cfg.Width+2*lit2d.Padding, cfg.Height+2*lit2d.Padding
	n := bw * bh
	o := &Oracle{
		cfg: cfg, viewW: cfg.Width, viewH: cfg.Height,
		tolBytes: int(det.Floor(float64(cfg.Depth.Tol * 255))),
		t: Targets{BW: bw, BH: bh, Albedo: make([]byte, n*4), Aux: make([]byte, n*4),
			Mat: make([]byte, n*2), Depth: make([]byte, n), Final: make([]byte, n*4)},
		sky:     newSkyTables(bw, bh),
		atlases: map[lit2d.AtlasID]*lit2d.Buffer{},
		ui:      lit2d.UILayer{W: cfg.Width, H: cfg.Height, Pixels: make([]byte, cfg.Width*cfg.Height*4)},
	}
	if err := o.SetEnv(nil); err != nil {
		return nil, err
	}
	return o, nil
}

// SkyTables returns the sky tables of the last Submit. They are the whole
// input of the sky pass; the slices alias the oracle.
func (o *Oracle) SkyTables() *SkyTables { return o.sky }

// Targets returns the render targets of the last Submit.
func (o *Oracle) Targets() *Targets { return &o.t }

// ClassOf returns the scroll class of a depth byte for the last Submit, by the
// integer rule in the package comment.
func (o *Oracle) ClassOf(depthByte uint8) uint8 { return o.classLUT[depthByte] }

// SetSnap installs the palette snap. Use a *palette.GPUSnap from
// (*palette.LUT).GPUSnap: it carries the exact-colour overrides and its own
// dither strength. A nil snapper removes the palette. It replaces any
// palette set by SetPalette.
func (o *Oracle) SetSnap(s Snapper) { o.snap, o.raw = s, nil }

// SetPalette installs a palette from raw LUT bytes: N^3 cells of 4 bytes
// (nearest index, partner index, b, 255), index r + N*(g + N*b), N a whole
// cube root of len(LUT)/4. The cell of an 8-bit channel value v is
// min(N-1, floor(v*N/255)). The dither width is Env.Grade.Dither. This path has
// no exact-colour overrides; SetSnap with a GPUSnap does.
func (o *Oracle) SetPalette(p lit2d.Palette) error {
	s, err := newRawSnap(p, o.env.Grade.Dither)
	if err != nil {
		return err
	}
	o.raw, o.snap = s, s
	return nil
}

// SetMaterials accepts the material table and ignores it: the G-buffer holds
// material ids only, and the table matters from the composite pass on.
func (o *Oracle) SetMaterials(lit2d.MaterialTable) error { return nil }

func checkBuffer(b *lit2d.Buffer) bool {
	if b == nil || b.W < 1 || b.H < 1 || b.W > maxSide || b.H > maxSide {
		return false
	}
	n := b.W * b.H
	return len(b.Albedo) == n*4 && len(b.Aux) == n*4 && (len(b.Mat) == 0 || len(b.Mat) == n*2)
}

// SetAtlas registers sprite art. The oracle copies it.
func (o *Oracle) SetAtlas(id lit2d.AtlasID, pix *lit2d.Buffer) error {
	if !checkBuffer(pix) {
		return ErrAtlas
	}
	o.atlases[id] = &lit2d.Buffer{W: pix.W, H: pix.H, Albedo: append([]byte(nil), pix.Albedo...),
		Aux: append([]byte(nil), pix.Aux...), Mat: append([]byte(nil), pix.Mat...)}
	return nil
}

// SetLayers registers static layer art, copying it. A frame refers to layer i
// by LayerState.ID = i. Layer Z and Parallax are read only to place the sky
// (see the package comment).
func (o *Oracle) SetLayers(layers []lit2d.Layer) error {
	out := make([]layerArt, len(layers))
	for i, l := range layers {
		if !checkBuffer(l.Pix) || !finite(l.Z) || !finite(l.Parallax[0]) || !finite(l.Parallax[1]) {
			return fmt.Errorf("%w: layer %d", ErrLayers, i)
		}
		p := l.Pix
		a := layerArt{src: p, w: p.W, h: p.H, z: l.Z, par: l.Parallax, origin: l.Origin,
			albedo: append([]byte(nil), p.Albedo...), aux: append([]byte(nil), p.Aux...)}
		if len(p.Mat) > 0 {
			a.mat = append([]byte(nil), p.Mat...)
		}
		out[i] = a
	}
	o.layers = out
	return nil
}

func finite(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

// UpdateLayerRect re-reads rectangle r (layer texels, clipped to the layer)
// from the Buffer given to SetLayers into the oracle's copy, as the GPU
// re-uploads a rectangle from the CPU arrays.
func (o *Oracle) UpdateLayerRect(layer int, r image.Rectangle) error {
	if layer < 0 || layer >= len(o.layers) {
		return ErrLayers
	}
	l := &o.layers[layer]
	r = r.Intersect(image.Rect(0, 0, l.w, l.h))
	src := l.src
	if len(src.Albedo) != l.w*l.h*4 || len(src.Aux) != l.w*l.h*4 || (l.mat != nil && len(src.Mat) != l.w*l.h*2) {
		return ErrLayers
	}
	for y := r.Min.Y; y < r.Max.Y; y++ {
		a, b := (y*l.w+r.Min.X)*4, (y*l.w+r.Max.X)*4
		copy(l.albedo[a:b], src.Albedo[a:b])
		copy(l.aux[a:b], src.Aux[a:b])
		if l.mat != nil {
			copy(l.mat[a/2:b/2], src.Mat[a/2:b/2])
		}
	}
	return nil
}

// SetEnv installs the environment (nil selects lit2d.DefaultEnv for the view
// size). The G-buffer reads Sky only; Grade.Dither sets the snap width of a
// raw palette. The oracle keeps a shallow copy.
func (o *Oracle) SetEnv(e *lit2d.Env) error {
	var env lit2d.Env
	if e == nil {
		env = lit2d.DefaultEnv(o.viewW, o.viewH)
	} else {
		env = *e
	}
	s := env.Sky
	for _, v := range [...]float64{s.Top[0], s.Top[1], s.Top[2], s.Bottom[0], s.Bottom[1], s.Bottom[2],
		s.Glow.X, s.Glow.Y, s.Glow.Radius, s.Glow.Color[0], s.Glow.Color[1], s.Glow.Color[2], env.Grade.Dither} {
		if !finite(v) {
			return ErrEnv
		}
	}
	o.env = env
	o.sky.setEnv(&o.env.Sky, o.viewW, o.viewH)
	if o.raw != nil {
		o.raw.setDither(env.Grade.Dither)
	}
	return nil
}

// UI returns the oracle's UI surface. The G-buffer and unlit path do not
// compose it; it is stored for the present stage.
func (o *Oracle) UI() *lit2d.UILayer { return &o.ui }

// Settle does nothing: the G-buffer and unlit path have no history.
func (o *Oracle) Settle() error { return nil }
