//go:build js && wasm

package actions

import (
	"syscall/js"
	"testing"
	"time"
)

// fakeTouchDOM is a small page for AttachTouch: elements with attributes, a
// parent chain that events bubble along (a removed element's events reach
// nobody, as in a browser), pointer capture, querySelectorAll for the one
// selector shape AttachTouch asks, and an animation frame queue the test runs
// by hand. replace writes new children into a parent as a re-render does: the
// old ones leave the document, and the browser reports the capture they held
// as lost at the document (before or after the new ones are added).
const fakeTouchDOM = `(() => {
  const target = () => { const l = {}; return { l, addEventListener(t, f) { (l[t] = l[t] || []).push(f); }, removeEventListener(t, f) { l[t] = (l[t] || []).filter(x => x !== f); } }; };
  const doc = Object.assign(target(), {hidden: false, parent: null, isConnected: true});
  const caps = {};
  const frames = [];
  const observers = [];
  globalThis.MutationObserver = class { constructor(cb) { this.cb = cb; this.on = false; observers.push(this); } observe() { this.on = true; } disconnect() { this.on = false; } };
  const fire = (to, type, props) => {
    const ev = Object.assign({type, target: to, pointerType: 'touch', button: 0, pointerId: 1, clientX: 0, clientY: 0, preventDefault() {}}, props);
    for (let n = to; n; n = n.parent) for (const f of (n.l[type] || []).slice()) f(ev);
  };
  const mk = (tag, attrs) => {
    const el = Object.assign(target(), {tagName: tag.toUpperCase(), attrs: Object.assign({}, attrs), disabled: false, children: [], parent: null, isConnected: false,
      style: {props: {}, setProperty(k, v) { this.props[k] = v; }, removeProperty(k) { delete this.props[k]; }}});
    el.getAttribute = n => (n in el.attrs ? String(el.attrs[n]) : null);
    el.hasAttribute = n => n in el.attrs;
    el.setAttribute = (n, v) => { el.attrs[n] = String(v); };
    el.removeAttribute = n => { delete el.attrs[n]; };
    el.closest = sel => { for (let e = el; e; e = e.parent) if (sel.split(',').some(s => e.attrs && s.trim().slice(1, -1) in e.attrs)) return e; return null; };
    el.getBoundingClientRect = () => ({left: 0, top: 0, width: 100, height: 50});
    el.setPointerCapture = id => { const old = caps[id]; caps[id] = el; if (old && old !== el) fire(old, 'lostpointercapture', {pointerId: id}); };
    el.add = (...cs) => { for (const c of cs) { c.parent = el; el.children.push(c); const live = e => { e.isConnected = el.isConnected; e.children.forEach(live); }; live(c); } return el; };
    return el;
  };
  const walk = (e, out) => { for (const c of e.children) { out.push(c); walk(c, out); } return out; };
  doc.body = mk('body', {});
  doc.body.isConnected = true;
  doc.body.parent = doc;
  doc.querySelectorAll = sel => {
    const m = /^\[([\w-]+)="((?:[^"\\]|\\.)*)"\]$/.exec(sel);
    if (!m) throw new Error('the fake page cannot match ' + sel);
    const want = m[2].replace(/\\(.)/g, '$1');
    return walk(doc.body, []).filter(e => e.attrs[m[1]] === want);
  };
  const lose = (id, el) => { if (caps[id] === el) { delete caps[id]; return true; } return false; };
  const api = {
    doc, mk, fire, caps,
    flush() { const run = frames.splice(0); run.forEach(f => f(0)); return run.length; },
    pending: () => frames.length,
    observing: () => observers.filter(o => o.on).length,
    // replace takes parent's children away and adds cs; the browser says the
    // capture is lost at the document, before or after the new ones go in.
    replace(parent, cs, order) {
      const gone = [];
      for (const c of parent.children) { gone.push(c, ...walk(c, [])); c.parent = null; }
      for (const e of gone) e.isConnected = false;
      parent.children = [];
      const lost = [];
      for (const [id, el] of Object.entries(caps)) if (gone.includes(el)) { delete caps[id]; lost.push(Number(id)); }
      if (order === 'before') lost.forEach(id => fire(doc, 'lostpointercapture', {pointerId: id}));
      parent.add(...cs);
      if (order === 'after') lost.forEach(id => fire(doc, 'lostpointercapture', {pointerId: id}));
      // 'never': the browser reports the lost capture late (with the next pointer event)
      observers.filter(o => o.on).forEach(o => o.cb([], o));
    },
    down(el, id) { fire(el, 'pointerdown', {pointerId: id}); },
    // up lifts the finger over to; then the browser lets go of the capture.
    up(to, id) { fire(to, 'pointerup', {pointerId: id}); const el = caps[id]; if (el) { delete caps[id]; fire(el.isConnected ? el : doc, 'lostpointercapture', {pointerId: id}); } },
  };
  Object.assign(globalThis, target());
  globalThis.document = doc;
  globalThis.requestAnimationFrame = f => { frames.push(f); return frames.length; };
  return api;
})()`

