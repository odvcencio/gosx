//go:build windows && (amd64 || arm64)

package window

import (
	"fmt"
	"runtime"
	"sync"
	"syscall"
	"unsafe"

	"github.com/gogpu/wgpu"
	"golang.org/x/sys/windows"

	"m31labs.dev/gosx/desktop/nativegpu/input"
)

const (
	wsOverlappedWindow = 0x00CF0000
	wsVisible          = 0x10000000
	cwUseDefault       = 0x80000000
	swShow             = 5
	pmRemove           = 0x0001
	idcArrow           = 32512
	idcIBeam           = 32513
	idcSizeWE          = 32644
	idcSizeAll         = 32646
	idcHand            = 32649
	colorWindow        = 5

	cfUnicodeText = 13
	gmemMoveable  = 0x0002

	wmDestroy     = 0x0002
	wmSize        = 0x0005
	wmSetFocus    = 0x0007
	wmKillFocus   = 0x0008
	wmPaint       = 0x000F
	wmClose       = 0x0010
	wmSetCursor   = 0x0020
	wmKeyDown     = 0x0100
	wmKeyUp       = 0x0101
	wmChar        = 0x0102
	wmSysKeyDown  = 0x0104
	wmSysKeyUp    = 0x0105
	wmMouseMove   = 0x0200
	wmLButtonDown = 0x0201
	wmLButtonUp   = 0x0202
	wmRButtonDown = 0x0204
	wmRButtonUp   = 0x0205
	wmMButtonDown = 0x0207
	wmMButtonUp   = 0x0208
	wmMouseWheel  = 0x020A
	wmMouseHWheel = 0x020E

	vkBack    = 0x08
	vkTab     = 0x09
	vkReturn  = 0x0D
	vkShift   = 0x10
	vkControl = 0x11
	vkMenu    = 0x12
	vkEscape  = 0x1B
	vkSpace   = 0x20
	vkPrior   = 0x21
	vkNext    = 0x22
	vkEnd     = 0x23
	vkHome    = 0x24
	vkLeft    = 0x25
	vkUp      = 0x26
	vkRight   = 0x27
	vkDown    = 0x28
	vkInsert  = 0x2D
	vkDelete  = 0x2E
	vkLWin    = 0x5B
	vkRWin    = 0x5C
)

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procGetModuleHandleW = kernel32.NewProc("GetModuleHandleW")
	procRegisterClassExW = user32.NewProc("RegisterClassExW")
	procCreateWindowExW  = user32.NewProc("CreateWindowExW")
	procDefWindowProcW   = user32.NewProc("DefWindowProcW")
	procDestroyWindow    = user32.NewProc("DestroyWindow")
	procShowWindow       = user32.NewProc("ShowWindow")
	procUpdateWindow     = user32.NewProc("UpdateWindow")
	procSetWindowTextW   = user32.NewProc("SetWindowTextW")
	procPeekMessageW     = user32.NewProc("PeekMessageW")
	procTranslateMessage = user32.NewProc("TranslateMessage")
	procDispatchMessageW = user32.NewProc("DispatchMessageW")
	procLoadCursorW      = user32.NewProc("LoadCursorW")
	procSetCursor        = user32.NewProc("SetCursor")
	procGetKeyState      = user32.NewProc("GetKeyState")
	procValidateRect     = user32.NewProc("ValidateRect")
	procGetDpiForWindow  = user32.NewProc("GetDpiForWindow")
	procAdjustWindowRect = user32.NewProc("AdjustWindowRect")

	procOpenClipboard              = user32.NewProc("OpenClipboard")
	procCloseClipboard             = user32.NewProc("CloseClipboard")
	procEmptyClipboard             = user32.NewProc("EmptyClipboard")
	procGetClipboardData           = user32.NewProc("GetClipboardData")
	procSetClipboardData           = user32.NewProc("SetClipboardData")
	procIsClipboardFormatAvailable = user32.NewProc("IsClipboardFormatAvailable")

	procGlobalAlloc  = kernel32.NewProc("GlobalAlloc")
	procGlobalLock   = kernel32.NewProc("GlobalLock")
	procGlobalUnlock = kernel32.NewProc("GlobalUnlock")
	procGlobalFree   = kernel32.NewProc("GlobalFree")
)

type winWNDCLASSEXW struct {
	Size       uint32
	Style      uint32
	WndProc    uintptr
	ClsExtra   int32
	WndExtra   int32
	Instance   uintptr
	Icon       uintptr
	Cursor     uintptr
	Background uintptr
	MenuName   *uint16
	ClassName  *uint16
	IconSm     uintptr
}

type winPOINT struct {
	X, Y int32
}

