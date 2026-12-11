//go:build !js || !wasm

package main

import (
	"net/http"

	eulerian "m31labs.dev/gosx/examples/gosx-docs/app/demos/eulerian"
	"m31labs.dev/gosx/server"
)

func mountEulerian(app *server.App) {
	app.Mount("/demos/eulerian/ws", eulerian.Hub)
	app.Mount("GET /demos/eulerian/density.js", http.HandlerFunc(eulerian.DensityStream))
}
