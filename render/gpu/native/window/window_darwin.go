//go:build darwin && !ios && (amd64 || arm64)

package window

import (
	"errors"
	"fmt"
	"math"
	"runtime"
	"sync"
	"unsafe"

	"github.com/go-webgpu/goffi/ffi"
	"github.com/go-webgpu/goffi/types"
	"m31labs.dev/gosx/render/gpu/native"
)

// AppKit accepts calls only on the process's main thread. Package
// initialization runs there, and locking now keeps main() on it.
func init() { runtime.LockOSThread() }

type nsRect struct{ x, y, width, height float64 }

var rectType = &types.TypeDescriptor{
	Size: 32, Alignment: 8, Kind: types.StructType,
	Members: []*types.TypeDescriptor{
		types.DoubleTypeDescriptor, types.DoubleTypeDescriptor,
		types.DoubleTypeDescriptor, types.DoubleTypeDescriptor,
	},
}

type objcRuntime struct {
	getClass, registerName, send, sendStret unsafe.Pointer
	poolPush, poolPop                       unsafe.Pointer
}

var objc = sync.OnceValues(func() (*objcRuntime, error) {
	library, err := ffi.LoadLibrary("/usr/lib/libobjc.A.dylib")
	if err != nil {
		return nil, fmt.Errorf("window: %w", err)
	}
	for _, framework := range []string{"AppKit", "QuartzCore"} {
		if _, err := ffi.LoadLibrary("/System/Library/Frameworks/" + framework + ".framework/" + framework); err != nil {
			return nil, fmt.Errorf("window: %w", err)
		}
	}
	rt := &objcRuntime{}
	for name, slot := range map[string]*unsafe.Pointer{
		"objc_getClass": &rt.getClass, "sel_registerName": &rt.registerName, "objc_msgSend": &rt.send,
		"objc_autoreleasePoolPush": &rt.poolPush, "objc_autoreleasePoolPop": &rt.poolPop,
	} {
		if *slot, err = ffi.GetSymbol(library, name); err != nil {
			return nil, fmt.Errorf("window: %w", err)
		}
	}
	// Intel returns a struct larger than 16 bytes through a separate entry
	// point, which Apple silicon does not have.
	rt.sendStret = rt.send
	if runtime.GOARCH == "amd64" {
		if rt.sendStret, err = ffi.GetSymbol(library, "objc_msgSend_stret"); err != nil {
			return nil, fmt.Errorf("window: %w", err)
		}
	}
	return rt, nil
})

// ccall calls fn. An argument is a uintptr, a float64 or an nsRect. A call can
// fail only when its signature is wrong, which is a bug in this file.
func ccall(fn unsafe.Pointer, result *types.TypeDescriptor, out unsafe.Pointer, args ...any) {
	kinds := make([]*types.TypeDescriptor, len(args))
	values := make([]unsafe.Pointer, len(args))
	for i, arg := range args {
		switch arg := arg.(type) {
		case uintptr:
			kinds[i], values[i] = types.UInt64TypeDescriptor, unsafe.Pointer(&arg)
		case float64:
			kinds[i], values[i] = types.DoubleTypeDescriptor, unsafe.Pointer(&arg)
		case nsRect:
			kinds[i], values[i] = rectType, unsafe.Pointer(&arg)
		default:
			panic(fmt.Sprintf("window: argument %d has type %T", i, arg))
		}
	}
	var call types.CallInterface
	if err := ffi.PrepareCallInterface(&call, types.DefaultCall, result, kinds); err != nil {
		panic(fmt.Sprintf("window: prepare call: %v", err))
	}
	if _, err := ffi.CallFunction(&call, fn, out, values); err != nil {
		panic(fmt.Sprintf("window: call: %v", err))
	}
}

func named(fn unsafe.Pointer, name string) (result uintptr) {
	text := append([]byte(name), 0)
	ccall(fn, types.UInt64TypeDescriptor, unsafe.Pointer(&result), uintptr(unsafe.Pointer(&text[0])))
	runtime.KeepAlive(text)
	return result
}

