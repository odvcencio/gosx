package press

import "m31labs.dev/gosx/client/browser"

// Options configure Bind.
type Options struct {
	// Root is the element that holds the controls. It must outlive the
	// redraws: when the app rewrites the controls' markup, rewrite the inside
	// of Root, not Root itself. Required.
	Root browser.Element
	// Attrs names the attributes that identify a control, in priority order,
	// for example "data-group", "data-call", "data-control". A control's key
	// is the first of them it carries, with its value. A control that carries
	// none is not tracked. Required.
	Attrs []string
	// Selector picks the pressable element under the pointer; "button" when
	// empty.
	Selector string
	// Act is called once per press, for a click or for a release that acts on
	// a redrawn control. Required.
	Act func(Press)
	// Slack and EchoWindow are as in Config.
	Slack, EchoWindow float64
}

// Binding is a live DOM binding. Dispose removes its listeners.
type Binding struct {
	tracker   *Tracker
	listeners []*browser.Listener
}

// Tracker returns the tracker the binding feeds, for tests and inspection.
func (b *Binding) Tracker() *Tracker {
	if b == nil {
		return nil
	}
	return b.tracker
}

// Dispose removes the listeners and drops any press in progress.
func (b *Binding) Dispose() {
	if b == nil {
		return
	}
	for _, l := range b.listeners {
		l.Dispose()
	}
	b.listeners = nil
	b.tracker.Reset()
}

// domControl adapts a DOM element to Control.
type domControl struct {
	el  browser.Element
	key string
}

func (c domControl) Key() string     { return c.key }
func (c domControl) Connected() bool { return c.el.Connected() }
func (c domControl) Disabled() bool  { return c.el.Disabled() }
func (c domControl) Rect() Rect {
	r := c.el.Rect()
	return Rect{Left: r.Left, Top: r.Top, Right: r.Right, Bottom: r.Bottom}
}

// Element returns the DOM element p acted on: for a release after a redraw,
// the replacement element. It returns false when the press did not come from a
// Bind (the Control is not a DOM control) or the element is invalid.
func (p Press) Element() (browser.Element, bool) {
	c, ok := p.Control.(domControl)
	if !ok || !c.el.Valid() {
		return browser.Element{}, false
	}
	return c.el, true
}

// KeyOf returns the key of el: the first of attrs it carries, as
// "attr=value", or "" when it carries none.
func KeyOf(el browser.Element, attrs []string) string {
	if !el.Valid() {
		return ""
	}
	for _, a := range attrs {
		if el.HasAttr(a) {
			return a + "=" + el.Attr(a)
		}
	}
	return ""
}

// Bind listens for pointer and click events and acts on presses of the
// controls under opts.Root by stable key. It listens for pointer down, up and
// cancel on the window in the capture phase, so a release still arrives after
// the pressed element left the page, and for click on Root. On a build that is
// not js/wasm the listeners do nothing.
//
// The binding never captures the pointer. A touch pointer is captured by the
// browser to the element it went down on, and when a redraw removes that
// element the pointer events go on to the document, where the binding hears
// them.
func Bind(opts Options) *Binding {
	sel := opts.Selector
	if sel == "" {
		sel = "button"
	}
	root, attrs := opts.Root, opts.Attrs
	control := func(target browser.Element) Control {
		b := target.Closest(sel)
		if !b.Valid() || !root.Contains(b) {
			return nil
		}
		if k := KeyOf(b, attrs); k != "" {
			return domControl{el: b, key: k}
		}
		return nil
	}
	b := &Binding{}
	b.tracker = NewTracker(Config{
		Act: opts.Act,
		Find: func(key string) Control {
			all := root.QueryAll(sel)
			for i := 0; i < all.Len(); i++ {
				if el := all.At(i); KeyOf(el, attrs) == key {
					return domControl{el: el, key: key}
				}
			}
			return nil
		},
		Slack:      opts.Slack,
		EchoWindow: opts.EchoWindow,
		Now:        browser.Now,
	})
	capture := browser.ListenerOptions{Capture: true}
	w := browser.Window()
	b.listeners = []*browser.Listener{
		w.On("pointerdown", func(e browser.Event) {
			b.tracker.Down(e.PointerID(), control(e.Target()), e.PointerType(), e.ClientX(), e.ClientY())
		}, capture),
		w.On("pointerup", func(e browser.Event) {
			b.tracker.Up(e.PointerID(), e.ClientX(), e.ClientY())
		}, capture),
		w.On("pointercancel", func(e browser.Event) { b.tracker.Cancel(e.PointerID()) }, capture),
		root.On("click", func(e browser.Event) {
			if c := control(e.Target()); c != nil {
				b.tracker.Click(c, e.PointerType())
			}
		}),
	}
	return b
}
