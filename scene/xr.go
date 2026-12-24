package scene

import "strings"

// XRMode is the kind of WebXR session a scene offers.
type XRMode string

const (
	// XRImmersiveVR replaces the user's view with the scene. It is the default.
	XRImmersiveVR XRMode = "immersive-vr"
	// XRImmersiveAR draws the scene over the user's surroundings. Leave the
	// scene background transparent and set CanvasAlpha.
	XRImmersiveAR XRMode = "immersive-ar"
)

// XRReferenceSpace is the origin a session tracks the headset against.
type XRReferenceSpace string

const (
	// XRLocalFloor puts the origin on the floor under the user. It is the default.
	XRLocalFloor XRReferenceSpace = "local-floor"
	// XRLocal puts the origin where the headset starts, for seated scenes.
	XRLocal XRReferenceSpace = "local"
	// XRBoundedFloor is a floor origin inside the user's marked play area.
	XRBoundedFloor XRReferenceSpace = "bounded-floor"
	// XRUnbounded suits experiences that walk beyond a room.
	XRUnbounded XRReferenceSpace = "unbounded"
)

// XR makes a Scene3D viewable in a headset (Props.XR). The page shows an enter
// button when the device supports the session. The headset starts at the scene
// camera, one scene unit is one meter, and a controller or hand select runs the
// same pick handlers as a click.
//
// A device or browser without the requested reference space falls back to
// local-floor, then local.
type XR struct {
	Mode           XRMode
	ReferenceSpace XRReferenceSpace
	// RequiredFeatures and OptionalFeatures are WebXR feature descriptors, for
	// example "hand-tracking".
	RequiredFeatures []string
	OptionalFeatures []string
	// EnterLabel and ExitLabel are the button text. The defaults are "Enter VR"
	// (or "Enter AR") and "Exit XR".
	EnterLabel string
	ExitLabel  string
	// Foveation lowers resolution at the edge of each eye where the device
	// supports it, from 0 (off) to 1 (strongest). Nil means 1.
	Foveation *float64
	// FramebufferScale scales the eye buffers. Zero keeps the device default.
	FramebufferScale float64
}

// xrProps lowers XR into props.xr, or nil when the scene offers no session.
func (x *XR) xrProps() map[string]any {
	if x == nil {
		return nil
	}
	mode := x.Mode
	if mode != XRImmersiveAR {
		mode = XRImmersiveVR
	}
	space := x.ReferenceSpace
	if space == "" {
		space = XRLocalFloor
	}
	out := map[string]any{"mode": string(mode), "referenceSpace": string(space)}
	if features := xrFeatures(x.RequiredFeatures); features != nil {
		out["requiredFeatures"] = features
	}
	if features := xrFeatures(x.OptionalFeatures); features != nil {
		out["optionalFeatures"] = features
	}
	setString(out, "enterLabel", x.EnterLabel)
	setString(out, "exitLabel", x.ExitLabel)
	if x.Foveation != nil {
		out["foveation"] = min(max(*x.Foveation, 0), 1)
	}
	if x.FramebufferScale > 0 {
		out["framebufferScale"] = x.FramebufferScale
	}
	return out
}

func xrFeatures(features []string) []string {
	var out []string
	for _, feature := range features {
		if feature = strings.TrimSpace(feature); feature != "" {
			out = append(out, feature)
		}
	}
	return out
}
