//go:build js && wasm

package eulerian

import (
	"errors"

	"m31labs.dev/gosx/scene"
)

// The docs server never runs in a browser; this keeps the gallery's
// capability probe compiling in a js/wasm build of ./... . The host
// SmokeScene in page.server.go compiles Selena source at run time, and
// scene.CompileSelenaMaterial is linked into js/wasm builds only with
// -tags gosx_selena_compiler, so there is no scene to supply here.

// SmokeScene is unavailable in a js/wasm build.
func SmokeScene() (scene.Props, error) {
	return scene.Props{}, errors.New("eulerian: SmokeScene builds only for the host")
}
