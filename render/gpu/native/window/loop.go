//go:build (windows || (linux && !android) || (darwin && !ios)) && (amd64 || arm64)

package window

import "fmt"

func checkSize(width, height int) error {
	if width <= 0 || height <= 0 {
		return fmt.Errorf("window: size %dx%d must be positive", width, height)
	}
	return nil
}

// step runs the posted functions, then draws if a frame is due. It reports
// whether Run should return.
func (w *Window) step() (done bool, err error) {
	w.mu.Lock()
	posted := w.posted
	w.posted = nil
	w.mu.Unlock()
	for _, fn := range posted {
		fn()
	}

	width, height, visible := w.drawable()
	w.mu.Lock()
	done = w.quit
	draw := w.dirty && visible && width > 0 && height > 0 && !done
	if draw {
		w.dirty = false
	}
	w.mu.Unlock()
	if draw && w.options.Draw != nil {
		err = w.options.Draw(width, height)
	}
	return done || err != nil, err
}

// idle reports whether the event loop may sleep until something happens.
func (w *Window) idle() bool {
	_, _, visible := w.drawable()
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.posted) == 0 && !w.quit && !(w.dirty && visible)
}
