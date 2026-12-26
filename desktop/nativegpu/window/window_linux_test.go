//go:build linux && (amd64 || arm64)

package window

import (
	"encoding/binary"
	"errors"
	"os"
	"testing"

	"m31labs.dev/gosx/desktop/nativegpu/input"
)

func putI32(ev *xEventBuf, off int, v int32) {
	binary.LittleEndian.PutUint32(ev.bytes()[off:off+4], uint32(v))
}

func putU32(ev *xEventBuf, off int, v uint32) {
	binary.LittleEndian.PutUint32(ev.bytes()[off:off+4], v)
}

func putU64(ev *xEventBuf, off int, v uint64) {
	binary.LittleEndian.PutUint64(ev.bytes()[off:off+8], v)
}

func TestTranslateXEventAllTypes(t *testing.T) {
	const (
		wmProtocols uint64 = 100
		wmDelete    uint64 = 200
	)

	t.Run("ConfigureNotify", func(t *testing.T) {
		var ev xEventBuf
		putI32(&ev, xOffType, xEventConfigureNotify)
		putI32(&ev, xOffCfgWidth, 1024)
		putI32(&ev, xOffCfgHeight, 768)
		got, w, h := translateXEvent(&ev, wmProtocols, wmDelete, nil)
		if w != 1024 || h != 768 || len(got) != 1 || got[0].Kind != input.EventResize {
			t.Fatalf("got=(%+v, %d, %d), want resize 1024x768", got, w, h)
		}
	})

	t.Run("Expose", func(t *testing.T) {
		var ev xEventBuf
		putI32(&ev, xOffType, xEventExpose)
		got, _, _ := translateXEvent(&ev, wmProtocols, wmDelete, nil)
		if len(got) != 1 || got[0].Kind != input.EventRedraw {
			t.Fatalf("got=%+v, want EventRedraw", got)
		}
	})

	t.Run("MotionNotify", func(t *testing.T) {
		var ev xEventBuf
		putI32(&ev, xOffType, xEventMotionNotify)
		putI32(&ev, xOffPtrX, 42)
		putI32(&ev, xOffPtrY, 99)
		putU32(&ev, xOffState, xShiftMask|xControlMask)
		got, _, _ := translateXEvent(&ev, wmProtocols, wmDelete, nil)
		if len(got) != 1 || got[0].Kind != input.EventMouseMove || got[0].X != 42 || got[0].Y != 99 || !got[0].Mods.Shift || !got[0].Mods.Ctrl {
			t.Fatalf("got=%+v, want mouse move (42,99) with Shift+Ctrl", got)
		}
	})

	t.Run("ButtonsAndWheel", func(t *testing.T) {
		cases := []struct {
			evType int32
			btn    uint32
			want   int
			kind   input.EventKind
			button input.MouseButton
			dx, dy float32
		}{
			{xEventButtonPress, xButton1, 1, input.EventMouseDown, input.ButtonLeft, 0, 0},
			{xEventButtonRelease, xButton2, 1, input.EventMouseUp, input.ButtonMiddle, 0, 0},
			{xEventButtonPress, xButton3, 1, input.EventMouseDown, input.ButtonRight, 0, 0},
			{xEventButtonPress, xButton4, 1, input.EventMouseWheel, input.ButtonNone, 0, -1},
			{xEventButtonPress, xButton5, 1, input.EventMouseWheel, input.ButtonNone, 0, 1},
			{xEventButtonPress, xButton6, 1, input.EventMouseWheel, input.ButtonNone, -1, 0},
			{xEventButtonPress, xButton7, 1, input.EventMouseWheel, input.ButtonNone, 1, 0},
			{xEventButtonRelease, xButton4, 0, 0, 0, 0, 0},
			{xEventButtonRelease, xButton5, 0, 0, 0, 0, 0},
		}
		for _, tc := range cases {
			var ev xEventBuf
			putI32(&ev, xOffType, tc.evType)
			putI32(&ev, xOffPtrX, 10)
			putI32(&ev, xOffPtrY, 20)
			putU32(&ev, xOffDetail, tc.btn)
			got, _, _ := translateXEvent(&ev, wmProtocols, wmDelete, nil)
			if len(got) != tc.want {
				t.Fatalf("btn=%d type=%d: len=%d, want %d", tc.btn, tc.evType, len(got), tc.want)
			}
			if tc.want == 1 {
				g := got[0]
				if g.Kind != tc.kind || g.Button != tc.button || g.DeltaX != tc.dx || g.DeltaY != tc.dy {
					t.Fatalf("btn=%d type=%d: got=%+v, want kind=%v btn=%v dx=%v dy=%v",
						tc.btn, tc.evType, g, tc.kind, tc.button, tc.dx, tc.dy)
				}
			}
		}
	})

	t.Run("KeyPressAndRelease", func(t *testing.T) {
		var ev xEventBuf
		putI32(&ev, xOffType, xEventKeyPress)
		putU32(&ev, xOffDetail, 38)
		got, _, _ := translateXEvent(&ev, wmProtocols, wmDelete, func(*xEventBuf) (uint64, string) {
			return uint64('a'), "a"
		})
		if len(got) != 2 || got[0].Kind != input.EventKeyDown || got[0].Key != "a" ||
			got[1].Kind != input.EventTextInput || got[1].Text != "a" {
			t.Fatalf("got=%+v, want KeyDown('a') + TextInput('a')", got)
		}

		// Ctrl+a should emit KeyDown without TextInput.
		putU32(&ev, xOffState, xControlMask)
		got, _, _ = translateXEvent(&ev, wmProtocols, wmDelete, func(*xEventBuf) (uint64, string) {
			return uint64('a'), "\x01"
		})
		if len(got) != 1 || got[0].Kind != input.EventKeyDown || got[0].Key != "a" || !got[0].Mods.Ctrl {
			t.Fatalf("Ctrl+a got=%+v, want single KeyDown('a') with Ctrl", got)
		}

		// Special key release.
		putI32(&ev, xOffType, xEventKeyRelease)
		putU32(&ev, xOffState, 0)
		got, _, _ = translateXEvent(&ev, wmProtocols, wmDelete, func(*xEventBuf) (uint64, string) {
			return xkReturn, "\r"
		})
		if len(got) != 1 || got[0].Kind != input.EventKeyUp || got[0].Key != "Enter" {
			t.Fatalf("Return release got=%+v, want KeyUp('Enter')", got)
		}
	})

	t.Run("NavigationFunctionAndModifierFallbacks", func(t *testing.T) {
		keysymCases := []struct {
			name string
			ks   uint64
			want string
		}{
			{"Backspace", xkBackSpace, "Backspace"},
			{"Return", xkReturn, "Enter"},
			{"KPEnter", xkKPEnter, "Enter"},
			{"Escape", xkEscape, "Escape"},
			{"Tab", xkTab, "Tab"},
			{"ISOLeftTab", xkISOLeftTab, "Tab"},
			{"Delete", xkDelete, "Delete"},
			{"KPDelete", xkKPDelete, "Delete"},
			{"Left", xkLeft, "ArrowLeft"},
			{"Right", xkRight, "ArrowRight"},
			{"Up", xkUp, "ArrowUp"},
			{"Down", xkDown, "ArrowDown"},
			{"Home", xkHome, "Home"},
			{"End", xkEnd, "End"},
			{"PageUp", xkPageUp, "PageUp"},
			{"PageDown", xkPageDown, "PageDown"},
			{"F9", xkF9, "F9"},
			{"F12", xkF12, "F12"},
		}
		for _, tc := range keysymCases {
			var ev xEventBuf
			putI32(&ev, xOffType, xEventKeyPress)
			putU32(&ev, xOffState, 0)
			putU32(&ev, xOffDetail, 0)
			got, _, _ := translateXEvent(&ev, wmProtocols, wmDelete, func(*xEventBuf) (uint64, string) {
				return tc.ks, ""
			})
			if len(got) != 1 || got[0].Kind != input.EventKeyDown || got[0].Key != tc.want {
				t.Fatalf("keysym %s: got=%+v, want KeyDown(%q)", tc.name, got, tc.want)
			}
		}

		// XLookupKeysym fallback when XLookupString returns NoSymbol (0).
		var ev xEventBuf
		putI32(&ev, xOffType, xEventKeyPress)
		putU32(&ev, xOffState, xMod1Mask)
		putU32(&ev, xOffDetail, 0)
		got, _, _ := translateXEventWithFallback(
			&ev, wmProtocols, wmDelete,
			func(*xEventBuf) (uint64, string) { return 0, "" },
			func(*xEventBuf, int32) uint64 { return xkLeft },
		)
		if len(got) != 1 || got[0].Key != "ArrowLeft" || !got[0].Mods.Alt {
			t.Fatalf("Alt+Left fallback: got=%+v, want ArrowLeft+Alt", got)
		}

		// Evdev+8 keycode fallback when both lookups return 0.
		evdevCases := []struct {
			code uint32
			want string
		}{
			{9, "Escape"},
			{22, "Backspace"},
			{23, "Tab"},
			{36, "Enter"},
			{75, "F9"},
			{96, "F12"},
			{110, "Home"},
			{111, "ArrowUp"},
			{112, "PageUp"},
			{113, "ArrowLeft"},
			{114, "ArrowRight"},
			{115, "End"},
			{116, "ArrowDown"},
			{117, "PageDown"},
			{119, "Delete"},
		}
		for _, tc := range evdevCases {
			putI32(&ev, xOffType, xEventKeyPress)
			putU32(&ev, xOffState, 0)
			putU32(&ev, xOffDetail, tc.code)
			got, _, _ := translateXEvent(&ev, wmProtocols, wmDelete, nil)
			if len(got) != 1 || got[0].Key != tc.want {
				t.Fatalf("keycode %d: got=%+v, want %q", tc.code, got, tc.want)
			}
		}

		// Ctrl+letter chords via control byte, control keysym, and uppercase keysym.
		ctrlCases := []struct {
			name  string
			state uint32
			code  uint32
			ks    uint64
			text  string
			want  string
		}{
			{"Ctrl+l control byte", xControlMask, 46, 0, "\x0c", "l"},
			{"Ctrl+t control keysym", xControlMask, 28, 0x14, "", "t"},
			{"Ctrl+R uppercase keysym", xControlMask, 27, uint64('R'), "", "r"},
			{"Ctrl+Shift+T keeps T", xControlMask | xShiftMask, 28, uint64('T'), "", "T"},
			{"Ctrl+Tab stays Tab", xControlMask, 23, 0, "\t", "Tab"},
			{"Ctrl+Backspace stays Backspace", xControlMask, 22, 0, "\b", "Backspace"},
			{"Ctrl+Enter stays Enter", xControlMask, 36, 0, "\r", "Enter"},
		}
		for _, tc := range ctrlCases {
			putI32(&ev, xOffType, xEventKeyPress)
			putU32(&ev, xOffState, tc.state)
			putU32(&ev, xOffDetail, tc.code)
			got, _, _ := translateXEvent(&ev, wmProtocols, wmDelete, func(*xEventBuf) (uint64, string) {
				return tc.ks, tc.text
			})
			if len(got) != 1 || got[0].Kind != input.EventKeyDown || got[0].Key != tc.want || !got[0].Mods.Ctrl {
				t.Fatalf("%s: got=%+v, want single KeyDown(%q) with Ctrl", tc.name, got, tc.want)
			}
		}

		// Shift+Tab carries Shift modifier and no TextInput.
		putI32(&ev, xOffType, xEventKeyPress)
		putU32(&ev, xOffState, xShiftMask)
		putU32(&ev, xOffDetail, 23)
		got, _, _ = translateXEvent(&ev, wmProtocols, wmDelete, func(*xEventBuf) (uint64, string) {
			return xkISOLeftTab, ""
		})
		if len(got) != 1 || got[0].Key != "Tab" || !got[0].Mods.Shift {
			t.Fatalf("Shift+Tab: got=%+v, want single KeyDown('Tab') with Shift", got)
		}
	})

	t.Run("FocusInOut", func(t *testing.T) {
		var ev xEventBuf
		putI32(&ev, xOffType, xEventFocusIn)
		got, _, _ := translateXEvent(&ev, wmProtocols, wmDelete, nil)
		if len(got) != 1 || got[0].Kind != input.EventFocus || !got[0].Focused {
			t.Fatalf("FocusIn got=%+v", got)
		}
		putI32(&ev, xOffType, xEventFocusOut)
		got, _, _ = translateXEvent(&ev, wmProtocols, wmDelete, nil)
		if len(got) != 1 || got[0].Kind != input.EventFocus || got[0].Focused {
			t.Fatalf("FocusOut got=%+v", got)
		}
	})

	t.Run("ClientMessageWMDeleteWindow", func(t *testing.T) {
		var ev xEventBuf
		putI32(&ev, xOffType, xEventClientMessage)
		putU64(&ev, xOffCMMessageType, wmProtocols)
		putI32(&ev, xOffCMFormat, 32)
		putU64(&ev, xOffCMDataL0, wmDelete)
		got, _, _ := translateXEvent(&ev, wmProtocols, wmDelete, nil)
		if len(got) != 1 || got[0].Kind != input.EventClose {
			t.Fatalf("WM_DELETE_WINDOW got=%+v, want EventClose", got)
		}

		// Non-matching atom must be ignored.
		putU64(&ev, xOffCMDataL0, 999)
		got, _, _ = translateXEvent(&ev, wmProtocols, wmDelete, nil)
		if len(got) != 0 {
			t.Fatalf("non-matching ClientMessage got=%+v, want empty", got)
		}
	})
}

