//go:build js && wasm

package scene

import (
	"sync"
	"syscall/js"

	"m31labs.dev/gosx/client/jsutil"
)

const (
	motionTransferMinPoolSize  = 32 * 1024
	motionTransferMaxCapacity  = 1024 * 1024
	motionTransferCapacityStep = 64 * 1024
)

type motionTransferSlot struct {
	frame, fallback js.Value
	leased          bool
}

var (
	motionTransferMu    sync.Mutex
	motionTransferSlots [2]motionTransferSlot
)

// newMotionTransfer copies the frame data into typed arrays. A pooled lease
// keeps both arrays stable until the motion promise (including fallback work)
// settles; each returned view exposes only its current frame dimensions.
func newMotionTransfer(data, fallback []byte) (frameJS, fallbackJS js.Value, lease *motionTransferSlot) {
	defer func() {
		if value := recover(); value != nil {
			if lease != nil {
				lease.retire()
			}
			panic(value)
		}
	}()
	frameJS, fallbackJS = js.Undefined(), js.Undefined()
	maxLen := max(len(data), len(fallback))
	if maxLen < motionTransferMinPoolSize || maxLen > motionTransferMaxCapacity {
		return motionTransferCopies(data, fallback)
	}

	motionTransferMu.Lock()
	var slot *motionTransferSlot
	for i := range motionTransferSlots {
		if !motionTransferSlots[i].leased {
			slot = &motionTransferSlots[i]
			slot.leased = true
			break
		}
	}
	motionTransferMu.Unlock()
	if slot == nil {
		return motionTransferCopies(data, fallback)
	}
	lease = slot

	// No JavaScript calls happen while holding the reservation mutex. Backing
	// byteLength is checked because transferables can detach a reused buffer.
	if data != nil {
		slot.frame = motionTransferBacking(slot.frame, len(data))
		frameJS = slot.frame.Call("subarray", 0, len(data))
		js.CopyBytesToJS(frameJS, data)
	}
	if fallback != nil {
		slot.fallback = motionTransferBacking(slot.fallback, len(fallback))
		fallbackJS = slot.fallback.Call("subarray", 0, len(fallback))
		js.CopyBytesToJS(fallbackJS, fallback)
	}
	return frameJS, fallbackJS, slot
}

func motionTransferCopies(data, fallback []byte) (js.Value, js.Value, *motionTransferSlot) {
	frameJS, fallbackJS := js.Undefined(), js.Undefined()
	if data != nil {
		frameJS = jsutil.NewUint8ArrayFromBytes(data)
	}
	if fallback != nil {
		fallbackJS = jsutil.NewUint8ArrayFromBytes(fallback)
	}
	return frameJS, fallbackJS, nil
}

func motionTransferBacking(backing js.Value, size int) js.Value {
	if backing.Truthy() {
		byteLength := backing.Get("byteLength").Int()
		if byteLength > 0 && byteLength >= size {
			return backing
		}
	}
	capacity := motionTransferCapacityStep
	if size > 0 {
		capacity = ((size + motionTransferCapacityStep - 1) / motionTransferCapacityStep) * motionTransferCapacityStep
	}
	return js.Global().Get("Uint8Array").New(capacity)
}

// releaseAfter retires the lease after either promise outcome. A non-promise
// or registration panic drops the backing references without touching buffers
// that the host may still be reading.
func (s *motionTransferSlot) releaseAfter(promise js.Value) {
	if s == nil {
		return
	}
	callbackReady := false
	var callback js.Func
	defer func() {
		if recover() != nil {
			if callbackReady {
				callback.Release()
			}
			s.retire()
		}
	}()

	promiseCtor := js.Global().Get("Promise")
	if !promise.Truthy() || promiseCtor.Type() != js.TypeFunction || !promise.InstanceOf(promiseCtor) {
		s.retire()
		return
	}
	then := promiseCtor.Get("prototype").Get("then")
	if then.Type() != js.TypeFunction {
		s.retire()
		return
	}
	callback = js.FuncOf(func(this js.Value, args []js.Value) any {
		defer callback.Release()
		s.release()
		return nil
	})
	callbackReady = true
	then.Call("call", promise, callback, callback)
}

func (s *motionTransferSlot) release() {
	defer func() {
		if recover() != nil {
			s.retire()
		}
	}()
	// Clear whole backing arrays, including non-visible tails left by earlier,
	// larger frames. This also prevents older controller data from resurfacing.
	if s.frame.Truthy() && s.frame.Get("byteLength").Int() > 0 {
		s.frame.Call("fill", 0)
	}
	if s.fallback.Truthy() && s.fallback.Get("byteLength").Int() > 0 {
		s.fallback.Call("fill", 0)
	}
	motionTransferMu.Lock()
	s.leased = false
	motionTransferMu.Unlock()
}

func (s *motionTransferSlot) retire() {
	motionTransferMu.Lock()
	s.leased = false
	s.frame, s.fallback = js.Undefined(), js.Undefined()
	motionTransferMu.Unlock()
}
