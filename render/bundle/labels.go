//go:build !js || !wasm

package bundle

import (
	"cmp"
	"fmt"
	"image"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/image/colornames"
	"golang.org/x/image/font/gofont/gobold"
	"golang.org/x/image/font/gofont/gomono"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/vector"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/textlayout"
)

// This file draws RenderBundle.Labels as the page's style sheet does: a rounded
// box with a border and a soft shadow, and the text of textlayout in it. Each
// label becomes an image that the sprite pass draws.

const (
	// The border lies in the padding.
	labelPaddingX = 10
	labelPaddingY = 8
	labelBorder   = 1
	labelRadius   = 12

	// The shadow is 0 14px 32px rgba(3, 10, 16, 0.28). A blur of 32 pixels has
	// a deviation of 16, and labelShadowReach is three of them.
	labelShadowDrop  = 14
	labelShadowBlur  = 16
	labelShadowReach = 48

	// labelMaxSide bounds the image of one label.
	labelMaxSide = 4096

	labelDefaultFont       = `600 13px "IBM Plex Sans", "Segoe UI", sans-serif`
	labelDefaultColor      = "#ecf7ff"
	labelDefaultBackground = "rgba(8, 21, 31, 0.82)"
	labelDefaultBorder     = "rgba(141, 225, 255, 0.24)"
)

type labelLayer struct {
	labelFonts  []labelFont
	labelShaper *textlayout.OpenTypeShaper
	labelImages map[string]*labelImage
}

type labelFont struct {
	family string // in lower case; empty for a built-in face
	weight int
	italic bool
	mono   bool
	*glyphFont
}

// labelImage is a drawn label. The image is nil when it would be too large.
type labelImage struct {
	image         *spriteImage
	width, height float64 // the box, without the shadow
	used          uint64
	note          string // target of a diagnostic to clear with the image
}

func (r *Renderer) registerFonts(fonts []Font) error {
	for _, f := range fonts {
		if err := r.addLabelFont(f, strings.ToLower(strings.TrimSpace(f.Family)), false); err != nil {
			return err
		}
	}
	return nil
}

func (r *Renderer) addLabelFont(f Font, family string, mono bool) error {
	// The shaper names a face by its place in labelFonts.
	parsed, err := newGlyphFont(glyphFontName(len(r.labelFonts)), f.Data)
	if err != nil {
		return fmt.Errorf("bundle: font %q: %w", f.Family, err)
	}
	weight := f.Weight
	if weight == 0 {
		weight = 400
	}
	r.labelFonts = append(r.labelFonts, labelFont{family: family, weight: weight, italic: f.Italic, mono: mono, glyphFont: parsed})
	return nil
}

// ensureLabelFonts adds the built-in Go fonts behind those of the program, so
// that they also stand in for characters that those lack.
func (r *Renderer) ensureLabelFonts() error {
	if r.labelShaper != nil {
		return nil
	}
	for _, own := range []struct {
		Font
		mono bool
	}{
		{Font{Family: "Go", Weight: 400, Data: goregular.TTF}, false},
		{Font{Family: "Go", Weight: 700, Data: gobold.TTF}, false},
		{Font{Family: "Go Mono", Weight: 400, Data: gomono.TTF}, true},
	} {
		if err := r.addLabelFont(own.Font, "", own.mono); err != nil {
			return err
		}
	}
	r.labelShaper = textlayout.NewOpenTypeShaper()
	for _, own := range r.labelFonts {
		r.labelShaper.AddFont(own.shape)
	}
	return nil
}

// cssFont is what a label uses of the CSS font shorthand.
type cssFont struct {
	size     float64
	weight   int
	italic   bool
	families []string // in lower case
}

