// Package window opens a plain desktop window for render/gpu/native to draw
// in: Win32 on Windows, X11 on Linux and AppKit on macOS. It loads the system
// libraries at run time, so a program needs no C compiler.
//
// It has no menus and no keyboard or pointer input. A program that already
// has a window passes its handle to native.Open and does not need this package.
//
// On a Wayland desktop the window runs through XWayland.
package window

import (
	"errors"
	"sync"
)

// ErrUnsupported reports a system that has no window implementation here.
var ErrUnsupported = errors.New("window: unsupported system")

// Options describes the window to open.
type Options struct {
	Title string
	// Width and Height are the drawable size in physical pixels.
	Width, Height int
	// Draw renders one frame at the given size in physical pixels. It runs on
	// the window's thread, only while the window can be seen, once after the
	// window opens and again after each resize or Invalidate. An error closes
	// the window, and Run returns it.
	Draw func(width, height int) error
}

// Window is one desktop window. Open, Run and Close belong on one goroutine,
// locked to its thread with runtime.LockOSThread; on macOS that must be the
// main goroutine. Post, Invalidate and RequestClose are safe from any
// goroutine. Every other method belongs on the window's thread: call it inside
// Draw or a posted function.
type Window struct {
	platform
	options Options

	mu     sync.Mutex
	posted []func()
	dirty  bool
	quit   bool
}

// Post runs fn on the window's thread, after the current frame.
func (w *Window) Post(fn func()) {
	w.mu.Lock()
	w.posted = append(w.posted, fn)
	w.mu.Unlock()
	w.wake()
}

// Invalidate asks for one more frame. Call it inside Draw to animate.
func (w *Window) Invalidate() {
	w.mu.Lock()
	w.dirty = true
	w.mu.Unlock()
	w.wake()
}

// RequestClose ends Run after the current frame.
func (w *Window) RequestClose() {
	w.mu.Lock()
	w.quit = true
	w.mu.Unlock()
	w.wake()
}
