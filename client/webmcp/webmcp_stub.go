//go:build !js || !wasm

package webmcp

import "context"

func mountPlatform(_ context.Context, _ Config) *Handle {
	return &Handle{
		refresh: func() {},
		dispose: func() {},
	}
}
