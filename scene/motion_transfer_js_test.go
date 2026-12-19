//go:build js && wasm

package scene

import (
	"syscall/js"
	"testing"
	"time"
)

func TestMotionTransferConcurrentLeases(t *testing.T) {
	const largeSize = 40 << 10
	firstData := motionTransferPattern(largeSize, 11)
	firstFallback := motionTransferPattern(largeSize, 71)
	secondData := motionTransferPattern(largeSize, 23)
	secondFallback := motionTransferPattern(largeSize, 83)

	firstFrame, firstFallbackJS, firstLease := newMotionTransfer(firstData, firstFallback)
	if firstLease == nil {
		t.Fatal("first transfer did not acquire a pooled lease")
	}
	secondFrame, secondFallbackJS, secondLease := newMotionTransfer(secondData, secondFallback)
	if secondLease == nil {
		t.Fatal("second transfer did not acquire a pooled lease")
	}
	assertMotionTransferLength(t, firstFrame, len(firstData))
	assertMotionTransferLength(t, firstFallbackJS, len(firstFallback))
	assertMotionTransferLength(t, secondFrame, len(secondData))
	assertMotionTransferLength(t, secondFallbackJS, len(secondFallback))
	assertMotionTransferBytes(t, firstFrame, firstData)
	assertMotionTransferBytes(t, firstFallbackJS, firstFallback)
	assertMotionTransferBytes(t, secondFrame, secondData)
	assertMotionTransferBytes(t, secondFallbackJS, secondFallback)

	buffers := []js.Value{
		firstFrame.Get("buffer"), firstFallbackJS.Get("buffer"),
		secondFrame.Get("buffer"), secondFallbackJS.Get("buffer"),
	}
	for i := range buffers {
		for j := i + 1; j < len(buffers); j++ {
			if buffers[i].Equal(buffers[j]) {
				t.Fatalf("in-flight transfer buffers %d and %d alias", i, j)
			}
		}
	}

	// The third request must be an independent copy while both pool slots are leased.
	thirdData := motionTransferPattern(largeSize, 37)
	thirdFallback := motionTransferPattern(largeSize, 97)
	thirdFrame, thirdFallbackJS, thirdLease := newMotionTransfer(thirdData, thirdFallback)
	if thirdLease != nil {
		t.Fatal("third concurrent transfer unexpectedly acquired a pooled lease")
	}
	assertMotionTransferBytes(t, thirdFrame, thirdData)
	assertMotionTransferBytes(t, thirdFallbackJS, thirdFallback)
	thirdBuffers := []js.Value{thirdFrame.Get("buffer"), thirdFallbackJS.Get("buffer")}
	if thirdBuffers[0].Equal(thirdBuffers[1]) {
		t.Fatal("unpooled main and fallback buffers alias")
	}
	for _, candidate := range thirdBuffers {
		for _, inFlight := range buffers {
			if candidate.Equal(inFlight) {
				t.Fatal("unpooled transfer aliases an in-flight buffer")
			}
		}
	}
	firstData[0] ^= 0xff
	firstFallback[0] ^= 0xff
	thirdData[0] ^= 0xff
	thirdFallback[0] ^= 0xff
	assertMotionTransferBytes(t, firstFrame, motionTransferPattern(largeSize, 11))
	assertMotionTransferBytes(t, firstFallbackJS, motionTransferPattern(largeSize, 71))
	assertMotionTransferBytes(t, thirdFrame, motionTransferPattern(largeSize, 37))
	assertMotionTransferBytes(t, thirdFallbackJS, motionTransferPattern(largeSize, 97))

	// Releasing on fulfillment makes the first slot available for a shorter view.
	resolved, resolve, _ := newMotionTransferDeferred(t)
	firstLease.releaseAfter(resolved)
	waitMotionTransferSettlement(t, resolved, func() { resolve.Invoke(js.Undefined()) })

	shortData := motionTransferPattern(32<<10, 41)
	shortFallback := motionTransferPattern(19, 109)
	reusedFrame, reusedFallbackJS, reusedLease := newMotionTransfer(shortData, shortFallback)
	if reusedLease == nil {
		t.Fatal("released slot was not reused")
	}
	if !reusedFrame.Get("buffer").Equal(firstFrame.Get("buffer")) {
		t.Fatal("released main buffer was not reused")
	}
	if !reusedFallbackJS.Get("buffer").Equal(firstFallbackJS.Get("buffer")) {
		t.Fatal("released fallback buffer was not reused")
	}
	assertMotionTransferLength(t, reusedFrame, len(shortData))
	assertMotionTransferLength(t, reusedFallbackJS, len(shortFallback))
	assertMotionTransferBytes(t, reusedFrame, shortData)
	assertMotionTransferBytes(t, reusedFallbackJS, shortFallback)
	if got := js.Global().Get("Uint8Array").New(reusedFallbackJS.Get("buffer")).Index(len(shortFallback)).Int(); got != 0 {
		t.Fatalf("reused fallback tail byte = %d, want 0", got)
	}
	shortData[0] ^= 0xff
	shortFallback[0] ^= 0xff
	assertMotionTransferBytes(t, reusedFrame, motionTransferPattern(32<<10, 41))
	assertMotionTransferBytes(t, reusedFallbackJS, motionTransferPattern(19, 109))

	// Rejection also releases the second slot; verify reuse with a short request.
	rejected, _, reject := newMotionTransferDeferred(t)
	secondLease.releaseAfter(rejected)
	waitMotionTransferSettlement(t, rejected, func() {
		reject.Invoke(js.Global().Get("Error").New("transfer failed"))
	})
	reusedSecondFrame, reusedSecondFallbackJS, reusedSecondLease := newMotionTransfer(
		motionTransferPattern(35<<10, 51), motionTransferPattern(23, 119),
	)
	if reusedSecondLease == nil {
		t.Fatal("rejected promise did not release its slot")
	}
	if !reusedSecondFrame.Get("buffer").Equal(secondFrame.Get("buffer")) {
		t.Fatal("second main buffer was not reused after rejection")
	}
	if !reusedSecondFallbackJS.Get("buffer").Equal(secondFallbackJS.Get("buffer")) {
		t.Fatal("second fallback buffer was not reused after rejection")
	}
	assertMotionTransferLength(t, reusedSecondFrame, 35<<10)
	assertMotionTransferLength(t, reusedSecondFallbackJS, 23)
	assertMotionTransferBytes(t, reusedSecondFrame, motionTransferPattern(35<<10, 51))
	assertMotionTransferBytes(t, reusedSecondFallbackJS, motionTransferPattern(23, 119))

	finalPending, finalResolve, _ := newMotionTransferDeferred(t)
	reusedLease.releaseAfter(finalPending)
	reusedSecondLease.releaseAfter(finalPending)
	waitMotionTransferSettlement(t, finalPending, func() { finalResolve.Invoke(js.Undefined()) })
}

