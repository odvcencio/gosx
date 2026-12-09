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
	return scene.VesselDecksFromLayout(l)
}