func parseCSSFont(value string) (cssFont, bool) {
	out := cssFont{weight: 400}
	rest := strings.TrimSpace(value)
	for rest != "" {
		word, tail, _ := strings.Cut(rest, " ")
		rest = strings.TrimSpace(tail)
		word = strings.ToLower(word)
		size, _, _ := strings.Cut(word, "/")
		if px, ok := cssLength(size); ok {
			out.size = px
			break
		}
		switch weight, err := strconv.Atoi(word); {
		case err == nil && weight >= 1 && weight <= 1000: // the range of CSS
			out.weight = weight
		case word == "bold", word == "bolder":
			out.weight = 700
		case word == "italic", word == "oblique":
			out.italic = true
		}
	}
	for _, family := range strings.Split(rest, ",") {
		if family = strings.ToLower(strings.Trim(strings.TrimSpace(family), `"'`)); family != "" {
			out.families = append(out.families, family)
		}
	}
	return out, out.size > 0 && len(out.families) > 0
}

func cssLength(word string) (float64, bool) {
	for _, unit := range []struct {
		name string
		px   float64
	}{{"px", 1}, {"pt", 4.0 / 3}, {"rem", 16}, {"em", 16}} {
		if digits, ok := strings.CutSuffix(word, unit.name); ok {
			value, err := strconv.ParseFloat(digits, 64)
			return value * unit.px, err == nil && value > 0 && value < labelMaxSide
		}
	}
	return 0, false
}

// labelFace picks the first family that the program registered, and a built-in
// font otherwise. It returns the place in labelFonts.
func (r *Renderer) labelFace(f cssFont) int {
	pick := func(match func(labelFont) bool) int {
		best, least := -1, math.MaxInt
		for i, own := range r.labelFonts {
			distance := max(own.weight-f.weight, f.weight-own.weight)
			if own.italic != f.italic {
				distance += 1000
			}
			if match(own) && distance < least {
				best, least = i, distance
			}
		}
		return best
	}
	for _, family := range f.families {
		if family == "monospace" || family == "ui-monospace" {
			return pick(func(own labelFont) bool { return own.mono })
		}
		if best := pick(func(own labelFont) bool { return own.family != "" && own.family == family }); best >= 0 {
			return best
		}
	}
	return pick(func(own labelFont) bool { return own.family == "" && !own.mono })
}

// labelText is a font at a size.
type labelText struct {
	fonts  []labelFont
	shaper *textlayout.OpenTypeShaper
	face   int
	size   float64
	// missing is set once a character is in none of the fonts.
	missing bool
}

// each calls draw with every glyph of a text and its x, and returns the width.
func (t *labelText) each(text string, draw func(f *glyphFont, id int, x float64)) float64 {
	shaped, err := t.shaper.Shape(glyphFontName(t.face), text)
	if err != nil {
		return 0
	}
	x := 0.0
	for _, run := range shaped.Runs {
		index, _ := strconv.Atoi(run.Font)
		for _, g := range run.Glyphs {
			if g.ID == 0 {
				c := []rune(text[g.Cluster.ByteStart:g.Cluster.ByteEnd])[0]
				if unicode.In(c, unicode.Cc, unicode.Cf, unicode.Variation_Selector) {
					continue
				}
				t.missing = true
			}
			x += float64(g.KerningX * t.size)
			draw(t.fonts[index].glyphFont, int(g.ID), x)
			x += float64(g.AdvanceX * t.size)
		}
	}
	return x
}

// MeasureBatch implements textlayout.BatchMeasurer.
func (t *labelText) MeasureBatch(_ string, texts []string) ([]float64, error) {
	out := make([]float64, len(texts))
	for i, text := range texts {
		out[i] = t.each(text, func(*glyphFont, int, float64) {})
	}
	return out, nil
}

// draw adds a line of text to the path, with its baseline at y.
func (t *labelText) draw(path *vector.Rasterizer, text string, left, y float64) {
	t.each(text, func(f *glyphFont, id int, x float64) {
		scale, budget := t.size/float64(f.shape.UnitsPerEm), glyphBudget
		f.draw(path, id, glyphMatrix{xx: scale, yy: -scale, dx: left + x, dy: y}, &budget)
	})
}

// labelOr reads a zero as the default of the browser runtime.
func labelOr(value, unset float64) float64 {
	if value == 0 {
		return unset
	}
	return value
}

func labelBox(l *engine.RenderLabel, width, height float64) screenBox {
	left := l.Position.X + l.OffsetX - spriteOr(l.AnchorX, 0.5)*width
	top := l.Position.Y + labelOr(l.OffsetY, -14) - spriteOr(l.AnchorY, 1)*height
	return screenBox{left, top, left + width, top + height}
}

