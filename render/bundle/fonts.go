package bundle

// Font is a TrueType or OpenType face for the labels of a scene. WOFF files
// must be unpacked first.
type Font struct {
	// Family is the name that a label's Font asks for, such as "IBM Plex Sans".
	Family string
	// Weight runs from 100 to 900. Zero means 400.
	Weight int
	Italic bool
	Data   []byte
}