func TestLinuxOpenMissingDISPLAY(t *testing.T) {
	t.Setenv("DISPLAY", "")
	win, err := Open(Options{Title: "Should Fail", Width: 320, Height: 240})
	if err == nil {
		_ = win.Close()
		t.Fatal("Open() with empty DISPLAY succeeded, want error")
	}
}

func TestLinuxX11OpenPollClose(t *testing.T) {
	if os.Getenv("DISPLAY") == "" {
		t.Skip("DISPLAY is unset; skipping live X11 smoke test")
	}

	win, err := Open(Options{
		Title:  "GoSX Native App Window Smoke Test",
		Width:  640,
		Height: 400,
	})
	if err != nil {
		t.Skipf("X11 open failed (headless environment?): %v", err)
	}

	st, ok := win.SurfaceTarget()
	if !ok {
		_ = win.Close()
		t.Fatal("SurfaceTarget() ok = false on live X11 window")
	}
	_ = st

	nh := win.NativeHandle()
	if nh.Kind != "xlib" || nh.Display == 0 || nh.Window == 0 {
		_ = win.Close()
		t.Fatalf("NativeHandle() = %+v, want Kind=xlib with non-zero Display and Window", nh)
	}

	win.Title("GoSX Window Updated")
	w, h := win.Size()
	if w <= 0 || h <= 0 {
		_ = win.Close()
		t.Fatalf("Size() = (%d, %d), want positive dimensions", w, h)
	}
	if s := win.Scale(); s <= 0 {
		_ = win.Close()
		t.Fatalf("Scale() = %v, want > 0", s)
	}

	evs := win.PollEvents()
	t.Logf("live X11 handle=%+v size=%dx%d scale=%.2f initialEvents=%d", nh, w, h, win.Scale(), len(evs))

	if err := win.Close(); err != nil {
		t.Fatalf("Close() failed: %v", err)
	}
	if _, ok := win.SurfaceTarget(); ok {
		t.Fatal("SurfaceTarget() ok = true after Close()")
	}
	if err := win.Close(); err != nil {
		t.Fatalf("second Close() failed: %v", err)
	}
}

