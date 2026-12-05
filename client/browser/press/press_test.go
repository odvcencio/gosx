package press

import "testing"

type fakeControl struct {
	key       string
	connected bool
	disabled  bool
	rect      Rect
}

func (c *fakeControl) Key() string     { return c.key }
func (c *fakeControl) Connected() bool { return c.connected }
func (c *fakeControl) Disabled() bool  { return c.disabled }
func (c *fakeControl) Rect() Rect      { return c.rect }

// page is a fake panel: redraw replaces every control with a new one of the
// same key, the way a markup rewrite does.
type page struct {
	controls map[string]*fakeControl
	acts     []Press
	now      float64
	tr       *Tracker
}

func newPage(keys ...string) *page {
	p := &page{controls: map[string]*fakeControl{}}
	for i, k := range keys {
		p.controls[k] = &fakeControl{key: k, connected: true, rect: Rect{float64(i * 100), 0, float64(i*100 + 80), 50}}
	}
	p.tr = NewTracker(Config{
		Act: func(pr Press) { p.acts = append(p.acts, pr) },
		Find: func(k string) Control {
			if c := p.controls[k]; c != nil {
				return c
			}
			return nil
		},
		Now: func() float64 { return p.now },
	})
	return p
}

func (p *page) redraw() {
	for k, old := range p.controls {
		old.connected = false
		n := *old
		n.connected = true
		p.controls[k] = &n
	}
}

func TestRedrawBetweenDownAndUpActsOnReplacement(t *testing.T) {
	p := newPage("snap")
	old := p.controls["snap"]
	p.tr.Down(1, old, "touch", 10, 10)
	p.redraw()
	if !p.tr.Up(1, 12, 11) {
		t.Fatal("release over the redrawn control did not act")
	}
	if len(p.acts) != 1 || p.acts[0].Control != Control(p.controls["snap"]) || !p.acts[0].Replaced || p.acts[0].PointerType != "touch" {
		t.Fatalf("acts = %+v", p.acts)
	}
	// The browser may still send a click for it: not a second action.
	p.now += 20
	if p.tr.Click(p.controls["snap"], "touch") || len(p.acts) != 1 {
		t.Fatalf("echo click acted: %+v", p.acts)
	}
	// A later, real click acts.
	if !p.tr.Click(p.controls["snap"], "mouse") || len(p.acts) != 2 {
		t.Fatalf("a later click did not act: %+v", p.acts)
	}
}

func TestEchoExpires(t *testing.T) {
	p := newPage("snap")
	p.tr.Down(1, p.controls["snap"], "mouse", 10, 10)
	p.redraw()
	p.tr.Up(1, 10, 10)
	p.now += DefaultEchoWindow + 1
	if !p.tr.Click(p.controls["snap"], "mouse") {
		t.Fatal("a click after the echo window was dropped")
	}
}

func TestNoRedrawActsExactlyOnce(t *testing.T) {
	p := newPage("snap")
	c := p.controls["snap"]
	p.tr.Down(1, c, "mouse", 10, 10)
	if p.tr.Up(1, 10, 10) {
		t.Fatal("release acted although the element survived")
	}
	if !p.tr.Click(c, "mouse") {
		t.Fatal("the click did not act")
	}
	if len(p.acts) != 1 || p.acts[0].Replaced {
		t.Fatalf("acts = %+v", p.acts)
	}
}

func TestReleaseElsewhereDoesNothing(t *testing.T) {
	p := newPage("snap", "kick")
	p.tr.Down(1, p.controls["snap"], "mouse", 10, 10)
	p.redraw()
	// Far from the start and off the replacement (it spans x 0..80).
	if p.tr.Up(1, 500, 400) || len(p.acts) != 0 {
		t.Fatalf("release elsewhere acted: %+v", p.acts)
	}
	if p.tr.Active() != 0 {
		t.Fatal("press still active after release")
	}
}

