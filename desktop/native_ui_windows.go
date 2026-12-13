//go:build windows && (amd64 || arm64)

package desktop

import (
	"fmt"
	"strings"
	"syscall"
	"unsafe"
)

const (
	mfString    = 0x00000000
	mfChecked   = 0x00000008
	mfPopup     = 0x00000010
	mfGrayed    = 0x00000001
	mfSeparator = 0x00000800

	tpmRightButton = 0x0002

	nimAdd        = 0x00000000
	nimModify     = 0x00000001
	nimDelete     = 0x00000002
	nimSetVersion = 0x00000004

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004
	nifInfo    = 0x00000010

	notifyIconVersion4 = 4
	niifInfo           = 0x00000001

	imageIcon      = 1
	lrLoadFromFile = 0x00000010
	lrDefaultSize  = 0x00000040
	idiApplication = 32512

	wmLButtonUp = 0x0202
	wmRButtonUp = 0x0205
	// NIN_SELECT (WM_USER + 0x400): the version-4 left-select event.
	ninSelect = 0x0800

	dragQueryFileCount = 0xffffffff
)

var (
	procSetCurrentProcessExplicitAppUserModelID = modShell32.NewProc("SetCurrentProcessExplicitAppUserModelID")
	procShellNotifyIconW                        = modShell32.NewProc("Shell_NotifyIconW")
	procDragAcceptFiles                         = modShell32.NewProc("DragAcceptFiles")
	procDragQueryFileW                          = modShell32.NewProc("DragQueryFileW")
	procDragFinish                              = modShell32.NewProc("DragFinish")

	procAppendMenuW     = modUser32.NewProc("AppendMenuW")
	procCreateMenu      = modUser32.NewProc("CreateMenu")
	procCreatePopupMenu = modUser32.NewProc("CreatePopupMenu")
	procDestroyIcon     = modUser32.NewProc("DestroyIcon")
	procDestroyMenu     = modUser32.NewProc("DestroyMenu")
	procDrawMenuBar     = modUser32.NewProc("DrawMenuBar")
	procGetCursorPos    = modUser32.NewProc("GetCursorPos")
	procLoadIconW       = modUser32.NewProc("LoadIconW")
	procLoadImageW      = modUser32.NewProc("LoadImageW")
	procSetMenu         = modUser32.NewProc("SetMenu")
	procTrackPopupMenu  = modUser32.NewProc("TrackPopupMenu")
)

type windowsTray struct {
	options    TrayOptions
	hicon      uintptr
	menu       uintptr
	uid        uint32
	commandIDs []uint16
}

type guid struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

type notifyIconDataW struct {
	CbSize           uint32
	HWnd             uintptr
	UID              uint32
	UFlags           uint32
	UCallbackMessage uint32
	HIcon            uintptr
	SzTip            [128]uint16
	DwState          uint32
	DwStateMask      uint32
	SzInfo           [256]uint16
	UVersion         uint32
	SzInfoTitle      [64]uint16
	DwInfoFlags      uint32
	GuidItem         guid
	HBalloonIcon     uintptr
}

func setCurrentProcessAppUserModelID(appID string) error {
	appID = strings.TrimSpace(appID)
	if appID == "" {
		return nil
	}
	if err := procSetCurrentProcessExplicitAppUserModelID.Find(); err != nil {
		return nil
	}
	ptr, err := syscall.UTF16PtrFromString(appID)
	if err != nil {
		return fmt.Errorf("%w: app user model id: %v", ErrInvalidOptions, err)
	}
	hr, _, _ := procSetCurrentProcessExplicitAppUserModelID.Call(uintptr(unsafe.Pointer(ptr)))
	if failedHRESULT(hr) {
		return hresultError{Op: "SetCurrentProcessExplicitAppUserModelID", Code: hr}
	}
	return nil
}

func applyWindowAccessibility(uintptr, Options) error {
	// WebView2 owns content UIA. Phase 5 exposes metadata/options publicly
	// and leaves deep custom provider work to a later accessibility pass.
	return nil
}