// labelPlace is one label of the frame.
type labelPlace struct {
	label *engine.RenderLabel
	image *labelImage
	box   screenBox
}

// prepareLabels adds the visible labels to the draws of the frame. A label with
// less priority gives way to one that it overlaps.
func (r *Renderer) prepareLabels(b engine.RenderBundle, covers *occluderFinder) error {
	if len(b.Labels) == 0 {
		return nil
	}
	if err := r.ensureLabelFonts(); err != nil {
		return err
	}
	places := make([]labelPlace, 0, len(b.Labels))
	for i := range b.Labels {
		label := &b.Labels[i]
		if strings.TrimSpace(label.Text) == "" {
			continue
		}
		drawn, err := r.ensureLabelImage(label)
		if err != nil {
			return err
		}
		if drawn.image != nil {
			places = append(places, labelPlace{label, drawn, labelBox(label, drawn.width, drawn.height)})
		}
	}
	slices.SortStableFunc(places, func(a, b labelPlace) int {
		if by := cmp.Compare(b.label.Priority, a.label.Priority); by != 0 {
			return by
		}
		return cmp.Compare(a.label.Depth, b.label.Depth)
	})
	var taken []screenBox
	for _, p := range places {
		l := p.label
		if l.Occlude && covers.hides(p.box, l.Position.X+l.OffsetX, l.Position.Y+labelOr(l.OffsetY, -14), l.Depth) {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(l.Collision)) {
		case "allow", "none", "overlap":
		default:
			if slices.ContainsFunc(taken, func(o screenBox) bool { return o.overlap(p.box) > 0 }) {
				continue
			}
		}
		taken = append(taken, p.box)
		// Whole pixels keep the text sharp.
		left, top := math.Floor(p.box.left+0.5)-labelShadowReach, math.Floor(p.box.top+0.5)-labelShadowReach+labelShadowDrop
		r.spriteDraws = append(r.spriteDraws, spriteDraw{
			image: p.image.image, rect: screenBox{left, top, left + p.image.image.width, top + p.image.image.height},
			part: screenBox{0, 0, 1, 1}, opacity: 1, stack: pageStack(l.Priority, l.Depth),
		})
	}
	return nil
}

// ensureLabelImage draws a label once. The image stays until no frame uses it.
func (r *Renderer) ensureLabelImage(l *engine.RenderLabel) (*labelImage, error) {
	key := strings.Join([]string{
		l.Text, l.Font, l.Overflow, l.WhiteSpace, l.TextAlign, l.Color, l.Background, l.BorderColor,
		strconv.Itoa(l.MaxLines), strconv.FormatFloat(l.MaxWidth, 'g', -1, 64), strconv.FormatFloat(l.LineHeight, 'g', -1, 64),
	}, "\x00")
	if known := r.labelImages[key]; known != nil {
		known.used = r.frame
		return known, nil
	}
	requested, ok := parseCSSFont(l.Font)
	if !ok {
		requested, _ = parseCSSFont(labelDefaultFont)
	}
	text := &labelText{fonts: r.labelFonts, shaper: r.labelShaper, face: r.labelFace(requested), size: requested.size}
	maxWidth, lineHeight := max(48, labelOr(l.MaxWidth, 180)), max(12, labelOr(l.LineHeight, 18))
	overflow := textlayout.OverflowClip
	if strings.EqualFold(strings.TrimSpace(l.Overflow), string(textlayout.OverflowEllipsis)) {
		overflow = textlayout.OverflowEllipsis
	}
	layout, err := textlayout.LayoutText(strings.ReplaceAll(strings.ToValidUTF8(l.Text, "\ufffd"), "\t", "        "), text, "",
		textlayout.PrepareOptions{WhiteSpace: textlayout.WhiteSpace(strings.ToLower(strings.TrimSpace(l.WhiteSpace)))},
		textlayout.LayoutOptions{MaxWidth: maxWidth, LineHeight: lineHeight, MaxLines: max(0, l.MaxLines), Overflow: overflow})
	if err != nil {
		return nil, fmt.Errorf("bundle.labels: %w", err)
	}
	contentWidth := max(1, min(maxWidth, math.Ceil(layout.MaxLineWidth)))
	contentHeight := max(lineHeight, math.Ceil(layout.Height))
	drawn := &labelImage{width: contentWidth + 2*labelPaddingX, height: contentHeight + 2*labelPaddingY, used: r.frame}
	if r.labelImages == nil {
		r.labelImages = map[string]*labelImage{}
	}
	target := placeholderTarget(cmp.Or(l.ID, l.Text))
	if !(drawn.width+2*labelShadowReach <= labelMaxSide && drawn.height+2*labelShadowReach <= labelMaxSide) {
		drawn.note = target
		r.notePlaceholder(target, "this label is too large for the native renderer, so it draws nothing")
	} else {
		if text.missing {
			drawn.note = target
			r.notePlaceholder(target, "the fonts lack some characters of this label, which show as boxes; pass a font that has them in Config.Fonts")
		}
		pixels, width, height := paintLabel(l, text, layout.Lines, int(contentWidth), int(math.Ceil(contentHeight)), lineHeight)
		if drawn.image, err = r.newSpriteImage(pixels, width, height); err != nil {
			return nil, err
		}
	}
	r.labelImages[key] = drawn
	return drawn, nil
}

