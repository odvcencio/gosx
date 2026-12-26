//go:build linux && (amd64 || arm64)

package window

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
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

// X11 event masks from <X11/X.h>.
const (
	xKeyPressMask        int64 = 1 << 0
	xKeyReleaseMask      int64 = 1 << 1
	xButtonPressMask     int64 = 1 << 2
	xButtonReleaseMask   int64 = 1 << 3
	xPointerMotionMask   int64 = 1 << 6
	xExposureMask        int64 = 1 << 15
	xStructureNotifyMask int64 = 1 << 17
	xFocusChangeMask     int64 = 1 << 21
	xDefaultEventMask          = xExposureMask | xStructureNotifyMask | xKeyPressMask | xKeyReleaseMask |
		xButtonPressMask | xButtonReleaseMask | xPointerMotionMask | xFocusChangeMask
)

// X11 event type codes from <X11/X.h>.
const (
	xEventKeyPress        int32 = 2
	xEventKeyRelease      int32 = 3
	xEventButtonPress     int32 = 4
	xEventButtonRelease   int32 = 5
	xEventMotionNotify    int32 = 6
	xEventFocusIn         int32 = 9
	xEventFocusOut        int32 = 10
	xEventExpose          int32 = 12
	xEventConfigureNotify int32 = 22
	xEventClientMessage   int32 = 33
)

// X11 modifier state masks from <X11/X.h>.
const (
	xShiftMask   uint32 = 1 << 0
	xControlMask uint32 = 1 << 2
	xMod1Mask    uint32 = 1 << 3
	xMod4Mask    uint32 = 1 << 6
)

// X11 mouse button numbers from <X11/X.h>.
const (
	xButton1 uint32 = 1
	xButton2 uint32 = 2
	xButton3 uint32 = 3
	xButton4 uint32 = 4 // wheel up
	xButton5 uint32 = 5 // wheel down
	xButton6 uint32 = 6 // wheel left
	xButton7 uint32 = 7 // wheel right
)

// X11 KeySym constants from <X11/keysymdef.h>.
const (
	xkBackSpace  uint64 = 0xff08
	xkTab        uint64 = 0xff09
	xkLinefeed   uint64 = 0xff0a
	xkReturn     uint64 = 0xff0d
	xkEscape     uint64 = 0xff1b
	xkDelete     uint64 = 0xffff
	xkISOLeftTab uint64 = 0xfe20
	xkHome       uint64 = 0xff50
	xkLeft       uint64 = 0xff51
	xkUp         uint64 = 0xff52
	xkRight      uint64 = 0xff53
	xkDown       uint64 = 0xff54
	xkPageUp     uint64 = 0xff55
	xkPageDown   uint64 = 0xff56
	xkEnd        uint64 = 0xff57
	xkInsert     uint64 = 0xff63
	xkKPEnter    uint64 = 0xff8d
	xkKPHome     uint64 = 0xff95
	xkKPLeft     uint64 = 0xff96
	xkKPUp       uint64 = 0xff97
	xkKPRight    uint64 = 0xff98
	xkKPDown     uint64 = 0xff99
	xkKPPageUp   uint64 = 0xff9a
	xkKPPageDown uint64 = 0xff9b
	xkKPEnd      uint64 = 0xff9c
	xkKPInsert   uint64 = 0xff9e
	xkKPDelete   uint64 = 0xff9f
	xkF1         uint64 = 0xffbe
	xkF2         uint64 = 0xffbf
	xkF3         uint64 = 0xffc0
	xkF4         uint64 = 0xffc1
	xkF5         uint64 = 0xffc2
	xkF6         uint64 = 0xffc3
	xkF7         uint64 = 0xffc4
	xkF8         uint64 = 0xffc5
	xkF9         uint64 = 0xffc6
	xkF10        uint64 = 0xffc7
	xkF11        uint64 = 0xffc8
	xkF12        uint64 = 0xffc9
	xkShiftL     uint64 = 0xffe1
	xkShiftR     uint64 = 0xffe2
	xkControlL   uint64 = 0xffe3
	xkControlR   uint64 = 0xffe4
	xkMetaL      uint64 = 0xffe7
	xkMetaR      uint64 = 0xffe8
	xkAltL       uint64 = 0xffe9
	xkAltR       uint64 = 0xffea
	xkSuperL     uint64 = 0xffeb
	xkSuperR     uint64 = 0xffec
)

// LP64 XEvent byte offsets (total union size: 24 * 8 = 192 bytes).
const (
	xOffType = 0

	// XKeyEvent / XButtonEvent / XMotionEvent
	xOffPtrX   = 64
	xOffPtrY   = 68
	xOffState  = 80
	xOffDetail = 84 // keycode or button

	// XConfigureEvent
	xOffCfgWidth  = 56
	xOffCfgHeight = 60

	// XClientMessageEvent
	xOffCMMessageType = 40
	xOffCMFormat      = 48
	xOffCMDataL0      = 56
)

