package vessel

import "math"

// VisitDeckGeometry emits each walkable deck followed by its ramps in layout order.
// It flattens ship-local X/Z polygon coordinates and rounds all lengths to millimetres.
func (l Layout) VisitDeckGeometry(deck func(string, float64, [][]float64, [][]float64), ramp func(float64, float64, float64, float64, float64, float64)) {
	mm := func(v float64) float64 { return math.Round(float64(v*1000)) / 1000 }
	flat := func(polys []Polygon) [][]float64 {
		var out [][]float64
		for _, p := range polys {
			pts := make([]float64, 0, 2*len(p))
			for _, v := range p {
				pts = append(pts, mm(v.X), mm(v.Z))
			}
			out = append(out, pts)
		}
		return out
	}
	for i, d := range l.Decks {
		deck(d.Name, mm(d.Y), flat(d.Walk), flat(d.Holes))
		if i < len(l.Ramps) {
			for _, r := range l.Ramps[i] {
				ramp(mm(r.X), mm(r.Z), mm(r.SizeX), mm(r.SizeZ), mm(r.FromY), mm(r.ToY))
			}
		}
	}
}
