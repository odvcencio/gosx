//go:build windows && (amd64 || arm64)

package window

import (
	"fmt"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
	"m31labs.dev/gosx/render/gpu/native"
)

var (
	user32            = windows.NewLazySystemDLL("user32.dll")
	getModuleHandle   = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetModuleHandleW")
	registerClass     = user32.NewProc("RegisterClassExW")
	createWindow      = user32.NewProc("CreateWindowExW")
	defaultWindowProc = user32.NewProc("DefWindowProcW")
	showWindow        = user32.NewProc("ShowWindow")
	destroyWindow     = user32.NewProc("DestroyWindow")
	getClientRect     = user32.NewProc("GetClientRect")
	getWindowRect     = user32.NewProc("GetWindowRect")
	validateRect      = user32.NewProc("ValidateRect")
	isIconic          = user32.NewProc("IsIconic")
	peekMessage       = user32.NewProc("PeekMessageW")
	waitMessage       = user32.NewProc("WaitMessage")
	translateMessage  = user32.NewProc("TranslateMessage")
	dispatchMessage   = user32.NewProc("DispatchMessageW")
	setWindowPos      = user32.NewProc("SetWindowPos")
	postMessage       = user32.NewProc("PostMessageW")
	setDPIAwareness   = user32.NewProc("SetProcessDpiAwarenessContext")
	loadCursor        = user32.NewProc("LoadCursorW")
)

const (
	wmNull  = 0x0000
	wmSize  = 0x0005
	wmClose = 0x0010
	wmPaint = 0x000f

	swMinimize = 6
	swRestore  = 9
	swShow     = 5
)

type windowClass struct {
	size, style                                  uint32
	proc                                         uintptr
	classExtra, windowExtra                      int32
	instance, icon, cursor, background, menuName uintptr
	className, smallIcon                         uintptr
}

type message struct {
	handle         uintptr
	id             uint32
	wParam, lParam uintptr
	time           uint32
	x, y           int32
	private        uint32
}

type windowRect struct{ left, top, right, bottom int32 }

type platform struct {
	instance, handle uintptr
}

// Windows keeps a callback for the life of the process, so every window
// shares one, which finds its Window here.
var open sync.Map

const className = "GoSXNativeWindow"

var registerWindowClass = sync.OnceValue(func() error {
	// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 is the signed handle -4.
	setDPIAwareness.Call(^uintptr(3))
	instance, _, err := getModuleHandle.Call(0)
	if instance == 0 {
		return fmt.Errorf("window: GetModuleHandleW: %w", err)
	}
	name, err := windows.UTF16PtrFromString(className)
	if err != nil {
		return err
	}
	const arrow = 32512
	cursor, _, _ := loadCursor.Call(0, arrow)
	class := windowClass{
		proc: windows.NewCallback(windowProc), instance: instance, cursor: cursor,
		className: uintptr(unsafe.Pointer(name)),
	}
	class.size = uint32(unsafe.Sizeof(class))
	if atom, _, err := registerClass.Call(uintptr(unsafe.Pointer(&class))); atom == 0 {
		return fmt.Errorf("window: RegisterClassExW: %w", err)
	}
	return nil
})

// Open creates the window and shows it.
func Open(options Options) (*Window, error) {
	if err := checkSize(options.Width, options.Height); err != nil {
		return nil, err
	}
	if err := registerWindowClass(); err != nil {
		return nil, err
	}
	name, err := windows.UTF16PtrFromString(className)
	if err != nil {
		return nil, err
	}
	title, err := windows.UTF16PtrFromString(options.Title)
	if err != nil {
		return nil, fmt.Errorf("window: title: %w", err)
	}
	w := &Window{options: options, dirty: true}
	w.instance, _, _ = getModuleHandle.Call(0)
	const defaultPosition = 0x80000000
	const overlappedWindow = 0x00cf0000
	handle, _, callErr := createWindow.Call(0, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(title)),
		overlappedWindow, defaultPosition, defaultPosition, uintptr(options.Width), uintptr(options.Height), 0, 0, w.instance, 0)
	if handle == 0 {
		return nil, fmt.Errorf("window: CreateWindowExW: %w", callErr)
	}
	w.handle = handle
	open.Store(handle, w)
	if err := w.Resize(options.Width, options.Height); err != nil {
		w.Close()
		return nil, err
	}
	showWindow.Call(handle, swShow)
	return w, nil
}

