// Package window provides a zero-CGO cross-platform native desktop window and
// event loop that exposes wgpu.SurfaceTargetUnsafe and normalized input events.
package window

import (
	"errors"
	"sync"

	"github.com/gogpu/wgpu"

	"m31labs.dev/gosx/desktop/nativegpu/input"
)

// CursorShape selects the native OS mouse cursor appearance.
type CursorShape uint8

const (
	CursorDefault CursorShape = iota
	CursorPointer
	CursorText
	CursorGrab
	CursorGrabbing
	CursorColResize
)

// CursorSetter is an optional interface implemented by windows that support
// changing the native OS mouse cursor shape.
type CursorSetter interface {
	SetCursor(CursorShape)
}

var (
	clipboardMu       sync.Mutex
	clipboardFallback string
)

func setInProcessClipboard(text string) {
	clipboardMu.Lock()
	clipboardFallback = text
	clipboardMu.Unlock()
}

func getInProcessClipboard() string {
	clipboardMu.Lock()
	defer clipboardMu.Unlock()
	return clipboardFallback
}

// GetClipboard returns the current UTF-8 text from the OS clipboard, falling
// back safely to the in-process clipboard when running headless or when no
// clipboard backend is available.
func GetClipboard() string {
	return platformGetClipboard()
}

// SetClipboard writes UTF-8 text to the OS clipboard and mirrors it to the
// in-process fallback clipboard so headless/CI environments never fail.
func SetClipboard(text string) {
	setInProcessClipboard(text)
	platformSetClipboard(text)
}

const (
	defaultTitle  = "GoSX Native App"
	defaultWidth  = 1280
	defaultHeight = 800
)

// ErrUnsupported is returned when opening a native desktop window is not
// supported on the current platform or architecture.
var ErrUnsupported = errors.New("window: native window unsupported on this platform")

// Options configures window creation.
type Options struct {
	Title    string
	Width    int
	Height   int
	Headless bool
}

func (o Options) normalized() Options {
	if o.Title == "" {
		o.Title = defaultTitle
	}
	if o.Width <= 0 {
		o.Width = defaultWidth
	}
	if o.Height <= 0 {
		o.Height = defaultHeight
	}
	return o
}

// Window represents a native or headless desktop window capable of providing a
// GPU surface target and draining normalized input/lifecycle events.
type Window interface {
	Title(string)
	Size() (int, int)
	Scale() float32
	SurfaceTarget() (wgpu.SurfaceTargetUnsafe, bool)
	NativeHandle() input.NativeSurfaceHandle
	PollEvents() []input.Event
	Close() error
}

// Open opens a headless window when opts.Headless is true, or a platform-native
// desktop window otherwise.
func Open(opts Options) (Window, error) {
	opts = opts.normalized()
	if opts.Headless {
		return NewHeadless(opts), nil
	}
	return openNative(opts)
}