type xEventBuf [24]uint64

func (e *xEventBuf) bytes() []byte {
	return unsafe.Slice((*byte)(unsafe.Pointer(e)), unsafe.Sizeof(*e))
}

type xlibBindings struct {
	lib unsafe.Pointer

	fnOpenDisplay      unsafe.Pointer
	fnDefaultScreen    unsafe.Pointer
	fnRootWindow       unsafe.Pointer
	fnBlackPixel       unsafe.Pointer
	fnCreateSimpleWin  unsafe.Pointer
	fnStoreName        unsafe.Pointer
	fnSelectInput      unsafe.Pointer
	fnInternAtom       unsafe.Pointer
	fnSetWMProtocols   unsafe.Pointer
	fnMapWindow        unsafe.Pointer
	fnFlush            unsafe.Pointer
	fnPending          unsafe.Pointer
	fnNextEvent        unsafe.Pointer
	fnLookupString     unsafe.Pointer
	fnLookupKeysym     unsafe.Pointer
	fnDestroyWindow    unsafe.Pointer
	fnCloseDisplay     unsafe.Pointer
	fnCreateFontCursor unsafe.Pointer
	fnDefineCursor     unsafe.Pointer
	fnUndefineCursor   unsafe.Pointer
	fnFreeCursor       unsafe.Pointer

	cifOpenDisplay      types.CallInterface
	cifDefaultScreen    types.CallInterface
	cifRootWindow       types.CallInterface
	cifBlackPixel       types.CallInterface
	cifCreateSimpleWin  types.CallInterface
	cifStoreName        types.CallInterface
	cifSelectInput      types.CallInterface
	cifInternAtom       types.CallInterface
	cifSetWMProtocols   types.CallInterface
	cifMapWindow        types.CallInterface
	cifFlush            types.CallInterface
	cifPending          types.CallInterface
	cifNextEvent        types.CallInterface
	cifLookupString     types.CallInterface
	cifLookupKeysym     types.CallInterface
	cifDestroyWindow    types.CallInterface
	cifCloseDisplay     types.CallInterface
	cifCreateFontCursor types.CallInterface
	cifDefineCursor     types.CallInterface
	cifUndefineCursor   types.CallInterface
	cifFreeCursor       types.CallInterface
}

var (
	xlibOnce sync.Once
	xlibInst *xlibBindings
	xlibErr  error
)

func loadXlib() (*xlibBindings, error) {
	xlibOnce.Do(func() {
		xlibInst, xlibErr = initXlib()
	})
	return xlibInst, xlibErr
}

