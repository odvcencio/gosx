// Package boardcamera builds the camera of a flat 2D board and strips a render bundle
// to what a board draws. It stands apart from render/bundle, so a browser runtime
// without the native renderer links neither the renderer nor its image decoders.
package boardcamera

import "m31labs.dev/gosx/engine"

// Mode is the value of engine.RenderCamera.Mode that marks a board camera. The
// browser reads it from the bundle's JSON, so it must not change.
const Mode = "ortho2d"

// New returns the camera of a board. One world unit covers zoom pixels, and the
// point (panX, panY) lies in the middle of the viewport. A zoom of zero or less
// counts as 1. X and Y carry the pan and Z the zoom, not a position.
func New(zoom, panX, panY float64) engine.RenderCamera {
	if zoom <= 0 {
		zoom = 1
	}
	return engine.RenderCamera{Mode: Mode, X: panX, Y: panY, Z: zoom, Near: -1, Far: 1}
}

// Is reports whether cam is a board camera.
func Is(cam engine.RenderCamera) bool { return cam.Mode == Mode }

// Configure clears the lights, the environment and the post effects of a board
// bundle and returns it. It leaves every other bundle as it is.
func Configure(b *engine.RenderBundle) *engine.RenderBundle {
	if b == nil || !Is(b.Camera) {
		return b
	}
	b.Lights = nil
	b.Environment = engine.RenderEnvironment{}
	b.PostEffects = nil
	b.PostFXMaxPixels = 0
	return b
}