type holdRig struct {
	t     *testing.T
	dom   js.Value
	m     *Map
	touch *Touches
	stop  func()
	// what each frame read, for the action "throw" and for "sprint"
	press, release, cancel map[string]int
	heldFor                map[string]time.Duration
}

func newHoldRig(t *testing.T) *holdRig {
	t.Helper()
	return newHoldRigAt(t, func(js.Value) TouchConfig { return TouchConfig{} })
}

// newHoldRigAt makes the page, then AttachTouch with the config cfg gives for it.
func newHoldRigAt(t *testing.T, cfg func(dom js.Value) TouchConfig) *holdRig {
	t.Helper()
	dom := js.Global().Call("eval", fakeTouchDOM)
	m := NewMap()
	m.Define(Context{Name: "play", Actions: []ActionDef{
		{Name: "throw", Bindings: []Binding{{Source: TouchButton("throw")}}},
		{Name: "sprint", Bindings: []Binding{{Source: TouchButton("sprint")}}},
	}})
	m.Push("play")
	r := &holdRig{t: t, dom: dom, m: m, press: map[string]int{}, release: map[string]int{}, cancel: map[string]int{}, heldFor: map[string]time.Duration{}}
	r.touch, r.stop = AttachTouch(m, cfg(dom))
	t.Cleanup(r.stop)
	return r
}

// frames runs n game frames of 16 ms and records the edges the actions read.
func (r *holdRig) frames(n int) {
	for i := 0; i < n; i++ {
		r.m.Update(16 * time.Millisecond)
		for _, a := range []string{"throw", "sprint"} {
			st := r.m.State(a)
			if st.Pressed {
				r.press[a]++
			}
			if st.Released {
				r.release[a]++
				r.heldFor[a] = st.HeldFor
				if st.Canceled {
					r.cancel[a]++
				}
			}
		}
	}
}

func (r *holdRig) button(name string) js.Value {
	return r.dom.Call("mk", "button", map[string]any{AttrHold: name})
}

func (r *holdRig) attr(el js.Value, name string) string {
	v := el.Call("getAttribute", name)
	if v.Type() != js.TypeString {
		return ""
	}
	return v.String()
}

func (r *holdRig) want(a string, press, release, cancel int) {
	r.t.Helper()
	if r.press[a] != press || r.release[a] != release || r.cancel[a] != cancel {
		r.t.Fatalf("%s: %d presses, %d releases, %d cancels; want %d, %d, %d", a, r.press[a], r.release[a], r.cancel[a], press, release, cancel)
	}
}

func (r *holdRig) panel() js.Value {
	p := r.dom.Call("mk", "div", map[string]any{})
	r.dom.Get("doc").Get("body").Call("add", p)
	return p
}

// The hold goes on at a same-name element after a rewrite, for either order of
// the browser's report and the new markup: one press, one release, no cancel,
// and the release carries the whole time the finger was down.
func TestHoldContinuesAtSameNameElement(t *testing.T) {
	for _, order := range []string{"after", "before", "never"} {
		t.Run(order, func(t *testing.T) {
			r := newHoldRig(t)
			panel := r.panel()
			a := r.button("throw")
			panel.Call("add", a)
			r.dom.Call("down", a, 7)
			r.frames(1) // the press frame
			r.frames(10)
			b := r.button("throw")
			r.dom.Call("replace", panel, []any{b}, order)
			r.frames(2)
			r.want("throw", 1, 0, 0) // nothing is decided before the frame ends
			r.dom.Call("flush")
			if r.attr(b, AttrTouch) != "on" || r.attr(a, AttrTouch) != "" {
				t.Fatalf("the mark is on the new element: new=%q old=%q", r.attr(b, AttrTouch), r.attr(a, AttrTouch))
			}
			if !r.dom.Get("caps").Get("7").Equal(b) {
				t.Fatal("the finger's capture is not on the new element")
			}
			r.frames(20)
			r.want("throw", 1, 0, 0)
			if !r.touch.Held("throw") {
				t.Fatal("the tracker lost the hold")
			}
			r.dom.Call("up", b, 7)
			r.frames(1)
			r.want("throw", 1, 1, 0)
			// 10 + 2 + 20 frames after the press frame, then the release frame.
			if got, want := r.heldFor["throw"], 33*16*time.Millisecond; got != want {
				t.Fatalf("held for %v, want %v", got, want)
			}
			if r.touch.Active() != 0 {
				t.Fatalf("%d fingers still held", r.touch.Active())
			}
		})
	}
}

