package motion

// StudioOrigin identifies an authored motion expression in its project source.
type StudioOrigin struct {
	File     string `json:"file,omitempty"`
	Line     int    `json:"line,omitempty"`
	Column   int    `json:"column,omitempty"`
	SHA256   string `json:"sha256,omitempty"`
	Editable bool   `json:"editable"`
}

// StudioStaggerOrigin records a recipe and the target IDs it expanded.
type StudioStaggerOrigin struct {
	StudioOrigin
	TrackIDs []int  `json:"trackIds"`
	SignalID string `json:"signalId,omitempty"`
}

// StudioOriginSet is Inspector's out-of-band source metadata for a motion scope.
type StudioOriginSet struct {
	Schema    int                     `json:"schema"`
	ProgramID string                  `json:"programId"`
	Program   *StudioOrigin           `json:"program,omitempty"`
	Signals   map[string]StudioOrigin `json:"signals,omitempty"`
	Stagger   []StudioStaggerOrigin   `json:"stagger,omitempty"`
}
