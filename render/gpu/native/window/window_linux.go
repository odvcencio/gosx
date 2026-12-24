//go:build linux && !android && (amd64 || arm64)

package window

import (
	"errors"
	"fmt"
	"runtime"
	"sync"
	"unsafe"

	"github.com/go-webgpu/goffi/ffi"
	"github.com/go-webgpu/goffi/types"
	"golang.org/x/sys/unix"
	"m31labs.dev/gosx/render/gpu/native"
)

// xlib holds the entry points of libX11.so.6. Every one takes and returns
// integers or pointers, so one calling convention covers them all.
var xlib = sync.OnceValues(func() (map[string]unsafe.Pointer, error) {
	library, err := ffi.LoadLibrary("libX11.so.6")
	if err != nil {
		return nil, fmt.Errorf("window: load libX11.so.6: %w", err)
	}
	symbols := make(map[string]unsafe.Pointer)
	for _, name := range []string{
		"XInitThreads", "XOpenDisplay", "XCloseDisplay", "XDefaultScreen", "XDefaultRootWindow",
		"XCreateSimpleWindow", "XDestroyWindow", "XStoreName", "XSelectInput", "XMapWindow",
		"XResizeWindow", "XIconifyWindow", "XInternAtom", "XSetWMProtocols", "XConnectionNumber",
		"XPending", "XNextEvent", "XFlush",
	} {
		if symbols[name], err = ffi.GetSymbol(library, name); err != nil {
			return nil, fmt.Errorf("window: %w", err)
		}
	}
	return symbols, nil
})

func xcall(name string, args ...uintptr) (uintptr, error) {
	symbols, err := xlib()
	if err != nil {
		return 0, err
	}
	kinds := make([]*types.TypeDescriptor, len(args))
	values := make([]unsafe.Pointer, len(args))
	for i := range args {
		kinds[i], values[i] = types.UInt64TypeDescriptor, unsafe.Pointer(&args[i])
	}
	var call types.CallInterface
	if err := ffi.PrepareCallInterface(&call, types.DefaultCall, types.UInt64TypeDescriptor, kinds); err != nil {
		return 0, fmt.Errorf("window: %s: %w", name, err)
	}
	var result uintptr
	if _, err := ffi.CallFunction(&call, symbols[name], unsafe.Pointer(&result), values); err != nil {
		return 0, fmt.Errorf("window: %s: %w", name, err)
	}
	return result, nil
}

// xevent is the C union XEvent on a 64-bit system, with the fields used here
// read by their offset in the member struct.
type xevent [24]uint64

func (e *xevent) int32At(offset int) int32 {
	return *(*int32)(unsafe.Add(unsafe.Pointer(e), offset))
}

const (
	eventExpose          = 12
	eventUnmap           = 18
	eventMap             = 19
	eventConfigure       = 22
	eventClientMessage   = 33
	configureWidthOffset = 56
	clientDataOffset     = 56

	exposureMask        = 1 << 15
	structureNotifyMask = 1 << 17
)

type platform struct {
	display, window uintptr
	deleteAtom      uintptr
	width, height   int
	mapped          bool
	connection      int
	wakeRead        int
	wakeWrite       int
}

// Open creates the window and shows it.
func Open(options Options) (_ *Window, err error) {
	if err := checkSize(options.Width, options.Height); err != nil {
		return nil, err
	}
	w := &Window{options: options, dirty: true}
	w.wakeRead, w.wakeWrite = -1, -1
	defer func() {
		if err != nil {
			w.Close()
		}
	}()
	// The Vulkan driver uses this display from its own threads.
	if _, err = xcall("XInitThreads"); err != nil {
		return nil, err
	}
	if w.display, err = xcall("XOpenDisplay", 0); err != nil {
		return nil, err
	}
	if w.display == 0 {
		return nil, errors.New("window: cannot open the X11 display: check DISPLAY")
	}
	root, err := xcall("XDefaultRootWindow", w.display)
	if err != nil {
		return nil, err
	}
	w.width, w.height = options.Width, options.Height
	w.window, err = xcall("XCreateSimpleWindow", w.display, root, 0, 0,
		uintptr(options.Width), uintptr(options.Height), 0, 0, 0)
	if err != nil {
		return nil, err
	}
	title := cstring(options.Title)
	protocol := cstring("WM_DELETE_WINDOW")
	if w.deleteAtom, err = xcall("XInternAtom", w.display, pointer(protocol), 0); err != nil {
		return nil, err
	}
	connection, err := xcall("XConnectionNumber", w.display)
	if err != nil {
		return nil, err
	}
	w.connection = int(int32(connection))
	atom := w.deleteAtom
	for _, step := range []struct {
		name string
		args []uintptr
	}{
		{"XStoreName", []uintptr{w.display, w.window, pointer(title)}},
		{"XSetWMProtocols", []uintptr{w.display, w.window, uintptr(unsafe.Pointer(&atom)), 1}},
		{"XSelectInput", []uintptr{w.display, w.window, exposureMask | structureNotifyMask}},
		{"XMapWindow", []uintptr{w.display, w.window}},
		{"XFlush", []uintptr{w.display}},
	} {
		if _, err = xcall(step.name, step.args...); err != nil {
			return nil, err
		}
	}
	runtime.KeepAlive(title)
	runtime.KeepAlive(protocol)
	runtime.KeepAlive(&atom)

	var pipe [2]int
	if err = unix.Pipe2(pipe[:], unix.O_NONBLOCK|unix.O_CLOEXEC); err != nil {
		return nil, fmt.Errorf("window: wake pipe: %w", err)
	}
	w.wakeRead, w.wakeWrite = pipe[0], pipe[1]
	return w, nil
}