// The hold goes through two rewrites, and a second finger's hold on another
// control goes through them too: each follows its own name and its own finger.
func TestHoldsFollowTheirOwnNames(t *testing.T) {
	r := newHoldRig(t)
	p1, p2 := r.panel(), r.panel()
	p1.Call("add", r.button("throw"))
	p2.Call("add", r.button("sprint"))
	r.dom.Call("down", p1.Get("children").Index(0), 1)
	r.dom.Call("down", p2.Get("children").Index(0), 2)
	r.frames(3)
	for i := 0; i < 2; i++ {
		r.dom.Call("replace", p1, []any{r.button("throw")}, "after")
		r.dom.Call("replace", p2, []any{r.button("sprint")}, "before")
		r.dom.Call("flush")
		r.frames(4)
	}
	r.want("throw", 1, 0, 0)
	r.want("sprint", 1, 0, 0)
	r.dom.Call("up", p2.Get("children").Index(0), 2)
	r.frames(1)
	r.want("sprint", 1, 1, 0)
	r.want("throw", 1, 0, 0)
	r.dom.Call("up", p1.Get("children").Index(0), 1)
	r.frames(1)
	r.want("throw", 1, 1, 0)
	if got, want := r.heldFor["throw"], (3+8+1)*16*time.Millisecond; got != want {
		t.Fatalf("throw held for %v, want %v", got, want)
	}
}

// A rewrite that leaves no control of that name cancels the hold, once, at the
// end of the frame, not before.
func TestHoldIsCancelledWhenNoElementIsLeft(t *testing.T) {
	for _, order := range []string{"after", "before", "never"} {
		t.Run(order, func(t *testing.T) {
			r := newHoldRig(t)
			panel := r.panel()
			panel.Call("add", r.button("throw"))
			r.dom.Call("down", panel.Get("children").Index(0), 3)
			r.frames(5)
			r.dom.Call("replace", panel, []any{r.button("sprint")}, order)
			r.frames(1)
			r.want("throw", 1, 0, 0)
			r.dom.Call("flush")
			r.frames(1)
			r.want("throw", 1, 1, 1)
			if r.touch.Held("throw") || r.touch.Active() != 0 {
				t.Fatal("the cancelled hold is still held")
			}
			r.dom.Call("flush")
			r.frames(2)
			r.want("throw", 1, 1, 1)
		})
	}
}

// The page's document is watched only while a button is held.
func TestTheDocumentIsWatchedOnlyWhileAButtonIsHeld(t *testing.T) {
	r := newHoldRig(t)
	panel := r.panel()
	a := r.button("throw")
	panel.Call("add", a)
	if n := r.dom.Call("observing").Int(); n != 0 {
		t.Fatalf("%d observers before any hold", n)
	}
	r.dom.Call("down", a, 1)
	if n := r.dom.Call("observing").Int(); n != 1 {
		t.Fatalf("%d observers during a hold, want 1", n)
	}
	r.dom.Call("up", a, 1)
	if n := r.dom.Call("observing").Int(); n != 0 {
		t.Fatalf("%d observers after the lift", n)
	}
}

// A replacement that is disabled counts as no element: a press on it would be
// refused.
func TestHoldIsCancelledWhenTheReplacementIsDisabled(t *testing.T) {
	r := newHoldRig(t)
	panel := r.panel()
	panel.Call("add", r.button("throw"))
	r.dom.Call("down", panel.Get("children").Index(0), 3)
	r.frames(2)
	off := r.button("throw")
	off.Set("disabled", true)
	r.dom.Call("replace", panel, []any{off}, "after")
	r.dom.Call("flush")
	r.frames(1)
	r.want("throw", 1, 1, 1)
}