func (a *windowsApp) handleAccessibilityObject(uintptr, uintptr) uintptr {
	return 0
}

func (a *windowsApp) installPendingNativeUI(hwnd uintptr) error {
	a.mu.Lock()
	menuBar := a.pendingMenuBar
	tray := a.pendingTray
	a.mu.Unlock()

	if menuBar != nil {
		if err := a.applyMenuBar(hwnd, *menuBar); err != nil {
			return err
		}
	}
	if tray != nil {
		if err := a.installTray(hwnd, *tray); err != nil {
			return err
		}
	}
	return nil
}

func (a *windowsApp) SetMenuBar(menu Menu) error {
	if _, err := BuildMenuPlan(menu); err != nil {
		return err
	}
	a.mu.Lock()
	a.pendingMenuBar = &menu
	hwnd := a.hwnd
	a.mu.Unlock()
	if hwnd == 0 {
		return nil
	}
	return a.applyMenuBar(hwnd, menu)
}

func (a *windowsApp) applyMenuBar(hwnd uintptr, menu Menu) error {
	handle, actions, ids, err := a.buildWindowsMenu(menu, true)
	if err != nil {
		return err
	}
	ret, _, callErr := procSetMenu.Call(hwnd, handle)
	if ret == 0 {
		destroyMenu(handle)
		a.mu.Lock()
		a.releaseMenuCommandIDsLocked(ids)
		a.mu.Unlock()
		return fmt.Errorf("SetMenu: %w", callErr)
	}
	procDrawMenuBar.Call(hwnd)

	a.mu.Lock()
	old := a.menuBar
	oldIDs := a.menuBarCommandIDs
	a.menuBar = handle
	a.menuBarCommandIDs = ids
	a.retireMenuCommandIDsLocked(oldIDs)
	a.mergeMenuActionsLocked(actions)
	a.mu.Unlock()
	if old != 0 {
		destroyMenu(old)
	}
	return nil
}

func (a *windowsApp) setWindowContextMenu(hwnd uintptr, menu Menu) error {
	if _, err := BuildMenuPlan(menu); err != nil {
		return err
	}
	handle, actions, ids, err := a.buildWindowsMenu(menu, false)
	if err != nil {
		return err
	}
	a.mu.Lock()
	if a.contextMenus == nil {
		a.contextMenus = map[uintptr]uintptr{}
	}
	if a.contextMenuCommandIDs == nil {
		a.contextMenuCommandIDs = map[uintptr][]uint16{}
	}
	old := a.contextMenus[hwnd]
	oldIDs := a.contextMenuCommandIDs[hwnd]
	a.contextMenus[hwnd] = handle
	a.contextMenuCommandIDs[hwnd] = ids
	a.retireMenuCommandIDsLocked(oldIDs)
	a.mergeMenuActionsLocked(actions)
	a.mu.Unlock()
	if old != 0 {
		destroyMenu(old)
	}
	return nil
}

func (a *windowsApp) buildWindowsMenu(menu Menu, menuBar bool) (uintptr, map[uint16]func(), []uint16, error) {
	plan, err := buildMenuPlan(menu, firstNativeCommandID)
	if err != nil {
		return 0, nil, nil, err
	}
	leaves := menuPlanLeaves(plan.Items)
	a.mu.Lock()
	ids, err := a.allocateMenuCommandIDsLocked(len(leaves))
	a.mu.Unlock()
	if err != nil {
		return 0, nil, nil, err
	}
	for i, leaf := range leaves {
		leaf.CommandID = ids[i]
	}

	handle, err := createMenuHandle(plan.Items, menuBar)
	if err != nil {
		a.mu.Lock()
		a.releaseMenuCommandIDsLocked(ids)
		a.mu.Unlock()
		return 0, nil, nil, err
	}
	actions := map[uint16]func(){}
	collectMenuActions(plan.Items, menu.Items, actions)
	return handle, actions, ids, nil
}

