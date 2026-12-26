//go:build darwin && (amd64 || arm64)

package window

import (
	"context"
	"fmt"
	"math"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode"
	"unsafe"

	"github.com/go-webgpu/goffi/ffi"
	"github.com/go-webgpu/goffi/types"
	"github.com/gogpu/wgpu"

	"m31labs.dev/gosx/desktop/nativegpu/input"
)

// macOS zero-CGO Objective-C / AppKit + CAMetalLayer backend via goffi.
//
// Note: This backend is compile-verified on Linux with
// `CGO_ENABLED=0 GOOS=darwin GOARCH=arm64`, and its runtime execution has not
// yet been tested on macOS hardware.

// AppKit / NSEvent constants.
const (
	nsWindowStyleMaskTitled         uint64 = 1 << 0
	nsWindowStyleMaskClosable       uint64 = 1 << 1
	nsWindowStyleMaskMiniaturizable uint64 = 1 << 2
	nsWindowStyleMaskResizable      uint64 = 1 << 3
	nsDefaultWindowStyleMask               = nsWindowStyleMaskTitled |
		nsWindowStyleMaskClosable |
		nsWindowStyleMaskMiniaturizable |
		nsWindowStyleMaskResizable

	nsBackingStoreBuffered           uint64 = 2
	nsApplicationActivationPolicyReg int64  = 0
	nsEventMaskAny                   uint64 = math.MaxUint64

	// NSEventType values from <AppKit/NSEvent.h>.
	nsEventLeftMouseDown     uint64 = 1
	nsEventLeftMouseUp       uint64 = 2
	nsEventRightMouseDown    uint64 = 3
	nsEventRightMouseUp      uint64 = 4
	nsEventMouseMoved        uint64 = 5
	nsEventLeftMouseDragged  uint64 = 6
	nsEventRightMouseDragged uint64 = 7
	nsEventKeyDown           uint64 = 10
	nsEventKeyUp             uint64 = 11
	nsEventFlagsChanged      uint64 = 12
	nsEventScrollWheel       uint64 = 22
	nsEventOtherMouseDown    uint64 = 25
	nsEventOtherMouseUp      uint64 = 26
	nsEventOtherMouseDragged uint64 = 27

	// NSEventModifierFlags values from <AppKit/NSEvent.h>.
	nsEventModShift   uint64 = 1 << 17
	nsEventModControl uint64 = 1 << 18
	nsEventModOption  uint64 = 1 << 19
	nsEventModCommand uint64 = 1 << 20
)

type nsPoint struct {
	X float64
	Y float64
}

type nsSize struct {
	Width  float64
	Height float64
}

type nsRect struct {
	Origin nsPoint
	Size   nsSize
}

var (
	nsPointType = &types.TypeDescriptor{
		Kind: types.StructType,
		Members: []*types.TypeDescriptor{
			types.DoubleTypeDescriptor,
			types.DoubleTypeDescriptor,
		},
	}
	nsSizeType = &types.TypeDescriptor{
		Kind: types.StructType,
		Members: []*types.TypeDescriptor{
			types.DoubleTypeDescriptor,
			types.DoubleTypeDescriptor,
		},
	}
	nsRectType = &types.TypeDescriptor{
		Kind: types.StructType,
		Members: []*types.TypeDescriptor{
			nsPointType,
			nsSizeType,
		},
	}
)

