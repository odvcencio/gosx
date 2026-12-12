//go:build windows && (amd64 || arm64)

package desktop

import (
	"encoding/binary"
	"io"
	"testing"
	"unicode/utf16"
)

func utf16LE(s string) []byte {
	units := utf16.Encode([]rune(s))
	buf := make([]byte, (len(units)+1)*2)
	for i, u := range units {
		binary.LittleEndian.PutUint16(buf[i*2:], u)
	}
	return buf // final unit stays zero: the terminator
}

func TestUTF16BytesToStringBounded(t *testing.T) {
	got, err := utf16BytesToString(utf16LE("héllo"))
	if err != nil || got != "héllo" {
		t.Fatalf("terminated buffer = %q, %v", got, err)
	}
	// Empty string: terminator only.
	got, err = utf16BytesToString([]byte{0, 0})
	if err != nil || got != "" {
		t.Fatalf("empty buffer = %q, %v", got, err)
	}
	// Unterminated within the allocation: error, no out-of-bounds scan.
	if _, err := utf16BytesToString([]byte{'a', 0, 'b', 0}); err == nil {
		t.Fatal("unterminated buffer decoded without error")
	}
	// Odd length.
	if _, err := utf16BytesToString([]byte{'a', 0, 'b'}); err == nil {
		t.Fatal("odd-length buffer decoded without error")
	}
	// Empty allocation has no terminator.
	if _, err := utf16BytesToString(nil); err == nil {
		t.Fatal("empty allocation decoded without error")
	}
}

func TestEncodeFileFilterListTextFilter(t *testing.T) {
	wide, err := encodeFileFilterList([]FileFilter{{Name: "Text", Pattern: "*.txt"}})
	if err != nil {
		t.Fatalf("encode filter: %v", err)
	}
	want := append(utf16.Encode([]rune("Text")), 0)
	want = append(want, utf16.Encode([]rune("*.txt"))...)
	want = append(want, 0, 0)
	if len(wide) != len(want) {
		t.Fatalf("filter units = %v, want %v (Text\\0*.txt\\0\\0)", wide, want)
	}
	for i := range want {
		if wide[i] != want[i] {
			t.Fatalf("filter units = %v, want %v", wide, want)
		}
	}
}

func TestEncodeClipboardTextRejectsNUL(t *testing.T) {
	if _, err := encodeClipboardText("bad\x00text"); err == nil {
		t.Fatal("NUL-containing clipboard text encoded without error")
	}
	if _, err := encodeClipboardText("fine"); err != nil {
		t.Fatalf("valid clipboard text: %v", err)
	}
}

func TestNewServedHTTPRequestCarriesHeadersAndBody(t *testing.T) {
	headers := parseCRLFHeaders("Content-Type: application/json\r\nX-Trace: abc\r\n")
	req, err := newServedHTTPRequest("POST", "app://gosx/echo", headers, []byte(`{"n":1}`))
	if err != nil {
		t.Fatalf("build request: %v", err)
	}
	if req.Method != "POST" {
		t.Fatalf("method = %q, want POST", req.Method)
	}
	if got := req.Header.Get("Content-Type"); got != "application/json" {
		t.Fatalf("content type = %q", got)
	}
	if got := req.Header.Get("X-Trace"); got != "abc" {
		t.Fatalf("x-trace = %q", got)
	}
	body, err := io.ReadAll(req.Body)
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != `{"n":1}` {
		t.Fatalf("body = %q, want the posted JSON", body)
	}
}