func cstring(text string) []byte { return append([]byte(text), 0) }

func pointer(text []byte) uintptr { return uintptr(unsafe.Pointer(&text[0])) }

// Target names this window for native.Open.
func (w *Window) Target() native.SurfaceTarget { return native.XlibTarget(w.display, w.window) }

// Resize asks for a new drawable size in physical pixels.
func (w *Window) Resize(width, height int) error {
	if err := checkSize(width, height); err != nil {
		return err
	}
	_, err := xcall("XResizeWindow", w.display, w.window, uintptr(width), uintptr(height))
	return err
}

// Minimize hides the window. A desktop without a window manager ignores it.
func (w *Window) Minimize() error {
	screen, err := xcall("XDefaultScreen", w.display)
	if err != nil {
		return err
	}
	_, err = xcall("XIconifyWindow", w.display, w.window, uintptr(uint32(screen)))
	return err
}

// Restore shows a minimized window again.
func (w *Window) Restore() error {
	if _, err := xcall("XMapWindow", w.display, w.window); err != nil {
		return err
	}
	// If the window was never hidden, X11 sends no event to draw from.
	w.Invalidate()
	return nil
}

func (w *Window) drawable() (width, height int, visible bool) { return w.width, w.height, w.mapped }

// wake makes the event loop look at the posted work. A full pipe already
// holds a wake-up, so a failed write loses nothing.
// After Close there is no pipe, and its number may belong to another file.
func (w *Window) wake() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.wakeWrite >= 0 {
		unix.Write(w.wakeWrite, []byte{0})
	}
}

// Run handles window events until the user closes the window, RequestClose is
// called or Draw fails.
func (w *Window) Run() error {
	for {
		if err := w.drainEvents(); err != nil {
			return err
		}
		if done, err := w.step(); done {
			return err
		}
		if _, err := xcall("XFlush", w.display); err != nil {
			return err
		}
		if !w.idle() {
			continue
		}
		// Driver threads can read the connection too and queue an event for
		// this loop, which poll cannot see. The timeout picks those up.
		descriptors := []unix.PollFd{
			{Fd: int32(w.connection), Events: unix.POLLIN},
			{Fd: int32(w.wakeRead), Events: unix.POLLIN},
		}
		if _, err := unix.Poll(descriptors, 100); err != nil && !errors.Is(err, unix.EINTR) {
			return fmt.Errorf("window: wait for events: %w", err)
		}
		var scratch [64]byte
		for {
			if n, _ := unix.Read(w.wakeRead, scratch[:]); n < len(scratch) {
				break
			}
		}
	}
}

func (w *Window) drainEvents() error {
	event := new(xevent)
	for {
		pending, err := xcall("XPending", w.display)
		if err != nil || int32(pending) == 0 {
			return err
		}
		if _, err := xcall("XNextEvent", w.display, uintptr(unsafe.Pointer(event))); err != nil {
			return err
		}
		switch event.int32At(0) {
		case eventMap:
			w.mapped = true
			w.Invalidate()
		case eventUnmap:
			w.mapped = false
		case eventExpose:
			w.Invalidate()
		case eventConfigure:
			width := int(event.int32At(configureWidthOffset))
			height := int(event.int32At(configureWidthOffset + 4))
			if width != w.width || height != w.height {
				w.width, w.height = width, height
				w.Invalidate()
			}
		case eventClientMessage:
			if uintptr(event[clientDataOffset/8]) == w.deleteAtom {
				w.RequestClose()
			}
		}
	}
}

// Close destroys the window. Destroy the Device that draws to it first.
func (w *Window) Close() {
	if w.window != 0 {
		xcall("XDestroyWindow", w.display, w.window)
		w.window = 0
	}
	if w.display != 0 {
		xcall("XCloseDisplay", w.display)
		w.display = 0
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.wakeRead >= 0 {
		unix.Close(w.wakeRead)
		unix.Close(w.wakeWrite)
		w.wakeRead, w.wakeWrite = -1, -1
	}
}