type darwinRuntime struct {
	libobjc    unsafe.Pointer
	foundation unsafe.Pointer
	appKit     unsafe.Pointer
	quartzCore unsafe.Pointer

	objcGetClass     unsafe.Pointer
	selRegisterName  unsafe.Pointer
	objcMsgSend      unsafe.Pointer
	objcMsgSendStret unsafe.Pointer

	cifCStringToPtr types.CallInterface

	// Classes
	clsAutoreleasePool uintptr
	clsNSApplication   uintptr
	clsNSWindow        uintptr
	clsNSString        uintptr
	clsNSDate          uintptr
	clsCAMetalLayer    uintptr

	// Lifecycle / memory selectors
	selAlloc   uintptr
	selInit    uintptr
	selNew     uintptr
	selDrain   uintptr
	selRelease uintptr

	// NSApplication selectors
	selSharedApplication     uintptr
	selSetActivationPolicy   uintptr
	selFinishLaunching       uintptr
	selActivateIgnoringOther uintptr
	selNextEventMatchingMask uintptr
	selSendEvent             uintptr

	// NSWindow / NSView selectors
	selInitWithContentRect   uintptr
	selSetReleasedWhenClosed uintptr
	selSetTitle              uintptr
	selSetAcceptsMouseMoved  uintptr
	selContentView           uintptr
	selBounds                uintptr
	selBackingScaleFactor    uintptr
	selCenter                uintptr
	selMakeKeyAndOrderFront  uintptr
	selOrderOut              uintptr
	selClose                 uintptr
	selIsVisible             uintptr
	selSetWantsLayer         uintptr
	selSetLayer              uintptr

	// CAMetalLayer selectors
	selSetContentsScale uintptr
	selSetDrawableSize  uintptr

	// NSString / NSDate selectors
	selInitWithUTF8String uintptr
	selUTF8String         uintptr
	selDistantPast        uintptr

	// NSEvent selectors
	selType                        uintptr
	selLocationInWindow            uintptr
	selModifierFlags               uintptr
	selKeyCode                     uintptr
	selCharacters                  uintptr
	selCharactersIgnoringModifiers uintptr
	selButtonNumber                uintptr
	selScrollingDeltaX             uintptr
	selScrollingDeltaY             uintptr
	selHasPreciseScrollingDeltas   uintptr

	defaultRunLoopMode uintptr
}

var (
	darwinOnce sync.Once
	darwinRT   *darwinRuntime
	darwinErr  error
)

func loadDarwinRuntime() (*darwinRuntime, error) {
	darwinOnce.Do(func() {
		darwinRT, darwinErr = initDarwinRuntime()
	})
	return darwinRT, darwinErr
}

