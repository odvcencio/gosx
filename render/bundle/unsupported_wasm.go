//go:build js && wasm

package bundle

import "m31labs.dev/gosx/engine"

// UnsupportedDiagnostics reports nothing in the browser build, for the same
// reason as MaterialDiagnostics.
func UnsupportedDiagnostics(engine.RenderBundle) []engine.RenderDiagnostic { return nil }

type unsupportedDiagnostics struct{}

func (*unsupportedDiagnostics) update(*engine.RenderBundle, []engine.RenderDiagnostic, bool) []engine.RenderDiagnostic {
	return nil
}

func (*Renderer) notePlaceholder(string, string) {}

func (*Renderer) clearPlaceholder(string) {}
