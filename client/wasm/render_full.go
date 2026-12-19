//go:build js && wasm && gosx_native_render && !gosx_tiny_islands_only && !gosx_runtime_core && !gosx_runtime_collab

package main

import (
	"fmt"
	"sync"
	"syscall/js"

	"m31labs.dev/gosx/client/bridge"
	"m31labs.dev/gosx/client/jsutil"
	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/gpu/jsgpu"
)

// vmValueOf wraps a Go primitive into a vm.Value for injection into the
// shared signal store. Matches the type set that client/vm recognizes for
// signal payloads.
func vmValueOf(v any) vm.Value {
	switch t := v.(type) {
	case bool:
		return vm.BoolVal(t)
	case int:
		return vm.IntVal(t)
	case int64:
		return vm.IntVal(int(t))
	case float64:
		return vm.FloatVal(t)
	case string:
		return vm.StringVal(t)
	}
	return vm.StringVal(fmt.Sprint(v))
}

// engineRenderer holds the per-engine GPU resources for the first-party
// render path. One entry per engine ID in engineRendererRegistry.
type engineRenderer struct {
	canvasID string
	device   gpu.Device
	surface  gpu.Surface
	renderer *bundle.Renderer
}

// engineRendererRegistry is a process-wide map of engine ID → renderer. The
// WASM runtime has no concurrency beyond goroutines cooperating on the JS
// event loop, but a mutex keeps the invariants clear.
var (
	engineRendererMu       sync.Mutex
	engineRendererRegistry = make(map[string]*engineRenderer)
)

// registerRenderToCanvasRuntime wires up the new __gosx_render_engine_to_canvas
// JS entry point. Call from main.registerEngineRuntime.
func registerRenderToCanvasRuntime(b *bridge.Bridge) {
	setRuntimeFunc("__gosx_render_engine_to_canvas", renderEngineToCanvasRuntimeFunc(b))
	setRuntimeFunc("__gosx_dispose_engine_renderer", disposeEngineRendererRuntimeFunc())
	setRuntimeFunc("__gosx_pick_engine", pickEngineRuntimeFunc(b))
	setRuntimeFunc("__gosx_register_engine_rgba_texture", registerEngineRGBATextureRuntimeFunc())
}

// renderEngineToCanvasRuntimeFunc returns a js.Func exposed as
// __gosx_render_engine_to_canvas(engineID, canvasID, timeSeconds, width, height).
// On first call for a given engine, it opens a WebGPU device bound to the
// canvas and constructs a bundle.Renderer. Subsequent calls reuse both.
//
// Returns js.Null on success, a js.Value error string on failure.
func renderEngineToCanvasRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		if len(args) < 5 {
			return jsErrorf("need 5 args (engineID, canvasID, timeSeconds, width, height)")
		}
		engineID := args[0].String()
		canvasID := args[1].String()
		timeSec := args[2].Float()
		width := args[3].Int()
		height := args[4].Int()

		er, err := ensureEngineRenderer(engineID, canvasID)
		if err != nil {
			return jsError(err)
		}
		bundleData, err := b.RenderEngine(engineID, width, height, timeSec)
		if err != nil {
			return jsError(fmt.Errorf("render engine %q: %w", engineID, err))
		}
		if err := er.renderer.Frame(bundleData, width, height, timeSec); err != nil {
			return jsError(fmt.Errorf("frame engine %q: %w", engineID, err))
		}
		return js.Null()
	})
}

// registerEngineRGBATextureRuntimeFunc exposes decoded browser texture uploads:
// __gosx_register_engine_rgba_texture(engineID, key, width, height, Uint8Array).
// The JS host owns fetch/decode/rasterization; Go owns mip generation and GPU
// upload through bundle.Renderer.RegisterRGBATexture.
func registerEngineRGBATextureRuntimeFunc() js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		if len(args) < 5 {
			return jsErrorf("need 5 args (engineID, key, width, height, rgbaBytes)")
		}
		engineID := args[0].String()
		key := args[1].String()
		width := args[2].Int()
		height := args[3].Int()
		src := args[4]
		if src.IsUndefined() || src.IsNull() || src.Get("byteLength").Type() != js.TypeNumber {
			return jsErrorf("rgbaBytes must be a Uint8Array or ArrayBuffer view")
		}
		data := make([]byte, src.Get("byteLength").Int())
		if copied := js.CopyBytesToGo(data, src); copied != len(data) {
			return jsErrorf(fmt.Sprintf("copied %d texture bytes, want %d", copied, len(data)))
		}

		engineRendererMu.Lock()
		er, ok := engineRendererRegistry[engineID]
		engineRendererMu.Unlock()
		if !ok {
			return jsErrorf(fmt.Sprintf("no renderer for engine %q", engineID))
		}
		if err := er.renderer.RegisterRGBATexture(key, data, width, height); err != nil {
			return jsError(err)
		}
		return js.Null()
	})
}