// The finger lifts in the gap, after the old element has gone and before the
// frame ends: one release, with the time held, and the frame does nothing.
func TestLiftBeforeTheFrameEnds(t *testing.T) {
	r := newHoldRig(t)
	panel := r.panel()
	panel.Call("add", r.button("throw"))
	r.dom.Call("down", panel.Get("children").Index(0), 4)
	r.frames(6)
	r.dom.Call("replace", panel, []any{r.button("throw")}, "after")
	r.dom.Call("up", r.dom.Get("doc").Get("body"), 4)
	r.frames(1)
	r.want("throw", 1, 1, 0)
	if got, want := r.heldFor["throw"], 6*16*time.Millisecond; got != want {
		t.Fatalf("held for %v, want %v", got, want)
	}
	r.dom.Call("flush")
	r.frames(2)
	r.want("throw", 1, 1, 0)
	if r.touch.Active() != 0 {
		t.Fatal("a finger is still held")
	}
}

// With the listeners on an element below the document, the browser reports the
// lost capture, and a lift outside that element, at the document: the hold
// still goes on, and the lift outside the root is not missed.
func TestHoldWithARootBelowTheDocument(t *testing.T) {
	var root js.Value
	r := newHoldRigAt(t, func(dom js.Value) TouchConfig {
		root = dom.Call("mk", "div", map[string]any{})
		dom.Get("doc").Get("body").Call("add", root)
		return TouchConfig{Root: root}
	})
	r.dom.Call("flush")
	a := r.button("throw")
	root.Call("add", a)
	r.dom.Call("down", a, 5)
	r.frames(4)
	b := r.button("throw")
	r.dom.Call("replace", root, []any{b}, "after")
	r.dom.Call("flush")
	r.frames(3)
	r.want("throw", 1, 0, 0)
	if !r.dom.Get("caps").Get("5").Equal(b) {
		t.Fatal("the finger's capture is not on the new element")
	}
	// The finger lifts outside the root.
	r.dom.Call("up", r.dom.Get("doc").Get("body"), 5)
	r.frames(1)
	r.want("throw", 1, 1, 0)
	if got, want := r.heldFor["throw"], 7*16*time.Millisecond; got != want {
		t.Fatalf("held for %v, want %v", got, want)
	}
}

// A hold whose element is never replaced reads as before: the lift ends it,
// the capture lost after the lift does nothing, and no frame is waited on.
func TestHoldWithoutARewriteIsUnchanged(t *testing.T) {
	r := newHoldRig(t)
	panel := r.panel()
	a := r.button("throw")
	panel.Call("add", a)
	r.dom.Call("down", a, 9)
	r.frames(5)
	r.dom.Call("up", a, 9)
	r.frames(1)
	r.want("throw", 1, 1, 0)
	if n := r.dom.Call("pending").Int(); n != 0 {
		t.Fatalf("%d frames were asked for by a hold that was not rewritten", n)
	}
}

// A consumer that still calls ReleaseAll around a rewrite gets today's
// behaviour: the hold is cancelled, once; the frame then finds nothing to do.
func TestReleaseAllStillCancels(t *testing.T) {
	r := newHoldRig(t)
	panel := r.panel()
	panel.Call("add", r.button("throw"))
	r.dom.Call("down", panel.Get("children").Index(0), 2)
	r.frames(3)
	r.touch.ReleaseAll()
	r.dom.Call("replace", panel, []any{r.button("throw")}, "after")
	r.dom.Call("flush")
	r.frames(2)
	r.want("throw", 1, 1, 1)
}

// A stick is not rewritten onto a new element: it is cancelled when its capture
// is lost, as before.
func TestStickStillCancelsWhenItsElementGoes(t *testing.T) {
	r := newHoldRig(t)
	panel := r.panel()
	stick := r.dom.Call("mk", "div", map[string]any{AttrStick: "steer"})
	panel.Call("add", stick)
	r.dom.Call("down", stick, 6)
	if r.touch.Active() != 1 {
		t.Fatal("the stick refused the finger")
	}
	r.dom.Call("replace", panel, []any{r.dom.Call("mk", "div", map[string]any{AttrStick: "steer"})}, "after")
	if r.touch.Active() != 0 {
		t.Fatal("the stick's touch outlived its element")
	}
}