func (rt *objcRuntime) class(name string) uintptr { return named(rt.getClass, name) }

func (rt *objcRuntime) message(object uintptr, selector string, args []any) []any {
	return append([]any{object, named(rt.registerName, selector)}, args...)
}

func (rt *objcRuntime) call(object uintptr, selector string, args ...any) (result uintptr) {
	ccall(rt.send, types.UInt64TypeDescriptor, unsafe.Pointer(&result), rt.message(object, selector, args)...)
	return result
}

// test sends a message that returns BOOL, which fills only the low byte.
func (rt *objcRuntime) test(object uintptr, selector string, args ...any) bool {
	return rt.call(object, selector, args...)&0xff != 0
}

func (rt *objcRuntime) float(object uintptr, selector string) (result float64) {
	ccall(rt.send, types.DoubleTypeDescriptor, unsafe.Pointer(&result), rt.message(object, selector, nil)...)
	return result
}

func (rt *objcRuntime) rect(object uintptr, selector string) (result nsRect) {
	ccall(rt.sendStret, rectType, unsafe.Pointer(&result), rt.message(object, selector, nil)...)
	return result
}

func (rt *objcRuntime) string(text string) uintptr {
	bytes := append([]byte(text), 0)
	result := rt.call(rt.class("NSString"), "stringWithUTF8String:", uintptr(unsafe.Pointer(&bytes[0])))
	runtime.KeepAlive(bytes)
	return result
}

// pool runs fn inside an autorelease pool.
func (rt *objcRuntime) pool(fn func()) {
	var token, none uintptr
	ccall(rt.poolPush, types.UInt64TypeDescriptor, unsafe.Pointer(&token))
	defer ccall(rt.poolPop, types.VoidTypeDescriptor, unsafe.Pointer(&none), token)
	fn()
}

type platform struct {
	rt                       *objcRuntime
	app, window, view, layer uintptr
	scale                    float64
	lastWidth, lastHeight    int
	lastVisible              bool
}

// Open creates the window and shows it. Call it on the main goroutine.
func Open(options Options) (*Window, error) {
	if err := checkSize(options.Width, options.Height); err != nil {
		return nil, err
	}
	rt, err := objc()
	if err != nil {
		return nil, err
	}
	w := &Window{options: options, dirty: true}
	w.rt = rt
	rt.pool(func() { err = w.create() })
	if err != nil {
		w.Close()
		return nil, err
	}
	return w, nil
}

func (w *Window) create() error {
	rt := w.rt
	if !rt.test(rt.class("NSThread"), "isMainThread") {
		return errors.New("window: Open must run on the main goroutine on macOS")
	}
	w.app = rt.call(rt.class("NSApplication"), "sharedApplication")
	if w.app == 0 {
		return errors.New("window: AppKit has no application object")
	}
	const regularApp = 0
	rt.call(w.app, "setActivationPolicy:", uintptr(regularApp))
	rt.call(w.app, "finishLaunching")

	const titledClosableMinimizableResizable = 1 | 2 | 4 | 8
	const buffered = 2
	window := rt.call(rt.class("NSWindow"), "alloc")
	w.window = rt.call(window, "initWithContentRect:styleMask:backing:defer:",
		nsRect{0, 0, float64(w.options.Width), float64(w.options.Height)},
		uintptr(titledClosableMinimizableResizable), uintptr(buffered), uintptr(0))
	if w.window == 0 {
		return errors.New("window: AppKit did not create the window: is there a graphical session?")
	}
	// Close is this package's to call, after the Device has let go.
	rt.call(w.window, "setReleasedWhenClosed:", uintptr(0))
	rt.call(w.window, "setTitle:", rt.string(w.options.Title))

	w.layer = rt.call(rt.call(rt.class("CAMetalLayer"), "alloc"), "init")
	w.view = rt.call(w.window, "contentView")
	if w.layer == 0 || w.view == 0 {
		return errors.New("window: AppKit did not create the Metal layer")
	}
	// The layer goes in before setWantsLayer:, so the view hosts this one.
	rt.call(w.view, "setLayer:", w.layer)
	rt.call(w.view, "setWantsLayer:", uintptr(1))

	if err := w.Resize(w.options.Width, w.options.Height); err != nil {
		return err
	}
	rt.call(w.window, "center")
	rt.call(w.window, "makeKeyAndOrderFront:", uintptr(0))
	rt.call(w.app, "activateIgnoringOtherApps:", uintptr(1))
	w.lastWidth, w.lastHeight, w.lastVisible = w.drawable()
	return nil
}