// menuPlanLeaves returns the plan items that carry command IDs, in
// assignment order.
func menuPlanLeaves(items []MenuPlanItem) []*MenuPlanItem {
	var leaves []*MenuPlanItem
	for i := range items {
		if len(items[i].Items) > 0 {
			leaves = append(leaves, menuPlanLeaves(items[i].Items)...)
		} else if items[i].CommandID != 0 {
			leaves = append(leaves, &items[i])
		}
	}
	return leaves
}

// allocateMenuCommandIDsLocked hands out count command IDs, reusing
// retired IDs before advancing the allocator. The caller must hold
// a.mu (windowsApp). On exhaustion the partially allocated IDs are
// returned to the pool.
func (a *windowsApp) allocateMenuCommandIDsLocked(count int) ([]uint16, error) {
	ids := make([]uint16, 0, count)
	for len(ids) < count {
		if n := len(a.freeCommandIDs); n > 0 {
			id := a.freeCommandIDs[n-1]
			a.freeCommandIDs = a.freeCommandIDs[:n-1]
			ids = append(ids, id)
			continue
		}
		next := a.nextNativeCommandID
		if next == 0 {
			next = firstNativeCommandID
		}
		if next > maxNativeCommandID {
			a.freeCommandIDs = append(a.freeCommandIDs, ids...)
			return nil, fmt.Errorf("%w: menu command id space exhausted", ErrInvalidOptions)
		}
		a.nextNativeCommandID = next + 1
		ids = append(ids, next)
	}
	return ids, nil
}

// releaseMenuCommandIDsLocked returns IDs that were never installed
// (a failed build) to the pool. The caller must hold a.mu.
func (a *windowsApp) releaseMenuCommandIDsLocked(ids []uint16) {
	a.freeCommandIDs = append(a.freeCommandIDs, ids...)
}

// retireMenuCommandIDsLocked drops a replaced menu's callbacks and
// reclaims its IDs for reuse. The caller must hold a.mu.
func (a *windowsApp) retireMenuCommandIDsLocked(ids []uint16) {
	for _, id := range ids {
		delete(a.menuActions, id)
	}
	a.releaseMenuCommandIDsLocked(ids)
}

func createMenuHandle(items []MenuPlanItem, menuBar bool) (uintptr, error) {
	var handle uintptr
	var callErr error
	if menuBar {
		handle, _, callErr = procCreateMenu.Call()
	} else {
		handle, _, callErr = procCreatePopupMenu.Call()
	}
	if handle == 0 {
		return 0, fmt.Errorf("CreateMenu: %w", callErr)
	}
	for _, item := range items {
		flags := uintptr(mfString)
		if item.Separator {
			ret, _, err := procAppendMenuW.Call(handle, mfSeparator, 0, 0)
			if ret == 0 {
				destroyMenu(handle)
				return 0, fmt.Errorf("AppendMenuW(separator): %w", err)
			}
			continue
		}
		if item.Disabled {
			flags |= mfGrayed
		}
		if item.Checked {
			flags |= mfChecked
		}
		label, err := syscall.UTF16PtrFromString(item.Label)
		if err != nil {
			destroyMenu(handle)
			return 0, fmt.Errorf("%w: menu label: %v", ErrInvalidOptions, err)
		}
		itemID := uintptr(item.CommandID)
		if len(item.Items) > 0 {
			child, err := createMenuHandle(item.Items, false)
			if err != nil {
				destroyMenu(handle)
				return 0, err
			}
			flags |= mfPopup
			itemID = child
		}
		ret, _, err := procAppendMenuW.Call(handle, flags, itemID, uintptr(unsafe.Pointer(label)))
		if ret == 0 {
			destroyMenu(handle)
			return 0, fmt.Errorf("AppendMenuW(%q): %w", item.Label, err)
		}
	}
	return handle, nil
}