// pickEngineRuntimeFunc wires the bundle.Renderer's GPU picking path to a
// JS entry point: __gosx_pick_engine(engineID, x, y, eventType?) returns a
// Promise that resolves with the object ID under the cursor. A staging or
// readback failure rejects the Promise and leaves the event signals alone.
//
// ID 0 means "background". Non-zero IDs are per-instance (instance_index+1
// per RenderInstancedMesh) and stable within a frame — the bundle.Renderer
// holds a one-in-flight request policy, so a caller issuing picks faster
// than the GPU readback latency will only get the most recent resolved.
//
// When eventType is one of "hover"/"down"/"select", the bridge also writes
// the matching SceneEventSignals shared signals ($scene.event.<field>) so
// a .gsx component subscribed to those signals rerenders automatically.
// Unknown or empty eventType returns the ID without touching signals.
func pickEngineRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		if len(args) < 3 {
			return jsErrorf("need 3+ args (engineID, x, y, [eventType])")
		}
		engineID := args[0].String()
		x := args[1].Int()
		y := args[2].Int()
		eventType := ""
		if len(args) >= 4 && args[3].Type() == js.TypeString {
			eventType = args[3].String()
		}

		engineRendererMu.Lock()
		er, ok := engineRendererRegistry[engineID]
		engineRendererMu.Unlock()
		if !ok {
			return jsErrorf(fmt.Sprintf("no renderer for engine %q", engineID))
		}

		// A Promise built with a Go executor would run that executor inside
		// the constructor, nested in this call, and the executor's js.Func
		// would never be released. A native executor avoids both.
		promise, resolve, reject := jsutil.NewPromiseWithResolvers()
		if resolve.Type() != js.TypeFunction || reject.Type() != js.TypeFunction {
			return jsErrorf("Promise did not run its executor synchronously")
		}
		er.renderer.QueuePickResultWithError(x, y, func(result bundle.PickResult, err error) {
			if err != nil {
				reject.Invoke(js.Global().Get("Error").New(err.Error()))
				return
			}
			// Push the pick result into SceneEventSignals via the shared
			// store, if the caller tagged the event with a known kind.
			pushPickToSignals(b, engineID, eventType, x, y, result)
			resolve.Invoke(float64(result.ID))
		})
		return promise
	})
}

// pushPickToSignals writes the pick outcome into the unified surface-event
// signal namespace ($surface.event.*). Legacy $scene.event.*
// consumers continue to receive these writes via the read-only alias table
// in package signal — see signal/aliases.go.
//
// Signal names follow the field set baked into signal.SurfaceEventNames; the
// list is kept synchronized via the surfaceEventFields slice in
// signal/aliases.go (CI's grep gate flips loose updates).
func pushPickToSignals(b *bridge.Bridge, engineID, eventType string, x, y int, result bundle.PickResult) {
	if eventType == "" {
		return
	}
	store := b.GetStore()
	if store == nil {
		return
	}
	// Base fields — pointer position + revision + type — always update.
	set := func(name string, value any) {
		store.Set(name, vmValueOf(value))
	}
	id := result.ID
	targetIndex := result.ObjectIndex
	if targetIndex < 0 && id != 0 {
		targetIndex = int(id) - 1
	}
	targetID := result.ObjectID
	if targetID == "" {
		targetID = pickIDToString(id)
	}
	set("$surface.event.pointerX", float64(x))
	set("$surface.event.pointerY", float64(y))
	set("$surface.event.type", eventType)
	set("$surface.event.targetIndex", float64(targetIndex))
	set("$surface.event.targetID", targetID)
	set("$surface.event.targetInstanceIndex", float64(result.InstanceIndex))
	set("$surface.event.targetPrimitiveIndex", float64(result.PrimitiveIndex))
	set("$surface.event.targetTriangleIndex", float64(result.TriangleIndex))
	set("$surface.event.worldX", float64(result.WorldPosition[0]))
	set("$surface.event.worldY", float64(result.WorldPosition[1]))
	set("$surface.event.worldZ", float64(result.WorldPosition[2]))
	set("$surface.event.localX", float64(result.LocalPosition[0]))
	set("$surface.event.localY", float64(result.LocalPosition[1]))
	set("$surface.event.localZ", float64(result.LocalPosition[2]))
	set("$surface.event.uvX", float64(result.UV[0]))
	set("$surface.event.uvY", float64(result.UV[1]))
	set("$surface.event.depth", float64(result.Depth))
	set("$surface.event.rayOriginX", float64(result.RayOrigin[0]))
	set("$surface.event.rayOriginY", float64(result.RayOrigin[1]))
	set("$surface.event.rayOriginZ", float64(result.RayOrigin[2]))
	set("$surface.event.rayDirX", float64(result.RayDirection[0]))
	set("$surface.event.rayDirY", float64(result.RayDirection[1]))
	set("$surface.event.rayDirZ", float64(result.RayDirection[2]))
	set("$surface.event.revision", float64(nextPickRevision()))

	// Event-type-specific projections.
	switch eventType {
	case "hover":
		set("$surface.event.hovered", id != 0)
		set("$surface.event.hoverIndex", float64(targetIndex))
		set("$surface.event.hoverID", targetID)
	case "down":
		set("$surface.event.down", id != 0)
		set("$surface.event.downIndex", float64(targetIndex))
		set("$surface.event.downID", targetID)
	case "select":
		set("$surface.event.selected", id != 0)
		set("$surface.event.selectedIndex", float64(targetIndex))
		set("$surface.event.selectedID", targetID)
	case "click":
		// A click is (down + release) in the same spot. Increment the click
		// counter so computed signals that watch clickCount can run their
		// handlers. SelectedID follows click for Figma-style single-select.
		set("$surface.event.clickCount", float64(nextClickCount(engineID)))
		set("$surface.event.selected", id != 0)
		set("$surface.event.selectedIndex", float64(targetIndex))
		set("$surface.event.selectedID", targetID)
	}
}

