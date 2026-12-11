//go:build js && wasm

package main

import "m31labs.dev/gosx/server"

// The Eulerian demo's hub and density stream are server-only (their package
// files carry the !js || !wasm constraint), so there is nothing to mount in
// a js/wasm build.
func mountEulerian(app *server.App) {}