func initXlib() (*xlibBindings, error) {
	lib, err := ffi.LoadLibrary("libX11.so.6")
	if err != nil {
		return nil, fmt.Errorf("window: load libX11.so.6: %w", err)
	}

	b := &xlibBindings{lib: lib}
	syms := []struct {
		name string
		dst  *unsafe.Pointer
	}{
		{"XOpenDisplay", &b.fnOpenDisplay},
		{"XDefaultScreen", &b.fnDefaultScreen},
		{"XRootWindow", &b.fnRootWindow},
		{"XBlackPixel", &b.fnBlackPixel},
		{"XCreateSimpleWindow", &b.fnCreateSimpleWin},
		{"XStoreName", &b.fnStoreName},
		{"XSelectInput", &b.fnSelectInput},
		{"XInternAtom", &b.fnInternAtom},
		{"XSetWMProtocols", &b.fnSetWMProtocols},
		{"XMapWindow", &b.fnMapWindow},
		{"XFlush", &b.fnFlush},
		{"XPending", &b.fnPending},
		{"XNextEvent", &b.fnNextEvent},
		{"XLookupString", &b.fnLookupString},
		{"XLookupKeysym", &b.fnLookupKeysym},
		{"XDestroyWindow", &b.fnDestroyWindow},
		{"XCloseDisplay", &b.fnCloseDisplay},
	}
	for _, s := range syms {
		ptr, err := ffi.GetSymbol(lib, s.name)
		if err != nil {
			return nil, fmt.Errorf("window: resolve %s: %w", s.name, err)
		}
		*s.dst = ptr
	}

	ptrT := types.PointerTypeDescriptor
	i32T := types.SInt32TypeDescriptor
	u32T := types.UInt32TypeDescriptor
	i64T := types.SInt64TypeDescriptor
	u64T := types.UInt64TypeDescriptor

	preps := []struct {
		name string
		cif  *types.CallInterface
		ret  *types.TypeDescriptor
		args []*types.TypeDescriptor
	}{
		{"XOpenDisplay", &b.cifOpenDisplay, ptrT, []*types.TypeDescriptor{ptrT}},
		{"XDefaultScreen", &b.cifDefaultScreen, i32T, []*types.TypeDescriptor{ptrT}},
		{"XRootWindow", &b.cifRootWindow, u64T, []*types.TypeDescriptor{ptrT, i32T}},
		{"XBlackPixel", &b.cifBlackPixel, u64T, []*types.TypeDescriptor{ptrT, i32T}},
		{"XCreateSimpleWindow", &b.cifCreateSimpleWin, u64T, []*types.TypeDescriptor{ptrT, u64T, i32T, i32T, u32T, u32T, u32T, u64T, u64T}},
		{"XStoreName", &b.cifStoreName, i32T, []*types.TypeDescriptor{ptrT, u64T, ptrT}},
		{"XSelectInput", &b.cifSelectInput, i32T, []*types.TypeDescriptor{ptrT, u64T, i64T}},
		{"XInternAtom", &b.cifInternAtom, u64T, []*types.TypeDescriptor{ptrT, ptrT, i32T}},
		{"XSetWMProtocols", &b.cifSetWMProtocols, i32T, []*types.TypeDescriptor{ptrT, u64T, ptrT, i32T}},
		{"XMapWindow", &b.cifMapWindow, i32T, []*types.TypeDescriptor{ptrT, u64T}},
		{"XFlush", &b.cifFlush, i32T, []*types.TypeDescriptor{ptrT}},
		{"XPending", &b.cifPending, i32T, []*types.TypeDescriptor{ptrT}},
		{"XNextEvent", &b.cifNextEvent, i32T, []*types.TypeDescriptor{ptrT, ptrT}},
		{"XLookupString", &b.cifLookupString, i32T, []*types.TypeDescriptor{ptrT, ptrT, i32T, ptrT, ptrT}},
		{"XLookupKeysym", &b.cifLookupKeysym, u64T, []*types.TypeDescriptor{ptrT, i32T}},
		{"XDestroyWindow", &b.cifDestroyWindow, i32T, []*types.TypeDescriptor{ptrT, u64T}},
		{"XCloseDisplay", &b.cifCloseDisplay, i32T, []*types.TypeDescriptor{ptrT}},
	}
	for _, p := range preps {
		if err := ffi.PrepareCallInterface(p.cif, types.DefaultCall, p.ret, p.args); err != nil {
			return nil, fmt.Errorf("window: prepare %s: %w", p.name, err)
		}
	}

	// Optional X11 cursor functions (safe no-op if unavailable).
	if p, err := ffi.GetSymbol(lib, "XCreateFontCursor"); err == nil && p != nil {
		if ffi.PrepareCallInterface(&b.cifCreateFontCursor, types.DefaultCall, u64T, []*types.TypeDescriptor{ptrT, u32T}) == nil {
			b.fnCreateFontCursor = p
		}
	}
	if p, err := ffi.GetSymbol(lib, "XDefineCursor"); err == nil && p != nil {
		if ffi.PrepareCallInterface(&b.cifDefineCursor, types.DefaultCall, i32T, []*types.TypeDescriptor{ptrT, u64T, u64T}) == nil {
			b.fnDefineCursor = p
		}
	}
	if p, err := ffi.GetSymbol(lib, "XUndefineCursor"); err == nil && p != nil {
		if ffi.PrepareCallInterface(&b.cifUndefineCursor, types.DefaultCall, i32T, []*types.TypeDescriptor{ptrT, u64T}) == nil {
			b.fnUndefineCursor = p
		}
	}
	if p, err := ffi.GetSymbol(lib, "XFreeCursor"); err == nil && p != nil {
		if ffi.PrepareCallInterface(&b.cifFreeCursor, types.DefaultCall, i32T, []*types.TypeDescriptor{ptrT, u64T}) == nil {
			b.fnFreeCursor = p
		}
	}
	return b, nil
}

func cStringBytes(s string) []byte {
	b := make([]byte, len(s)+1)
	copy(b, s)
	return b
}

func (b *xlibBindings) openDisplay(name string) unsafe.Pointer {
	var ret unsafe.Pointer
	cName := cStringBytes(name)
	namePtr := unsafe.Pointer(&cName[0])
	_, err := ffi.CallFunction(&b.cifOpenDisplay, b.fnOpenDisplay, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&namePtr)})
	runtime.KeepAlive(cName)
	if err != nil {
		return nil
	}
	return ret
}

func (b *xlibBindings) defaultScreen(display unsafe.Pointer) int32 {
	var ret int32
	_, _ = ffi.CallFunction(&b.cifDefaultScreen, b.fnDefaultScreen, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display)})
	return ret
}

func (b *xlibBindings) rootWindow(display unsafe.Pointer, screen int32) uint64 {
	var ret uint64
	_, _ = ffi.CallFunction(&b.cifRootWindow, b.fnRootWindow, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&screen)})
	return ret
}

func (b *xlibBindings) blackPixel(display unsafe.Pointer, screen int32) uint64 {
	var ret uint64
	_, _ = ffi.CallFunction(&b.cifBlackPixel, b.fnBlackPixel, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&screen)})
	return ret
}