func collectMenuActions(plan []MenuPlanItem, items []MenuItem, actions map[uint16]func()) {
	for i, planItem := range plan {
		if i >= len(items) {
			return
		}
		item := items[i]
		if len(planItem.Items) > 0 && item.Submenu != nil {
			collectMenuActions(planItem.Items, item.Submenu.Items, actions)
			continue
		}
		if planItem.CommandID != 0 && item.OnClick != nil {
			actions[planItem.CommandID] = item.OnClick
		}
	}
}

func (a *windowsApp) mergeMenuActionsLocked(actions map[uint16]func()) {
	if a.menuActions == nil {
		a.menuActions = map[uint16]func(){}
	}
	for id, action := range actions {
		a.menuActions[id] = action
	}
}

func (a *windowsApp) handleMenuCommand(wparam uintptr) bool {
	id := uint16(wparam & 0xffff)
	a.mu.Lock()
	action := a.menuActions[id]
	a.mu.Unlock()
	if action == nil {
		return false
	}
	action()
	return true
}

func (a *windowsApp) showContextMenu(hwnd uintptr, lparam uintptr) bool {
	a.mu.Lock()
	var menu uintptr
	if a.contextMenus != nil {
		menu = a.contextMenus[hwnd]
	}
	a.mu.Unlock()
	if menu == 0 {
		return false
	}
	pt := point{X: int32(int16(lparam & 0xffff)), Y: int32(int16((lparam >> 16) & 0xffff))}
	if lparam == ^uintptr(0) {
		procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	}
	procSetForegroundWindow.Call(hwnd)
	procTrackPopupMenu.Call(menu, tpmRightButton, uintptr(uint32(pt.X)), uintptr(uint32(pt.Y)), 0, hwnd, 0)
	return true
}

func (a *windowsApp) SetTray(options TrayOptions) error {
	if _, err := BuildTrayRegistration(a.options.AppID, options); err != nil {
		return err
	}
	a.mu.Lock()
	a.pendingTray = &options
	hwnd := a.hwnd
	a.mu.Unlock()
	if hwnd == 0 {
		return nil
	}
	return a.installTray(hwnd, options)
}

func (a *windowsApp) installTray(hwnd uintptr, options TrayOptions) error {
	menu, actions, ids, err := a.buildWindowsMenu(options.Menu, false)
	if err != nil {
		return err
	}
	hicon, err := loadTrayIcon(options.Icon)
	if err != nil {
		if menu != 0 {
			destroyMenu(menu)
		}
		a.mu.Lock()
		a.releaseMenuCommandIDsLocked(ids)
		a.mu.Unlock()
		return err
	}
	a.mu.Lock()
	old := a.tray
	a.tray = nil
	a.mu.Unlock()
	if old != nil {
		old.close(hwnd)
		a.mu.Lock()
		a.retireMenuCommandIDsLocked(old.commandIDs)
		a.mu.Unlock()
	}

	tray := &windowsTray{options: options, hicon: hicon, menu: menu, uid: 1, commandIDs: ids}
	data := trayNotifyData(hwnd, tray)
	data.UFlags = nifMessage | nifIcon | nifTip
	data.UCallbackMessage = wmAppTray
	copyUTF16Fixed(data.SzTip[:], options.Tooltip)
	ret, _, callErr := procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&data)))
	if ret == 0 {
		tray.close(hwnd)
		a.mu.Lock()
		a.releaseMenuCommandIDsLocked(ids)
		a.mu.Unlock()
		return fmt.Errorf("Shell_NotifyIconW(NIM_ADD): %w", callErr)
	}
	data.UVersion = notifyIconVersion4
	procShellNotifyIconW.Call(nimSetVersion, uintptr(unsafe.Pointer(&data)))

	a.mu.Lock()
	a.tray = tray
	a.mergeMenuActionsLocked(actions)
	a.mu.Unlock()
	return nil
}