func TestDecodeTrayNotificationVersion4(t *testing.T) {
	packed := func(event uint32) uintptr {
		return uintptr(event)<<16 | 1 // icon ID 1 in the low word
	}
	if event, showMenu, handled := decodeTrayNotification(packed(wmLButtonUp), 1); !handled || event != TrayEventClick || showMenu {
		t.Fatalf("left click packed = %q/%v/%v", event, showMenu, handled)
	}
	if event, showMenu, handled := decodeTrayNotification(packed(wmRButtonUp), 1); !handled || event != TrayEventContext || !showMenu {
		t.Fatalf("right click packed = %q/%v/%v", event, showMenu, handled)
	}
	if event, _, handled := decodeTrayNotification(packed(wmContextMenu), 1); !handled || event != TrayEventContext {
		t.Fatalf("context menu packed = %q/%v", event, handled)
	}
	if event, _, handled := decodeTrayNotification(packed(ninSelect), 1); !handled || event != TrayEventClick {
		t.Fatalf("NIN_SELECT packed = %q/%v", event, handled)
	}
	// Another icon's notification is not ours.
	if _, _, handled := decodeTrayNotification(uintptr(wmLButtonUp)<<16|2, 1); handled {
		t.Fatal("notification for icon 2 handled as icon 1")
	}
}

func TestMenuCommandIDReclaimAcrossReplacements(t *testing.T) {
	app := &windowsApp{}
	clicks := 0
	// Replace a one-item menu far more times than the ID range
	// permits. Each cycle mirrors applyMenuBar: allocate the new
	// menu's IDs, retire the previous menu's, merge current actions.
	for i := 0; i < int(maxNativeCommandID-firstNativeCommandID)*2+100; i++ {
		app.mu.Lock()
		ids, err := app.allocateMenuCommandIDsLocked(1)
		if err != nil {
			app.mu.Unlock()
			t.Fatalf("replacement %d: %v", i, err)
		}
		oldIDs := app.menuBarCommandIDs
		app.menuBarCommandIDs = ids
		app.retireMenuCommandIDsLocked(oldIDs)
		id := ids[0]
		app.mergeMenuActionsLocked(map[uint16]func(){id: func() { clicks++ }})
		app.mu.Unlock()
	}
	app.mu.Lock()
	if len(app.menuActions) != 1 {
		t.Fatalf("retained callbacks = %d, want 1 (current menu only)", len(app.menuActions))
	}
	if app.nextNativeCommandID > firstNativeCommandID+2 {
		t.Fatalf("allocator advanced to %d despite reuse", app.nextNativeCommandID)
	}
	current := app.menuBarCommandIDs[0]
	app.mu.Unlock()
	if !app.handleMenuCommand(uintptr(current)) || clicks != 1 {
		t.Fatalf("dispatch to current item: clicks = %d, want 1", clicks)
	}
}

func TestFullscreenPreparesStateBeforeWindowCall(t *testing.T) {
	state := &fullscreenState{}
	prepareFullscreenTransition(0, state, false) // noop on inactive
	if state.active {
		t.Fatal("inactive state became active")
	}
	tr := prepareFullscreenTransition(0, state, true)
	if !state.active {
		t.Fatal("prepare did not publish the active snapshot")
	}
	if tr.noop || !tr.entering {
		t.Fatalf("transition = %+v, want an entering transition", tr)
	}
	// The snapshot is published before perform runs any Win32 call,
	// so a placement notification re-entering during perform can
	// read state instead of deadlocking on it.
	tr = prepareFullscreenTransition(0, state, false)
	if state.active {
		t.Fatal("exit prepare did not clear active")
	}
	if tr.noop || tr.entering {
		t.Fatalf("transition = %+v, want an exiting transition", tr)
	}
	// perform on a zero handle must simply return (Win32 no-ops).
	performFullscreenTransition(0, tr)
}

// TestSetClipboardInvalidTextPreservesExisting needs a real Windows
// clipboard; it skips where none is available (headless sessions).
func TestSetClipboardInvalidTextPreservesExisting(t *testing.T) {
	app := &windowsApp{}
	if err := app.SetClipboard("original contents"); err != nil {
		t.Skipf("clipboard unavailable: %v", err)
	}
	if err := app.SetClipboard("bad\x00text"); err == nil {
		t.Fatal("invalid replacement text accepted")
	}
	got, err := app.Clipboard()
	if err != nil {
		t.Fatalf("read clipboard back: %v", err)
	}
	if got != "original contents" {
		t.Fatalf("clipboard after invalid replacement = %q, want preserved original", got)
	}
}