func initDarwinRuntime() (*darwinRuntime, error) {
	rt := &darwinRuntime{}
	var err error

	if rt.libobjc, err = ffi.LoadLibrary("/usr/lib/libobjc.A.dylib"); err != nil {
		return nil, fmt.Errorf("window: load libobjc: %w", err)
	}
	if rt.foundation, err = ffi.LoadLibrary("/System/Library/Frameworks/Foundation.framework/Foundation"); err != nil {
		return nil, fmt.Errorf("window: load Foundation: %w", err)
	}
	if rt.appKit, err = ffi.LoadLibrary("/System/Library/Frameworks/AppKit.framework/AppKit"); err != nil {
		return nil, fmt.Errorf("window: load AppKit: %w", err)
	}
	if rt.quartzCore, err = ffi.LoadLibrary("/System/Library/Frameworks/QuartzCore.framework/QuartzCore"); err != nil {
		return nil, fmt.Errorf("window: load QuartzCore: %w", err)
	}

	if rt.objcGetClass, err = ffi.GetSymbol(rt.libobjc, "objc_getClass"); err != nil {
		return nil, fmt.Errorf("window: resolve objc_getClass: %w", err)
	}
	if rt.selRegisterName, err = ffi.GetSymbol(rt.libobjc, "sel_registerName"); err != nil {
		return nil, fmt.Errorf("window: resolve sel_registerName: %w", err)
	}
	if rt.objcMsgSend, err = ffi.GetSymbol(rt.libobjc, "objc_msgSend"); err != nil {
		return nil, fmt.Errorf("window: resolve objc_msgSend: %w", err)
	}
	// On amd64, struct returns > 16 bytes (e.g. NSRect) use objc_msgSend_stret.
	// On arm64, objc_msgSend handles all struct returns directly.
	if runtime.GOARCH == "amd64" {
		rt.objcMsgSendStret, _ = ffi.GetSymbol(rt.libobjc, "objc_msgSend_stret")
	}

	if err = ffi.PrepareCallInterface(
		&rt.cifCStringToPtr,
		types.DefaultCall,
		types.PointerTypeDescriptor,
		[]*types.TypeDescriptor{types.PointerTypeDescriptor},
	); err != nil {
		return nil, fmt.Errorf("window: prepare objc lookup cif: %w", err)
	}

	classes := []struct {
		name string
		dst  *uintptr
	}{
		{"NSAutoreleasePool", &rt.clsAutoreleasePool},
		{"NSApplication", &rt.clsNSApplication},
		{"NSWindow", &rt.clsNSWindow},
		{"NSString", &rt.clsNSString},
		{"NSDate", &rt.clsNSDate},
		{"CAMetalLayer", &rt.clsCAMetalLayer},
	}
	for _, c := range classes {
		cls, err := rt.getClass(c.name)
		if err != nil {
			return nil, err
		}
		*c.dst = cls
	}

	sels := []struct {
		name string
		dst  *uintptr
	}{
		{"alloc", &rt.selAlloc},
		{"init", &rt.selInit},
		{"new", &rt.selNew},
		{"drain", &rt.selDrain},
		{"release", &rt.selRelease},
		{"sharedApplication", &rt.selSharedApplication},
		{"setActivationPolicy:", &rt.selSetActivationPolicy},
		{"finishLaunching", &rt.selFinishLaunching},
		{"activateIgnoringOtherApps:", &rt.selActivateIgnoringOther},
		{"nextEventMatchingMask:untilDate:inMode:dequeue:", &rt.selNextEventMatchingMask},
		{"sendEvent:", &rt.selSendEvent},
		{"initWithContentRect:styleMask:backing:defer:", &rt.selInitWithContentRect},
		{"setReleasedWhenClosed:", &rt.selSetReleasedWhenClosed},
		{"setTitle:", &rt.selSetTitle},
		{"setAcceptsMouseMovedEvents:", &rt.selSetAcceptsMouseMoved},
		{"contentView", &rt.selContentView},
		{"bounds", &rt.selBounds},
		{"backingScaleFactor", &rt.selBackingScaleFactor},
		{"center", &rt.selCenter},
		{"makeKeyAndOrderFront:", &rt.selMakeKeyAndOrderFront},
		{"orderOut:", &rt.selOrderOut},
		{"close", &rt.selClose},
		{"isVisible", &rt.selIsVisible},
		{"setWantsLayer:", &rt.selSetWantsLayer},
		{"setLayer:", &rt.selSetLayer},
		{"setContentsScale:", &rt.selSetContentsScale},
		{"setDrawableSize:", &rt.selSetDrawableSize},
		{"initWithUTF8String:", &rt.selInitWithUTF8String},
		{"UTF8String", &rt.selUTF8String},
		{"distantPast", &rt.selDistantPast},
		{"type", &rt.selType},
		{"locationInWindow", &rt.selLocationInWindow},
		{"modifierFlags", &rt.selModifierFlags},
		{"keyCode", &rt.selKeyCode},
		{"characters", &rt.selCharacters},
		{"charactersIgnoringModifiers", &rt.selCharactersIgnoringModifiers},
		{"buttonNumber", &rt.selButtonNumber},
		{"scrollingDeltaX", &rt.selScrollingDeltaX},
		{"scrollingDeltaY", &rt.selScrollingDeltaY},
		{"hasPreciseScrollingDeltas", &rt.selHasPreciseScrollingDeltas},
	}
	for _, s := range sels {
		sel, err := rt.sel(s.name)
		if err != nil {
			return nil, err
		}
		*s.dst = sel
	}

	if sym, err := ffi.GetSymbol(rt.foundation, "NSDefaultRunLoopMode"); err == nil && sym != nil {
		rt.defaultRunLoopMode = *(*uintptr)(sym)
	}
	if rt.defaultRunLoopMode == 0 {
		// Fallback string constant matching Foundation's NSDefaultRunLoopMode.
		rt.defaultRunLoopMode = rt.newNSString("kCFRunLoopDefaultMode")
	}

	return rt, nil
}

func (rt *darwinRuntime) getClass(name string) (uintptr, error) {
	cname := append([]byte(name), 0)
	namePtr := unsafe.Pointer(&cname[0])
	var result uintptr
	_, err := ffi.CallFunction(
		&rt.cifCStringToPtr,
		rt.objcGetClass,
		unsafe.Pointer(&result),
		[]unsafe.Pointer{unsafe.Pointer(&namePtr)},
	)
	runtime.KeepAlive(cname)
	if err != nil {
		return 0, fmt.Errorf("window: objc_getClass(%q): %w", name, err)
	}
	if result == 0 {
		return 0, fmt.Errorf("window: objc_getClass(%q) returned nil", name)
	}
	return result, nil
}

func (rt *darwinRuntime) sel(name string) (uintptr, error) {
	cname := append([]byte(name), 0)
	namePtr := unsafe.Pointer(&cname[0])
	var result uintptr
	_, err := ffi.CallFunction(
		&rt.cifCStringToPtr,
		rt.selRegisterName,
		unsafe.Pointer(&result),
		[]unsafe.Pointer{unsafe.Pointer(&namePtr)},
	)
	runtime.KeepAlive(cname)
	if err != nil {
		return 0, fmt.Errorf("window: sel_registerName(%q): %w", name, err)
	}
	if result == 0 {
		return 0, fmt.Errorf("window: sel_registerName(%q) returned nil", name)
	}
	return result, nil
}