// Target names this window for native.Open.
func (w *Window) Target() native.SurfaceTarget { return native.Win32Target(w.instance, w.handle) }

// Resize sets the drawable size in physical pixels.
func (w *Window) Resize(width, height int) error {
	if err := checkSize(width, height); err != nil {
		return err
	}
	var outer, client windowRect
	if ok, _, err := getWindowRect.Call(w.handle, uintptr(unsafe.Pointer(&outer))); ok == 0 {
		return fmt.Errorf("window: GetWindowRect: %w", err)
	}
	if ok, _, err := getClientRect.Call(w.handle, uintptr(unsafe.Pointer(&client))); ok == 0 {
		return fmt.Errorf("window: GetClientRect: %w", err)
	}
	width += int(outer.right - outer.left - (client.right - client.left))
	height += int(outer.bottom - outer.top - (client.bottom - client.top))
	const noMoveOrZOrder = 0x0006
	if ok, _, err := setWindowPos.Call(w.handle, 0, 0, 0, uintptr(width), uintptr(height), noMoveOrZOrder); ok == 0 {
		return fmt.Errorf("window: SetWindowPos: %w", err)
	}
	return nil
}

// Minimize hides the window in the taskbar.
func (w *Window) Minimize() error {
	showWindow.Call(w.handle, swMinimize)
	return nil
}

// Restore shows a minimized window again.
func (w *Window) Restore() error {
	showWindow.Call(w.handle, swRestore)
	w.Invalidate()
	return nil
}

func (w *Window) drawable() (width, height int, visible bool) {
	var client windowRect
	if ok, _, _ := getClientRect.Call(w.handle, uintptr(unsafe.Pointer(&client))); ok == 0 {
		return 0, 0, false
	}
	minimized, _, _ := isIconic.Call(w.handle)
	return int(client.right - client.left), int(client.bottom - client.top), minimized == 0
}

func (w *Window) wake() { postMessage.Call(w.handle, wmNull, 0, 0) }

func windowProc(handle uintptr, id uint32, wParam, lParam uintptr) uintptr {
	if value, ok := open.Load(handle); ok {
		w := value.(*Window)
		switch id {
		case wmClose:
			// Leave the HWND alive until the Device has released its surface.
			w.RequestClose()
			return 0
		case wmSize:
			w.Invalidate()
		case wmPaint:
			validateRect.Call(handle, 0)
			w.Invalidate()
			return 0
		}
	}
	result, _, _ := defaultWindowProc.Call(handle, uintptr(id), wParam, lParam)
	return result
}

// Run handles window events until the user closes the window, RequestClose is
// called or Draw fails.
func (w *Window) Run() error {
	for {
		const remove = 1
		for {
			var msg message
			if found, _, _ := peekMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, remove); found == 0 {
				break
			}
			translateMessage.Call(uintptr(unsafe.Pointer(&msg)))
			dispatchMessage.Call(uintptr(unsafe.Pointer(&msg)))
		}
		if done, err := w.step(); done {
			return err
		}
		if w.idle() {
			// A message that arrived since PeekMessage ends this wait at once.
			if ok, _, err := waitMessage.Call(); ok == 0 {
				return fmt.Errorf("window: WaitMessage: %w", err)
			}
		}
	}
}

// Close destroys the window. Destroy the Device that draws to it first.
func (w *Window) Close() {
	if w.handle != 0 {
		destroyWindow.Call(w.handle)
		open.Delete(w.handle)
		w.handle = 0
	}
}
