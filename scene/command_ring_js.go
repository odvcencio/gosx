//go:build js && wasm

package scene

import (
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"syscall/js"
	"unsafe"

	"m31labs.dev/gosx/client/jsutil"
)

var (
	commandRingRevSeq atomic.Uint64
	commandRingU8Mu   sync.Mutex
	commandRingU8Buf  js.Value
	commandRingU8Cap  int
)

// DispatchCommandRing sends pending records in ring directly to the Scene3D
// browser runtime without per-frame JSON serialization. When globalThis.__gosx_wasm_memory
// is available, JS reads and advances tail directly in WASM linear memory
// (zero-copy). Otherwise it copies into a reused Uint8Array and syncs the
// updated tail back, falling back to JSON DispatchCommands if ring is nil or
// binary ring dispatch is unavailable.
func DispatchCommandRing(target string, ring *CommandRing, fallbackCommands []Command) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = fmt.Errorf("dispatch Scene3D command ring: %v", recovered)
		}
	}()
	if target == "" {
		return errors.New("scene: command ring target is empty")
	}
	if ring == nil || len(ring.Bytes()) == 0 {
		if len(fallbackCommands) > 0 {
			return dispatchCommandRingFallback(target, fallbackCommands)
		}
		return errors.New("scene: command ring is nil")
	}

	root := js.Global().Get("__gosx")
	if !root.Truthy() {
		if len(fallbackCommands) > 0 {
			return dispatchCommandRingFallback(target, fallbackCommands)
		}
		return errors.New("GoSX browser runtime is unavailable")
	}
	api := root.Get("scene3d")
	if !api.Truthy() || api.Get("applyCommandRing").Type() != js.TypeFunction {
		if len(fallbackCommands) > 0 {
			return dispatchCommandRingFallback(target, fallbackCommands)
		}
		return errors.New("Scene3D command ring dispatch is unavailable")
	}

	raw := ring.Bytes()
	opts := js.Global().Get("Object").New()
	if len(fallbackCommands) > 0 {
		cmds, encErr := poseCommandsJS(fallbackCommands)
		if encErr != nil {
			return fmt.Errorf("encode Scene3D fallback commands: %w", encErr)
		}
		opts.Set("fallbackCommands", cmds)
	}

	if mem := wasmLinearMemoryBuffer(); mem.Truthy() {
		ptr := uintptr(unsafe.Pointer(unsafe.SliceData(raw)))
		opts.Set("byteOffset", int(ptr))
		opts.Set("byteLength", len(raw))
		res := api.Call("applyCommandRing", target, mem, opts)
		if !commandRingAppliedBinary(res) && len(fallbackCommands) == 0 {
			return errors.New("scene: binary command ring was rejected")
		}
		return nil
	}

	u8 := acquireCommandRingUint8View(len(raw))
	js.CopyBytesToJS(u8, raw)
	opts.Set("byteOffset", 0)
	opts.Set("byteLength", len(raw))
	res := api.Call("applyCommandRing", target, u8, opts)
	if commandRingAppliedBinary(res) {
		// Sync the 4-byte consumer Tail word back into Go's ring header.
		js.CopyBytesToGo(raw[20:24], u8.Call("subarray", 20, 24))
		return nil
	}
	if len(fallbackCommands) == 0 {
		return errors.New("scene: binary command ring was rejected")
	}
	return nil
}

func commandRingAppliedBinary(res js.Value) bool {
	if res.Type() == js.TypeNumber {
		return res.Int() >= 0
	}
	return res.Truthy() && res.Get("binary").Type() == js.TypeBoolean && res.Get("binary").Bool()
}

func wasmLinearMemoryBuffer() js.Value {
	mem := js.Global().Get("__gosx_wasm_memory")
	if !mem.Truthy() {
		return js.Undefined()
	}
	if buf := mem.Get("buffer"); buf.Truthy() {
		return buf
	}
	return mem
}

func acquireCommandRingUint8View(size int) js.Value {
	commandRingU8Mu.Lock()
	defer commandRingU8Mu.Unlock()
	if !commandRingU8Buf.Truthy() || commandRingU8Cap < size {
		commandRingU8Buf = js.Global().Get("Uint8Array").New(size)
		commandRingU8Cap = size
	}
	if commandRingU8Cap == size {
		return commandRingU8Buf
	}
	return commandRingU8Buf.Call("subarray", 0, size)
}

func dispatchCommandRingFallback(target string, commands []Command) error {
	rev := uint64(commandRingRevSeq.Add(1))
	err := NewSurface(target).DispatchCommands(MountCommandBatch{
		Revision: rev,
		Commands: commands,
	})
	if err == nil {
		return nil
	}
	root := js.Global().Get("__gosx")
	if root.Truthy() {
		api := root.Get("scene3d")
		if api.Truthy() && api.Get("dispatchCommands").Type() == js.TypeFunction {
			jsCmds, encErr := poseCommandsJS(commands)
			if encErr != nil {
				return encErr
			}
			p := api.Call("dispatchCommands", target, jsCmds)
			if p.Truthy() && p.Get("catch").Type() == js.TypeFunction {
				p.Call("catch", jsutil.NewManagedFunc(func(_ js.Value, _ []js.Value) any { return nil }).Value())
			}
			return nil
		}
	}
	return err
}
