//go:build js && wasm

package kernel

import (
	"errors"
	"testing"
	"time"

	"m31labs.dev/gosx/game/audio/worklet"
)

func TestPoolDropsFailedStoreWaiters(t *testing.T) {
	const sample = "0000000000000001"
	p := &Pool{
		timeout:  5 * time.Millisecond,
		held:     make(map[string]worklet.SampleNeed),
		inflight: make(map[string]worklet.SampleNeed),
		waiting:  make(map[string][]poolWaiter),
	}
	need := worklet.SampleNeed{ID: 1, Rate: 48000, Frames: 10}
	p.inflight[sample] = need
	expected := errors.New("port refused the message")
	if err := p.awaitStored(sample, need, func() error { return expected }); !errors.Is(err, expected) {
		t.Fatalf("post error = %v, want %v", err, expected)
	}
	if len(p.waiting) != 0 {
		t.Fatal("post error left a pending acknowledgment")
	}
	if err := p.awaitStored(sample, need, func() error { return nil }); err == nil {
		t.Fatal("missing acknowledgment did not time out")
	}
	if len(p.waiting) != 0 {
		t.Fatal("timeout left a pending acknowledgment")
	}
	p.inflight[sample] = need // the failed attempt cleared it; the retry re-declares
	if err := p.awaitStored(sample, need, func() error {
		p.finish(sample, nil)
		return nil
	}); err != nil {
		t.Fatalf("retry did not receive its acknowledgment: %v", err)
	}
	if _, held := p.held[sample]; !held || len(p.waiting) != 0 {
		t.Fatalf("successful retry left inconsistent state: held=%v waiting=%v", p.held, p.waiting)
	}
}

func TestPoolRejectsIncompatibleDimensions(t *testing.T) {
	p := &Pool{
		timeout:  5 * time.Millisecond,
		held:     make(map[string]worklet.SampleNeed),
		inflight: make(map[string]worklet.SampleNeed),
		waiting:  make(map[string][]poolWaiter),
	}
	stored := worklet.SampleNeed{ID: 7, Rate: 48000, Frames: 100}
	otherFrames := stored
	otherFrames.Frames = 200
	otherStereo := stored
	otherStereo.Stereo = true
	if _, held, err := p.declare(stored); err != nil || held {
		t.Fatalf("declare stored: held=%v err=%v", held, err)
	}
	// Concurrent requests with the same ID must agree on dimensions.
	if _, _, err := p.declare(otherFrames); err == nil {
		t.Fatal("in-flight declaration with different frames accepted")
	}
	if _, _, err := p.declare(otherStereo); err == nil {
		t.Fatal("in-flight declaration with different stereo accepted")
	}
	if _, _, err := p.declare(stored); err != nil {
		t.Fatalf("matching in-flight declaration rejected: %v", err)
	}
	p.finish(worklet.SampleKey(7), nil)
	if _, _, err := p.declare(otherFrames); err == nil {
		t.Fatal("held sample redeclared with different frames accepted")
	}
	if _, held, err := p.declare(stored); err != nil || !held {
		t.Fatalf("matching held declaration: held=%v err=%v", held, err)
	}
	// The held fast path in Put also rejects before any decode.
	if err := p.Put(otherFrames, []byte{1}); err == nil {
		t.Fatal("Put accepted different dimensions for a held ID")
	}
	if err := p.Put(stored, []byte{1}); err != nil {
		t.Fatalf("Put of the held declaration: %v", err)
	}
}