func (a *windowsApp) CloseTray() error {
	a.mu.Lock()
	hwnd := a.hwnd
	tray := a.tray
	a.tray = nil
	a.pendingTray = nil
	a.mu.Unlock()
	if tray != nil {
		tray.close(hwnd)
		a.mu.Lock()
		a.retireMenuCommandIDsLocked(tray.commandIDs)
		a.mu.Unlock()
	}
	return nil
}

func (a *windowsApp) Notify(notification Notification) error {
	if _, err := BuildToastPayload(notification); err != nil {
		return err
	}
	// Phase 5 validates the ToastGeneric XML payload but invokes through
	// Shell_NotifyIcon's notification path. A full WinRT
	// ToastNotificationManager bridge can replace this without changing the
	// public Notification API.
	a.mu.Lock()
	hwnd := a.hwnd
	tray := a.tray
	a.mu.Unlock()
	if hwnd == 0 {
		return fmt.Errorf("%w: notification requires a live window", ErrInvalidOptions)
	}
	if tray == nil {
		if err := a.installTray(hwnd, TrayOptions{Tooltip: a.options.Title}); err != nil {
			return err
		}
		a.mu.Lock()
		tray = a.tray
		a.mu.Unlock()
	}
	if tray == nil {
		return fmt.Errorf("%w: tray registration unavailable for notification", ErrInvalidOptions)
	}
	data := trayNotifyData(hwnd, tray)
	data.UFlags = nifInfo
	data.DwInfoFlags = niifInfo
	copyUTF16Fixed(data.SzInfoTitle[:], notification.Title)
	copyUTF16Fixed(data.SzInfo[:], notification.Body)
	ret, _, callErr := procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&data)))
	if ret == 0 {
		return fmt.Errorf("Shell_NotifyIconW(NIM_MODIFY): %w", callErr)
	}
	return nil
}

// decodeTrayNotification decodes a version-4 tray callback: one word
// of lParam carries the icon ID and the other the mouse event. Both
// packings are accepted (the documented v4 layout puts the icon ID in
// the low word; some stacks swap them), as is a bare pre-v4 mouse
// message. It reports the tray event, whether the context menu
// should show, and whether the notification was recognized at all.
func decodeTrayNotification(lparam uintptr, uid uint32) (TrayEvent, bool, bool) {
	lo := uint32(lparam & 0xffff)
	hi := uint32((lparam >> 16) & 0xffff)
	var event uint32
	switch {
	case lo == uid:
		event = hi
	case hi == uid:
		event = lo
	case lparam <= 0xffff:
		event = lo
	default:
		return "", false, false
	}
	switch event {
	case wmLButtonUp, ninSelect:
		return TrayEventClick, false, true
	case wmRButtonUp, wmContextMenu:
		return TrayEventContext, true, true
	}
	return "", false, false
}

func (a *windowsApp) handleTrayMessage(lparam uintptr) bool {
	a.mu.Lock()
	hwnd := a.hwnd
	tray := a.tray
	a.mu.Unlock()
	if tray == nil {
		return false
	}
	event, showMenu, handled := decodeTrayNotification(lparam, tray.uid)
	if !handled {
		return false
	}
	if tray.options.OnClick != nil {
		tray.options.OnClick(event)
	}
	if showMenu && tray.menu != 0 {
		var pt point
		procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
		procSetForegroundWindow.Call(hwnd)
		procTrackPopupMenu.Call(tray.menu, tpmRightButton, uintptr(uint32(pt.X)), uintptr(uint32(pt.Y)), 0, hwnd, 0)
	}
	return true
}

func (t *windowsTray) close(hwnd uintptr) {
	if t == nil {
		return
	}
	if hwnd != 0 {
		data := trayNotifyData(hwnd, t)
		procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&data)))
	}
	if t.menu != 0 {
		destroyMenu(t.menu)
		t.menu = 0
	}
	if t.hicon != 0 {
		procDestroyIcon.Call(t.hicon)
		t.hicon = 0
	}
}