func TestMotionTransferBypassesPoolWhenIneligible(t *testing.T) {
	small := motionTransferPattern((32<<10)-1, 7)
	frame, fallback, lease := newMotionTransfer(small, nil)
	if lease != nil {
		t.Fatal("undersized transfer unexpectedly acquired a pooled lease")
	}
	if !fallback.IsUndefined() {
		t.Fatal("nil fallback was not represented by undefined")
	}
	assertMotionTransferLength(t, frame, len(small))
	assertMotionTransferBytes(t, frame, small)
	small[0] ^= 0xff
	assertMotionTransferBytes(t, frame, motionTransferPattern((32<<10)-1, 7))

	oversized := motionTransferPattern((1<<20)+1, 13)
	frame, fallback, lease = newMotionTransfer(oversized, nil)
	if lease != nil {
		t.Fatal("oversized transfer unexpectedly acquired a pooled lease")
	}
	if !fallback.IsUndefined() {
		t.Fatal("nil fallback was not represented by undefined")
	}
	assertMotionTransferLength(t, frame, len(oversized))
	assertMotionTransferBytes(t, frame, oversized)
	oversized[0] ^= 0xff
	assertMotionTransferBytes(t, frame, motionTransferPattern((1<<20)+1, 13))
}

func motionTransferPattern(size, seed int) []byte {
	data := make([]byte, size)
	for i := range data {
		data[i] = byte((i*31 + seed) % 251)
	}
	return data
}

func assertMotionTransferLength(t *testing.T, value js.Value, want int) {
	t.Helper()
	if got := value.Get("length").Int(); got != want {
		t.Fatalf("transfer length = %d, want %d", got, want)
	}
}

func assertMotionTransferBytes(t *testing.T, value js.Value, want []byte) {
	t.Helper()
	got := make([]byte, len(want))
	if n := js.CopyBytesToGo(got, value); n != len(want) {
		t.Fatalf("copied %d transfer bytes, want %d", n, len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("transfer byte %d = %d, want %d", i, got[i], want[i])
		}
	}
}

func newMotionTransferDeferred(t *testing.T) (promise, resolve, reject js.Value) {
	t.Helper()
	var resolvePromise, rejectPromise js.Value
	executor := js.FuncOf(func(_ js.Value, args []js.Value) any {
		resolvePromise, rejectPromise = args[0], args[1]
		return nil
	})
	promise = js.Global().Get("Promise").New(executor)
	executor.Release()
	return promise, resolvePromise, rejectPromise
}

func waitMotionTransferSettlement(t *testing.T, promise js.Value, settle func()) {
	t.Helper()
	done := make(chan struct{})
	ack := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		close(done)
		return nil
	})
	defer ack.Release()
	promise.Call("then", ack, ack)
	settle()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for Promise settlement")
	}
}
