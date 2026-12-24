// Package vesseldeck converts a vessel.Layout into the scene wire form of a
// ship's walkable decks. It lives apart from package scene so that a page that
// uses scene does not link the vessel simulation.
package vesseldeck

import (
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/vessel"
)

// FromLayout converts a deterministic deck layout to wire form.
// Coordinates round to a millimetre, which keeps the JSON small and does not
// change what a walker can reach.
func FromLayout(l vessel.Layout) []scene.VesselDeck {
	decks := make([]scene.VesselDeck, 0, len(l.Decks))
	l.VisitDeckGeometry(func(name string, y float64, polygons, holes [][]float64) {
		decks = append(decks, scene.VesselDeck{Name: name, Y: y, Polygons: polygons, Holes: holes})
	}, func(x, z, sizeX, sizeZ, fromY, toY float64) {
		deck := &decks[len(decks)-1]
		deck.Ramps = append(deck.Ramps, scene.VesselRamp{X: x, Z: z, SizeX: sizeX, SizeZ: sizeZ, FromY: fromY, ToY: toY})
	})
	return decks
}
