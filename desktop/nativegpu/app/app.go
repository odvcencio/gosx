// Package app provides a minimal generic host loop that pairs a native or
// headless window with the GPU/software 2D compositor.
package app

import (
	"time"

	"m31labs.dev/gosx/desktop/nativegpu/compositor"
	"m31labs.dev/gosx/desktop/nativegpu/displaylist"
	"m31labs.dev/gosx/desktop/nativegpu/input"
	"m31labs.dev/gosx/desktop/nativegpu/window"
)

const (
	defaultTitle  = "GoSX Native App"
	defaultWidth  = 1280
	defaultHeight = 800
)

// Config configures a native GPU application run loop.
type Config struct {
	Title          string
	Width, Height  int
	Headless       bool
	PreferSoftware bool
	// Render builds the display list for the current logical size and scale.
	Render func(w, h int, scale float32) displaylist.Frame
	// OnEvent receives normalized window and input events. Returning true
	// requests a clean exit from Run.
	OnEvent func(input.Event) bool
	// MaxFrames stops Run cleanly after presenting this many frames when > 0.
	MaxFrames int
}

// Run opens a window, initializes the compositor, and drives the render/event
// loop until EventClose is received, OnEvent returns true, or MaxFrames is
// reached.
func Run(cfg Config) error {
	if cfg.Title == "" {
		cfg.Title = defaultTitle
	}
	if cfg.Width <= 0 {
		cfg.Width = defaultWidth
	}
	if cfg.Height <= 0 {
		cfg.Height = defaultHeight
	}

	win, err := window.Open(window.Options{
		Title:    cfg.Title,
		Width:    cfg.Width,
		Height:   cfg.Height,
		Headless: cfg.Headless,
	})
	if err != nil {
		return err
	}
	defer win.Close()

	w, h := win.Size()
	if w <= 0 {
		w = cfg.Width
	}
	if h <= 0 {
		h = cfg.Height
	}
	scale := win.Scale()
	if scale <= 0 {
		scale = 1
	}

	comp, err := compositor.New(compositor.Config{
		Width:          w,
		Height:         h,
		Scale:          scale,
		Surface:        win.NativeHandle(),
		PreferSoftware: cfg.PreferSoftware,
	})
	if err != nil {
		return err
	}
	defer comp.Close()

	frames := 0
	for {
		for _, ev := range win.PollEvents() {
			if ev.Kind == input.EventClose {
				return nil
			}
			if ev.Kind == input.EventResize && ev.Width > 0 && ev.Height > 0 {
				w, h = ev.Width, ev.Height
				if err := comp.Resize(w, h); err != nil {
					return err
				}
			}
			if ev.Scale > 0 {
				scale = ev.Scale
			}
			if cfg.OnEvent != nil && cfg.OnEvent(ev) {
				return nil
			}
		}

		if curW, curH := win.Size(); curW > 0 && curH > 0 {
			if curW != w || curH != h {
				w, h = curW, curH
				if err := comp.Resize(w, h); err != nil {
					return err
				}
			}
		}
		if curScale := win.Scale(); curScale > 0 {
			scale = curScale
		}

		var frame displaylist.Frame
		if cfg.Render != nil {
			frame = cfg.Render(w, h, scale)
		} else {
			frame = displaylist.NewBuilder(w, h, scale, displaylist.RGBA(24, 24, 28, 255)).Frame()
		}

		if err := comp.Present(frame); err != nil {
			return err
		}

		frames++
		if cfg.MaxFrames > 0 && frames >= cfg.MaxFrames {
			return nil
		}
		if !cfg.Headless && cfg.PreferSoftware {
			time.Sleep(16 * time.Millisecond)
		}
	}
}
