//go:build !js || !wasm

package toast

import "context"

func mountPlatform(_ context.Context, _ Config) *Controller {
	return &Controller{
		show:       func(Item) {},
		dismissAll: func() {},
		dispose:    func() {},
	}
}

func emitPlatform(_ string, _ Item) {}