// paintLabel returns the pixels of the box, its shadow and its text, with colors
// multiplied by alpha.
func paintLabel(l *engine.RenderLabel, text *labelText, lines []textlayout.Line, contentWidth, contentHeight int, lineHeight float64) (pixels []byte, width, height int) {
	boxWidth, boxHeight := contentWidth+2*labelPaddingX, contentHeight+2*labelPaddingY
	width, height = boxWidth+2*labelShadowReach, boxHeight+2*labelShadowReach
	top := labelShadowReach - labelShadowDrop
	path := vector.NewRasterizer(boxWidth, boxHeight)
	face := text.fonts[text.face]
	ascent, descent := math.Round(face.ascent*text.size), math.Round(face.descent*text.size)
	for i, line := range lines {
		x := float64(labelPaddingX)
		switch room := float64(contentWidth) - line.Width; strings.ToLower(strings.TrimSpace(l.TextAlign)) {
		case "left", "start":
		case "right", "end":
			x += room
		default:
			x += room / 2
		}
		y := labelPaddingY + float64(i)*lineHeight + math.Floor((lineHeight-ascent-descent)/2) + ascent
		text.draw(path, line.Text, x, y)
	}
	letters := image.NewAlpha(image.Rect(0, 0, boxWidth, boxHeight))
	path.Draw(letters, letters.Rect, image.Opaque, image.Point{})
	ink := cssColorOr(l.Color, labelDefaultColor)
	fill := cssColorOr(l.Background, labelDefaultBackground)
	border := cssColorOr(l.BorderColor, labelDefaultBorder)
	shadow := [4]float64{3.0 / 255, 10.0 / 255, 16.0 / 255, 0.28}

	acrossX, acrossY := blurredEdge(boxWidth, width, labelShadowReach), blurredEdge(boxHeight, height, labelShadowReach)
	pixels = make([]byte, width*height*4)
	for y := range height {
		for x := range width {
			px, py := float64(x-labelShadowReach)+0.5, float64(y-top)+0.5
			outer := roundedCoverage(px, py, float64(boxWidth), float64(boxHeight), labelRadius)
			var color [4]float64
			if outer < 1 {
				color = paintOver(color, shadow, acrossX[x]*acrossY[y]*(1-outer))
			}
			if outer > 0 {
				inner := roundedCoverage(px-labelBorder, py-labelBorder, float64(boxWidth-2*labelBorder), float64(boxHeight-2*labelBorder), labelRadius-labelBorder)
				color = paintOver(color, fill, outer)
				color = paintOver(color, border, outer-inner)
				color = paintOver(color, ink, float64(letters.AlphaAt(x-labelShadowReach, y-top).A)/255)
			}
			for c, v := range color {
				pixels[(y*width+x)*4+c] = byte(math.Round(255 * max(0, min(1, v))))
			}
		}
	}
	return pixels, width, height
}

