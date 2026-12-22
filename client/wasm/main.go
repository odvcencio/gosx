//go:build js && wasm

package main

import (
	// TinyGo evaluates package initializers at build time, in import order, and
	// drops tables nothing reads. When bytes comes after syscall/js it keeps
	// every table of the unicode package instead: 81 KiB more in the core
	// runtime. scripts/check-wasm-size.sh fails if the tables come back.
	_ "bytes"
	"errors"
	"fmt"
	"syscall/js"

	"m31labs.dev/gosx/client/bridge"
	runtimewasm "m31labs.dev/gosx/client/runtime/wasm"
	"m31labs.dev/gosx/client/vm"
)

func registerRuntime(b *bridge.Bridge) {
	registerDirectBatch(b)
	b.RegisterIslandHostFactory("browser", func(islandID string) vm.HostReceiver {
		return newBrowserHostReceiver(islandID)
	})
	b.SetSharedSignalCallback(func(name, valueJSON string) {
		notify := js.Global().Get("__gosx_notify_shared_signal")
		if notify.Type() == js.TypeFunction {
			notify.Invoke(name, valueJSON)
		}
	})
	b.SetSharedSignalBatchCallback(notifySharedSignalBatch)
	b.SetPatchCallback(func(islandID, patchJSON string) {
		applyLegacyPatches(islandID, patchJSON)
	})
	b.SetPatchMailboxCallback(func(islandID string, mailbox []byte) {
		applyPatchMailbox(islandID, mailbox)
	})
	setRuntimeFunc("__gosx_hydrate", hydrateRuntimeFunc(b))
	setRuntimeFunc("__gosx_hydrate_canvas", hydrateCanvasRuntimeFunc(b))
	setRuntimeFunc("__gosx_hydrate_compute", hydrateComputeRuntimeFunc(b))
	setRuntimeFunc("__gosx_action", actionRuntimeFunc(b))
	setRuntimeFunc("__gosx_reload_program", reloadProgramRuntimeFunc(b))
	setRuntimeFunc("__gosx_dispose", disposeRuntimeFunc(b))
	registerEngineRuntime(b)
	registerMotionExports()
	registerEngineSurfaceRuntime(b)
	registerCanvasBoardRuntime(b)
	registerVideoSyncRuntime(b)
	registerHighlightRuntime()
	setRuntimeFunc("__gosx_set_shared_signal", sharedSignalRuntimeFunc(b))
	setRuntimeFunc("__gosx_get_shared_signal", sharedSignalGetRuntimeFunc(b))
	setRuntimeFunc("__gosx_apply_gsxr_frame", gsxrFrameRuntimeFunc(b))
	inputBatch := inputBatchRuntimeFunc(b)
	// Tells the page that this function validates and decodes a batch itself and
	// hands the page every change together, as JSON text, through
	// __gosx_notify_shared_signal.batch. A page that sees the flag has no need to
	// decode the batch before it sends it.
	inputBatch.Set("batchDelivery", true)
	setRuntimeFunc("__gosx_set_input_batch", inputBatch)
	registerTextLayoutRuntime()
	registerCRDTRuntime()
	// Cross-frame postMessage relay for $preview.* shared signals
	// (see client/wasm/cross_frame.go). Idempotent and
	// inert when the page does not opt into preview mode via the
	// gosx-preview=1 query parameter.
	registerCrossFrameRelay(b)
	registerRuntimeABI(b)
}

func setRuntimeFunc(name string, fn js.Func) {
	js.Global().Set(name, fn)
}

// notifySharedSignalBatch gives the page the changes of one batch in a single
// call, name then JSON text for each signal. A page whose notify function has
// no batch method gets them one by one.
func notifySharedSignalBatch(updates []bridge.SignalUpdate) {
	notify := js.Global().Get("__gosx_notify_shared_signal")
	if notify.Type() != js.TypeFunction {
		return
	}
	if batch := notify.Get("batch"); batch.Type() == js.TypeFunction {
		var stackArgs [16]string
		args := sharedSignalBatchArgs(updates, stackArgs[:0])
		invokeSharedSignalBatch(batch, args)
		return
	}
	for _, update := range updates {
		notify.Invoke(update.Name, update.JSON)
	}
}

func sharedSignalBatchArgs(updates []bridge.SignalUpdate, stack []string) []string {
	if 2*len(updates) > cap(stack) {
		stack = make([]string, 0, 2*len(updates))
	} else {
		stack = stack[:0]
	}
	for i := range updates {
		stack = append(stack, updates[i].Name, updates[i].JSON)
	}
	return stack
}

