//go:build windows && (amd64 || arm64)

package desktop

import (
	"fmt"
	"os"
	"sync"
	"syscall"
	"unsafe"
)

const (
	coinitApartmentThreaded = 0x2

	cwUseDefault = 0x80000000
	idcArrow     = 32512

	colorWindow = 5

	// ShowWindow nCmdShow values.
	swHide           = 0
	swShowNormal     = 1
	swShowMinimized  = 2
	swShowMaximized  = 3
	swShowNoActivate = 4
	swShow           = 5
	swMinimize       = 6
	swShowDefault    = 10
	swRestore        = 9

	wmActivate       = 0x0006
	waInactive       = 0
	wmClose          = 0x0010
	wmDestroy        = 0x0002
	wmCommand        = 0x0111
	wmContextMenu    = 0x007B
	wmCopyData       = 0x004A
	wmDropFiles      = 0x0233
	wmGetObject      = 0x003D
	wmMove           = 0x0003
	wmSize           = 0x0005
	wmEraseBkgnd     = 0x0014
	wmGetMinMaxInfo  = 0x0024
	wmKeyDown        = 0x0100
	wmPowerBroadcast = 0x0218
	wmAppTray        = 0x8001
	wmSetIcon        = 0x0080

	vkF12 = 0x7B

	wsOverlappedWindow = 0x00CF0000
	wsPopup            = 0x80000000

	// GetWindowLongPtrW / SetWindowLongPtrW indices. Windows passes the
	// index as an int that can be negative (GWL_STYLE == -16). We encode
	// the two's-complement bit pattern so uintptr conversions don't
	// overflow at compile time.
	gwlStyle = uintptr(0xFFFFFFFFFFFFFFF0)

	// SetWindowPos uFlags.
	swpNoZOrder     = 0x0004
	swpFrameChanged = 0x0020
	swpNoCopyBits   = 0x0100
	swpShowWindow   = 0x0040

	// MonitorFromWindow dwFlags.
	monitorDefaultToNearest = 0x00000002

	iconSmall = 0
	iconBig   = 1

	// GetSystemMetrics indices.
	smCxScreen = 0
	smCyScreen = 1

	// Per-monitor DPI-aware v2 context. Matches DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2.
	dpiAwarenessContextPerMonitorV2 = uintptr(0xFFFFFFFC) // ~3 as a uintptr (cast back to HANDLE)
)

var (
	modOle32  = syscall.NewLazyDLL("ole32.dll")
	modUser32 = syscall.NewLazyDLL("user32.dll")
	modKernel = syscall.NewLazyDLL("kernel32.dll")

	procCoInitializeEx = modOle32.NewProc("CoInitializeEx")
	procCoUninitialize = modOle32.NewProc("CoUninitialize")

	procGetModuleHandleW = modKernel.NewProc("GetModuleHandleW")

	procRegisterClassExW         = modUser32.NewProc("RegisterClassExW")
	procCreateWindowExW          = modUser32.NewProc("CreateWindowExW")
	procDefWindowProcW           = modUser32.NewProc("DefWindowProcW")
	procDestroyWindow            = modUser32.NewProc("DestroyWindow")
	procDispatchMessageW         = modUser32.NewProc("DispatchMessageW")
	procGetClientRect            = modUser32.NewProc("GetClientRect")
	procGetMessageW              = modUser32.NewProc("GetMessageW")
	procLoadCursorW              = modUser32.NewProc("LoadCursorW")
	procPostMessageW             = modUser32.NewProc("PostMessageW")
	procPostQuitMessage          = modUser32.NewProc("PostQuitMessage")
	procShowWindow               = modUser32.NewProc("ShowWindow")
	procIsIconic                 = modUser32.NewProc("IsIconic")
	procGetWindowThreadProcessId = modUser32.NewProc("GetWindowThreadProcessId")
	procAllowSetForegroundWindow = modUser32.NewProc("AllowSetForegroundWindow")
	procTranslateMessage         = modUser32.NewProc("TranslateMessage")
	procUpdateWindow             = modUser32.NewProc("UpdateWindow")
	procSetWindowTextW           = modUser32.NewProc("SetWindowTextW")
	procSetForegroundWindow      = modUser32.NewProc("SetForegroundWindow")
	procSetPropW                 = modUser32.NewProc("SetPropW")
	procRemovePropW              = modUser32.NewProc("RemovePropW")
	procGetPropW                 = modUser32.NewProc("GetPropW")
	procEnumWindows              = modUser32.NewProc("EnumWindows")
	procSendMessageTimeoutW      = modUser32.NewProc("SendMessageTimeoutW")
	procSendMessageW             = modUser32.NewProc("SendMessageW")
	procExtractIconExW           = modShell32.NewProc("ExtractIconExW")

	// SetProcessDpiAwarenessContext is Win10 1703+. NewLazyProc resolves
	// at first .Call(), so older systems silently fall back when the Find()
	// probe fails in setDPIAwareness.
	procSetProcessDpiAwarenessContext = modUser32.NewProc("SetProcessDpiAwarenessContext")
	procSetProcessDPIAware            = modUser32.NewProc("SetProcessDPIAware")

	procSetWindowLongPtrW   = modUser32.NewProc("SetWindowLongPtrW")
	procGetWindowLongPtrW   = modUser32.NewProc("GetWindowLongPtrW")
	procSetWindowPos        = modUser32.NewProc("SetWindowPos")
	procGetWindowRect       = modUser32.NewProc("GetWindowRect")
	procGetWindowPlacement  = modUser32.NewProc("GetWindowPlacement")
	procEnumDisplayMonitors = modUser32.NewProc("EnumDisplayMonitors")
	procMonitorFromWindow   = modUser32.NewProc("MonitorFromWindow")
	procGetMonitorInfoW     = modUser32.NewProc("GetMonitorInfoW")
	procGetSystemMetrics    = modUser32.NewProc("GetSystemMetrics")
)

