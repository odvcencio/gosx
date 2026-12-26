package window

import (
	"sync"

	"github.com/gogpu/wgpu"

	"m31labs.dev/gosx/desktop/nativegpu/input"
)

// HeadlessWindow is a thread-safe deterministic offscreen Window intended for
// CLI rendering (e.g. screenshot capture) and automated tests.
type HeadlessWindow struct {
	mu     sync.Mutex
	title  string
	width  int
	height int
	scale  float32
	cursor CursorShape
	events []input.Event
	closed bool
}

// NewHeadless constructs a new headless window with normalized dimensions and
// title.
func NewHeadless(opts Options) *HeadlessWindow {
	opts = opts.normalized()
	return &HeadlessWindow{
		title:  opts.Title,
		width:  opts.Width,
		height: opts.Height,
		scale:  1.0,
	}
}

// Title updates the logical window title.
func (w *HeadlessWindow) Title(title string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return
	}
	w.title = title
}

// Size returns the current logical window width and height in pixels.
func (w *HeadlessWindow) Size() (int, int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.width, w.height
}

// Scale returns the DPI scale factor (always 1.0 for headless windows).
func (w *HeadlessWindow) Scale() float32 {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.scale
}

// SurfaceTarget returns the zero value and false because headless windows have
// no native OS swapchain surface.
func (w *HeadlessWindow) SurfaceTarget() (wgpu.SurfaceTargetUnsafe, bool) {
	return wgpu.SurfaceTargetUnsafe{}, false
}

// NativeHandle returns a headless input.NativeSurfaceHandle.
func (w *HeadlessWindow) NativeHandle() input.NativeSurfaceHandle {
	return input.NativeSurfaceHandle{Kind: "headless"}
}

// PushEvent appends an event to the headless event queue for the next
// PollEvents call. Ignored after Close.
func (w *HeadlessWindow) PushEvent(ev input.Event) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return
	}
	w.events = append(w.events, ev)
}

// Resize updates the headless window size and enqueues an EventResize event.
// Non-positive dimensions are ignored.
func (w *HeadlessWindow) Resize(width, height int) {
	if width <= 0 || height <= 0 {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return
	}
	w.width = width
	w.height = height
	w.events = append(w.events, input.Event{
		Kind:   input.EventResize,
		Width:  width,
		Height: height,
	})
}

// PollEvents drains and returns all queued events in FIFO order.
func (w *HeadlessWindow) PollEvents() []input.Event {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.events) == 0 {
		return nil
	}
	out := make([]input.Event, len(w.events))
	copy(out, w.events)
	w.events = w.events[:0]
	return out
}

// Close marks the headless window as closed and discards queued events. It is
// idempotent.
func (w *HeadlessWindow) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closed = true
	w.events = nil
	return nil
}

// SetCursor records the requested cursor shape on the headless window.
func (w *HeadlessWindow) SetCursor(shape CursorShape) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return
	}
	w.cursor = shape
}

// LastCursor returns the most recent CursorShape passed to SetCursor.
func (w *HeadlessWindow) LastCursor() CursorShape {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.cursor
}

// SetClipboard sets the in-process clipboard value (test/headless helper).
func (w *HeadlessWindow) SetClipboard(text string) {
	setInProcessClipboard(text)
}

// GetClipboard returns the in-process clipboard value (test/headless helper).
func (w *HeadlessWindow) GetClipboard() string {
	return getInProcessClipboard()
}

var (
	_ Window       = (*HeadlessWindow)(nil)
	_ CursorSetter = (*HeadlessWindow)(nil)
)
