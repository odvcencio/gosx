//go:build js && wasm && gosx_native_gpu_e2e && gosx_native_render && !gosx_tiny_islands_only && !gosx_runtime_core && !gosx_runtime_collab

package main

import (
	"encoding/json"
	"fmt"
	"syscall/js"

	"m31labs.dev/gosx/client/jsutil"
	"m31labs.dev/gosx/engine"
)

// Mount render_full.go's renderer with an exact RenderBundle, bypassing scene
// adapters so both GPU and headless consume identical geometry and uniforms.
// Setup needs a goroutine: a synchronous JS callback cannot wait for jsgpu.Open's
// adapter/device promises. The frame hook then calls the same renderer.Frame as
// __gosx_render_engine_to_canvas. Neither hook exists in production builds.
func init() {
	var renderer *engineRenderer
	var frame engine.RenderBundle
	var width, height int
	js.Global().Set("__gosx_native_gpu_prepare", funcOf(func(_ js.Value, args []js.Value) any {
		engineID, canvasID := args[0].String(), args[1].String()
		frameJSON := args[2].String()
		width, height = args[3].Int(), args[4].Int()
		promise, resolve, reject := jsutil.NewPromiseWithResolvers()
		go func() {
			defer func() {
				if failure := recover(); failure != nil {
					reject.Invoke(fmt.Sprint(failure))
				}
			}()
			frame = engine.RenderBundle{}
			if err := json.Unmarshal([]byte(frameJSON), &frame); err != nil {
				reject.Invoke(err.Error())
				return
			}
			var err error
			renderer, err = ensureEngineRenderer(engineID, canvasID)
			if err != nil {
				reject.Invoke(err.Error())
				return
			}
			resolve.Invoke(js.Null())
		}()
		return promise
	}))
	js.Global().Set("__gosx_native_gpu_frame", funcOf(func(_ js.Value, args []js.Value) any {
		if renderer == nil {
			return "native GPU fixture is not mounted"
		}
		// The argument moves every mesh to the right before the frame.
		for i := range frame.InstancedMeshes {
			for x := 12; x < len(frame.InstancedMeshes[i].Transforms); x += 16 {
				frame.InstancedMeshes[i].Transforms[x] += args[0].Float()
			}
		}
		if err := renderer.renderer.Frame(frame, width, height, 0); err != nil {
			return err.Error()
		}
		return js.Null()
	}))
}