type point struct {
	X int32
	Y int32
}

type rect struct {
	Left   int32
	Top    int32
	Right  int32
	Bottom int32
}

type windowPlacement struct {
	Length           uint32
	Flags            uint32
	ShowCmd          uint32
	PtMinPosition    point
	PtMaxPosition    point
	RcNormalPosition rect
}

type msg struct {
	HWND    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      point
}

type wndClassEx struct {
	CbSize        uint32
	Style         uint32
	LpfnWndProc   uintptr
	CbClsExtra    int32
	CbWndExtra    int32
	HInstance     uintptr
	HIcon         uintptr
	HCursor       uintptr
	HbrBackground uintptr
	LpszMenuName  *uint16
	LpszClassName *uint16
	HIconSm       uintptr
}

var (
	windowClassName, _ = syscall.UTF16PtrFromString("GoSXDesktopWindow")
	windowProc         = syscall.NewCallback(desktopWndProc)
	monitorEnumAreas   []screenRect
	monitorEnumDetails []monitorArea

	monitorEnumProc = syscall.NewCallback(enumDisplayMonitor)
	monitorEnumMu   sync.Mutex
	registerOnce    sync.Once
	registerErr     error

	windowMu   sync.Mutex
	windowApps = map[uintptr]*windowsApp{}
)

func coInitializeApartment() error {
	hr, _, _ := procCoInitializeEx.Call(0, coinitApartmentThreaded)
	if failedHRESULT(hr) {
		return hresultError{Op: "CoInitializeEx", Code: hr}
	}
	return nil
}

func coUninitialize() {
	procCoUninitialize.Call()
}

func monitorWorkAreas() []screenRect {
	monitorEnumMu.Lock()
	defer monitorEnumMu.Unlock()
	monitorEnumDetails = nil
	monitorEnumAreas = nil
	if ok, _, _ := procEnumDisplayMonitors.Call(0, 0, monitorEnumProc, 0); ok == 0 {
		return nil
	}
	return append([]screenRect(nil), monitorEnumAreas...)
}

func enumerateMonitorAreas() []monitorArea {
	monitorEnumMu.Lock()
	defer monitorEnumMu.Unlock()
	monitorEnumAreas = nil
	monitorEnumDetails = nil
	if ok, _, _ := procEnumDisplayMonitors.Call(0, 0, monitorEnumProc, 0); ok == 0 {
		return nil
	}
	return append([]monitorArea(nil), monitorEnumDetails...)
}

