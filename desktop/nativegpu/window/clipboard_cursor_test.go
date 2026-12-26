package window

import (
	"sync"
	"testing"
)

func TestClipboardRoundTrip(t *testing.T) {
	prev := GetClipboard()
	defer SetClipboard(prev)

	cases := []string{
		"hello native browser",
		"unicode: 日本語 🚀 — GoSX",
		"line1\nline2\tindented",
		"",
	}
	for _, want := range cases {
		SetClipboard(want)
		if got := GetClipboard(); got != want {
			t.Fatalf("GetClipboard() = %q, want %q", got, want)
		}
	}

	hw := NewHeadless(Options{Width: 320, Height: 240})
	hw.SetClipboard("headless clipboard test")
	if got := hw.GetClipboard(); got != "headless clipboard test" {
		t.Fatalf("HeadlessWindow.GetClipboard() = %q, want %q", got, "headless clipboard test")
	}
}

func TestHeadlessCursorSetter(t *testing.T) {
	hw := NewHeadless(Options{Width: 320, Height: 240})
	var cs CursorSetter = hw

	if got := hw.LastCursor(); got != CursorDefault {
		t.Fatalf("initial LastCursor() = %v, want %v", got, CursorDefault)
	}
	shapes := []CursorShape{
		CursorPointer,
		CursorText,
		CursorGrab,
		CursorGrabbing,
		CursorColResize,
		CursorDefault,
	}
	for _, s := range shapes {
		cs.SetCursor(s)
		if got := hw.LastCursor(); got != s {
			t.Fatalf("LastCursor() after SetCursor(%v) = %v", s, got)
		}
	}

	hw.SetCursor(CursorPointer)
	_ = hw.Close()
	hw.SetCursor(CursorText)
	if got := hw.LastCursor(); got != CursorPointer {
		t.Fatalf("SetCursor after Close mutated LastCursor to %v, want %v", got, CursorPointer)
	}
}

func TestClipboardAndCursorConcurrency(t *testing.T) {
	hw := NewHeadless(Options{Width: 100, Height: 100})
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				hw.SetCursor(CursorShape((id + j) % 6))
				_ = hw.LastCursor()
				hw.SetClipboard("concurrent")
				_ = hw.GetClipboard()
			}
		}(i)
	}
	wg.Wait()
}
