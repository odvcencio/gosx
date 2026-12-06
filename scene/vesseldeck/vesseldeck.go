// Package vesseldeck converts a vessel.Layout into the scene wire form of a
// ship's walkable decks. It lives apart from package scene so that a page that
// uses scene does not link the vessel simulation.
package vesseldeck

import (
	"math"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/vessel"
)

// FromLayout converts a deterministic deck layout to wire form.
// Coordinates round to a millimetre, which keeps the JSON small and does not
// change what a walker can reach.
func FromLayout(l vessel.Layout) []scene.VesselDeck {
	mm := func(v float64) float64 { return math.Round(float64(v*1000)) / 1000 }
	flat := func(polys []vessel.Polygon) [][]float64 {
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
	decks := make([]scene.VesselDeck, len(l.Decks))
	for i, d := range l.Decks {
		decks[i] = scene.VesselDeck{Name: d.Name, Y: mm(d.Y), Polygons: flat(d.Walk), Holes: flat(d.Holes)}
		if i < len(l.Ramps) {
			for _, r := range l.Ramps[i] {
				decks[i].Ramps = append(decks[i].Ramps, scene.VesselRamp{X: mm(r.X), Z: mm(r.Z), SizeX: mm(r.SizeX), SizeZ: mm(r.SizeZ), FromY: mm(r.FromY), ToY: mm(r.ToY)})
			}
		}
	}
	return decks
}
