package litmaps

// The maps of the clear coat, the sheen, the iridescent film, the stretched highlight
// and the glass share one array texture. These numbers match the MAPPED_ constants of
// litWGSL.
const (
	MappedCoatRoughness = iota
	MappedCoatNormal
	MappedSheenColor
	MappedSheenRoughness
	MappedFilmThickness
	MappedStretch
	MappedTransmission
	MappedThickness
	MappedCount
)