// Target names this window for native.Open.
func (w *Window) Target() native.SurfaceTarget { return native.MetalLayerTarget(w.layer) }

// Resize sets the drawable size in physical pixels.
func (w *Window) Resize(width, height int) error {
	if err := checkSize(width, height); err != nil {
		return err
	}
	w.updateScale()
	content := w.rt.rect(w.view, "frame")
	frame := w.rt.rect(w.window, "frame")
	frame.width += float64(width)/w.scale - content.width
	frame.height += float64(height)/w.scale - content.height
	w.rt.call(w.window, "setFrame:display:", frame, uintptr(0))
	return nil
}

// updateScale follows the window to a display with another pixel density.
func (w *Window) updateScale() {
	scale := w.rt.float(w.window, "backingScaleFactor")
	if scale <= 0 {
		scale = 1
	}
	if scale != w.scale {
		w.scale = scale
		w.rt.call(w.layer, "setContentsScale:", scale)
	}
}

// Minimize moves the window to the Dock.
func (w *Window) Minimize() error {
	w.rt.call(w.window, "miniaturize:", uintptr(0))
	return nil
}

// Restore shows a minimized window again.
func (w *Window) Restore() error {
	w.rt.call(w.window, "deminiaturize:", uintptr(0))
	w.Invalidate()
	return nil
}

func (w *Window) drawable() (width, height int, visible bool) {
	content := w.rt.rect(w.view, "frame")
	return int(math.Round(content.width * w.scale)), int(math.Round(content.height * w.scale)),
		!w.rt.test(w.window, "isMiniaturized")
}

// wake does nothing: Run looks for posted work at least every 16 ms.
func (w *Window) wake() {}

// Run handles window events until the user closes the window, RequestClose is
// called or Draw fails.
func (w *Window) Run() (err error) {
	for done := false; !done; {
		w.rt.pool(func() {
			w.pumpEvents()
			done, err = w.step()
		})
	}
	return err
}

func (w *Window) pumpEvents() {
	rt := w.rt
	wait := 0.0
	if w.idle() {
		wait = 0.016
	}
	mode := rt.string("kCFRunLoopDefaultMode")
	for {
		until := rt.call(rt.class("NSDate"), "dateWithTimeIntervalSinceNow:", wait)
		const anyEvent = ^uintptr(0)
		event := rt.call(w.app, "nextEventMatchingMask:untilDate:inMode:dequeue:", anyEvent, until, mode, uintptr(1))
		if event == 0 {
			break
		}
		rt.call(w.app, "sendEvent:", event)
		wait = 0
	}
	rt.call(w.app, "updateWindows")

	// The close button hides the window at once, because it has no delegate.
	w.updateScale()
	width, height, visible := w.drawable()
	if visible && !rt.test(w.window, "isVisible") && !rt.test(w.app, "isHidden") {
		w.RequestClose()
	}
	if width != w.lastWidth || height != w.lastHeight || visible != w.lastVisible {
		w.lastWidth, w.lastHeight, w.lastVisible = width, height, visible
		w.Invalidate()
	}
}

// Close destroys the window. Destroy the Device that draws to it first.
func (w *Window) Close() {
	w.rt.pool(func() {
		if w.window != 0 {
			w.rt.call(w.window, "close")
			w.rt.call(w.window, "release")
			w.window, w.view = 0, 0
		}
		if w.layer != 0 {
			w.rt.call(w.layer, "release")
			w.layer = 0
		}
	})
}