func (b *xlibBindings) createSimpleWindow(display unsafe.Pointer, parent uint64, x, y int32, w, h, borderW uint32, border, bg uint64) uint64 {
	var ret uint64
	args := []unsafe.Pointer{
		unsafe.Pointer(&display),
		unsafe.Pointer(&parent),
		unsafe.Pointer(&x),
		unsafe.Pointer(&y),
		unsafe.Pointer(&w),
		unsafe.Pointer(&h),
		unsafe.Pointer(&borderW),
		unsafe.Pointer(&border),
		unsafe.Pointer(&bg),
	}
	_, _ = ffi.CallFunction(&b.cifCreateSimpleWin, b.fnCreateSimpleWin, unsafe.Pointer(&ret), args)
	return ret
}

func (b *xlibBindings) storeName(display unsafe.Pointer, win uint64, title string) {
	var ret int32
	cTitle := cStringBytes(title)
	tPtr := unsafe.Pointer(&cTitle[0])
	_, _ = ffi.CallFunction(&b.cifStoreName, b.fnStoreName, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&win), unsafe.Pointer(&tPtr)})
	runtime.KeepAlive(cTitle)
}

func (b *xlibBindings) selectInput(display unsafe.Pointer, win uint64, mask int64) {
	var ret int32
	_, _ = ffi.CallFunction(&b.cifSelectInput, b.fnSelectInput, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&win), unsafe.Pointer(&mask)})
}

func (b *xlibBindings) internAtom(display unsafe.Pointer, name string, onlyIfExists int32) uint64 {
	var ret uint64
	cName := cStringBytes(name)
	nPtr := unsafe.Pointer(&cName[0])
	_, _ = ffi.CallFunction(&b.cifInternAtom, b.fnInternAtom, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&nPtr), unsafe.Pointer(&onlyIfExists)})
	runtime.KeepAlive(cName)
	return ret
}

func (b *xlibBindings) setWMProtocols(display unsafe.Pointer, win uint64, atoms []uint64) {
	if len(atoms) == 0 {
		return
	}
	var ret int32
	aPtr := unsafe.Pointer(&atoms[0])
	count := int32(len(atoms))
	_, _ = ffi.CallFunction(&b.cifSetWMProtocols, b.fnSetWMProtocols, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&win), unsafe.Pointer(&aPtr), unsafe.Pointer(&count)})
	runtime.KeepAlive(atoms)
}

func (b *xlibBindings) mapWindow(display unsafe.Pointer, win uint64) {
	var ret int32
	_, _ = ffi.CallFunction(&b.cifMapWindow, b.fnMapWindow, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&win)})
}

func (b *xlibBindings) flush(display unsafe.Pointer) {
	var ret int32
	_, _ = ffi.CallFunction(&b.cifFlush, b.fnFlush, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display)})
}

func (b *xlibBindings) pending(display unsafe.Pointer) int32 {
	var ret int32
	_, _ = ffi.CallFunction(&b.cifPending, b.fnPending, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display)})
	return ret
}

func (b *xlibBindings) nextEvent(display unsafe.Pointer, ev *xEventBuf) {
	var ret int32
	evPtr := unsafe.Pointer(ev)
	_, _ = ffi.CallFunction(&b.cifNextEvent, b.fnNextEvent, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&evPtr)})
}

func (b *xlibBindings) lookupString(ev *xEventBuf) (keysym uint64, text string) {
	var buf [32]byte
	var ret int32
	evPtr := unsafe.Pointer(ev)
	bufPtr := unsafe.Pointer(&buf[0])
	bufLen := int32(len(buf))
	ksPtr := unsafe.Pointer(&keysym)
	var statusPtr unsafe.Pointer
	_, _ = ffi.CallFunction(&b.cifLookupString, b.fnLookupString, unsafe.Pointer(&ret), []unsafe.Pointer{
		unsafe.Pointer(&evPtr),
		unsafe.Pointer(&bufPtr),
		unsafe.Pointer(&bufLen),
		unsafe.Pointer(&ksPtr),
		unsafe.Pointer(&statusPtr),
	})
	if ret > 0 {
		if int(ret) > len(buf) {
			ret = int32(len(buf))
		}
		text = string(buf[:ret])
	}
	return keysym, text
}

func (b *xlibBindings) lookupKeysym(ev *xEventBuf, index int32) uint64 {
	if b.fnLookupKeysym == nil {
		return 0
	}
	var ks uint64
	evPtr := unsafe.Pointer(ev)
	_, _ = ffi.CallFunction(&b.cifLookupKeysym, b.fnLookupKeysym, unsafe.Pointer(&ks), []unsafe.Pointer{
		unsafe.Pointer(&evPtr),
		unsafe.Pointer(&index),
	})
	return ks
}

func (b *xlibBindings) destroyWindow(display unsafe.Pointer, win uint64) {
	var ret int32
	_, _ = ffi.CallFunction(&b.cifDestroyWindow, b.fnDestroyWindow, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&win)})
}

