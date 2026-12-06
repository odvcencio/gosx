//go:build js && wasm && (!gosx_native_render || gosx_tiny_islands_only || gosx_runtime_core || gosx_runtime_collab)

package main

import "m31labs.dev/gosx/client/bridge"

// registerRenderToCanvasRuntime is a no-op unless the build sets the
// gosx_native_render tag. The first-party Go render path (render/bundle, the GPU
// bindings and the pick and texture exports in render_full.go) adds about
// 415 KiB (engine) to 409 KiB (full) of raw wasm, and no shipped browser script calls
// it: the browser draws scenes with the JavaScript renderer. Build with
// -tags gosx_native_render to include it.
func registerRenderToCanvasRuntime(b *bridge.Bridge) {}
func disposeEngineRenderer(engineID string)          {}
