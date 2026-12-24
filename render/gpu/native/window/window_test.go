package window

import "testing"

func TestOpenRejectsAnEmptySize(t *testing.T) {
	for _, options := range []Options{{Width: 0, Height: 10}, {Width: 10, Height: -1}} {
		if w, err := Open(options); err == nil {
			w.Close()
			t.Errorf("Open(%dx%d) succeeded", options.Width, options.Height)
		}
	}
}

func TestResizeRejectsAnEmptySize(t *testing.T) {
	for _, size := range [][2]int{{0, 10}, {10, -1}} {
		// The size is checked before the system window, which this one lacks.
		if err := new(Window).Resize(size[0], size[1]); err == nil {
			t.Errorf("Resize(%d, %d) succeeded", size[0], size[1])
		}
	}
}