func TestDriftOntoReplacementActs(t *testing.T) {
	p := newPage("snap")
	p.tr.Down(1, p.controls["snap"], "mouse", 10, 10)
	p.redraw()
	if !p.tr.Up(1, 70, 40) { // moved 50 px, but still on the new button
		t.Fatal("release on the replacement did not act")
	}
}

func TestCancelDropsPress(t *testing.T) {
	p := newPage("snap")
	p.tr.Down(1, p.controls["snap"], "touch", 10, 10)
	p.redraw()
	p.tr.Cancel(1)
	if p.tr.Up(1, 10, 10) || len(p.acts) != 0 {
		t.Fatalf("a cancelled press acted: %+v", p.acts)
	}
}

func TestTwoPointersAreIndependent(t *testing.T) {
	p := newPage("snap", "kick")
	p.tr.Down(1, p.controls["snap"], "touch", 10, 10)
	p.tr.Down(2, p.controls["kick"], "touch", 110, 10)
	p.redraw()
	p.tr.Cancel(2)
	if !p.tr.Up(1, 10, 10) {
		t.Fatal("pointer 1 lost its press when pointer 2 cancelled")
	}
	if p.tr.Up(2, 110, 10) {
		t.Fatal("cancelled pointer 2 acted")
	}
	if len(p.acts) != 1 || p.acts[0].Key != "snap" {
		t.Fatalf("acts = %+v", p.acts)
	}

	// Both released after a redraw: both act, and both echoes are dropped.
	p.acts = nil
	p.tr.Down(1, p.controls["snap"], "touch", 10, 10)
	p.tr.Down(2, p.controls["kick"], "touch", 110, 10)
	p.redraw()
	p.tr.Up(2, 110, 10)
	p.tr.Up(1, 10, 10)
	p.tr.Click(p.controls["snap"], "touch")
	p.tr.Click(p.controls["kick"], "touch")
	if len(p.acts) != 2 {
		t.Fatalf("want 2 actions, got %+v", p.acts)
	}
}

func TestDownOnNothingClearsThatPointer(t *testing.T) {
	p := newPage("snap")
	p.tr.Down(1, p.controls["snap"], "mouse", 10, 10)
	p.redraw()
	p.tr.Down(1, nil, "mouse", 300, 300) // another press elsewhere
	if p.tr.Up(1, 10, 10) {
		t.Fatal("a press that moved to empty space still acted")
	}
}

func TestDisabledAndUnnamedAreIgnored(t *testing.T) {
	p := newPage("snap")
	p.controls["snap"].disabled = true
	p.tr.Down(1, p.controls["snap"], "mouse", 1, 1)
	p.tr.Down(2, &fakeControl{connected: true}, "mouse", 1, 1)
	if p.tr.Active() != 0 {
		t.Fatalf("active = %d", p.tr.Active())
	}
	if p.tr.Click(p.controls["snap"], "mouse") {
		t.Fatal("clicked a disabled control")
	}
	// A replacement that is disabled does not act.
	p2 := newPage("snap")
	p2.tr.Down(1, p2.controls["snap"], "mouse", 1, 1)
	p2.redraw()
	p2.controls["snap"].disabled = true
	if p2.tr.Up(1, 1, 1) {
		t.Fatal("acted on a disabled replacement")
	}
}

func TestControlGoneForGood(t *testing.T) {
	p := newPage("snap")
	p.tr.Down(1, p.controls["snap"], "mouse", 1, 1)
	p.controls["snap"].connected = false
	delete(p.controls, "snap")
	if p.tr.Up(1, 1, 1) || len(p.acts) != 0 {
		t.Fatal("acted with no control left")
	}
}

func TestElementIsFalseForANonDOMControl(t *testing.T) {
	if _, ok := (Press{Control: &fakeControl{key: "snap"}}).Element(); ok {
		t.Fatal("Element reported a DOM element for a fake control")
	}
	if _, ok := (Press{}).Element(); ok {
		t.Fatal("Element reported a DOM element for no control")
	}
}