func (b *xlibBindings) closeDisplay(display unsafe.Pointer) {
	var ret int32
	_, _ = ffi.CallFunction(&b.cifCloseDisplay, b.fnCloseDisplay, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display)})
}

func (b *xlibBindings) createFontCursor(display unsafe.Pointer, shape uint32) uint64 {
	if b.fnCreateFontCursor == nil {
		return 0
	}
	var ret uint64
	_, _ = ffi.CallFunction(&b.cifCreateFontCursor, b.fnCreateFontCursor, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&shape)})
	return ret
}

func (b *xlibBindings) defineCursor(display unsafe.Pointer, win, cursor uint64) {
	if b.fnDefineCursor == nil {
		return
	}
	var ret int32
	_, _ = ffi.CallFunction(&b.cifDefineCursor, b.fnDefineCursor, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&win), unsafe.Pointer(&cursor)})
}

func (b *xlibBindings) undefineCursor(display unsafe.Pointer, win uint64) {
	if b.fnUndefineCursor == nil {
		return
	}
	var ret int32
	_, _ = ffi.CallFunction(&b.cifUndefineCursor, b.fnUndefineCursor, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&win)})
}

func (b *xlibBindings) freeCursor(display unsafe.Pointer, cursor uint64) {
	if b.fnFreeCursor == nil || cursor == 0 {
		return
	}
	var ret int32
	_, _ = ffi.CallFunction(&b.cifFreeCursor, b.fnFreeCursor, unsafe.Pointer(&ret), []unsafe.Pointer{unsafe.Pointer(&display), unsafe.Pointer(&cursor)})
}

// X11 cursor font glyph constants from <X11/cursorfont.h>.
const (
	xcFleur          uint32 = 52
	xcHand1          uint32 = 58
	xcHand2          uint32 = 60
	xcLeftPtr        uint32 = 68
	xcSBHDoubleArrow uint32 = 108
	xcXterm          uint32 = 152
)

func cursorShapeToX11(shape CursorShape) uint32 {
	switch shape {
	case CursorPointer:
		return xcHand2
	case CursorText:
		return xcXterm
	case CursorGrab:
		return xcHand1
	case CursorGrabbing:
		return xcFleur
	case CursorColResize:
		return xcSBHDoubleArrow
	default:
		return xcLeftPtr
	}
}

type x11Window struct {
	mu          sync.Mutex
	xlib        *xlibBindings
	display     unsafe.Pointer
	win         uint64
	wmProtocols uint64
	wmDelete    uint64
	width       int
	height      int
	scale       float32
	lastCursor  CursorShape
	cursors     map[CursorShape]uint64
	closed      bool
}

func openNative(opts Options) (Window, error) {
	displayName := os.Getenv("DISPLAY")
	if displayName == "" {
		return nil, errors.New("window: DISPLAY is unset")
	}

	xlib, err := loadXlib()
	if err != nil {
		return nil, err
	}

	display := xlib.openDisplay(displayName)
	if display == nil {
		return nil, fmt.Errorf("window: XOpenDisplay(%q) failed", displayName)
	}

	screen := xlib.defaultScreen(display)
	root := xlib.rootWindow(display, screen)
	black := xlib.blackPixel(display, screen)

	win := xlib.createSimpleWindow(
		display,
		root,
		0, 0,
		uint32(opts.Width), uint32(opts.Height),
		0,
		black, black,
	)
	if win == 0 {
		xlib.closeDisplay(display)
		return nil, errors.New("window: XCreateSimpleWindow failed")
	}

	xlib.storeName(display, win, opts.Title)
	xlib.selectInput(display, win, xDefaultEventMask)

	wmProtocols := xlib.internAtom(display, "WM_PROTOCOLS", 0)
	wmDelete := xlib.internAtom(display, "WM_DELETE_WINDOW", 0)
	if wmDelete != 0 {
		xlib.setWMProtocols(display, win, []uint64{wmDelete})
	}

	xlib.mapWindow(display, win)
	xlib.flush(display)

	return &x11Window{
		xlib:        xlib,
		display:     display,
		win:         win,
		wmProtocols: wmProtocols,
		wmDelete:    wmDelete,
		width:       opts.Width,
		height:      opts.Height,
		scale:       1.0,
	}, nil
}

func (w *x11Window) Title(title string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.display == nil {
		return
	}
	w.xlib.storeName(w.display, w.win, title)
	w.xlib.flush(w.display)
}

func (w *x11Window) Size() (int, int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.width, w.height
}

func (w *x11Window) Scale() float32 {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.scale
}

func (w *x11Window) SurfaceTarget() (wgpu.SurfaceTargetUnsafe, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.display == nil || w.win == 0 {
		return wgpu.SurfaceTargetUnsafe{}, false
	}
	return wgpu.SurfaceTargetFromXlibWindow(uintptr(w.display), uintptr(w.win)), true
}