type objcArg struct {
	typ       *types.TypeDescriptor
	ptr       unsafe.Pointer
	keepAlive any
}

func objcArgPtr(val uintptr) objcArg {
	v := val
	return objcArg{typ: types.PointerTypeDescriptor, ptr: unsafe.Pointer(&v), keepAlive: &v}
}

func objcArgCPtr(val unsafe.Pointer) objcArg {
	v := val
	return objcArg{typ: types.PointerTypeDescriptor, ptr: unsafe.Pointer(&v), keepAlive: &v}
}

func objcArgUInt64(val uint64) objcArg {
	v := val
	return objcArg{typ: types.UInt64TypeDescriptor, ptr: unsafe.Pointer(&v), keepAlive: &v}
}

func objcArgInt64(val int64) objcArg {
	v := val
	return objcArg{typ: types.SInt64TypeDescriptor, ptr: unsafe.Pointer(&v), keepAlive: &v}
}

func objcArgBool(val bool) objcArg {
	var v uint8
	if val {
		v = 1
	}
	return objcArg{typ: types.UInt8TypeDescriptor, ptr: unsafe.Pointer(&v), keepAlive: &v}
}

func objcArgDouble(val float64) objcArg {
	v := val
	return objcArg{typ: types.DoubleTypeDescriptor, ptr: unsafe.Pointer(&v), keepAlive: &v}
}

func objcArgRect(val nsRect) objcArg {
	v := val
	return objcArg{typ: nsRectType, ptr: unsafe.Pointer(&v), keepAlive: &v}
}

func objcArgSize(val nsSize) objcArg {
	v := val
	return objcArg{typ: nsSizeType, ptr: unsafe.Pointer(&v), keepAlive: &v}
}

func (rt *darwinRuntime) msgSend(retType *types.TypeDescriptor, rvalue unsafe.Pointer, fn unsafe.Pointer, self, sel uintptr, args ...objcArg) error {
	argTypes := make([]*types.TypeDescriptor, 0, 2+len(args))
	argTypes = append(argTypes, types.PointerTypeDescriptor, types.PointerTypeDescriptor)
	for _, arg := range args {
		argTypes = append(argTypes, arg.typ)
	}

	cif := &types.CallInterface{}
	if err := ffi.PrepareCallInterface(cif, types.DefaultCall, retType, argTypes); err != nil {
		return err
	}

	selfPtr := self
	selPtr := sel
	argPtrs := make([]unsafe.Pointer, 0, 2+len(args))
	argPtrs = append(argPtrs, unsafe.Pointer(&selfPtr), unsafe.Pointer(&selPtr))
	for _, arg := range args {
		argPtrs = append(argPtrs, arg.ptr)
	}

	_, err := ffi.CallFunction(cif, fn, rvalue, argPtrs)
	runtime.KeepAlive(args)
	return err
}

func (rt *darwinRuntime) callPtr(self, sel uintptr, args ...objcArg) uintptr {
	var result uintptr
	_ = rt.msgSend(types.PointerTypeDescriptor, unsafe.Pointer(&result), rt.objcMsgSend, self, sel, args...)
	return result
}

func (rt *darwinRuntime) callCPtr(self, sel uintptr, args ...objcArg) unsafe.Pointer {
	var result unsafe.Pointer
	_ = rt.msgSend(types.PointerTypeDescriptor, unsafe.Pointer(&result), rt.objcMsgSend, self, sel, args...)
	return result
}

func (rt *darwinRuntime) callVoid(self, sel uintptr, args ...objcArg) {
	_ = rt.msgSend(types.VoidTypeDescriptor, nil, rt.objcMsgSend, self, sel, args...)
}

func (rt *darwinRuntime) callBool(self, sel uintptr, args ...objcArg) bool {
	var result uint8
	_ = rt.msgSend(types.UInt8TypeDescriptor, unsafe.Pointer(&result), rt.objcMsgSend, self, sel, args...)
	return result != 0
}

func (rt *darwinRuntime) callUInt16(self, sel uintptr, args ...objcArg) uint16 {
	var result uint16
	_ = rt.msgSend(types.UInt16TypeDescriptor, unsafe.Pointer(&result), rt.objcMsgSend, self, sel, args...)
	return result
}

