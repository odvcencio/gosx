package window

import (
	"sync"
	"testing"

	"m31labs.dev/gosx/desktop/nativegpu/input"
)

func TestOpenHeadlessAndDefaults(t *testing.T) {
	win, err := Open(Options{Headless: true})
	if err != nil {
		t.Fatalf("Open(Headless) failed: %v", err)
	}
	defer win.Close()

	w, h := win.Size()
	if w != defaultWidth || h != defaultHeight {
		t.Fatalf("Size() = (%d, %d), want (%d, %d)", w, h, defaultWidth, defaultHeight)
	}
	if got := win.Scale(); got != 1.0 {
		t.Fatalf("Scale() = %v, want 1.0", got)
	}
	if _, ok := win.SurfaceTarget(); ok {
		t.Fatal("SurfaceTarget() ok = true for headless window, want false")
	}
	if nh := win.NativeHandle(); nh.Kind != "headless" {
		t.Fatalf("NativeHandle().Kind = %q, want %q", nh.Kind, "headless")
	}
}

func TestHeadlessEventsResizeTitleClose(t *testing.T) {
	hw := NewHeadless(Options{Title: "Initial", Width: 640, Height: 480})
	hw.Title("Updated")

	if evs := hw.PollEvents(); len(evs) != 0 {
		t.Fatalf("initial PollEvents() = %v, want empty", evs)
	}

	hw.Resize(800, 600)
	if w, h := hw.Size(); w != 800 || h != 600 {
		t.Fatalf("Size() after Resize = (%d, %d), want (800, 600)", w, h)
	}
	// Non-positive resize must be ignored.
	hw.Resize(0, -10)
	if w, h := hw.Size(); w != 800 || h != 600 {
		t.Fatalf("Size() after invalid Resize = (%d, %d), want (800, 600)", w, h)
	}

	hw.PushEvent(input.Event{Kind: input.EventMouseDown, X: 12, Y: 34, Button: input.ButtonLeft})
	hw.PushEvent(input.Event{Kind: input.EventTextInput, Text: "a"})

	evs := hw.PollEvents()
	if len(evs) != 3 {
		t.Fatalf("PollEvents() len = %d, want 3", len(evs))
	}
	if evs[0].Kind != input.EventResize || evs[0].Width != 800 || evs[0].Height != 600 {
		t.Fatalf("evs[0] = %+v, want resize 800x600", evs[0])
	}
	if evs[1].Kind != input.EventMouseDown || evs[1].Button != input.ButtonLeft || evs[1].X != 12 || evs[1].Y != 34 {
		t.Fatalf("evs[1] = %+v, want left mouse down at (12,34)", evs[1])
	}
	if evs[2].Kind != input.EventTextInput || evs[2].Text != "a" {
		t.Fatalf("evs[2] = %+v, want text input 'a'", evs[2])
	}

	if evs := hw.PollEvents(); len(evs) != 0 {
		t.Fatalf("second PollEvents() = %v, want empty", evs)
	}

	if err := hw.Close(); err != nil {
		t.Fatalf("Close() failed: %v", err)
	}
	if err := hw.Close(); err != nil {
		t.Fatalf("second Close() failed: %v", err)
	}
	hw.PushEvent(input.Event{Kind: input.EventClose})
	if evs := hw.PollEvents(); len(evs) != 0 {
		t.Fatalf("PollEvents() after Close = %v, want empty", evs)
	}
}

func TestHeadlessConcurrentAccess(t *testing.T) {
	hw := NewHeadless(Options{Width: 320, Height: 240})
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				hw.PushEvent(input.Event{Kind: input.EventMouseMove, X: float32(id), Y: float32(j)})
				hw.Resize(300+j, 200+id)
				_ = hw.PollEvents()
				_, _ = hw.Size()
				_ = hw.Scale()
				hw.Title("race")
			}
		}(i)
	}
	wg.Wait()
	if err := hw.Close(); err != nil {
		t.Fatalf("Close() failed: %v", err)
	}
}