func (w *x11Window) NativeHandle() input.NativeSurfaceHandle {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.display == nil || w.win == 0 {
		return input.NativeSurfaceHandle{}
	}
	return input.NativeSurfaceHandle{
		Kind:    "xlib",
		Display: uintptr(w.display),
		Window:  uintptr(w.win),
	}
}

func (w *x11Window) PollEvents() []input.Event {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.display == nil {
		return nil
	}

	var out []input.Event
	var ev xEventBuf
	for w.xlib.pending(w.display) > 0 {
		w.xlib.nextEvent(w.display, &ev)
		translated, newW, newH := translateXEventWithFallback(&ev, w.wmProtocols, w.wmDelete, w.xlib.lookupString, w.xlib.lookupKeysym)
		if newW > 0 && newH > 0 {
			w.width = newW
			w.height = newH
		}
		out = append(out, translated...)
	}
	return out
}

func (w *x11Window) SetCursor(shape CursorShape) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.display == nil || w.win == 0 {
		return
	}
	if shape == w.lastCursor && w.cursors != nil {
		return
	}
	w.lastCursor = shape
	if shape == CursorDefault {
		if w.xlib.fnUndefineCursor != nil {
			w.xlib.undefineCursor(w.display, w.win)
			w.xlib.flush(w.display)
		}
		return
	}
	if w.xlib.fnCreateFontCursor == nil || w.xlib.fnDefineCursor == nil {
		return
	}
	if w.cursors == nil {
		w.cursors = make(map[CursorShape]uint64)
	}
	cur, ok := w.cursors[shape]
	if !ok {
		cur = w.xlib.createFontCursor(w.display, cursorShapeToX11(shape))
		if cur == 0 {
			return
		}
		w.cursors[shape] = cur
	}
	w.xlib.defineCursor(w.display, w.win, cur)
	w.xlib.flush(w.display)
}

func (w *x11Window) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return nil
	}
	w.closed = true
	if w.display != nil {
		for _, cur := range w.cursors {
			w.xlib.freeCursor(w.display, cur)
		}
		w.cursors = nil
		if w.win != 0 {
			w.xlib.destroyWindow(w.display, w.win)
			w.win = 0
		}
		w.xlib.flush(w.display)
		w.xlib.closeDisplay(w.display)
		w.display = nil
	}
	return nil
}

type keyLookupFunc func(ev *xEventBuf) (keysym uint64, text string)
type keysymLookupFunc func(ev *xEventBuf, index int32) uint64

// translateXEvent converts a raw 192-byte LP64 XEvent buffer into zero or more
// normalized input.Events. Wheel ticks (X11 buttons 4–7) use browser-style
// scroll deltas: DeltaY=-1 (up), DeltaY=+1 (down), DeltaX=-1 (left),
// DeltaX=+1 (right).
func translateXEvent(ev *xEventBuf, wmProtocols, wmDelete uint64, lookup keyLookupFunc) (events []input.Event, resizeW, resizeH int) {
	return translateXEventWithFallback(ev, wmProtocols, wmDelete, lookup, nil)
}