func (rt *darwinRuntime) callUInt64(self, sel uintptr, args ...objcArg) uint64 {
	var result uint64
	_ = rt.msgSend(types.UInt64TypeDescriptor, unsafe.Pointer(&result), rt.objcMsgSend, self, sel, args...)
	return result
}

func (rt *darwinRuntime) callInt64(self, sel uintptr, args ...objcArg) int64 {
	var result int64
	_ = rt.msgSend(types.SInt64TypeDescriptor, unsafe.Pointer(&result), rt.objcMsgSend, self, sel, args...)
	return result
}

func (rt *darwinRuntime) callDouble(self, sel uintptr, args ...objcArg) float64 {
	var result float64
	_ = rt.msgSend(types.DoubleTypeDescriptor, unsafe.Pointer(&result), rt.objcMsgSend, self, sel, args...)
	return result
}

func (rt *darwinRuntime) callPoint(self, sel uintptr, args ...objcArg) nsPoint {
	var result nsPoint
	_ = rt.msgSend(nsPointType, unsafe.Pointer(&result), rt.objcMsgSend, self, sel, args...)
	return result
}

func (rt *darwinRuntime) callRect(self, sel uintptr, args ...objcArg) nsRect {
	var result nsRect
	fn := rt.objcMsgSend
	if runtime.GOARCH == "amd64" && rt.objcMsgSendStret != nil {
		fn = rt.objcMsgSendStret
	}
	_ = rt.msgSend(nsRectType, unsafe.Pointer(&result), fn, self, sel, args...)
	return result
}

func (rt *darwinRuntime) withAutoreleasePool(fn func()) {
	pool := rt.callPtr(rt.clsAutoreleasePool, rt.selNew)
	if pool != 0 {
		defer rt.callVoid(pool, rt.selDrain)
	}
	fn()
}

func (rt *darwinRuntime) newNSString(s string) uintptr {
	cstr := append([]byte(s), 0)
	obj := rt.callPtr(rt.clsNSString, rt.selAlloc)
	if obj == 0 {
		return 0
	}
	out := rt.callPtr(obj, rt.selInitWithUTF8String, objcArgCPtr(unsafe.Pointer(&cstr[0])))
	runtime.KeepAlive(cstr)
	return out
}

func (rt *darwinRuntime) readNSString(nsStr uintptr) string {
	if nsStr == 0 {
		return ""
	}
	ptr := rt.callCPtr(nsStr, rt.selUTF8String)
	if ptr == nil {
		return ""
	}
	var length int
	for *(*byte)(unsafe.Add(ptr, length)) != 0 {
		length++
	}
	return string(unsafe.Slice((*byte)(ptr), length))
}

type macWindow struct {
	mu          sync.Mutex
	rt          *darwinRuntime
	app         uintptr
	win         uintptr
	contentView uintptr
	layer       uintptr
	width       int
	height      int
	scale       float32
	cursor      CursorShape
	closed      bool
	closeSent   bool
}

