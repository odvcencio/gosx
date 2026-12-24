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
