//go:build darwin && !ios && (amd64 || arm64)

package desktop

import (
	"fmt"

	"m31labs.dev/gosx/render/gpu/metal"
)

// RegisterDefaultMetalHost installs the built-in desktop Metal host. It uses
// the same Objective-C runtime binding as the desktop backend; probing remains
// deferred until Metal is actually requested, so machines without a Metal
// device continue to start normally and receive an explicit ErrUnavailable.
func RegisterDefaultMetalHost() error {
	if objcClass("NSObject") == 0 {
		return fmt.Errorf("desktop: %w: Objective-C runtime is unavailable", ErrUnsupported)
	}
	metal.RegisterNativeHost(metal.NewDarwinNativeHost())
	return nil
}
