//go:build !js || !wasm

package bundle

import (
	"encoding/binary"
	"errors"
	"strconv"

	"golang.org/x/image/vector"

	"m31labs.dev/gosx/textlayout"
)

// glyphFont is a TrueType face with the outlines that textlayout leaves out.
type glyphFont struct {
	shape           *textlayout.OpenTypeFont
	loca, glyf      []byte
	longLoca        bool
	ascent, descent float64 // in em units; both count away from the baseline
}

var errGlyphOutlines = errors.New("no TrueType outlines; CFF, WOFF and collection files must be converted first")

// newGlyphFont parses a face. The name is what the runs of the shaper carry.
func newGlyphFont(name string, data []byte) (*glyphFont, error) {
	shape, err := textlayout.NewOpenTypeFont(name, data)
	if err != nil {
		return nil, err
	}
	// The parser has checked the directory and the tables that it needs.
	tables := map[string][]byte{}
	for i := range int(binary.BigEndian.Uint16(data[4:6])) {
		entry := data[12+i*16:]
		offset, length := int(binary.BigEndian.Uint32(entry[8:])), int(binary.BigEndian.Uint32(entry[12:]))
		tables[string(entry[:4])] = data[offset : offset+length]
	}
	f := &glyphFont{shape: shape, loca: tables["loca"], glyf: tables["glyf"], longLoca: binary.BigEndian.Uint16(tables["head"][50:]) != 0}
	if len(f.loca) == 0 || len(f.glyf) == 0 {
		return nil, errGlyphOutlines
	}
	em := float64(shape.UnitsPerEm)
	f.ascent = float64(signed16(tables["hhea"][4:])) / em
	f.descent = -float64(signed16(tables["hhea"][6:])) / em
	return f, nil
}

func signed16(b []byte) int16 { return int16(binary.BigEndian.Uint16(b)) }

func (f *glyphFont) outline(id int) []byte {
	var from, to int
	if f.longLoca {
		if (id+2)*4 > len(f.loca) {
			return nil
		}
		from, to = int(binary.BigEndian.Uint32(f.loca[id*4:])), int(binary.BigEndian.Uint32(f.loca[id*4+4:]))
	} else {
		if (id+2)*2 > len(f.loca) {
			return nil
		}
		from, to = 2*int(binary.BigEndian.Uint16(f.loca[id*2:])), 2*int(binary.BigEndian.Uint16(f.loca[id*2+2:]))
	}
	if from >= to || to > len(f.glyf) {
		return nil
	}
	return f.glyf[from:to]
}

// glyphMatrix takes a point of an outline to pixels: x' = xx*x + xy*y + dx.
type glyphMatrix struct{ xx, xy, yx, yy, dx, dy float64 }

func (m glyphMatrix) apply(x, y float64) (float32, float32) {
	return float32(float64(m.xx*x) + float64(m.xy*y) + m.dx), float32(float64(m.yx*x) + float64(m.yy*y) + m.dy)
}

// glyphBudget bounds the parts of one compound glyph, which a broken file can
// nest without end.
const glyphBudget = 64

// draw adds a glyph to the path. A damaged outline draws what can be read.
func (f *glyphFont) draw(path *vector.Rasterizer, id int, m glyphMatrix, budget *int) {
	data := f.outline(id)
	if *budget--; *budget < 0 || len(data) < 10 {
		return
	}
	contours := int(signed16(data))
	if data = data[10:]; contours < 0 {
		f.drawParts(path, data, m, budget)
		return
	}
	drawContours(path, data, contours, m)
}

