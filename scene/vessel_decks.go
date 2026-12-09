package scene

// VesselDeck is one walkable level of a ship, in the ship's own frame: X toward
// starboard, Y up from the waterline origin, Z toward the stern. A point is on
// the deck when it lies inside any of Polygons and outside every hole. Ramps are
// stair flights that start on this deck and climb to the next.
//
// Decks replace the single rectangular deck that a sailing vessel uses. They
// work with both sailing and ExternalPose vessels. Build them from a
// vessel.Layout with vesseldeck.FromLayout (package m31labs.dev/gosx/scene/vesseldeck), or write them by hand.
type VesselDeck struct {
	Name     string       `json:"name,omitempty"`
	Y        float64      `json:"y"`
	Polygons [][]float64  `json:"polygons"`        // each: x0, z0, x1, z1, ...
	Holes    [][]float64  `json:"holes,omitempty"` // same layout
	Ramps    []VesselRamp `json:"ramps,omitempty"`
}

// VesselRamp is a sloped walkable rectangle in ship-local metres, centred on
// (X, Z). Its height rises linearly along Z from FromY at the low-Z edge to ToY
// at the high-Z edge.
type VesselRamp struct {
	X     float64 `json:"x"`
	Z     float64 `json:"z"`
	SizeX float64 `json:"sizeX"`
	SizeZ float64 `json:"sizeZ"`
	FromY float64 `json:"fromY"`
	ToY   float64 `json:"toY"`
}

// VesselDecksFromLayout converts a vessel.Layout to scene wire geometry.
//
// Deprecated: Use vesseldeck.FromLayout when targeting the current API.
func VesselDecksFromLayout[L interface {
	VisitDeckGeometry(func(string, float64, [][]float64, [][]float64), func(float64, float64, float64, float64, float64, float64))
}](layout L) []VesselDeck {
	decks := make([]VesselDeck, 0)
	layout.VisitDeckGeometry(func(name string, y float64, polygons, holes [][]float64) {
		decks = append(decks, VesselDeck{Name: name, Y: y, Polygons: polygons, Holes: holes})
	}, func(x, z, sizeX, sizeZ, fromY, toY float64) {
		deck := &decks[len(decks)-1]
		deck.Ramps = append(deck.Ramps, VesselRamp{X: x, Z: z, SizeX: sizeX, SizeZ: sizeZ, FromY: fromY, ToY: toY})
	})
	return decks
}