func openNative(opts Options) (Window, error) {
	runtime.LockOSThread()

	rt, err := loadDarwinRuntime()
	if err != nil {
		return nil, err
	}

	var w *macWindow
	var initErr error

	rt.withAutoreleasePool(func() {
		app := rt.callPtr(rt.clsNSApplication, rt.selSharedApplication)
		if app == 0 {
			initErr = fmt.Errorf("window: [NSApplication sharedApplication] returned nil")
			return
		}
		rt.callBool(app, rt.selSetActivationPolicy, objcArgInt64(nsApplicationActivationPolicyReg))
		rt.callVoid(app, rt.selFinishLaunching)

		rect := nsRect{
			Origin: nsPoint{X: 0, Y: 0},
			Size:   nsSize{Width: float64(opts.Width), Height: float64(opts.Height)},
		}
		win := rt.callPtr(rt.clsNSWindow, rt.selAlloc)
		if win == 0 {
			initErr = fmt.Errorf("window: [NSWindow alloc] returned nil")
			return
		}
		win = rt.callPtr(
			win,
			rt.selInitWithContentRect,
			objcArgRect(rect),
			objcArgUInt64(nsDefaultWindowStyleMask),
			objcArgUInt64(nsBackingStoreBuffered),
			objcArgBool(false),
		)
		if win == 0 {
			initErr = fmt.Errorf("window: NSWindow initWithContentRect failed")
			return
		}

		rt.callVoid(win, rt.selSetReleasedWhenClosed, objcArgBool(false))
		if titleStr := rt.newNSString(opts.Title); titleStr != 0 {
			rt.callVoid(win, rt.selSetTitle, objcArgPtr(titleStr))
			rt.callVoid(titleStr, rt.selRelease)
		}
		rt.callVoid(win, rt.selSetAcceptsMouseMoved, objcArgBool(true))

		contentView := rt.callPtr(win, rt.selContentView)
		if contentView == 0 {
			rt.callVoid(win, rt.selClose)
			rt.callVoid(win, rt.selRelease)
			initErr = fmt.Errorf("window: [NSWindow contentView] returned nil")
			return
		}

		// [[CAMetalLayer alloc] init] returns an owned (+1) instance released in Close.
		layer := rt.callPtr(rt.clsCAMetalLayer, rt.selAlloc)
		if layer != 0 {
			layer = rt.callPtr(layer, rt.selInit)
		}
		if layer == 0 {
			rt.callVoid(win, rt.selClose)
			rt.callVoid(win, rt.selRelease)
			initErr = fmt.Errorf("window: CAMetalLayer init returned nil")
			return
		}

		scale := rt.callDouble(win, rt.selBackingScaleFactor)
		if scale <= 0 {
			scale = 1.0
		}
		rt.callVoid(layer, rt.selSetContentsScale, objcArgDouble(scale))
		rt.callVoid(layer, rt.selSetDrawableSize, objcArgSize(nsSize{
			Width:  float64(opts.Width) * scale,
			Height: float64(opts.Height) * scale,
		}))

		rt.callVoid(contentView, rt.selSetWantsLayer, objcArgBool(true))
		rt.callVoid(contentView, rt.selSetLayer, objcArgPtr(layer))

		rt.callVoid(win, rt.selCenter)
		rt.callVoid(win, rt.selMakeKeyAndOrderFront, objcArgPtr(0))
		rt.callVoid(app, rt.selActivateIgnoringOther, objcArgBool(true))

		w = &macWindow{
			rt:          rt,
			app:         app,
			win:         win,
			contentView: contentView,
			layer:       layer,
			width:       opts.Width,
			height:      opts.Height,
			scale:       float32(scale),
		}
	})

	if initErr != nil {
		return nil, initErr
	}
	return w, nil
}

func (w *macWindow) Title(title string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.win == 0 {
		return
	}
	w.rt.withAutoreleasePool(func() {
		if titleStr := w.rt.newNSString(title); titleStr != 0 {
			w.rt.callVoid(w.win, w.rt.selSetTitle, objcArgPtr(titleStr))
			w.rt.callVoid(titleStr, w.rt.selRelease)
		}
	})
}

func (w *macWindow) Size() (int, int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.width, w.height
}

func (w *macWindow) Scale() float32 {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.scale
}

func (w *macWindow) SurfaceTarget() (wgpu.SurfaceTargetUnsafe, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.layer == 0 {
		return wgpu.SurfaceTargetUnsafe{}, false
	}
	st, _, ok := metalSurfaceTarget(w.layer, w.win)
	return st, ok
}

func (w *macWindow) NativeHandle() input.NativeSurfaceHandle {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.layer == 0 {
		return input.NativeSurfaceHandle{}
	}
	_, nh, _ := metalSurfaceTarget(w.layer, w.win)
	return nh
}

