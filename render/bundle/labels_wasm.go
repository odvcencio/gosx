//go:build js && wasm

package bundle

import "m31labs.dev/gosx/engine"

// The page draws the labels in the browser build, so that build carries no
// fonts.

type labelLayer struct{}

func (*labelLayer) registerFonts([]Font) error { return nil }

func (*labelLayer) prepareLabels(*engine.RenderBundle, *occluderFinder) error { return nil }

func (*labelLayer) sweepLabels() {}

func (*labelLayer) destroyLabels() {}