func translateXEventWithFallback(ev *xEventBuf, wmProtocols, wmDelete uint64, lookup keyLookupFunc, fallback keysymLookupFunc) (events []input.Event, resizeW, resizeH int) {
	raw := ev.bytes()
	evType := int32(binary.LittleEndian.Uint32(raw[xOffType : xOffType+4]))

	switch evType {
	case xEventConfigureNotify:
		cw := int(int32(binary.LittleEndian.Uint32(raw[xOffCfgWidth : xOffCfgWidth+4])))
		ch := int(int32(binary.LittleEndian.Uint32(raw[xOffCfgHeight : xOffCfgHeight+4])))
		if cw > 0 && ch > 0 {
			return []input.Event{{Kind: input.EventResize, Width: cw, Height: ch}}, cw, ch
		}
	case xEventExpose:
		return []input.Event{{Kind: input.EventRedraw}}, 0, 0
	case xEventMotionNotify:
		x := float32(int32(binary.LittleEndian.Uint32(raw[xOffPtrX : xOffPtrX+4])))
		y := float32(int32(binary.LittleEndian.Uint32(raw[xOffPtrY : xOffPtrY+4])))
		state := binary.LittleEndian.Uint32(raw[xOffState : xOffState+4])
		return []input.Event{{Kind: input.EventMouseMove, X: x, Y: y, Mods: decodeXMods(state)}}, 0, 0
	case xEventButtonPress, xEventButtonRelease:
		x := float32(int32(binary.LittleEndian.Uint32(raw[xOffPtrX : xOffPtrX+4])))
		y := float32(int32(binary.LittleEndian.Uint32(raw[xOffPtrY : xOffPtrY+4])))
		state := binary.LittleEndian.Uint32(raw[xOffState : xOffState+4])
		btn := binary.LittleEndian.Uint32(raw[xOffDetail : xOffDetail+4])
		mods := decodeXMods(state)
		switch btn {
		case xButton4, xButton5, xButton6, xButton7:
			if evType == xEventButtonRelease {
				return nil, 0, 0
			}
			var dx, dy float32
			switch btn {
			case xButton4:
				dy = -1
			case xButton5:
				dy = 1
			case xButton6:
				dx = -1
			case xButton7:
				dx = 1
			}
			return []input.Event{{
				Kind:   input.EventMouseWheel,
				X:      x,
				Y:      y,
				DeltaX: dx,
				DeltaY: dy,
				Mods:   mods,
			}}, 0, 0
		default:
			kind := input.EventMouseDown
			if evType == xEventButtonRelease {
				kind = input.EventMouseUp
			}
			return []input.Event{{
				Kind:   kind,
				X:      x,
				Y:      y,
				Button: decodeXButton(btn),
				Mods:   mods,
			}}, 0, 0
		}
	case xEventKeyPress, xEventKeyRelease:
		state := binary.LittleEndian.Uint32(raw[xOffState : xOffState+4])
		keycode := binary.LittleEndian.Uint32(raw[xOffDetail : xOffDetail+4])
		mods := decodeXMods(state)
		var ks uint64
		var text string
		if lookup != nil {
			ks, text = lookup(ev)
		}
		if fallback != nil && (ks == 0 || (mods.Ctrl && ks < 0x20) || (mods.Alt && ks == 0)) {
			index := int32(0)
			if mods.Shift {
				index = 1
			}
			if fbKS := fallback(ev, index); fbKS != 0 {
				ks = fbKS
			} else if index != 0 {
				ks = fallback(ev, 0)
			}
		}
		key := keysymToName(ks, keycode, text, mods)
		kind := input.EventKeyDown
		if evType == xEventKeyRelease {
			kind = input.EventKeyUp
		}
		out := []input.Event{{Kind: kind, Key: key, Mods: mods}}
		if evType == xEventKeyPress && !mods.Ctrl && !mods.Alt && !mods.Meta && isPrintableText(text) {
			out = append(out, input.Event{Kind: input.EventTextInput, Text: text, Mods: mods})
		}
		return out, 0, 0
	case xEventFocusIn:
		return []input.Event{{Kind: input.EventFocus, Focused: true}}, 0, 0
	case xEventFocusOut:
		return []input.Event{{Kind: input.EventFocus, Focused: false}}, 0, 0
	case xEventClientMessage:
		msgType := binary.LittleEndian.Uint64(raw[xOffCMMessageType : xOffCMMessageType+8])
		format := int32(binary.LittleEndian.Uint32(raw[xOffCMFormat : xOffCMFormat+4]))
		data0 := binary.LittleEndian.Uint64(raw[xOffCMDataL0 : xOffCMDataL0+8])
		if wmDelete != 0 && format == 32 && data0 == wmDelete && (wmProtocols == 0 || msgType == wmProtocols) {
			return []input.Event{{Kind: input.EventClose}}, 0, 0
		}
	}
	return nil, 0, 0
}

func decodeXMods(state uint32) input.Modifiers {
	return input.Modifiers{
		Shift: state&xShiftMask != 0,
		Ctrl:  state&xControlMask != 0,
		Alt:   state&xMod1Mask != 0,
		Meta:  state&xMod4Mask != 0,
	}
}

func decodeXButton(btn uint32) input.MouseButton {
	switch btn {
	case xButton1:
		return input.ButtonLeft
	case xButton2:
		return input.ButtonMiddle
	case xButton3:
		return input.ButtonRight
	default:
		return input.ButtonNone
	}
}