func (w *macWindow) PollEvents() []input.Event {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.app == 0 || w.win == 0 {
		return nil
	}

	var out []input.Event
	w.rt.withAutoreleasePool(func() {
		distantPast := w.rt.callPtr(w.rt.clsNSDate, w.rt.selDistantPast)
		for {
			ev := w.rt.callPtr(
				w.app,
				w.rt.selNextEventMatchingMask,
				objcArgUInt64(nsEventMaskAny),
				objcArgPtr(distantPast),
				objcArgPtr(w.rt.defaultRunLoopMode),
				objcArgBool(true),
			)
			if ev == 0 {
				break
			}

			evType := w.rt.callUInt64(ev, w.rt.selType)
			loc := w.rt.callPoint(ev, w.rt.selLocationInWindow)
			modFlags := w.rt.callUInt64(ev, w.rt.selModifierFlags)

			var keyCode uint16
			var chars, charsNoMod string
			var buttonNum int64
			var scrollDX, scrollDY float64
			var preciseScroll bool

			switch evType {
			case nsEventKeyDown, nsEventKeyUp:
				keyCode = w.rt.callUInt16(ev, w.rt.selKeyCode)
				chars = w.rt.readNSString(w.rt.callPtr(ev, w.rt.selCharacters))
				charsNoMod = w.rt.readNSString(w.rt.callPtr(ev, w.rt.selCharactersIgnoringModifiers))
			case nsEventOtherMouseDown, nsEventOtherMouseUp, nsEventOtherMouseDragged:
				buttonNum = w.rt.callInt64(ev, w.rt.selButtonNumber)
			case nsEventScrollWheel:
				scrollDX = w.rt.callDouble(ev, w.rt.selScrollingDeltaX)
				scrollDY = w.rt.callDouble(ev, w.rt.selScrollingDeltaY)
				preciseScroll = w.rt.callBool(ev, w.rt.selHasPreciseScrollingDeltas)
			}

			translated := translateNSEvent(
				evType,
				loc,
				float64(w.height),
				modFlags,
				keyCode,
				chars,
				charsNoMod,
				buttonNum,
				scrollDX,
				scrollDY,
				preciseScroll,
			)
			out = append(out, translated...)

			// Forward non-key events so native window chrome (dragging, resizing,
			// traffic-light buttons) stays responsive without triggering key beeps.
			if evType != nsEventKeyDown && evType != nsEventKeyUp {
				w.rt.callVoid(w.app, w.rt.selSendEvent, objcArgPtr(ev))
			}
		}

		// Detect close button click.
		if !w.closeSent && !w.rt.callBool(w.win, w.rt.selIsVisible) {
			w.closeSent = true
			out = append(out, input.Event{Kind: input.EventClose})
		}

		// Track content resize & backing scale changes.
		bounds := w.rt.callRect(w.contentView, w.rt.selBounds)
		scale := w.rt.callDouble(w.win, w.rt.selBackingScaleFactor)
		if scale <= 0 {
			scale = 1.0
		}
		newW := int(math.Round(bounds.Size.Width))
		newH := int(math.Round(bounds.Size.Height))
		newScale := float32(scale)
		if (newW > 0 && newH > 0) && (newW != w.width || newH != w.height || newScale != w.scale) {
			w.width = newW
			w.height = newH
			w.scale = newScale
			if w.layer != 0 {
				w.rt.callVoid(w.layer, w.rt.selSetContentsScale, objcArgDouble(scale))
				w.rt.callVoid(w.layer, w.rt.selSetDrawableSize, objcArgSize(nsSize{
					Width:  float64(newW) * scale,
					Height: float64(newH) * scale,
				}))
			}
			out = append(out, input.Event{Kind: input.EventResize, Width: newW, Height: newH})
		}
	})
	return out
}

func (w *macWindow) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return nil
	}
	w.closed = true
	w.rt.withAutoreleasePool(func() {
		if w.win != 0 {
			w.rt.callVoid(w.win, w.rt.selOrderOut, objcArgPtr(0))
			w.rt.callVoid(w.win, w.rt.selClose)
		}
		if w.layer != 0 {
			w.rt.callVoid(w.layer, w.rt.selRelease)
			w.layer = 0
		}
		if w.win != 0 {
			w.rt.callVoid(w.win, w.rt.selRelease)
			w.win = 0
		}
		w.contentView = 0
	})
	return nil
}

// metalSurfaceTarget constructs the wgpu Metal surface target and normalized
// native handle for a CAMetalLayer and NSWindow pair.
func metalSurfaceTarget(layer, win uintptr) (wgpu.SurfaceTargetUnsafe, input.NativeSurfaceHandle, bool) {
	if layer == 0 {
		return wgpu.SurfaceTargetUnsafe{}, input.NativeSurfaceHandle{}, false
	}
	return wgpu.SurfaceTargetFromMetalLayer(layer), input.NativeSurfaceHandle{
		Kind:       "metal",
		MetalLayer: layer,
		Window:     win,
	}, true
}

func decodeMacModifiers(flags uint64) input.Modifiers {
	return input.Modifiers{
		Shift: flags&nsEventModShift != 0,
		Ctrl:  flags&nsEventModControl != 0,
		Alt:   flags&nsEventModOption != 0,
		Meta:  flags&nsEventModCommand != 0,
	}
}