func enumDisplayMonitor(monitor, _, _, _ uintptr) uintptr {
	var info monitorInfo
	info.cbSize = uint32(unsafe.Sizeof(info))
	if ok, _, _ := procGetMonitorInfoW.Call(monitor, uintptr(unsafe.Pointer(&info))); ok != 0 {
		area := info.rcWork
		monitorEnumAreas = append(monitorEnumAreas, screenRect{
			Left: int(area.Left), Top: int(area.Top), Right: int(area.Right), Bottom: int(area.Bottom),
		})
		work := screenRect{Left: int(area.Left), Top: int(area.Top), Right: int(area.Right), Bottom: int(area.Bottom)}
		monitorEnumDetails = append(monitorEnumDetails, monitorArea{Name: syscall.UTF16ToString(info.szDevice[:]), Primary: info.dwFlags&1 != 0, Work: work})
	}
	return 1
}

func createDesktopWindow(title string, width, height int, placement WindowPlacement, app *windowsApp) (uintptr, error) {
	if err := registerWindowClass(); err != nil {
		return 0, err
	}

	titlePtr, err := syscall.UTF16PtrFromString(title)
	if err != nil {
		return 0, fmt.Errorf("%w: title: %v", ErrInvalidOptions, err)
	}
	instance, err := moduleHandle()
	if err != nil {
		return 0, err
	}

	x, y, windowWidth, windowHeight := int(cwUseDefault), int(cwUseDefault), width, height
	if !placement.IsZero() {
		x, y = placement.X, placement.Y
		windowWidth, windowHeight = placement.Width, placement.Height
	}
	hwnd, _, callErr := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(windowClassName)),
		uintptr(unsafe.Pointer(titlePtr)),
		wsOverlappedWindow,
		uintptr(x),
		uintptr(y),
		uintptr(windowWidth),
		uintptr(windowHeight),
		0,
		0,
		instance,
		0,
	)
	if hwnd == 0 {
		return 0, fmt.Errorf("CreateWindowExW: %w", callErr)
	}

	windowMu.Lock()
	windowApps[hwnd] = app
	windowMu.Unlock()
	if err := setAppWindowProperty(hwnd, app.options.AppID); err != nil {
		destroyWindow(hwnd)
		return 0, err
	}
	return hwnd, nil
}

func setExecutableWindowIcons(hwnd uintptr) (uintptr, uintptr) {
	executable, err := os.Executable()
	if err != nil {
		return 0, 0
	}
	path, err := syscall.UTF16PtrFromString(executable)
	if err != nil {
		return 0, 0
	}
	var extractedLarge, extractedSmall uintptr
	count, _, _ := procExtractIconExW.Call(
		uintptr(unsafe.Pointer(path)),
		0, // index zero is the executable's first icon resource
		uintptr(unsafe.Pointer(&extractedLarge)),
		uintptr(unsafe.Pointer(&extractedSmall)),
		1,
	)
	large, small, ok := windowIconHandles(int(count), extractedLarge, extractedSmall)
	if !ok {
		if extractedLarge != 0 {
			procDestroyIcon.Call(extractedLarge)
		}
		if extractedSmall != 0 && extractedSmall != extractedLarge {
			procDestroyIcon.Call(extractedSmall)
		}
		return 0, 0
	}
	procSendMessageW.Call(hwnd, wmSetIcon, iconBig, large)
	procSendMessageW.Call(hwnd, wmSetIcon, iconSmall, small)
	return large, small
}

func releaseExecutableWindowIcons(hwnd uintptr, large, small uintptr) {
	if hwnd != 0 {
		procSendMessageW.Call(hwnd, wmSetIcon, iconBig, 0)
		procSendMessageW.Call(hwnd, wmSetIcon, iconSmall, 0)
	}
	if large != 0 {
		procDestroyIcon.Call(large)
	}
	if small != 0 && small != large {
		procDestroyIcon.Call(small)
	}
}

func registerWindowClass() error {
	registerOnce.Do(func() {
		instance, err := moduleHandle()
		if err != nil {
			registerErr = err
			return
		}
		cursor, _, _ := procLoadCursorW.Call(0, idcArrow)
		class := wndClassEx{
			CbSize:        uint32(unsafe.Sizeof(wndClassEx{})),
			LpfnWndProc:   windowProc,
			HInstance:     instance,
			HCursor:       cursor,
			HbrBackground: colorWindow + 1,
			LpszClassName: windowClassName,
		}
		atom, _, callErr := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&class)))
		if atom == 0 {
			registerErr = fmt.Errorf("RegisterClassExW: %w", callErr)
		}
	})
	return registerErr
}

