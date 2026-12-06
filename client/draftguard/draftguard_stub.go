//go:build !js || !wasm

package draftguard

import (
	"context"

	"m31labs.dev/gosx/client/browser"
)

func mountPlatform(_ context.Context, _ Config) *Guard {
	return &Guard{
		markDirty:  func(browser.Element) {},
		protects:   func(browser.Element) bool { return false },
		dirtyCount: func() int { return 0 },
		clear:      func() {},
		dispose:    func() {},
	}
}