func translateNSEvent(
	evType uint64,
	loc nsPoint,
	winHeight float64,
	modFlags uint64,
	keyCode uint16,
	chars string,
	charsNoMod string,
	buttonNum int64,
	scrollDX, scrollDY float64,
	preciseScroll bool,
) []input.Event {
	mods := decodeMacModifiers(modFlags)
	x := float32(loc.X)
	y := float32(winHeight - loc.Y)

	switch evType {
	case nsEventMouseMoved, nsEventLeftMouseDragged, nsEventRightMouseDragged, nsEventOtherMouseDragged:
		return []input.Event{{Kind: input.EventMouseMove, X: x, Y: y, Mods: mods}}
	case nsEventLeftMouseDown:
		return []input.Event{{Kind: input.EventMouseDown, X: x, Y: y, Button: input.ButtonLeft, Mods: mods}}
	case nsEventLeftMouseUp:
		return []input.Event{{Kind: input.EventMouseUp, X: x, Y: y, Button: input.ButtonLeft, Mods: mods}}
	case nsEventRightMouseDown:
		return []input.Event{{Kind: input.EventMouseDown, X: x, Y: y, Button: input.ButtonRight, Mods: mods}}
	case nsEventRightMouseUp:
		return []input.Event{{Kind: input.EventMouseUp, X: x, Y: y, Button: input.ButtonRight, Mods: mods}}
	case nsEventOtherMouseDown, nsEventOtherMouseUp:
		kind := input.EventMouseDown
		if evType == nsEventOtherMouseUp {
			kind = input.EventMouseUp
		}
		btn := input.ButtonNone
		if buttonNum == 2 {
			btn = input.ButtonMiddle
		}
		return []input.Event{{Kind: kind, X: x, Y: y, Button: btn, Mods: mods}}
	case nsEventScrollWheel:
		dx := float32(-scrollDX)
		dy := float32(-scrollDY)
		if preciseScroll {
			dx /= 12.0
			dy /= 12.0
		}
		return []input.Event{{Kind: input.EventMouseWheel, X: x, Y: y, DeltaX: dx, DeltaY: dy, Mods: mods}}
	case nsEventKeyDown, nsEventKeyUp:
		key := macKeyCodeToName(keyCode, charsNoMod)
		kind := input.EventKeyDown
		if evType == nsEventKeyUp {
			kind = input.EventKeyUp
		}
		out := []input.Event{{Kind: kind, Key: key, Mods: mods}}
		if evType == nsEventKeyDown && !mods.Ctrl && !mods.Alt && !mods.Meta && isPrintableMacText(chars) {
			out = append(out, input.Event{Kind: input.EventTextInput, Text: chars, Mods: mods})
		}
		return out
	}
	return nil
}

func isPrintableMacText(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) || (r >= 0xf700 && r <= 0xf8ff) {
			return false
		}
	}
	return true
}

func macKeyCodeToName(keyCode uint16, charsNoMod string) string {
	switch keyCode {
	case 51:
		return "Backspace"
	case 117:
		return "Delete"
	case 36, 76:
		return "Enter"
	case 48:
		return "Tab"
	case 53:
		return "Escape"
	case 123:
		return "ArrowLeft"
	case 124:
		return "ArrowRight"
	case 125:
		return "ArrowDown"
	case 126:
		return "ArrowUp"
	case 115:
		return "Home"
	case 119:
		return "End"
	case 116:
		return "PageUp"
	case 121:
		return "PageDown"
	case 122:
		return "F1"
	case 120:
		return "F2"
	case 99:
		return "F3"
	case 118:
		return "F4"
	case 96:
		return "F5"
	case 97:
		return "F6"
	case 98:
		return "F7"
	case 100:
		return "F8"
	case 101:
		return "F9"
	case 109:
		return "F10"
	case 103:
		return "F11"
	case 111:
		return "F12"
	case 56, 60:
		return "Shift"
	case 59, 62:
		return "Control"
	case 58, 61:
		return "Alt"
	case 55, 54:
		return "Meta"
	}
	if charsNoMod != "" && isPrintableMacText(charsNoMod) {
		return charsNoMod
	}
	return fmt.Sprintf("Key%d", keyCode)
}

func (w *macWindow) SetCursor(shape CursorShape) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return
	}
	w.cursor = shape
}

func platformGetClipboard() string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "pbpaste")
	out, err := cmd.Output()
	if err != nil {
		return getInProcessClipboard()
	}
	text := string(out)
	setInProcessClipboard(text)
	return text
}

func platformSetClipboard(text string) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "pbcopy")
	cmd.Stdin = strings.NewReader(text)
	_ = cmd.Run()
}

var (
	_ Window       = (*macWindow)(nil)
	_ CursorSetter = (*macWindow)(nil)
)
