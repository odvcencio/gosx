//go:build linux && !android && (amd64 || arm64)

package window

import (
	"errors"
	"testing"
)

// A Window with no system handle is enough for the state shared by every
// system.

func TestStepRunsPostedWorkBeforeTheEndOfRun(t *testing.T) {
	w := &Window{}
	w.wakeRead, w.wakeWrite = -1, -1
	ran := 0
	w.Post(func() { ran++ })
	if w.idle() {
		t.Error("idle with posted work")
	}
	w.RequestClose()
	if done, err := w.step(); !done || err != nil || ran != 1 {
		t.Errorf("step = %v, %v after %d posted calls; want done after 1", done, err, ran)
	}
}

func TestStepReturnsTheDrawError(t *testing.T) {
	failure := errors.New("draw failed")
	draws := 0
	w := &Window{options: Options{Draw: func(width, height int) error {
		draws++
		if width != 30 || height != 20 {
			t.Errorf("Draw(%d, %d), want 30, 20", width, height)
		}
		return failure
	}}}
	w.wakeRead, w.wakeWrite = -1, -1
	w.width, w.height = 30, 20
	w.Invalidate()
	if done, err := w.step(); done || err != nil || draws != 0 {
		t.Fatalf("hidden window: step = %v, %v with %d draws; want none", done, err, draws)
	}
	w.mapped = true
	if done, err := w.step(); !done || !errors.Is(err, failure) || draws != 1 {
		t.Fatalf("step = %v, %v with %d draws; want the draw error", done, err, draws)
	}
}