// blurredEdge is a Gaussian blur of a box of size pixels along one axis.
func blurredEdge(size, length, margin int) []float64 {
	out := make([]float64, length)
	for i := range out {
		at := float64(i-margin) + 0.5
		out[i] = (math.Erf(at/(labelShadowBlur*math.Sqrt2)) - math.Erf((at-float64(size))/(labelShadowBlur*math.Sqrt2))) / 2
	}
	return out
}

// roundedCoverage is how much of a pixel a rounded box covers.
func roundedCoverage(x, y, width, height, radius float64) float64 {
	radius = min(radius, width/2, height/2)
	dx, dy := math.Abs(x-width/2)-width/2+radius, math.Abs(y-height/2)-height/2+radius
	distance := math.Hypot(max(dx, 0), max(dy, 0)) + min(max(dx, dy), 0) - radius
	return max(0, min(1, 0.5-distance))
}

// paintOver puts a color on top of one that is multiplied by its alpha.
func paintOver(under, color [4]float64, coverage float64) [4]float64 {
	alpha := color[3] * coverage
	for c := range 3 {
		under[c] = color[c]*alpha + under[c]*(1-alpha)
	}
	under[3] = alpha + under[3]*(1-alpha)
	return under
}

func cssColorOr(value, unset string) [4]float64 {
	color, ok := parseCSSColorAlpha(value)
	if !ok {
		color, _ = parseCSSColorAlpha(unset)
	}
	return color
}

// parseCSSColorAlpha reads hex colors, rgb(), rgba() and the names of CSS.
func parseCSSColorAlpha(value string) (out [4]float64, ok bool) {
	value = strings.ToLower(strings.TrimSpace(value))
	if hex, isHex := strings.CutPrefix(value, "#"); isHex {
		if len(hex) == 3 || len(hex) == 4 {
			long := make([]byte, 0, 8)
			for i := range len(hex) {
				long = append(long, hex[i], hex[i])
			}
			hex = string(long)
		}
		if len(hex) == 6 {
			hex += "ff"
		}
		bits, err := strconv.ParseUint(hex, 16, 32)
		if err != nil || len(hex) != 8 {
			return out, false
		}
		for c := range out {
			out[c] = float64(bits>>(24-8*c)&255) / 255
		}
		return out, true
	}
	if list, isCall := strings.CutPrefix(value, "rgb"); isCall {
		list = strings.TrimPrefix(list, "a")
		if !strings.HasPrefix(list, "(") || !strings.HasSuffix(list, ")") {
			return out, false
		}
		parts := strings.FieldsFunc(list[1:len(list)-1], func(c rune) bool { return c == ',' || c == '/' || c == ' ' })
		if len(parts) != 3 && len(parts) != 4 {
			return out, false
		}
		out[3] = 1
		for c, part := range parts {
			digits, percent := strings.CutSuffix(part, "%")
			number, err := strconv.ParseFloat(digits, 64)
			if err != nil || math.IsNaN(number) {
				return out, false
			}
			if percent {
				number /= 100
			} else if c < 3 {
				number /= 255
			}
			out[c] = max(0, min(1, number))
		}
		return out, true
	}
	if value == "transparent" {
		return out, true
	}
	named, ok := colornames.Map[value]
	return [4]float64{float64(named.R) / 255, float64(named.G) / 255, float64(named.B) / 255, 1}, ok
}

// sweepLabels frees the images that the last frame did not use.
func (r *Renderer) sweepLabels() {
	//gosx:allow map-range the order of the calls has no effect
	for key, drawn := range r.labelImages {
		if drawn.used+1 >= r.frame {
			continue
		}
		if drawn.image != nil {
			drawn.image.destroy()
		}
		if drawn.note != "" {
			r.clearPlaceholder(drawn.note)
		}
		delete(r.labelImages, key)
	}
}

func (r *Renderer) destroyLabels() {
	//gosx:allow map-range the order of the calls has no effect
	for _, drawn := range r.labelImages {
		if drawn.image != nil {
			drawn.image.destroy()
		}
	}
	r.labelLayer = labelLayer{}
}
