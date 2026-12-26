// Package displaylist defines the GPU-neutral 2D drawing commands shared
// between application UI builders and native GPU compositors.
package displaylist

import (
	"strconv"
	"strings"
)

// Color is a straight (non-premultiplied) sRGB RGBA color with components in [0, 1].
type Color struct {
	R, G, B, A float32
}

// RGBA constructs a Color from 8-bit sRGB channels.
func RGBA(r, g, b, a uint8) Color {
	return Color{
		R: float32(r) / 255.0,
		G: float32(g) / 255.0,
		B: float32(b) / 255.0,
		A: float32(a) / 255.0,
	}
}

// Hex parses #rgb, #rgba, #rrggbb, or #rrggbbaa strings into a Color.
// Invalid inputs return transparent black.
func Hex(s string) Color {
	s = strings.TrimSpace(strings.TrimPrefix(s, "#"))
	switch len(s) {
	case 3:
		r, er := strconv.ParseUint(s[0:1]+s[0:1], 16, 8)
		g, eg := strconv.ParseUint(s[1:2]+s[1:2], 16, 8)
		b, eb := strconv.ParseUint(s[2:3]+s[2:3], 16, 8)
		if er != nil || eg != nil || eb != nil {
			return Color{}
		}
		return RGBA(uint8(r), uint8(g), uint8(b), 255)
	case 4:
		r, er := strconv.ParseUint(s[0:1]+s[0:1], 16, 8)
		g, eg := strconv.ParseUint(s[1:2]+s[1:2], 16, 8)
		b, eb := strconv.ParseUint(s[2:3]+s[2:3], 16, 8)
		a, ea := strconv.ParseUint(s[3:4]+s[3:4], 16, 8)
		if er != nil || eg != nil || eb != nil || ea != nil {
			return Color{}
		}
		return RGBA(uint8(r), uint8(g), uint8(b), uint8(a))
	case 6:
		r, er := strconv.ParseUint(s[0:2], 16, 8)
		g, eg := strconv.ParseUint(s[2:4], 16, 8)
		b, eb := strconv.ParseUint(s[4:6], 16, 8)
		if er != nil || eg != nil || eb != nil {
			return Color{}
		}
		return RGBA(uint8(r), uint8(g), uint8(b), 255)
	case 8:
		r, er := strconv.ParseUint(s[0:2], 16, 8)
		g, eg := strconv.ParseUint(s[2:4], 16, 8)
		b, eb := strconv.ParseUint(s[4:6], 16, 8)
		a, ea := strconv.ParseUint(s[6:8], 16, 8)
		if er != nil || eg != nil || eb != nil || ea != nil {
			return Color{}
		}
		return RGBA(uint8(r), uint8(g), uint8(b), uint8(a))
	default:
		return Color{}
	}
}

func clamp01(v float32) float32 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

// ToRGBA8 converts a Color to clamped 8-bit channels.
func (c Color) ToRGBA8() [4]uint8 {
	return [4]uint8{
		uint8(clamp01(c.R)*255 + 0.5),
		uint8(clamp01(c.G)*255 + 0.5),
		uint8(clamp01(c.B)*255 + 0.5),
		uint8(clamp01(c.A)*255 + 0.5),
	}
}

// IsTransparent reports whether the color has zero alpha.
func (c Color) IsTransparent() bool {
	return c.A <= 0
}

// Rect is an axis-aligned rectangle in logical pixels.
type Rect struct {
	X, Y, W, H float32
}

// Contains reports whether (x, y) falls inside r (left/top inclusive, right/bottom exclusive).
func (r Rect) Contains(x, y float32) bool {
	return r.W > 0 && r.H > 0 && x >= r.X && x < r.X+r.W && y >= r.Y && y < r.Y+r.H
}

// Empty reports whether the rectangle has zero or negative area.
func (r Rect) Empty() bool {
	return r.W <= 0 || r.H <= 0
}

// Intersect returns the overlapping rectangle of r and o.
func (r Rect) Intersect(o Rect) Rect {
	x0 := r.X
	if o.X > x0 {
		x0 = o.X
	}
	y0 := r.Y
	if o.Y > y0 {
		y0 = o.Y
	}
	x1 := r.X + r.W
	if ox1 := o.X + o.W; ox1 < x1 {
		x1 = ox1
	}
	y1 := r.Y + r.H
	if oy1 := o.Y + o.H; oy1 < y1 {
		y1 = oy1
	}
	if x1 <= x0 || y1 <= y0 {
		return Rect{}
	}
	return Rect{X: x0, Y: y0, W: x1 - x0, H: y1 - y0}
}