// invokeSharedSignalBatch keeps the common batch sizes on the direct variadic
// path. Building []any first would box every string into an escaping interface
// value, allocating even when the argument slice itself used stack storage.
// Each direct invocation consumes its arguments synchronously, so reentrant
// batches keep independent stack frames and do not share mutable scratch.
func invokeSharedSignalBatch(batch js.Value, args []string) {
	switch len(args) {
	case 0:
		batch.Invoke()
	case 2:
		batch.Invoke(args[0], args[1])
	case 4:
		batch.Invoke(args[0], args[1], args[2], args[3])
	case 6:
		batch.Invoke(args[0], args[1], args[2], args[3], args[4], args[5])
	case 8:
		batch.Invoke(args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7])
	case 10:
		batch.Invoke(args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7], args[8], args[9])
	case 12:
		batch.Invoke(args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7], args[8], args[9], args[10], args[11])
	case 14:
		batch.Invoke(args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7], args[8], args[9], args[10], args[11], args[12], args[13])
	case 16:
		batch.Invoke(args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7], args[8], args[9], args[10], args[11], args[12], args[13], args[14], args[15])
	default:
		boxed := make([]any, len(args))
		for i := range args {
			boxed[i] = args[i]
		}
		batch.Invoke(boxed...)
	}
}

// hydrateRuntimeFunc returns the unified __gosx_hydrate dispatcher.
//
// Call shapes (both are accepted to preserve the islands bootstrap that ships
// without a surfaceKind):
//
//	__gosx_hydrate(islandID, componentName, propsJSON, programData, format)
//	__gosx_hydrate(surfaceKind, id, componentName, propsJSON, programData, format)
//
// The 5-arg form is treated as surfaceKind="dom". The 6-arg form routes via
// Bridge.HydrateReconciler — "dom" delegates to the island path, "scene3d"
// to the engine path, "canvas2d" returns a Phase 2 stub error.
func hydrateRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		surfaceKind, hydrateArgs, err := parseUnifiedHydrateArgs(args)
		if err != nil {
			return jsError(err)
		}
		call, err := parseHydrateCall(hydrateArgs)
		if err != nil {
			return jsError(err)
		}
		output, err := b.HydrateReconcilerOutput(surfaceKind, call.islandID, call.componentName, call.propsJSON, call.programData, call.format)
		if err != nil {
			return jsError(err)
		}
		if output == nil {
			return js.Null()
		}
		value, err := hydrateEnvelopeJSValue(output)
		if err != nil {
			b.DisposeEngine(call.islandID)
			return jsError(err)
		}
		return value
	})
}

var marshalHydrateEnvelope = func(output any) ([]byte, error) {
	envelope, ok := output.(*bridge.HydrateEnvelope)
	if !ok {
		return nil, errors.New("marshal hydrate output: unexpected envelope type")
	}
	return marshalHydrateEnvelopeJSON(envelope)
}

func hydrateEnvelopeJSValue(output *bridge.HydrateEnvelope) (value js.Value, err error) {
	data, err := marshalHydrateEnvelope(output)
	if err != nil {
		return js.Undefined(), fmt.Errorf("marshal hydrate output: %w", err)
	}
	defer func() {
		if recovered := recover(); recovered != nil {
			value = js.Undefined()
			err = fmt.Errorf("convert hydrate output: %v", recovered)
		}
	}()
	value = js.Global().Get("JSON").Call("parse", string(data))
	if value.Type() != js.TypeObject || value.IsNull() || value.InstanceOf(js.Global().Get("Array")) {
		return js.Undefined(), errors.New("convert hydrate output: JSON.parse did not return an object")
	}
	return value, nil
}

// parseUnifiedHydrateArgs detects the call shape and returns the surfaceKind
// plus the trailing 5-arg slice the per-surface adapters expect.
func parseUnifiedHydrateArgs(args []js.Value) (string, []js.Value, error) {
	switch len(args) {
	case 5:
		return bridge.SurfaceKindDOM, args, nil
	case 6:
		if args[0].Type() != js.TypeString {
			return "", nil, errors.New("surfaceKind (arg 0) must be a string")
		}
		return args[0].String(), args[1:], nil
	default:
		return "", nil, errors.New("need 5 args (id, name, propsJSON, programData, format) or 6 args (surfaceKind, id, name, propsJSON, programData, format)")
	}
}