type winRECT struct {
	Left, Top, Right, Bottom int32
}

type winMSG struct {
	HWnd    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      winPOINT
	Private uint32
}

var (
	winRegOnce   sync.Once
	winRegErr    error
	winClassName *uint16
	winMapMu     sync.RWMutex
	winByHWND    = map[uintptr]*win32Window{}
	winWndProcCB uintptr
)

type win32Window struct {
	mu        sync.Mutex
	hinstance uintptr
	hwnd      uintptr
	width     int
	height    int
	scale     float32
	cursor    CursorShape
	events    []input.Event
	closed    bool
}

func cursorShapeToWinIDC(shape CursorShape) uintptr {
	switch shape {
	case CursorPointer:
		return idcHand
	case CursorText:
		return idcIBeam
	case CursorGrab:
		return idcHand
	case CursorGrabbing:
		return idcSizeAll
	case CursorColResize:
		return idcSizeWE
	default:
		return idcArrow
	}
}

func registerWinClass(hinstance uintptr) error {
	winRegOnce.Do(func() {
		name, err := windows.UTF16PtrFromString("GoSXNativeBrowserWindow")
		if err != nil {
			winRegErr = err
			return
		}
		winClassName = name
		winWndProcCB = syscall.NewCallback(winWndProc)
		cursor, _, _ := procLoadCursorW.Call(0, uintptr(idcArrow))
		wc := winWNDCLASSEXW{
			Size:       uint32(unsafe.Sizeof(winWNDCLASSEXW{})),
			WndProc:    winWndProcCB,
			Instance:   hinstance,
			Cursor:     cursor,
			Background: uintptr(colorWindow + 1),
			ClassName:  name,
		}
		atom, _, callErr := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
		if atom == 0 {
			winRegErr = fmt.Errorf("window: RegisterClassExW failed: %w", callErr)
		}
	})
	return winRegErr
}

func openNative(opts Options) (Window, error) {
	runtime.LockOSThread()
	hinstance, _, _ := procGetModuleHandleW.Call(0)
	if err := registerWinClass(hinstance); err != nil {
		return nil, err
	}

	titlePtr, err := windows.UTF16PtrFromString(opts.Title)
	if err != nil {
		return nil, err
	}

	rc := winRECT{Left: 0, Top: 0, Right: int32(opts.Width), Bottom: int32(opts.Height)}
	_, _, _ = procAdjustWindowRect.Call(uintptr(unsafe.Pointer(&rc)), uintptr(wsOverlappedWindow), 0)
	winW := int(rc.Right - rc.Left)
	winH := int(rc.Bottom - rc.Top)

	hwnd, _, callErr := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(winClassName)),
		uintptr(unsafe.Pointer(titlePtr)),
		uintptr(wsOverlappedWindow|wsVisible),
		uintptr(cwUseDefault),
		uintptr(cwUseDefault),
		uintptr(winW),
		uintptr(winH),
		0,
		0,
		hinstance,
		0,
	)
	if hwnd == 0 {
		return nil, fmt.Errorf("window: CreateWindowExW failed: %w", callErr)
	}

	scale := float32(1.0)
	if procGetDpiForWindow.Find() == nil {
		dpi, _, _ := procGetDpiForWindow.Call(hwnd)
		if dpi > 0 {
			scale = float32(dpi) / 96.0
		}
	}

	w := &win32Window{
		hinstance: hinstance,
		hwnd:      hwnd,
		width:     opts.Width,
		height:    opts.Height,
		scale:     scale,
	}

	winMapMu.Lock()
	winByHWND[hwnd] = w
	winMapMu.Unlock()

	_, _, _ = procShowWindow.Call(hwnd, uintptr(swShow))
	_, _, _ = procUpdateWindow.Call(hwnd)
	return w, nil
}

func (w *win32Window) push(ev input.Event) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.closed {
		w.events = append(w.events, ev)
	}
}

func winMods() input.Modifiers {
	down := func(vk int) bool {
		r, _, _ := procGetKeyState.Call(uintptr(vk))
		return r&0x8000 != 0
	}
	return input.Modifiers{
		Shift: down(vkShift),
		Ctrl:  down(vkControl),
		Alt:   down(vkMenu),
		Meta:  down(vkLWin) || down(vkRWin),
	}
}