// Radii specifies per-corner rounded-rectangle radii in logical pixels.
type Radii struct {
	TL, TR, BR, BL float32
}

// UniformRadius returns Radii with the same radius on all four corners.
func UniformRadius(r float32) Radii {
	if r < 0 {
		r = 0
	}
	return Radii{TL: r, TR: r, BR: r, BL: r}
}

// Gradient defines a two-stop linear gradient. AngleDeg follows clockwise degrees
// (0 = bottom-to-top, 90 = left-to-right, 180 = top-to-bottom).
type Gradient struct {
	Enabled  bool
	AngleDeg float32
	From, To Color
}

// CmdKind identifies the drawing operation carried by a Command.
type CmdKind uint8

const (
	CmdFillRect CmdKind = iota
	CmdBoxShadow
	CmdDrawText
	CmdDrawImage
	CmdDrawLine
	CmdPushClip
	CmdPopClip
)

// Command is one self-contained GPU drawing operation.
type Command struct {
	Kind             CmdKind
	Rect             Rect
	Radii            Radii
	Color            Color
	BorderWidth      float32
	BorderColor      Color
	Gradient         Gradient
	ShadowOffsetX    float32
	ShadowOffsetY    float32
	ShadowBlur       float32
	ShadowSpread     float32
	InsetShadow      bool
	BackdropBlur     float32
	FilterBlur       float32
	FilterBrightness float32
	FilterGrayscale  float32
	Text             string
	FontFamily       string
	FontSize         float32
	FontWeight       int
	Italic           bool
	Underline        bool
	Strike           bool
	ImageKey         string
	ImageWidth       int
	ImageHeight      int
	ImageRGBA        []byte
	Opacity          float32
	X1, Y1           float32
	X2, Y2           float32
	LineWidth        float32
}

// Frame is a complete display list for one viewport frame.
type Frame struct {
	Width      int
	Height     int
	Scale      float32
	Background Color
	Commands   []Command
}

// Builder accumulates Commands into a Frame.
type Builder struct {
	frame Frame
}

// NewBuilder returns a Builder sized to width x height logical pixels.
func NewBuilder(width, height int, scale float32, bg Color) *Builder {
	if scale <= 0 {
		scale = 1
	}
	return &Builder{
		frame: Frame{
			Width:      width,
			Height:     height,
			Scale:      scale,
			Background: bg,
			Commands:   make([]Command, 0, 64),
		},
	}
}

// FillRect appends a solid, gradient, and/or bordered rounded rectangle.
func (b *Builder) FillRect(rect Rect, radii Radii, color Color, borderWidth float32, borderColor Color, gradient Gradient) {
	if rect.Empty() {
		return
	}
	b.frame.Commands = append(b.frame.Commands, Command{
		Kind:        CmdFillRect,
		Rect:        rect,
		Radii:       radii,
		Color:       color,
		BorderWidth: borderWidth,
		BorderColor: borderColor,
		Gradient:    gradient,
		Opacity:     1,
	})
}

// FillRectWithBackdrop appends a solid, gradient, and/or bordered rounded
// rectangle with an optional backdrop-filter blur radius in logical pixels.
func (b *Builder) FillRectWithBackdrop(rect Rect, radii Radii, color Color, borderWidth float32, borderColor Color, gradient Gradient, backdropBlur float32) {
	if rect.Empty() {
		return
	}
	if backdropBlur < 0 {
		backdropBlur = 0
	}
	b.frame.Commands = append(b.frame.Commands, Command{
		Kind:         CmdFillRect,
		Rect:         rect,
		Radii:        radii,
		Color:        color,
		BorderWidth:  borderWidth,
		BorderColor:  borderColor,
		Gradient:     gradient,
		BackdropBlur: backdropBlur,
		Opacity:      1,
	})
}

// BoxShadow appends a soft drop shadow for a rounded rectangle.
func (b *Builder) BoxShadow(rect Rect, radii Radii, color Color, offsetX, offsetY, blur, spread float32) {
	if rect.Empty() || color.IsTransparent() {
		return
	}
	b.frame.Commands = append(b.frame.Commands, Command{
		Kind:          CmdBoxShadow,
		Rect:          rect,
		Radii:         radii,
		Color:         color,
		ShadowOffsetX: offsetX,
		ShadowOffsetY: offsetY,
		ShadowBlur:    blur,
		ShadowSpread:  spread,
		Opacity:       1,
	})
}