// pickIDToString renders an integer pick ID as a string the engine runtime
// can compare to RenderInstancedMesh.ID. Uses the same decimal form the
// engine uses internally.
func pickIDToString(id uint32) string {
	if id == 0 {
		return ""
	}
	return fmt.Sprintf("%d", id)
}

// Per-engine click counter + global pick revision — both live in the
// pickAnalytics map so the signals mirror what the JS renderer used to
// emit.
var (
	pickAnalyticsMu sync.Mutex
	pickAnalytics   = make(map[string]uint64)
	pickRevisionSeq uint64
)

func nextPickRevision() uint64 {
	pickAnalyticsMu.Lock()
	defer pickAnalyticsMu.Unlock()
	pickRevisionSeq++
	return pickRevisionSeq
}

func nextClickCount(engineID string) uint64 {
	pickAnalyticsMu.Lock()
	defer pickAnalyticsMu.Unlock()
	pickAnalytics[engineID]++
	return pickAnalytics[engineID]
}

// disposeEngineRendererRuntimeFunc exposes a JS entry point for explicitly
// tearing down the renderer attached to an engine. Safe to call on an unknown
// engine ID (no-op).
func disposeEngineRendererRuntimeFunc() js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		if len(args) < 1 {
			return js.Null()
		}
		disposeEngineRenderer(args[0].String())
		return js.Null()
	})
}

// ensureEngineRenderer lazily constructs the renderer for engineID bound to
// canvasID. If a renderer already exists for engineID and the canvasID has
// changed, the old one is disposed first — sites that remount engines should
// usually dispose explicitly, but this covers the accidental-remount case.
func ensureEngineRenderer(engineID, canvasID string) (*engineRenderer, error) {
	engineRendererMu.Lock()
	defer engineRendererMu.Unlock()

	if er, ok := engineRendererRegistry[engineID]; ok {
		if er.canvasID == canvasID {
			return er, nil
		}
		// Canvas mismatch — tear down and rebuild.
		er.renderer.Destroy()
		er.device.Destroy()
		delete(engineRendererRegistry, engineID)
	}

	device, surface, err := jsgpu.Open(canvasID)
	if err != nil {
		return nil, fmt.Errorf("open webgpu on canvas %q: %w", canvasID, err)
	}
	r, err := bundle.New(bundle.Config{Device: device, Surface: surface})
	if err != nil {
		device.Destroy()
		return nil, fmt.Errorf("new renderer for engine %q: %w", engineID, err)
	}

	er := &engineRenderer{
		canvasID: canvasID,
		device:   device,
		surface:  surface,
		renderer: r,
	}
	engineRendererRegistry[engineID] = er
	return er, nil
}

// disposeEngineRenderer releases the renderer attached to an engine, if any.
// Idempotent.
func disposeEngineRenderer(engineID string) {
	engineRendererMu.Lock()
	defer engineRendererMu.Unlock()
	er, ok := engineRendererRegistry[engineID]
	if !ok {
		return
	}
	delete(engineRendererRegistry, engineID)
	er.renderer.Destroy()
	er.device.Destroy()
}