func moduleHandle() (uintptr, error) {
	instance, _, callErr := procGetModuleHandleW.Call(0)
	if instance == 0 {
		return 0, fmt.Errorf("GetModuleHandleW: %w", callErr)
	}
	return instance, nil
}

func showWindow(hwnd uintptr, maximized bool) {
	command := uintptr(swShowDefault)
	if maximized {
		command = swShowMaximized
	}
	procShowWindow.Call(hwnd, command)
	procUpdateWindow.Call(hwnd)
}

// showWindowState drives the window into a specific show state — minimized,
// maximized, restored, or hidden. Passing swRestore brings a minimized or
// maximized window back to its previous bounds; swMinimize hides it in the
// taskbar; swShowMaximized snaps it to monitor extents.
func showWindowState(hwnd uintptr, state int) {
	if hwnd == 0 {
		return
	}
	procShowWindow.Call(hwnd, uintptr(state))
}

func getWindowPlacement(hwnd uintptr) (WindowPlacement, error) {
	var placement windowPlacement
	placement.Length = uint32(unsafe.Sizeof(placement))
	if ok, _, callErr := procGetWindowPlacement.Call(hwnd, uintptr(unsafe.Pointer(&placement))); ok == 0 {
		return WindowPlacement{}, fmt.Errorf("GetWindowPlacement: %w", callErr)
	}
	area := placement.RcNormalPosition
	// rcNormalPosition uses workspace coordinates: relative to the work
	// area of the window's monitor. Convert to screen coordinates, which
	// CreateWindowExW and InitialPlacement use; they differ when a taskbar
	// sits on the top or left edge.
	monitorName := ""
	var dx, dy int32
	if monitor, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest); monitor != 0 {
		var info monitorInfo
		info.cbSize = uint32(unsafe.Sizeof(info))
		if ok, _, _ := procGetMonitorInfoW.Call(monitor, uintptr(unsafe.Pointer(&info))); ok != 0 {
			dx = info.rcWork.Left - info.rcMonitor.Left
			monitorName = syscall.UTF16ToString(info.szDevice[:])
			dy = info.rcWork.Top - info.rcMonitor.Top
		}
	}
	const wpfRestoreToMaximized = 0x2
	return WindowPlacement{
		Monitor: monitorName,
		X:       int(area.Left + dx), Y: int(area.Top + dy),
		Width: int(area.Right - area.Left), Height: int(area.Bottom - area.Top),
		Maximized: placement.ShowCmd == swShowMaximized ||
			(placement.ShowCmd == swShowMinimized && placement.Flags&wpfRestoreToMaximized != 0),
	}, nil
}

// focusWindow brings hwnd to the foreground. No-op when the OS refuses
// activation due to foreground-lock rules — the caller has no recourse
// except via AllowSetForegroundWindow from a partner process.
func focusWindow(hwnd uintptr) error {
	if hwnd == 0 {
		return fmt.Errorf("%w: focus requires a live window", ErrInvalidOptions)
	}
	procSetForegroundWindow.Call(hwnd)
	return nil
}

// setWindowTitle rewrites the window caption via SetWindowTextW. Short,
// blocking call — fires a WM_SETTEXT message that the default window
// procedure handles.
func setWindowTitle(hwnd uintptr, title string) error {
	if hwnd == 0 {
		return fmt.Errorf("%w: title change requires a live window", ErrInvalidOptions)
	}
	ptr, err := syscall.UTF16PtrFromString(title)
	if err != nil {
		return fmt.Errorf("%w: title: %v", ErrInvalidOptions, err)
	}
	ret, _, callErr := procSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(ptr)))
	if ret == 0 {
		return fmt.Errorf("SetWindowTextW: %w", callErr)
	}
	return nil
}

// setDPIAwareness opts the process into the requested DPI semantics before
// the first HWND is created. Per-monitor-v2 falls back to system-DPI aware
// when older Windows builds do not expose the v2 context API.
func setDPIAwareness(mode DPIAwareness) {
	switch mode {
	case DPIAwarenessUnaware:
		return
	case DPIAwarenessSystem:
		procSetProcessDPIAware.Call()
	default:
		if err := procSetProcessDpiAwarenessContext.Find(); err == nil {
			procSetProcessDpiAwarenessContext.Call(dpiAwarenessContextPerMonitorV2)
			return
		}
		procSetProcessDPIAware.Call()
	}
}