func isPrintableText(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func keysymToName(ks uint64, keycode uint32, text string, mods input.Modifiers) string {
	switch ks {
	case xkBackSpace:
		return "Backspace"
	case xkTab, xkISOLeftTab:
		return "Tab"
	case xkReturn, xkLinefeed, xkKPEnter:
		return "Enter"
	case xkEscape:
		return "Escape"
	case xkDelete, xkKPDelete:
		return "Delete"
	case xkHome, xkKPHome:
		return "Home"
	case xkLeft, xkKPLeft:
		return "ArrowLeft"
	case xkUp, xkKPUp:
		return "ArrowUp"
	case xkRight, xkKPRight:
		return "ArrowRight"
	case xkDown, xkKPDown:
		return "ArrowDown"
	case xkPageUp, xkKPPageUp:
		return "PageUp"
	case xkPageDown, xkKPPageDown:
		return "PageDown"
	case xkEnd, xkKPEnd:
		return "End"
	case xkInsert, xkKPInsert:
		return "Insert"
	case xkF1:
		return "F1"
	case xkF2:
		return "F2"
	case xkF3:
		return "F3"
	case xkF4:
		return "F4"
	case xkF5:
		return "F5"
	case xkF6:
		return "F6"
	case xkF7:
		return "F7"
	case xkF8:
		return "F8"
	case xkF9:
		return "F9"
	case xkF10:
		return "F10"
	case xkF11:
		return "F11"
	case xkF12:
		return "F12"
	case xkShiftL, xkShiftR:
		return "Shift"
	case xkControlL, xkControlR:
		return "Control"
	case xkAltL, xkAltR:
		return "Alt"
	case xkSuperL, xkSuperR, xkMetaL, xkMetaR:
		return "Meta"
	}
	if ks >= 0x20 && ks <= 0x7e {
		if mods.Ctrl && !mods.Shift && ks >= 'A' && ks <= 'Z' {
			return string(rune(ks + ('a' - 'A')))
		}
		return string(rune(ks))
	}
	// Decode ASCII control keysyms (e.g. Ctrl+A..Ctrl+Z -> 0x01..0x1a).
	if mods.Ctrl && ks >= 0x01 && ks <= 0x1a {
		return string(rune('a' + ks - 1))
	}
	if name := evdevKeycodeToName(keycode); name != "" {
		return name
	}
	// Decode ASCII control byte returned by XLookupString under Ctrl+letter.
	if mods.Ctrl && len(text) == 1 && text[0] >= 0x01 && text[0] <= 0x1a {
		return string(rune('a' + text[0] - 1))
	}
	if text != "" && isPrintableText(text) {
		return text
	}
	if keycode != 0 {
		return fmt.Sprintf("Key%d", keycode)
	}
	return ""
}

// evdevKeycodeToName maps standard Linux X11 evdev+8 hardware keycodes for
// navigation, editing, function, and modifier keys when keysym lookup returns
// NoSymbol.
func evdevKeycodeToName(keycode uint32) string {
	switch keycode {
	case 9:
		return "Escape"
	case 22:
		return "Backspace"
	case 23:
		return "Tab"
	case 36, 104:
		return "Enter"
	case 37, 105:
		return "Control"
	case 50, 62:
		return "Shift"
	case 64, 108:
		return "Alt"
	case 67:
		return "F1"
	case 68:
		return "F2"
	case 69:
		return "F3"
	case 70:
		return "F4"
	case 71:
		return "F5"
	case 72:
		return "F6"
	case 73:
		return "F7"
	case 74:
		return "F8"
	case 75:
		return "F9"
	case 76:
		return "F10"
	case 95:
		return "F11"
	case 96:
		return "F12"
	case 110:
		return "Home"
	case 111:
		return "ArrowUp"
	case 112:
		return "PageUp"
	case 113:
		return "ArrowLeft"
	case 114:
		return "ArrowRight"
	case 115:
		return "End"
	case 116:
		return "ArrowDown"
	case 117:
		return "PageDown"
	case 118:
		return "Insert"
	case 119:
		return "Delete"
	case 133, 134:
		return "Meta"
	default:
		return ""
	}
}

func linuxClipboardTool(waylandDisplay, x11Display string, lookPath func(string) (string, error), write bool) (string, []string) {
	if waylandDisplay != "" {
		if write {
			if p, err := lookPath("wl-copy"); err == nil && p != "" {
				return p, nil
			}
		} else {
			if p, err := lookPath("wl-paste"); err == nil && p != "" {
				return p, []string{"--no-newline"}
			}
		}
	}
	if x11Display != "" {
		if write {
			if p, err := lookPath("xclip"); err == nil && p != "" {
				return p, []string{"-selection", "clipboard"}
			}
			if p, err := lookPath("xsel"); err == nil && p != "" {
				return p, []string{"--clipboard", "--input"}
			}
		} else {
			if p, err := lookPath("xclip"); err == nil && p != "" {
				return p, []string{"-selection", "clipboard", "-o"}
			}
			if p, err := lookPath("xsel"); err == nil && p != "" {
				return p, []string{"--clipboard", "--output"}
			}
		}
	}
	return "", nil
}

func platformGetClipboard() string {
	bin, args := linuxClipboardTool(os.Getenv("WAYLAND_DISPLAY"), os.Getenv("DISPLAY"), exec.LookPath, false)
	if bin == "" {
		return getInProcessClipboard()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	out, err := cmd.Output()
	if err != nil {
		return getInProcessClipboard()
	}
	text := string(out)
	setInProcessClipboard(text)
	return text
}

func platformSetClipboard(text string) {
	bin, args := linuxClipboardTool(os.Getenv("WAYLAND_DISPLAY"), os.Getenv("DISPLAY"), exec.LookPath, true)
	if bin == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Stdin = strings.NewReader(text)
	// Leave Stdout/Stderr nil so daemons forked by wl-copy/xclip do not keep pipes open.
	_ = cmd.Run()
}

var (
	_ Window       = (*x11Window)(nil)
	_ CursorSetter = (*x11Window)(nil)
)