// hydrateCanvasRuntimeFunc returns the convenience entry point exposed as
// __gosx_hydrate_canvas. It forwards into the unified __gosx_hydrate
// dispatcher with surfaceKind="canvas2d" so authors can write a shorter
// call from the JS bootstrap:
//
//	__gosx_hydrate_canvas(id, componentName, propsJSON, programData, format)
//
// is equivalent to:
//
//	__gosx_hydrate("canvas2d", id, componentName, propsJSON, programData, format)
//
// The Phase 1d dispatcher accepts both shapes; this alias just removes the
// boilerplate for the canvas2d case.
func hydrateCanvasRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		call, err := parseHydrateCall(args)
		if err != nil {
			return jsError(err)
		}
		if err := b.HydrateReconciler(bridge.SurfaceKindCanvas2D, call.islandID, call.componentName, call.propsJSON, call.programData, call.format); err != nil {
			return jsError(err)
		}
		return js.Null()
	})
}

func hydrateComputeRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		call, err := parseHydrateCall(args)
		if err != nil {
			return jsError(err)
		}
		if err := b.HydrateComputeIsland(call.islandID, call.componentName, call.propsJSON, call.programData, call.format); err != nil {
			return jsError(err)
		}
		return js.Null()
	})
}

func actionRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		if len(args) < 3 {
			return js.Null()
		}
		patches, err := b.DispatchAction(args[0].String(), args[1].String(), args[2].String())
		if err != nil {
			logRuntimeError("dispatch error", err)
			return jsError(err)
		}
		return applyPatchedResult(b, args[0].String(), patches)
	})
}

// reloadProgramRuntimeFunc returns the __gosx_reload_program export — the
// thin WASM wrapper over Bridge.ReloadProgram that powers `gosx dev` program
// hot-swap. It decodes its args and delegates exactly like actionRuntimeFunc
// delegates to DispatchAction:
//
//	__gosx_reload_program(islandID, programData, format)
//
// programData is a string (JSON) or Uint8Array/ArrayBuffer (binary), decoded
// via the same decodeProgramData path the hydrate calls use. An unknown
// islandID or a decode failure comes back as a string error from the bridge.
func reloadProgramRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		if len(args) < 3 {
			return jsErrorf("need 3 args (islandID, programData, format)")
		}
		programData, err := decodeProgramData(args[1])
		if err != nil {
			return jsError(err)
		}
		if err := b.ReloadProgram(args[0].String(), programData, args[2].String()); err != nil {
			logRuntimeError("reload error", err)
			return jsError(err)
		}
		return js.Null()
	})
}

func disposeRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		if len(args) < 1 {
			return js.Null()
		}
		b.DisposeIsland(args[0].String())
		return js.Null()
	})
}

func sharedSignalRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		if len(args) < 2 {
			return jsErrorf("need 2 args (signalName, valueJSON)")
		}
		if err := b.SetSharedSignalJSON(args[0].String(), args[1].String()); err != nil {
			return jsError(err)
		}
		return js.Null()
	})
}

func sharedSignalGetRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		if len(args) < 1 {
			return jsErrorf("need 1 arg (signalName)")
		}
		valueJSON, err := b.GetSharedSignalJSON(args[0].String())
		if err != nil {
			return jsError(err)
		}
		return js.ValueOf(valueJSON)
	})
}

func inputBatchRuntimeFunc(b *bridge.Bridge) js.Func {
	return funcOf(func(this js.Value, args []js.Value) any {
		if len(args) < 1 {
			return jsErrorf("need 1 arg (batchJSON)")
		}
		batchJSON, err := normalizeJSONArg(args[0], "{}")
		if err != nil {
			return jsError(err)
		}
		var applyErr error
		if len(args) > 1 && args[1].Type() == js.TypeBoolean && args[1].Bool() {
			applyErr = b.SetChangedSharedSignalBatchJSON(batchJSON)
		} else {
			applyErr = b.SetSharedSignalBatchJSON(batchJSON)
		}
		if err := applyErr; err != nil {
			return jsError(err)
		}
		return js.Null()
	})
}

type hydrateCall struct {
	islandID      string
	componentName string
	propsJSON     string
	programData   []byte
	format        string
}

func parseHydrateCall(args []js.Value) (hydrateCall, error) {
	if len(args) < 5 {
		return hydrateCall{}, errors.New("need 5 args (islandID, componentName, propsJSON, programData, format)")
	}
	programData, err := decodeProgramData(args[3])
	if err != nil {
		return hydrateCall{}, err
	}
	return hydrateCall{
		islandID:      args[0].String(),
		componentName: args[1].String(),
		propsJSON:     args[2].String(),
		programData:   programData,
		format:        args[4].String(),
	}, nil
}