// monitorInfo is the Win32 MONITORINFO used to query the current monitor's
// working rect so fullscreen can cover it precisely.
type monitorInfo struct {
	cbSize    uint32
	rcMonitor rect
	rcWork    rect
	dwFlags   uint32
	szDevice  [32]uint16
}

// mINMAXINFO is the payload of a WM_GETMINMAXINFO message. We intercept
// the message and write caller-configured min/max tracking sizes in place.
type mINMAXINFO struct {
	ptReserved     point
	ptMaxSize      point
	ptMaxPosition  point
	ptMinTrackSize point
	ptMaxTrackSize point
}

// currentMonitorWorkArea returns the work rect (excluding taskbar) of the
// monitor hosting hwnd. Used to size the window during fullscreen.
func currentMonitorWorkArea(hwnd uintptr) (rect, bool) {
	hmonitor, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
	if hmonitor == 0 {
		return rect{}, false
	}
	var mi monitorInfo
	mi.cbSize = uint32(unsafe.Sizeof(mi))
	ret, _, _ := procGetMonitorInfoW.Call(hmonitor, uintptr(unsafe.Pointer(&mi)))
	if ret == 0 {
		return rect{}, false
	}
	return mi.rcMonitor, true
}

// fullscreenTransition is one prepared fullscreen change: the state
// snapshot has already been published in fullscreenState, and all that
// remains is the Win32 writes in performFullscreenTransition.
type fullscreenTransition struct {
	noop     bool
	entering bool
	style    uint32
	bounds   rect
}

// prepareFullscreenTransition captures the current style/bounds and
// publishes the resulting state (active flag and saved placement).
// The caller must hold the mutex guarding state. It performs only
// queries (GetWindowLongPtr/GetWindowRect/GetWindowPlacement/monitor
// info) that send no size/move notifications.
func prepareFullscreenTransition(hwnd uintptr, state *fullscreenState, enabled bool) fullscreenTransition {
	if enabled {
		if state.active {
			return fullscreenTransition{noop: true}
		}
		style, _, _ := procGetWindowLongPtrW.Call(hwnd, uintptr(gwlStyle))
		var r rect
		procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
		state.savedStyle = uint32(style)
		state.savedBounds = r
		state.savedPlacement, _ = getWindowPlacement(hwnd)
		state.active = true

		area, ok := currentMonitorWorkArea(hwnd)
		if !ok {
			// Fallback to the primary screen via GetSystemMetrics.
			w, _, _ := procGetSystemMetrics.Call(smCxScreen)
			h, _, _ := procGetSystemMetrics.Call(smCyScreen)
			area = rect{Left: 0, Top: 0, Right: int32(w), Bottom: int32(h)}
		}
		return fullscreenTransition{entering: true, style: wsPopup, bounds: area}
	}

	if !state.active {
		return fullscreenTransition{noop: true}
	}
	transition := fullscreenTransition{style: state.savedStyle, bounds: state.savedBounds}
	state.active = false
	return transition
}

// performFullscreenTransition applies a prepared transition. The
// caller must NOT hold the mutex guarding fullscreenState:
// SetWindowPos can synchronously deliver WM_SIZE/WM_MOVE, and the
// window procedure's placement notification re-enters through
// WindowPlacement, which takes that mutex.
func performFullscreenTransition(hwnd uintptr, transition fullscreenTransition) {
	if transition.noop {
		return
	}
	procSetWindowLongPtrW.Call(hwnd, uintptr(gwlStyle), uintptr(transition.style))
	r := transition.bounds
	procSetWindowPos.Call(hwnd, 0,
		uintptr(r.Left), uintptr(r.Top),
		uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top),
		uintptr(swpNoZOrder|swpFrameChanged|swpShowWindow))
}

// fullscreenState remembers pre-fullscreen chrome + placement so exiting
// fullscreen restores the user's window instead of producing a maximized-
// looking popup.
type fullscreenState struct {
	savedPlacement WindowPlacement
	active         bool
	savedStyle     uint32
	savedBounds    rect
}