func (f *glyphFont) drawParts(path *vector.Rasterizer, data []byte, m glyphMatrix, budget *int) {
	const (
		words, offsets, oneScale    = 1, 2, 8
		more, twoScales, fullMatrix = 0x20, 0x40, 0x80
	)
	for flags := more; flags&more != 0; {
		if len(data) < 4 {
			return
		}
		flags = int(binary.BigEndian.Uint16(data))
		id := int(binary.BigEndian.Uint16(data[2:]))
		data = data[4:]
		size, scales := 2, 0
		if flags&words != 0 {
			size = 4
		}
		switch {
		case flags&oneScale != 0:
			scales = 1
		case flags&twoScales != 0:
			scales = 2
		case flags&fullMatrix != 0:
			scales = 4
		}
		if len(data) < size+2*scales {
			return
		}
		var dx, dy float64
		if flags&offsets != 0 {
			if flags&words != 0 {
				dx, dy = float64(signed16(data)), float64(signed16(data[2:]))
			} else {
				dx, dy = float64(int8(data[0])), float64(int8(data[1]))
			}
		}
		data = data[size:]
		var s [4]float64
		for i := range scales {
			s[i] = float64(signed16(data[2*i:])) / (1 << 14)
		}
		data = data[2*scales:]
		part := glyphMatrix{xx: 1, yy: 1}
		switch scales {
		case 1:
			part.xx, part.yy = s[0], s[0]
		case 2:
			part.xx, part.yy = s[0], s[1]
		case 4:
			part.xx, part.yx, part.xy, part.yy = s[0], s[1], s[2], s[3]
		}
		f.draw(path, id, glyphMatrix{
			xx: float64(m.xx*part.xx) + float64(m.xy*part.yx), xy: float64(m.xx*part.xy) + float64(m.xy*part.yy),
			yx: float64(m.yx*part.xx) + float64(m.yy*part.yx), yy: float64(m.yx*part.xy) + float64(m.yy*part.yy),
			dx: float64(m.xx*dx) + float64(m.xy*dy) + m.dx, dy: float64(m.yx*dx) + float64(m.yy*dy) + m.dy,
		}, budget)
	}
}

type glyphPoint struct {
	x, y float64
	on   bool
}

func drawContours(path *vector.Rasterizer, data []byte, contours int, m glyphMatrix) {
	if contours == 0 || len(data) < 2*contours+2 {
		return
	}
	ends := data[:2*contours]
	count := int(binary.BigEndian.Uint16(ends[2*contours-2:])) + 1
	data = data[2*contours:]
	hints := int(binary.BigEndian.Uint16(data))
	if len(data) < 2+hints {
		return
	}
	data = data[2+hints:]
	flags := make([]byte, 0, count)
	for len(flags) < count {
		if len(data) == 0 {
			return
		}
		flag, repeat := data[0], 0
		data = data[1:]
		if flag&8 != 0 {
			if len(data) == 0 {
				return
			}
			repeat, data = int(data[0]), data[1:]
		}
		for range min(repeat+1, count-len(flags)) {
			flags = append(flags, flag)
		}
	}
	points := make([]glyphPoint, count)
	// First all x, then all y. The short bit says one byte; the same bit then
	// holds the sign, or says that the value did not change.
	for axis := range 2 {
		short, same := byte(2)<<axis, byte(16)<<axis
		at := 0
		for i, flag := range flags {
			switch {
			case flag&short != 0:
				if len(data) < 1 {
					return
				}
				step := int(data[0])
				if flag&same == 0 {
					step = -step
				}
				at, data = at+step, data[1:]
			case flag&same == 0:
				if len(data) < 2 {
					return
				}
				at, data = at+int(signed16(data)), data[2:]
			}
			if axis == 0 {
				points[i] = glyphPoint{x: float64(at), on: flag&1 != 0}
			} else {
				points[i].y = float64(at)
			}
		}
	}
	start := 0
	for i := range contours {
		end := int(binary.BigEndian.Uint16(ends[2*i:])) + 1
		if end < start || end > count {
			return
		}
		drawContour(path, points[start:end], m)
		start = end
	}
}

// drawContour joins the points. Between two control points lies a point on the
// curve that the file leaves out.
func drawContour(path *vector.Rasterizer, points []glyphPoint, m glyphMatrix) {
	n := len(points)
	if n < 2 {
		return
	}
	middle := func(a, b glyphPoint) glyphPoint { return glyphPoint{(a.x + b.x) / 2, (a.y + b.y) / 2, true} }
	first, from := points[0], 1
	if !first.on {
		if first = points[n-1]; !first.on {
			first = middle(points[n-1], points[0])
		}
		from = 0
	}
	path.MoveTo(m.apply(first.x, first.y))
	var control *glyphPoint
	curve := func(to glyphPoint) {
		x, y := m.apply(to.x, to.y)
		if control == nil {
			path.LineTo(x, y)
			return
		}
		cx, cy := m.apply(control.x, control.y)
		path.QuadTo(cx, cy, x, y)
	}
	for i := from; i < n; i++ {
		p := points[i]
		if p.on {
			curve(p)
			control = nil
			continue
		}
		if control != nil {
			curve(middle(*control, p))
		}
		control = &points[i]
	}
	curve(first)
	path.ClosePath()
}

func glyphFontName(index int) string { return strconv.Itoa(index) }
