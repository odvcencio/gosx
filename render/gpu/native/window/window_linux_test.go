//go:build linux && !android && (amd64 || arm64)

package window

import (
	"errors"
	"sync"
	"testing"

	"golang.org/x/sys/unix"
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

// A timer or another goroutine may still call RequestClose after Close, when
// the number of the closed pipe already belongs to another file.
func TestWakeAfterCloseLeavesOtherFilesAlone(t *testing.T) {
	var pipe, other [2]int
	if err := unix.Pipe2(pipe[:], unix.O_NONBLOCK|unix.O_CLOEXEC); err != nil {
		t.Fatal(err)
	}
	w := &Window{}
	w.wakeRead, w.wakeWrite = pipe[0], pipe[1]
	var waking sync.WaitGroup
	waking.Go(func() {
		for range 100 {
			w.Invalidate()
		}
	})
	w.Close()
	waking.Wait()
	if err := unix.Pipe2(other[:], unix.O_NONBLOCK|unix.O_CLOEXEC); err != nil {
		t.Fatal(err)
	}
	defer unix.Close(other[0])
	defer unix.Close(other[1])
	w.RequestClose()
	if n, err := unix.Read(other[0], make([]byte, 8)); n > 0 {
		t.Errorf("RequestClose after Close wrote %d bytes to another pipe (%v)", n, err)
	}
	if w.wakeWrite != -1 {
		t.Errorf("wakeWrite = %d after Close, want -1", w.wakeWrite)
	}
}