func destroyWindow(hwnd uintptr) {
	procDestroyWindow.Call(hwnd)
}

func postMessage(hwnd uintptr, message uint32, wparam, lparam uintptr) {
	procPostMessageW.Call(hwnd, uintptr(message), wparam, lparam)
}

func runMessageLoop() error {
	var m msg
	for {
		ret, _, callErr := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		switch int32(ret) {
		case -1:
			return fmt.Errorf("GetMessageW: %w", callErr)
		case 0:
			return nil
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}
}

func clientRect(hwnd uintptr) (rect, error) {
	var r rect
	ok, _, callErr := procGetClientRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
	if ok == 0 {
		return rect{}, fmt.Errorf("GetClientRect: %w", callErr)
	}
	return r, nil
}

func desktopWndProc(hwnd uintptr, message uint32, wparam, lparam uintptr) uintptr {
	windowMu.Lock()
	app := windowApps[hwnd]
	windowMu.Unlock()

	switch message {
	case wmActivate:
		if app != nil {
			app.onFocusChanged(uint16(wparam) != waInactive)
		}
	case wmCommand:
		if app != nil && app.handleMenuCommand(wparam) {
			return 0
		}
	case wmContextMenu:
		if app != nil && app.showContextMenu(hwnd, lparam) {
			return 0
		}
	case wmCopyData:
		if app != nil && app.handleCopyData(lparam) {
			return 1
		}
	case wmDropFiles:
		if app != nil {
			app.handleDropFiles(wparam)
			return 0
		}
	case wmAppTray:
		if app != nil && app.handleTrayMessage(lparam) {
			return 0
		}
	case wmKeyDown:
		if app != nil && wparam == vkF12 {
			app.openDevToolsFromShortcut()
			return 0
		}
	case wmGetObject:
		if app != nil {
			if ret := app.handleAccessibilityObject(wparam, lparam); ret != 0 {
				return ret
			}
		}
	case wmEraseBkgnd:
		if app != nil && app.paintBackground(hwnd, wparam) {
			return 1
		}
	case wmSize:
		if app != nil {
			_ = app.resizeWebView()
			app.notifyPlacementChanged()
		}
	case wmMove:
		if app != nil {
			app.notifyPlacementChanged()
		}
	case wmGetMinMaxInfo:
		// Let the caller clamp the resize range. The MINMAXINFO struct
		// is at lparam; we mutate its MinTrackSize / MaxTrackSize fields
		// with whatever the app has configured via SetMinSize / SetMaxSize.
		if app != nil && lparam != 0 {
			info := (*mINMAXINFO)(unsafe.Pointer(lparam))
			app.applyMinMaxTo(info)
		}
	case wmPowerBroadcast:
		if app != nil {
			switch uint32(wparam) {
			case pbtAPMSuspend:
				app.onSuspend()
			case pbtAPMResumeAutomatic, pbtAPMResumeSuspend:
				app.onResume()
			}
			return 1
		}
	case wmClose:
		if hwnd != 0 {
			if app != nil {
				app.mu.Lock()
				callback := app.options.OnBeforeClose
				app.mu.Unlock()
				if callback != nil {
					placement, _ := app.WindowPlacement()
					callback(placement)
				}
			}
			destroyWindow(hwnd)
			return 0
		}
	case wmAppDispatch:
		if app != nil {
			app.drainDispatchQueue()
			return 0
		}
	case wmDestroy:
		if app != nil {
			// Run calls already queued while the WebView still exists,
			// release it on this thread, and only then let later calls run
			// on their own threads: by then they find no WebView and
			// return "not ready" instead of touching it off-thread.
			app.drainDispatchQueue()
			removeAppWindowProperty(hwnd, app.options.AppID)
			app.disposeNativeUI()
			app.releaseWindowIcons(hwnd)
			app.releaseWebView()
			app.stopDispatch()
			// Forget the handle last: the cleanup above (tray removal)
			// still needs it; later WindowPlacement calls report
			// ErrWindowNotReady.
			app.mu.Lock()
			app.hwnd = 0
			app.mu.Unlock()
			app.clearPrimaryWindow()
		}
		windowMu.Lock()
		delete(windowApps, hwnd)
		windowMu.Unlock()
		procPostQuitMessage.Call(0)
		return 0
	}

	ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(message), wparam, lparam)
	return ret
}
