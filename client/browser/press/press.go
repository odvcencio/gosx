package press

import "math"

// DefaultSlack is how far, in CSS pixels, a pointer may drift between down and
// up and still count as a press of the control it went down on.
const DefaultSlack = 12

// DefaultEchoWindow is how long, in milliseconds, after a release acted that a
// click for the same control is taken as the browser's echo of that press.
const DefaultEchoWindow = 500

// Rect is a box in client (viewport) coordinates.
type Rect struct{ Left, Top, Right, Bottom float64 }

// Contains reports whether the point is inside the box, edges included.
func (r Rect) Contains(x, y float64) bool {
	return x >= r.Left && x <= r.Right && y >= r.Top && y <= r.Bottom
}

// Control is one pressable element as the tracker sees it.
type Control interface {
	// Key names the control across redraws. An empty key means the control has
	// no stable name and is never tracked.
	Key() string
	// Connected reports whether the control is still in the page. A control
	// that a redraw replaced is not.
	Connected() bool
	// Disabled reports whether the control ignores presses.
	Disabled() bool
	// Rect is the control's box in client coordinates.
	Rect() Rect
}

// Press is one action the tracker asks the app to take.
type Press struct {
	Key         string
	Control     Control // the element to act on (the replacement, after a redraw)
	Pointer     int     // pointer id; 0 for a click with no pointer record
	PointerType string  // "mouse", "touch", "pen" or ""
	X, Y        float64 // where the pointer was on release; 0, 0 for a click
	// Replaced is true when a redraw replaced the pressed element and the
	// release acted on its replacement. It is false for an action that came
	// from the browser's click.
	Replaced bool
}

// Config sets up a Tracker.
type Config struct {
	// Act is called once per action. Required.
	Act func(Press)
	// Find returns the control that now carries key, or nil. It is called on
	// release after a redraw. Required for a release to act.
	Find func(key string) Control
	// Slack is the drift allowed for a "still" pointer; 0 means DefaultSlack,
	// negative means none.
	Slack float64
	// EchoWindow is in milliseconds; 0 means DefaultEchoWindow.
	EchoWindow float64
	// Now returns the time in milliseconds. It is needed only for echo
	// suppression; nil means the window never expires on its own and an echo
	// is dropped by the next Down or Click.
	Now func() float64
}

type held struct {
	key         string
	control     Control
	pointerType string
	x, y        float64
}

type echo struct {
	key string
	at  float64
}

// Tracker follows presses by control key. It is not safe for concurrent use;
// call it from the one goroutine that handles input events.
type Tracker struct {
	cfg   Config
	down  map[int]held
	echos []echo
}

// NewTracker returns a Tracker for cfg.
func NewTracker(cfg Config) *Tracker {
	if cfg.Slack == 0 {
		cfg.Slack = DefaultSlack
	}
	if cfg.EchoWindow == 0 {
		cfg.EchoWindow = DefaultEchoWindow
	}
	return &Tracker{cfg: cfg, down: map[int]held{}}
}

// Active returns how many pointers are down on a control.
func (t *Tracker) Active() int { return len(t.down) }

// Down records that pointer went down at (x, y) on c. A nil, disabled or
// unnamed control clears any press that pointer had.
func (t *Tracker) Down(pointer int, c Control, pointerType string, x, y float64) {
	delete(t.down, pointer)
	if t.cfg.Now == nil {
		t.echos = t.echos[:0] // with no clock an echo cannot expire
	}
	if c == nil || c.Disabled() || c.Key() == "" {
		return
	}
	t.down[pointer] = held{key: c.Key(), control: c, pointerType: pointerType, x: x, y: y}
}

// Cancel drops the press of pointer (a scroll, a lost pointer).
func (t *Tracker) Cancel(pointer int) { delete(t.down, pointer) }

// Reset drops every press and every pending echo.
func (t *Tracker) Reset() {
	clear(t.down)
	t.echos = t.echos[:0]
}

// Up ends the press of pointer, released at (x, y), and reports whether it
// acted. It acts only when a redraw replaced the pressed element.
func (t *Tracker) Up(pointer int, x, y float64) bool {
	h, ok := t.down[pointer]
	if !ok {
		return false
	}
	delete(t.down, pointer)
	if h.control.Connected() || t.cfg.Find == nil {
		return false // the browser's own click follows
	}
	c := t.cfg.Find(h.key)
	if c == nil || c.Disabled() {
		return false
	}
	still := math.Hypot(x-h.x, y-h.y) <= max(t.cfg.Slack, 0)
	if !still && !c.Rect().Contains(x, y) {
		return false
	}
	t.echos = append(t.pruned(), echo{h.key, t.now()})
	if t.cfg.Act != nil {
		t.cfg.Act(Press{Key: h.key, Control: c, Pointer: pointer, PointerType: h.pointerType, X: x, Y: y, Replaced: true})
	}
	return true
}

// Click handles the browser's click on c and reports whether it acted. A click
// that echoes a press Up has just acted on is dropped.
func (t *Tracker) Click(c Control, pointerType string) bool {
	if c == nil || c.Disabled() || c.Key() == "" {
		return false
	}
	key := c.Key()
	live := t.pruned()
	for i, e := range live {
		if e.key == key {
			t.echos = append(live[:i:i], live[i+1:]...)
			return false
		}
	}
	t.echos = live
	if t.cfg.Act != nil {
		t.cfg.Act(Press{Key: key, Control: c, PointerType: pointerType})
	}
	return true
}

func (t *Tracker) now() float64 {
	if t.cfg.Now == nil {
		return 0
	}
	return t.cfg.Now()
}

// pruned drops echoes older than the window.
func (t *Tracker) pruned() []echo {
	if t.cfg.Now == nil {
		return t.echos
	}
	now := t.cfg.Now()
	live := t.echos[:0]
	for _, e := range t.echos {
		if now-e.at <= t.cfg.EchoWindow {
			live = append(live, e)
		}
	}
	return live
}