func winKeyName(vk uintptr) string {
	switch vk {
	case vkBack:
		return "Backspace"
	case vkTab:
		return "Tab"
	case vkReturn:
		return "Enter"
	case vkEscape:
		return "Escape"
	case vkSpace:
		return " "
	case vkPrior:
		return "PageUp"
	case vkNext:
		return "PageDown"
	case vkEnd:
		return "End"
	case vkHome:
		return "Home"
	case vkLeft:
		return "ArrowLeft"
	case vkUp:
		return "ArrowUp"
	case vkRight:
		return "ArrowRight"
	case vkDown:
		return "ArrowDown"
	case vkInsert:
		return "Insert"
	case vkDelete:
		return "Delete"
	case vkShift:
		return "Shift"
	case vkControl:
		return "Control"
	case vkMenu:
		return "Alt"
	case vkLWin, vkRWin:
		return "Meta"
	}
	if (vk >= '0' && vk <= '9') || (vk >= 'A' && vk <= 'Z') {
		return string(rune(vk))
	}
	if vk >= 0x70 && vk <= 0x7B {
		return fmt.Sprintf("F%d", vk-0x70+1)
	}
	return fmt.Sprintf("VK%d", vk)
}

func winLParamXY(lparam uintptr) (float32, float32) {
	x := float32(int16(lparam & 0xFFFF))
	y := float32(int16((lparam >> 16) & 0xFFFF))
	return x, y
}

func winWndProc(hwnd uintptr, msg uint32, wparam, lparam uintptr) uintptr {
	winMapMu.RLock()
	w := winByHWND[hwnd]
	winMapMu.RUnlock()

	if w != nil {
		switch msg {
		case wmClose:
			w.push(input.Event{Kind: input.EventClose})
			return 0
		case wmDestroy:
			w.push(input.Event{Kind: input.EventClose})
			return 0
		case wmSize:
			cw := int(lparam & 0xFFFF)
			ch := int((lparam >> 16) & 0xFFFF)
			if cw > 0 && ch > 0 {
				w.mu.Lock()
				w.width = cw
				w.height = ch
				if !w.closed {
					w.events = append(w.events, input.Event{Kind: input.EventResize, Width: cw, Height: ch})
				}
				w.mu.Unlock()
			}
			return 0
		case wmPaint:
			_, _, _ = procValidateRect.Call(hwnd, 0)
			w.push(input.Event{Kind: input.EventRedraw})
			return 0
		case wmSetCursor:
			if lparam&0xFFFF == 1 { // HTCLIENT
				w.mu.Lock()
				shape := w.cursor
				w.mu.Unlock()
				hcur, _, _ := procLoadCursorW.Call(0, cursorShapeToWinIDC(shape))
				if hcur != 0 {
					_, _, _ = procSetCursor.Call(hcur)
					return 1
				}
			}
		case wmSetFocus:
			w.push(input.Event{Kind: input.EventFocus, Focused: true})
			return 0
		case wmKillFocus:
			w.push(input.Event{Kind: input.EventFocus, Focused: false})
			return 0
		case wmMouseMove:
			x, y := winLParamXY(lparam)
			w.push(input.Event{Kind: input.EventMouseMove, X: x, Y: y, Mods: winMods()})
			return 0
		case wmLButtonDown, wmLButtonUp, wmMButtonDown, wmMButtonUp, wmRButtonDown, wmRButtonUp:
			x, y := winLParamXY(lparam)
			kind := input.EventMouseDown
			var btn input.MouseButton
			switch msg {
			case wmLButtonDown:
				btn = input.ButtonLeft
			case wmLButtonUp:
				kind, btn = input.EventMouseUp, input.ButtonLeft
			case wmMButtonDown:
				btn = input.ButtonMiddle
			case wmMButtonUp:
				kind, btn = input.EventMouseUp, input.ButtonMiddle
			case wmRButtonDown:
				btn = input.ButtonRight
			case wmRButtonUp:
				kind, btn = input.EventMouseUp, input.ButtonRight
			}
			w.push(input.Event{Kind: kind, X: x, Y: y, Button: btn, Mods: winMods()})
			return 0
		case wmMouseWheel:
			delta := float32(int16((wparam>>16)&0xFFFF)) / 120.0
			w.push(input.Event{Kind: input.EventMouseWheel, DeltaY: -delta, Mods: winMods()})
			return 0
		case wmMouseHWheel:
			delta := float32(int16((wparam>>16)&0xFFFF)) / 120.0
			w.push(input.Event{Kind: input.EventMouseWheel, DeltaX: delta, Mods: winMods()})
			return 0
		case wmKeyDown, wmSysKeyDown:
			w.push(input.Event{Kind: input.EventKeyDown, Key: winKeyName(wparam), Mods: winMods()})
			return 0
		case wmKeyUp, wmSysKeyUp:
			w.push(input.Event{Kind: input.EventKeyUp, Key: winKeyName(wparam), Mods: winMods()})
			return 0
		case wmChar:
			r := rune(wparam)
			if r >= 0x20 && r != 0x7F {
				w.push(input.Event{Kind: input.EventTextInput, Text: string(r), Mods: winMods()})
			}
			return 0
		}
	}

	ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wparam, lparam)
	return ret
}