func TestCursorShapeToX11(t *testing.T) {
	cases := map[CursorShape]uint32{
		CursorDefault:   xcLeftPtr,
		CursorPointer:   xcHand2,
		CursorText:      xcXterm,
		CursorGrab:      xcHand1,
		CursorGrabbing:  xcFleur,
		CursorColResize: xcSBHDoubleArrow,
	}
	for shape, want := range cases {
		if got := cursorShapeToX11(shape); got != want {
			t.Fatalf("cursorShapeToX11(%v) = %d, want %d", shape, got, want)
		}
	}
}

func TestLinuxClipboardToolSelection(t *testing.T) {
	fakeLook := func(avail map[string]string) func(string) (string, error) {
		return func(name string) (string, error) {
			if p, ok := avail[name]; ok {
				return p, nil
			}
			return "", errors.New("not found")
		}
	}

	// Prefer Wayland wl-copy/wl-paste when WAYLAND_DISPLAY is set.
	all := fakeLook(map[string]string{
		"wl-copy":  "/usr/bin/wl-copy",
		"wl-paste": "/usr/bin/wl-paste",
		"xclip":    "/usr/bin/xclip",
		"xsel":     "/usr/bin/xsel",
	})
	if bin, _ := linuxClipboardTool("wayland-0", ":0", all, true); bin != "/usr/bin/wl-copy" {
		t.Fatalf("wayland write bin = %q, want /usr/bin/wl-copy", bin)
	}
	if bin, args := linuxClipboardTool("wayland-0", ":0", all, false); bin != "/usr/bin/wl-paste" || len(args) != 1 || args[0] != "--no-newline" {
		t.Fatalf("wayland read = (%q, %v), want wl-paste --no-newline", bin, args)
	}

	// Fall back to xclip on X11.
	if bin, args := linuxClipboardTool("", ":0", all, true); bin != "/usr/bin/xclip" || len(args) != 2 {
		t.Fatalf("x11 write xclip = (%q, %v)", bin, args)
	}
	if bin, args := linuxClipboardTool("", ":0", all, false); bin != "/usr/bin/xclip" || len(args) != 3 {
		t.Fatalf("x11 read xclip = (%q, %v)", bin, args)
	}

	// Fall back to xsel if xclip is absent.
	onlyXsel := fakeLook(map[string]string{"xsel": "/usr/bin/xsel"})
	if bin, args := linuxClipboardTool("", ":0", onlyXsel, true); bin != "/usr/bin/xsel" || len(args) != 2 {
		t.Fatalf("x11 write xsel = (%q, %v)", bin, args)
	}
	if bin, args := linuxClipboardTool("", ":0", onlyXsel, false); bin != "/usr/bin/xsel" || len(args) != 2 {
		t.Fatalf("x11 read xsel = (%q, %v)", bin, args)
	}

	// Headless / no tools -> empty bin (triggers in-process fallback).
	none := fakeLook(nil)
	if bin, _ := linuxClipboardTool("wayland-0", ":0", none, true); bin != "" {
		t.Fatalf("expected empty bin when no tools installed, got %q", bin)
	}
	if bin, _ := linuxClipboardTool("", "", all, false); bin != "" {
		t.Fatalf("expected empty bin when no display env set, got %q", bin)
	}
}
