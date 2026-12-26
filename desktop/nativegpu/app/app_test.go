package app

import (
	"testing"

	"m31labs.dev/gosx/desktop/nativegpu/displaylist"
	"m31labs.dev/gosx/desktop/nativegpu/input"
)

func TestRunHeadlessMaxFrames(t *testing.T) {
	var rendered int
	var lastW, lastH int
	var lastScale float32

	err := Run(Config{
		Title:          "Headless Smoke",
		Width:          320,
		Height:         200,
		Headless:       true,
		PreferSoftware: true,
		MaxFrames:      3,
		Render: func(w, h int, scale float32) displaylist.Frame {
			rendered++
			lastW, lastH, lastScale = w, h, scale
			b := displaylist.NewBuilder(w, h, scale, displaylist.RGBA(20, 24, 32, 255))
			b.FillRect(
				displaylist.Rect{X: 16, Y: 16, W: float32(w - 32), H: float32(h - 32)},
				displaylist.UniformRadius(8),
				displaylist.RGBA(59, 130, 246, 255),
				0,
				displaylist.Color{},
				displaylist.Gradient{},
			)
			b.DrawText(
				displaylist.Rect{X: 32, Y: 32, W: 200, H: 24},
				"GoSX Native GPU",
				"sans-serif",
				16,
				600,
				false, false, false,
				displaylist.RGBA(255, 255, 255, 255),
			)
			return b.Frame()
		},
		OnEvent: func(input.Event) bool {
			return false
		},
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if rendered != 3 {
		t.Fatalf("rendered %d frames, want 3", rendered)
	}
	if lastW != 320 || lastH != 200 {
		t.Fatalf("got size %dx%d, want 320x200", lastW, lastH)
	}
	if lastScale != 1 {
		t.Fatalf("got scale %v, want 1", lastScale)
	}
}

func TestRunHeadlessDefaultRenderAndSize(t *testing.T) {
	if err := Run(Config{
		Headless:       true,
		PreferSoftware: true,
		MaxFrames:      1,
	}); err != nil {
		t.Fatalf("Run with defaults failed: %v", err)
	}
}
