// Package input defines platform-independent window events and native GPU
// surface handles shared by window backends, compositors, and desktop apps.
package input

// EventKind identifies a window or input event.
type EventKind uint8

const (
	EventResize EventKind = iota
	EventClose
	EventMouseMove
	EventMouseDown
	EventMouseUp
	EventMouseWheel
	EventKeyDown
	EventKeyUp
	EventTextInput
	EventFocus
	EventRedraw
)

// Modifiers records active keyboard modifier state.
type Modifiers struct {
	Ctrl, Shift, Alt, Meta bool
}

// MouseButton identifies a pointer button.
type MouseButton uint8

const (
	ButtonNone MouseButton = iota
	ButtonLeft
	ButtonMiddle
	ButtonRight
)

// Event represents a single normalized platform input or lifecycle event.
type Event struct {
	Kind           EventKind
	Width, Height  int
	Scale          float32
	X, Y           float32
	DeltaX, DeltaY float32
	Button         MouseButton
	Key            string
	Text           string
	Mods           Modifiers
	Focused        bool
}

// NativeSurfaceHandle carries raw OS window/surface pointers for GPU swapchain
// creation. Kind is one of "xlib", "wayland", "windows", "metal", or "headless".
type NativeSurfaceHandle struct {
	Kind       string
	Display    uintptr
	Window     uintptr
	HInstance  uintptr
	MetalLayer uintptr
}
