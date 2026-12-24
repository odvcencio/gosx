package scene

import "encoding/json"

// Presentation changes viewpoints in one mounted world. The engine preserves
// simulations and collected objects when a GoSX island selects a view.
type Presentation struct {
	Endpoint      string               `json:"endpoint,omitempty"` // optional same-origin command loader
	InputSignal   string               `json:"inputSignal"`
	OutputSignal  string               `json:"outputSignal"`
	InitialView   string               `json:"initialView"`
	InitialPeriod string               `json:"initialPeriod"`
	Views         []PresentationView   `json:"views"`
	Periods       []PresentationPeriod `json:"periods,omitempty"`
	Query         bool                 `json:"query,omitempty"` // reflect view/period in this page's URL
}

// PresentationView is one viewpoint. Selecting it moves to the whole of
// Camera: a zero position or rotation is 0, and a zero Kind, FOV, Zoom, Near or
// Far means "perspective", 75 degrees, 1, 0.05 or 128, as for SetCamera. A view
// with a zero Camera leaves the camera where it is.
type PresentationView struct {
	ID     string   `json:"id"`
	Label  string   `json:"label"`
	Camera IRCamera `json:"camera"`           // with TransitionMS above zero the page eases to it, as for SetCamera
	Vessel bool     `json:"vessel,omitempty"` // return to a sailing helm without teleporting
}

// MarshalJSON writes the whole camera, so that no value of the view before
// this one survives the selection.
func (v PresentationView) MarshalJSON() ([]byte, error) {
	type view PresentationView
	var camera any = struct{}{}
	if v.Camera != (IRCamera{}) {
		camera = completeCamera(v.Camera)
	}
	return json.Marshal(struct {
		view
		Camera any `json:"camera"`
	}{view(v), camera})
}

type PresentationPeriod struct {
	ID       string    `json:"id"`
	Commands []Command `json:"commands"`
	// Hour is an optional DayCycle position, 0 to 24 (exclusive); the cycle
	// continues from there. Unset (0) keeps the current time; scene.Zero asks
	// for midnight.
	Hour float64 `json:"hour,omitempty"`
}

// Revision distinguishes repeated input requests, including resetting the
// current viewpoint. Zero values leave the other presentation selection alone.
type PresentationRequest struct {
	View, Period string
	Reset        bool
	Revision     int
}
type PresentationState struct {
	Ready        bool
	View, Period string
}
