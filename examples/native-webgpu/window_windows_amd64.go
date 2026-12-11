//go:build !scene_webview

package main

import (
	"fmt"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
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
	invalidateRect    = user32.NewProc("InvalidateRect")
	validateRect      = user32.NewProc("ValidateRect")
	isIconic          = user32.NewProc("IsIconic")
	getMessage        = user32.NewProc("GetMessageW")
	dispatchMessage   = user32.NewProc("DispatchMessageW")
	postQuitMessage   = user32.NewProc("PostQuitMessage")
	setWindowPos      = user32.NewProc("SetWindowPos")
	postMessage       = user32.NewProc("PostMessageW")
	setDPIAwareness   = user32.NewProc("SetProcessDpiAwarenessContext")
)

const (
	wmClose     = 0x0010
	wmPaint     = 0x000f
	wmSize      = 0x0005
	wmSmokeStep = 0x8001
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

type viewportWindow struct {
	instance, handle uintptr
	draw             func(width, height uint32) (bool, error)
	smoke            bool
	smokeStep        uintptr
	initialWidth     uint32
	initialHeight    uint32
	drawErr          error
}

func openWindow() (*viewportWindow, error) {
	// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 is the signed handle -4.
	setDPIAwareness.Call(^uintptr(3))
	instance, _, err := getModuleHandle.Call(0)
	if instance == 0 {
		return nil, fmt.Errorf("GetModuleHandleW: %w", err)
	}
	window := &viewportWindow{instance: instance}
	name := syscall.StringToUTF16Ptr("GoSXNativeWebGPU")
	title := syscall.StringToUTF16Ptr("GoSX Scene3D · D3D12")
	class := windowClass{
		proc: syscall.NewCallback(window.dispatch), instance: instance,
		className: uintptr(unsafe.Pointer(name)),
	}
	class.size = uint32(unsafe.Sizeof(class))
	if atom, _, err := registerClass.Call(uintptr(unsafe.Pointer(&class))); atom == 0 {
		return nil, fmt.Errorf("RegisterClassExW: %w", err)
	}
	const defaultPosition = 0x80000000
	const overlappedWindow = 0x00cf0000
	handle, _, err := createWindow.Call(0, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(title)),
		overlappedWindow, defaultPosition, defaultPosition, 960, 600, 0, 0, instance, 0)
	if handle == 0 {
		return nil, fmt.Errorf("CreateWindowExW: %w", err)
	}
	window.handle = handle
	if err := window.setClientSize(viewportWidth, viewportHeight); err != nil {
		window.close()
		return nil, err
	}
	return window, nil
}

type windowRect struct{ left, top, right, bottom int32 }

func (w *viewportWindow) setClientSize(width, height int32) error {
	var outer, client windowRect
	if ok, _, err := getWindowRect.Call(w.handle, uintptr(unsafe.Pointer(&outer))); ok == 0 {
		return fmt.Errorf("GetWindowRect: %w", err)
	}
	if ok, _, err := getClientRect.Call(w.handle, uintptr(unsafe.Pointer(&client))); ok == 0 {
		return fmt.Errorf("GetClientRect: %w", err)
	}
	width += outer.right - outer.left - (client.right - client.left)
	height += outer.bottom - outer.top - (client.bottom - client.top)
	const noMoveOrZOrder = 0x0006
	if ok, _, err := setWindowPos.Call(w.handle, 0, 0, 0, uintptr(width), uintptr(height), noMoveOrZOrder); ok == 0 {
		return fmt.Errorf("set client size: %w", err)
	}
	return nil
}

func (w *viewportWindow) dispatch(hwnd uintptr, id uint32, wParam, lParam uintptr) uintptr {
	switch id {
	case wmClose:
		// Leave the HWND alive until the surface has been released.
		postQuitMessage.Call(0)
		return 0
	case wmSize:
		w.invalidate()
	case wmSmokeStep:
		w.smokeStep = wParam
		switch wParam {
		case 1:
			if ok, _, err := setWindowPos.Call(hwnd, 0, 0, 0, 800, 480, 0x0006); ok == 0 {
				w.drawErr = fmt.Errorf("resize viewport: %w", err)
				postQuitMessage.Call(0)
			}
		case 2:
			showWindow.Call(hwnd, 6) // SW_MINIMIZE
			time.AfterFunc(150*time.Millisecond, func() { postMessage.Call(hwnd, wmSmokeStep, 3, 0) })
		case 3:
			showWindow.Call(hwnd, 9) // SW_RESTORE
			w.invalidate()
		case 4:
			postQuitMessage.Call(0)
		}
		return 0
	case wmPaint:
		validateRect.Call(hwnd, 0)
		minimized, _, _ := isIconic.Call(hwnd)
		if w.draw == nil || w.drawErr != nil || minimized != 0 {
			return 0
		}
		var rect windowRect
		ok, _, err := getClientRect.Call(hwnd, uintptr(unsafe.Pointer(&rect)))
		if ok == 0 {
			w.drawErr = fmt.Errorf("GetClientRect: %w", err)
		} else if rect.right > rect.left && rect.bottom > rect.top {
			width, height := uint32(rect.right-rect.left), uint32(rect.bottom-rect.top)
			presented, err := w.draw(width, height)
			w.drawErr = err
			if w.smoke && presented {
				switch w.smokeStep {
				case 0:
					w.initialWidth, w.initialHeight = width, height
					postMessage.Call(hwnd, wmSmokeStep, 1, 0)
				case 1:
					if width != w.initialWidth || height != w.initialHeight {
						postMessage.Call(hwnd, wmSmokeStep, 2, 0)
					}
				case 3:
					postMessage.Call(hwnd, wmSmokeStep, 4, 0)
				}
			}
		}
		if w.drawErr != nil {
			postQuitMessage.Call(0)
		}
		return 0
	}
	result, _, _ := defaultWindowProc.Call(hwnd, uintptr(id), wParam, lParam)
	return result
}

func (w *viewportWindow) invalidate() {
	if w.handle != 0 {
		invalidateRect.Call(w.handle, 0, 0)
	}
}

func (w *viewportWindow) close() { destroyWindow.Call(w.handle) }

func (w *viewportWindow) closeAfter(hold time.Duration) {
	handle := w.handle
	time.AfterFunc(hold, func() { postMessage.Call(handle, wmClose, 0, 0) })
}

func (w *viewportWindow) run(smoke bool) error {
	w.smoke = smoke
	if smoke {
		handle := w.handle
		timer := time.AfterFunc(10*time.Second, func() { postMessage.Call(handle, wmClose, 0, 0) })
		defer timer.Stop()
	}
	showWindow.Call(w.handle, 1)
	w.invalidate()
	for {
		var msg message
		result, _, err := getMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		switch int32(result) {
		case -1:
			return fmt.Errorf("GetMessageW: %w", err)
		case 0:
			if smoke && w.drawErr == nil && w.smokeStep != 4 {
				return fmt.Errorf("smoke test timed out during step %d", w.smokeStep)
			}
			if smoke && w.drawErr == nil {
				fmt.Println("presentation, resize and restore completed")
			}
			return w.drawErr
		}
		dispatchMessage.Call(uintptr(unsafe.Pointer(&msg)))
	}
}