func (w *win32Window) Title(title string) {
	w.mu.Lock()
	hwnd := w.hwnd
	closed := w.closed
	w.mu.Unlock()
	if closed || hwnd == 0 {
		return
	}
	ptr, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return
	}
	_, _, _ = procSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(ptr)))
}

func (w *win32Window) Size() (int, int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.width, w.height
}

func (w *win32Window) Scale() float32 {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.scale
}

func (w *win32Window) SurfaceTarget() (wgpu.SurfaceTargetUnsafe, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.hwnd == 0 {
		return wgpu.SurfaceTargetUnsafe{}, false
	}
	return wgpu.SurfaceTargetFromWindowsHWND(w.hinstance, w.hwnd), true
}

func (w *win32Window) NativeHandle() input.NativeSurfaceHandle {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.hwnd == 0 {
		return input.NativeSurfaceHandle{}
	}
	return input.NativeSurfaceHandle{
		Kind:      "windows",
		HInstance: w.hinstance,
		Window:    w.hwnd,
	}
}

func (w *win32Window) PollEvents() []input.Event {
	var msg winMSG
	for {
		ok, _, _ := procPeekMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, uintptr(pmRemove))
		if ok == 0 {
			break
		}
		_, _, _ = procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		_, _, _ = procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}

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

func (w *win32Window) Close() error {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return nil
	}
	w.closed = true
	hwnd := w.hwnd
	w.hwnd = 0
	w.events = nil
	w.mu.Unlock()

	if hwnd != 0 {
		winMapMu.Lock()
		delete(winByHWND, hwnd)
		winMapMu.Unlock()
		_, _, _ = procDestroyWindow.Call(hwnd)
	}
	return nil
}

func (w *win32Window) SetCursor(shape CursorShape) {
	w.mu.Lock()
	closed := w.closed
	w.cursor = shape
	w.mu.Unlock()
	if closed {
		return
	}
	hcur, _, _ := procLoadCursorW.Call(0, cursorShapeToWinIDC(shape))
	if hcur != 0 {
		_, _, _ = procSetCursor.Call(hcur)
	}
}

func platformGetClipboard() string {
	avail, _, _ := procIsClipboardFormatAvailable.Call(uintptr(cfUnicodeText))
	if avail == 0 {
		return getInProcessClipboard()
	}
	opened, _, _ := procOpenClipboard.Call(0)
	if opened == 0 {
		return getInProcessClipboard()
	}
	defer func() { _, _, _ = procCloseClipboard.Call() }()

	hData, _, _ := procGetClipboardData.Call(uintptr(cfUnicodeText))
	if hData == 0 {
		return getInProcessClipboard()
	}
	ptr, _, _ := procGlobalLock.Call(hData)
	if ptr == 0 {
		return getInProcessClipboard()
	}
	defer func() { _, _, _ = procGlobalUnlock.Call(hData) }()

	// Read NUL-terminated UTF-16 string safely without unbounded scan.
	const maxUnits = 1 << 20
	var units []uint16
	for i := 0; i < maxUnits; i++ {
		u := *(*uint16)(unsafe.Pointer(ptr + uintptr(i*2)))
		if u == 0 {
			break
		}
		units = append(units, u)
	}
	text := windows.UTF16ToString(units)
	setInProcessClipboard(text)
	return text
}

func platformSetClipboard(text string) {
	units, err := windows.UTF16FromString(text)
	if err != nil {
		return
	}
	opened, _, _ := procOpenClipboard.Call(0)
	if opened == 0 {
		return
	}
	defer func() { _, _, _ = procCloseClipboard.Call() }()

	_, _, _ = procEmptyClipboard.Call()
	sizeBytes := uintptr(len(units) * 2)
	hMem, _, _ := procGlobalAlloc.Call(uintptr(gmemMoveable), sizeBytes)
	if hMem == 0 {
		return
	}
	ptr, _, _ := procGlobalLock.Call(hMem)
	if ptr == 0 {
		_, _, _ = procGlobalFree.Call(hMem)
		return
	}
	dst := unsafe.Slice((*uint16)(unsafe.Pointer(ptr)), len(units))
	copy(dst, units)
	_, _, _ = procGlobalUnlock.Call(hMem)

	res, _, _ := procSetClipboardData.Call(uintptr(cfUnicodeText), hMem)
	if res == 0 {
		_, _, _ = procGlobalFree.Call(hMem)
	}
}

var (
	_ Window       = (*win32Window)(nil)
	_ CursorSetter = (*win32Window)(nil)
)