// InsetBoxShadow appends an inset soft shadow for a rounded rectangle.
func (b *Builder) InsetBoxShadow(rect Rect, radii Radii, color Color, offsetX, offsetY, blur, spread float32) {
	if rect.Empty() || color.IsTransparent() {
		return
	}
	b.frame.Commands = append(b.frame.Commands, Command{
		Kind:          CmdBoxShadow,
		Rect:          rect,
		Radii:         radii,
		Color:         color,
		ShadowOffsetX: offsetX,
		ShadowOffsetY: offsetY,
		ShadowBlur:    blur,
		ShadowSpread:  spread,
		InsetShadow:   true,
		Opacity:       1,
	})
}

// SetLastCommandFilter attaches filter parameters to the most
// recently appended command. It is a no-op if no commands have been added.
// Negative blur values are clamped to 0, and grayscale is clamped to [0, 1].
// A brightness of 0 means the default 1.0.
func (b *Builder) SetLastCommandFilter(blur, brightness, grayscale float32) {
	if len(b.frame.Commands) == 0 {
		return
	}
	if blur < 0 {
		blur = 0
	}
	grayscale = clamp01(grayscale)
	cmd := &b.frame.Commands[len(b.frame.Commands)-1]
	cmd.FilterBlur = blur
	cmd.FilterBrightness = brightness
	cmd.FilterGrayscale = grayscale
}

// DrawText appends a text run whose top-left origin is (rect.X, rect.Y).
func (b *Builder) DrawText(rect Rect, text, fontFamily string, fontSize float32, fontWeight int, italic, underline, strike bool, color Color) {
	if text == "" || color.IsTransparent() {
		return
	}
	if fontSize <= 0 {
		fontSize = 14
	}
	if fontWeight <= 0 {
		fontWeight = 400
	}
	b.frame.Commands = append(b.frame.Commands, Command{
		Kind:       CmdDrawText,
		Rect:       rect,
		Text:       text,
		FontFamily: fontFamily,
		FontSize:   fontSize,
		FontWeight: fontWeight,
		Italic:     italic,
		Underline:  underline,
		Strike:     strike,
		Color:      color,
		Opacity:    1,
	})
}

// DrawImage appends an RGBA image blit clipped to optional corner radii.
func (b *Builder) DrawImage(rect Rect, radii Radii, key string, imgW, imgH int, rgba []byte, opacity float32) {
	if rect.Empty() || imgW <= 0 || imgH <= 0 || len(rgba) < imgW*imgH*4 || opacity <= 0 {
		return
	}
	if opacity > 1 {
		opacity = 1
	}
	b.frame.Commands = append(b.frame.Commands, Command{
		Kind:        CmdDrawImage,
		Rect:        rect,
		Radii:       radii,
		ImageKey:    key,
		ImageWidth:  imgW,
		ImageHeight: imgH,
		ImageRGBA:   rgba,
		Opacity:     opacity,
	})
}

// DrawLine appends a line segment between (x1, y1) and (x2, y2).
func (b *Builder) DrawLine(x1, y1, x2, y2, width float32, color Color) {
	if color.IsTransparent() || width <= 0 {
		return
	}
	b.frame.Commands = append(b.frame.Commands, Command{
		Kind:      CmdDrawLine,
		X1:        x1,
		Y1:        y1,
		X2:        x2,
		Y2:        y2,
		LineWidth: width,
		Color:     color,
		Opacity:   1,
	})
}

// PushClip pushes a rounded clip rectangle onto the compositor clip stack.
func (b *Builder) PushClip(rect Rect, radii Radii) {
	b.frame.Commands = append(b.frame.Commands, Command{
		Kind:    CmdPushClip,
		Rect:    rect,
		Radii:   radii,
		Opacity: 1,
	})
}

// PopClip pops the most recent clip rectangle.
func (b *Builder) PopClip() {
	b.frame.Commands = append(b.frame.Commands, Command{
		Kind:    CmdPopClip,
		Opacity: 1,
	})
}

// Frame returns the accumulated Frame.
func (b *Builder) Frame() Frame {
	return b.frame
}