func decodeProgramData(value js.Value) ([]byte, error) {
	if value.Type() == js.TypeString {
		return []byte(value.String()), nil
	}
	uint8Array := normalizeUint8Array(value)
	if uint8Array.IsUndefined() || uint8Array.IsNull() {
		return nil, errors.New("programData must be a string, Uint8Array, or ArrayBuffer")
	}
	length := uint8Array.Get("length").Int()
	programData := make([]byte, length)
	js.CopyBytesToGo(programData, uint8Array)
	return programData, nil
}

func normalizeUint8Array(value js.Value) js.Value {
	if value.InstanceOf(js.Global().Get("ArrayBuffer")) {
		return js.Global().Get("Uint8Array").New(value)
	}
	return value
}

func normalizeJSONArg(value js.Value, fallback string) (string, error) {
	switch value.Type() {
	case js.TypeUndefined, js.TypeNull:
		return fallback, nil
	case js.TypeString:
		return value.String(), nil
	default:
		jsonGlobal := js.Global().Get("JSON")
		if !jsonGlobal.Truthy() {
			return "", errors.New("JSON global not available")
		}
		out := jsonGlobal.Call("stringify", value)
		if out.Type() != js.TypeString {
			return "", errors.New("argument must be JSON-serializable")
		}
		return out.String(), nil
	}
}

func applyPatchedResult(b *bridge.Bridge, islandID string, patches []vm.PatchOp) any {
	if len(patches) == 0 {
		return js.ValueOf(0)
	}
	b.EmitPatches(islandID, patches)
	return js.ValueOf(len(patches))
}

func applyLegacyPatches(islandID, patchJSON string) {
	apply := js.Global().Get("__gosx_apply_patches")
	if apply.Type() == js.TypeFunction {
		apply.Invoke(islandID, patchJSON)
	}
}

func applyPatchMailbox(islandID string, mailbox []byte) {
	apply, patch := js.Undefined(), js.Undefined()
	facade := js.Global().Get("__gosx")
	if facade.Type() == js.TypeObject {
		host := facade.Get("host")
		if host.Type() == js.TypeObject {
			patch = host.Get("patch")
			if patch.Type() == js.TypeObject {
				apply = patch.Get("applyMailbox")
			}
		}
	}
	dispatchOps := patch.Type() == js.TypeObject && patch.Get("dispatchOps").Type() == js.TypeNumber && patch.Get("dispatchOps").Int() >= 1
	if apply.Type() == js.TypeFunction && dispatchOps {
		apply.Invoke(islandID, bytesToUint8Array(mailbox))
		return
	}
	// patch.js ships independently from the bootstrap. Older chunks support
	// attribute ops 1/2, but do not understand the protected dispatch ops 10/11.
	header, _, patches, err := runtimewasm.DecodePatchMailbox(mailbox)
	if err != nil {
		logRuntimeError("patch mailbox decode", err)
		return
	}
	if !dispatchOps {
		for i := range patches {
			switch patches[i].Kind {
			case vm.PatchSetDispatch:
				patches[i].Kind = vm.PatchSetAttr
			case vm.PatchRemoveDispatch:
				patches[i].Kind = vm.PatchRemoveAttr
			}
		}
	}
	if apply.Type() == js.TypeFunction {
		legacyMailbox, err := runtimewasm.EncodePatchMailbox(islandID, header.RequestID, patches)
		if err != nil {
			logRuntimeError("patch mailbox fallback", err)
			return
		}
		apply.Invoke(islandID, bytesToUint8Array(legacyMailbox))
		return
	}
	patchJSON, err := bridge.MarshalPatches(patches)
	if err != nil {
		logRuntimeError("patch fallback marshal", err)
		return
	}
	applyLegacyPatches(islandID, patchJSON)
}

func bytesToUint8Array(data []byte) js.Value {
	array := js.Global().Get("Uint8Array").New(len(data))
	js.CopyBytesToJS(array, data)
	return array
}

func logRuntimeError(prefix string, err error) {
	js.Global().Get("console").Call("error", "[gosx/wasm] "+prefix+":", err.Error())
}

func jsError(err error) js.Value {
	if err == nil {
		return js.Null()
	}
	return js.ValueOf("error: " + err.Error())
}

func jsErrorf(message string) js.Value {
	return js.ValueOf("error: " + message)
}

func notifyRuntimeReady() {
	readyFn := js.Global().Get("__gosx_runtime_ready")
	if readyFn.Truthy() {
		readyFn.Invoke()
	}
}

func main() {
	b := bridge.New()
	registerRuntime(b)
	notifyRuntimeReady()

	// Block forever — WASM must not exit
	select {}
}
