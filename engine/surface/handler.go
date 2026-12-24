//go:build !js

package surface

import (
	"net/http"

	"m31labs.dev/gosx/engine/surface/internal/components"
)

// Handler returns an http.Handler that serves the /gosx/engines/ bytecode
// programs registered by surfacebuild.Discover. Compose this into the host
// app's mux:
//
//	mux.Handle("/gosx/engines/", surface.Handler())
//
// The handler serves each surface as soon as Discover has built it, so it is
// safe to call Handler before Discover.
func Handler() http.Handler {
	return components.BytecodeHandler()
}