func trayNotifyData(hwnd uintptr, tray *windowsTray) notifyIconDataW {
	data := notifyIconDataW{
		CbSize: uint32(unsafe.Sizeof(notifyIconDataW{})),
		HWnd:   hwnd,
		UID:    tray.uid,
		HIcon:  tray.hicon,
	}
	return data
}

func loadTrayIcon(path string) (uintptr, error) {
	if strings.TrimSpace(path) != "" {
		ptr, err := syscall.UTF16PtrFromString(path)
		if err != nil {
			return 0, fmt.Errorf("%w: tray icon path: %v", ErrInvalidOptions, err)
		}
		icon, _, _ := procLoadImageW.Call(0, uintptr(unsafe.Pointer(ptr)), imageIcon, 0, 0, lrLoadFromFile|lrDefaultSize)
		if icon != 0 {
			return icon, nil
		}
	}
	icon, _, callErr := procLoadIconW.Call(0, idiApplication)
	if icon == 0 {
		return 0, fmt.Errorf("LoadIconW: %w", callErr)
	}
	return icon, nil
}

func copyUTF16Fixed(dst []uint16, value string) {
	if len(dst) == 0 {
		return
	}
	wide, err := syscall.UTF16FromString(value)
	if err != nil {
		return
	}
	if len(wide) > len(dst) {
		wide = wide[:len(dst)]
		wide[len(wide)-1] = 0
	}
	copy(dst, wide)
}

func destroyMenu(handle uintptr) {
	if handle != 0 {
		procDestroyMenu.Call(handle)
	}
}

func (a *windowsApp) SetFileDropHandler(handler func([]string)) error {
	a.mu.Lock()
	a.options.OnFileDrop = handler
	hwnd := a.hwnd
	a.mu.Unlock()
	if hwnd != 0 {
		enableFileDrop(hwnd, true)
	}
	return nil
}

func enableFileDrop(hwnd uintptr, enabled bool) {
	if hwnd == 0 {
		return
	}
	accept := uintptr(0)
	if enabled {
		accept = 1
	}
	procDragAcceptFiles.Call(hwnd, accept)
}

func (a *windowsApp) handleDropFiles(hdrop uintptr) {
	paths := parseDropFiles(hdrop)
	procDragFinish.Call(hdrop)
	a.mu.Lock()
	handler := a.options.OnFileDrop
	a.mu.Unlock()
	dispatchFileDrop(handler, paths)
}

func parseDropFiles(hdrop uintptr) []string {
	count, _, _ := procDragQueryFileW.Call(hdrop, dragQueryFileCount, 0, 0)
	if count == 0 {
		return nil
	}
	paths := make([]string, 0, int(count))
	for i := uintptr(0); i < count; i++ {
		length, _, _ := procDragQueryFileW.Call(hdrop, i, 0, 0)
		if length == 0 {
			continue
		}
		buf := make([]uint16, length+1)
		procDragQueryFileW.Call(hdrop, i, uintptr(unsafe.Pointer(&buf[0])), length+1)
		paths = append(paths, syscall.UTF16ToString(buf))
	}
	return paths
}

func (a *windowsApp) disposeNativeUI() {
	a.mu.Lock()
	hwnd := a.hwnd
	tray := a.tray
	a.tray = nil
	menuBar := a.menuBar
	a.menuBar = 0
	menuBarIDs := a.menuBarCommandIDs
	a.menuBarCommandIDs = nil
	contextMenus := a.contextMenus
	a.contextMenus = nil
	contextMenuIDs := a.contextMenuCommandIDs
	a.contextMenuCommandIDs = nil
	a.retireMenuCommandIDsLocked(menuBarIDs)
	for _, ids := range contextMenuIDs {
		a.retireMenuCommandIDsLocked(ids)
	}
	if tray != nil {
		a.retireMenuCommandIDsLocked(tray.commandIDs)
	}
	a.mu.Unlock()

	if tray != nil {
		tray.close(hwnd)
	}
	if menuBar != 0 {
		destroyMenu(menuBar)
	}
	for _, menu := range contextMenus {
		destroyMenu(menu)
	}
}
