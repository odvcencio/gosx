package camera

import (
	"math"
	"testing"
)

func nearV(a, b Vec2) bool { return near(a.X, b.X, 1e-6) && near(a.Y, b.Y, 1e-6) }

func newTestRig(mod func(*Rig2DConfig)) *Rig2D {
	cfg := Rig2DConfig{View: Vec2{100, 60}, SmoothTime: 0.05}
	if mod != nil {
		mod(&cfg)
	}
	return NewRig2D(cfg)
}

// run holds the focus still for secs seconds.
func run(r *Rig2D, focus Vec2, secs float64) {
	for t := 0.0; t < secs; t += dt60 {
		r.Update(dt60, focus)
	}
}

func TestRig2DDeadZone(t *testing.T) {
	r := newTestRig(func(c *Rig2DConfig) { c.DeadZone = Vec2{40, 20} })
	r.Snap(Vec2{500, 300})
	run(r, Vec2{500, 300}, 1)
	at := r.Position()
	if at != (Vec2{450, 270}) {
		t.Fatalf("settled at %v, want {450 270}", at)
	}
	run(r, Vec2{515, 305}, 1) // inside the 40x20 box
	if r.Position() != at {
		t.Fatalf("view moved inside dead zone: %v", r.Position())
	}
	run(r, Vec2{540, 300}, 1) // pushes the right edge: window follows to 520
	if want := 520.0 - 50; !near(r.Position().X, want, 1e-6) {
		t.Fatalf("x after push = %v, want %v", r.Position().X, want)
	}
	run(r, Vec2{540, 340}, 1) // pushes the bottom edge: window y 330
	if want := 330.0 - 30; !near(r.Position().Y, want, 1e-6) {
		t.Fatalf("y after push = %v, want %v", r.Position().Y, want)
	}
}

func TestRig2DLookAhead(t *testing.T) {
	r := newTestRig(func(c *Rig2DConfig) { c.LookAhead = Vec2{30, 0} })
	x := 500.0
	r.Snap(Vec2{x, 100})
	for i := 0; i < 120; i++ { // 2 s of steady travel right at 60 px/s
		x += 1
		r.Update(dt60, Vec2{x, 100})
	}
	// The goal leads by 30 px; the smoothing lag (speed*SmoothTime = 3 px) is not compensated.
	lead := r.Center().X - x
	if !near(lead, 30-60*0.05, 0.6) {
		t.Fatalf("lead %v px, want about 27", lead)
	}
	held := r.Position().X - 0
	run(r, Vec2{x, 100}, 1) // standing still: the look-ahead holds
	if d := r.Center().X - x; d < 29.5 || d > 30.5 {
		t.Fatalf("look-ahead drifted to %v at rest (pos %v)", d, held)
	}
	// A 5 px step back does not flip the committed direction.
	for i := 0; i < 5; i++ {
		x--
		r.Update(dt60, Vec2{x, 100})
	}
	run(r, Vec2{x, 100}, 1)
	if d := r.Center().X - x; d < 29.5 {
		t.Fatalf("short reverse flipped the look: lead %v", d)
	}
	// Sustained travel the other way flips it.
	for i := 0; i < 240; i++ {
		x -= 1
		r.Update(dt60, Vec2{x, 100})
	}
	if d := r.Center().X - x; d > -26 {
		t.Fatalf("look did not flip after long reverse: lead %v", d)
	}
}

func TestRig2DLookFlipByTime(t *testing.T) {
	r := newTestRig(func(c *Rig2DConfig) { c.LookAhead = Vec2{30, 0}; c.LookFlipDist = 1000 })
	x := 0.0
	r.Snap(Vec2{x, 0})
	for i := 0; i < 30; i++ { // 0.5 s at 6 px/s: far under the distance rule
		x += 0.1
		r.Update(dt60, Vec2{x, 0})
	}
	if r.lookX.side != 1 {
		t.Fatal("slow travel did not commit the look direction by time")
	}
}

func TestRig2DBoundsClampAndCentre(t *testing.T) {
	r := newTestRig(func(c *Rig2DConfig) { c.Bounds = Rect{0, 0, 400, 200}; c.Clamp = true })
	run(r, Vec2{-500, -500}, 2)
	if r.Position() != (Vec2{0, 0}) {
		t.Fatalf("top-left clamp: %v", r.Position())
	}
	run(r, Vec2{900, 900}, 2)
	if r.Position() != (Vec2{300, 140}) {
		t.Fatalf("bottom-right clamp: %v", r.Position())
	}
	r.SetBounds(Rect{0, 0, 80, 40}) // smaller than the 100x60 view: centred
	run(r, Vec2{900, 900}, 1)
	if r.Position() != (Vec2{-10, -10}) {
		t.Fatalf("small bounds not centred: %v", r.Position())
	}
	r.SetBounds(Rect{0, 0, math.NaN(), 5}) // ignored
	if r.cfg.Bounds.W != 80 {
		t.Fatal("invalid bounds replaced valid ones")
	}
	r.ClearBounds()
	run(r, Vec2{900, 900}, 2)
	if r.Position().X < 800 {
		t.Fatalf("clamp still active after ClearBounds: %v", r.Position())
	}
}

func TestRig2DZones(t *testing.T) {
	zones := []Zone{
		{Kind: ZoneOffset, Trigger: Rect{0, 0, 100, 100}, Offset: Vec2{40, -20}},
		{Kind: ZoneVista, Trigger: Rect{200, 0, 100, 100}, Target: Vec2{1000, 500}, HasTarget: true},
		{Kind: ZoneVista, Trigger: Rect{400, 0, 100, 100}},
		{Kind: ZoneLock, Trigger: Rect{600, 0, 100, 100}, Bounds: Rect{600, 0, 300, 100}, FreeY: true},
	}
	r := newTestRig(nil)
	r.SetZones(append(zones, Zone{Kind: 9}, Zone{Kind: ZoneOffset, Trigger: Rect{0, 0, math.NaN(), 1}}))
	if len(r.zones) != 4 {
		t.Fatalf("kept %d zones, want 4 (invalid dropped)", len(r.zones))
	}
	r.Snap(Vec2{50, 50})
	run(r, Vec2{50, 50}, 2)
	if r.Zone() != 0 || !nearV(r.Center(), Vec2{90, 30}) {
		t.Fatalf("offset zone: zone %d centre %v", r.Zone(), r.Center())
	}
	run(r, Vec2{250, 50}, 2)
	if !nearV(r.Center(), Vec2{1000, 500}) {
		t.Fatalf("vista target: %v", r.Center())
	}
	run(r, Vec2{450, 50}, 2)
	if !nearV(r.Center(), Vec2{450, 50}) { // trigger centre
		t.Fatalf("vista default centre: %v", r.Center())
	}
	run(r, Vec2{150, 50}, 2) // no zone: free follow
	if r.Zone() != -1 || !nearV(r.Center(), Vec2{150, 50}) {
		t.Fatalf("free: zone %d centre %v", r.Zone(), r.Center())
	}
	// Lock zone confines X to [600, 900] but leaves Y free.
	run(r, Vec2{610, 80}, 2)
	if !near(r.Position().X, 600, 1e-6) || !near(r.Center().Y, 80, 1e-6) {
		t.Fatalf("lock zone: pos %v", r.Position())
	}
}

func TestRig2DArenaLock(t *testing.T) {
	r := newTestRig(nil)
	r.Snap(Vec2{50, 50})
	run(r, Vec2{50, 50}, 1)
	r.Lock(LockOptions{Bounds: Rect{0, 0, 300, 200}})
	r.Lock(LockOptions{Bounds: Rect{0, 0, 300, 200}}) // repeat: no restart
	on, w := r.Locked()
	if !on || w != 0 {
		t.Fatalf("locked %v weight %v", on, w)
	}
	run(r, Vec2{1000, 1000}, 3) // focus far outside the arena
	if !nearV(r.Position(), Vec2{200, 140}) {
		t.Fatalf("locked view at %v, want {200 140}", r.Position())
	}
	if _, w = r.Locked(); w != 1 {
		t.Fatalf("weight %v after settling", w)
	}
	r.ClearLock(0)
	run(r, Vec2{1000, 1000}, 8) // the release is sized to its distance (about 4 s)
	if !nearV(r.Center(), Vec2{1000, 1000}) {
		t.Fatalf("after release view centre %v", r.Center())
	}
	// X-only lock; a cut applies at once.
	r.Lock(LockOptions{Bounds: Rect{0, 0, 300, 200}, FreeY: true, Blend: -1})
	if _, w = r.Locked(); w != 1 {
		t.Fatal("cut lock not at full weight")
	}
	run(r, Vec2{1000, 1000}, 3) // a cut moves the goal at once; the view still smooths to it
	if r.Position().X > 200+1e-6 {
		t.Fatalf("X not confined after cut: %v", r.Position())
	}
}

func TestRig2DLockBlendSizedToDistance(t *testing.T) {
	r := newTestRig(nil)
	r.Snap(Vec2{50, 50})
	r.Lock(LockOptions{Bounds: Rect{1000, 0, 400, 200}}) // 1000 px away: 5 s at 200 px/s
	r.Update(dt60, Vec2{1100, 100})
	if r.lockBlend < 4.5 {
		t.Fatalf("lock blend %v, want about 5", r.lockBlend)
	}
	r2 := newTestRig(nil)
	r2.Snap(Vec2{50, 50})
	r2.Lock(LockOptions{Bounds: Rect{1000, 0, 400, 200}, Blend: 0.5})
	r2.Update(dt60, Vec2{1100, 100})
	if r2.lockBlend != 0.5 {
		t.Fatalf("explicit blend changed to %v", r2.lockBlend)
	}
}

func TestRig2DPixelSnap(t *testing.T) {
	r := newTestRig(func(c *Rig2DConfig) {
		c.PixelSnap = true
		c.Bounds = Rect{0.4, 0.4, 300.2, 200.2}
		c.Clamp = true
		c.LookAhead = Vec2{10.3, 0}
	})
	x := 100.37
	for i := 0; i < 600; i++ {
		x += 0.31
		r.Update(dt60, Vec2{x, 90.77})
		p := r.Position()
		if p.X != math.Round(p.X) || p.Y != math.Round(p.Y) {
			t.Fatalf("step %d: not whole pixels: %v", i, p)
		}
		if p.X < 0.4 || p.X > 0.4+300.2-100 || p.Y < 0.4 || p.Y > 0.4+200.2-60 {
			t.Fatalf("step %d: snapped outside bounds: %v", i, p)
		}
	}
	// Smoothing keeps fractions: a slow drift advances the real position.
	if r.pos.X == math.Round(r.pos.X) {
		t.Log("smoothing state happened to be whole")
	}
	// A range with no whole number stays inside it.
	if v := snapAxis(5.3, 5.2, 5.8); v < 5.2 || v > 5.8 {
		t.Fatalf("snapAxis left the range: %v", v)
	}
}

// maxStep sweeps the focus along y=50 across the given x range at the given
// step and returns the largest per-update move of the view.
func maxStep(dt float64, setup func(*Rig2D), x0, x1, speed float64, during func(*Rig2D, float64)) float64 {
	r := newTestRig(func(c *Rig2DConfig) { c.DeadZone = Vec2{10, 10} })
	setup(r)
	x := x0
	r.Snap(Vec2{x, 50})
	for i := 0; i < 600 && x < x1; i++ { // settle
		r.Update(dt, Vec2{x, 50})
	}
	prev := r.Position()
	worst := 0.0
	for x < x1 {
		x += speed * dt
		if during != nil {
			during(r, x)
		}
		r.Update(dt, Vec2{x, 50})
		p := r.Position()
		worst = math.Max(worst, math.Max(math.Abs(p.X-prev.X), math.Abs(p.Y-prev.Y)))
		prev = p
	}
	return worst
}

// A view that jumps would show the same large step at any dt; a continuous one
// shrinks in proportion to dt. So the sweep compares two step sizes.
func assertContinuous(t *testing.T, name string, setup func(*Rig2D), during func(*Rig2D, float64)) {
	t.Helper()
	big := maxStep(1.0/60, setup, 0, 700, 90, during)
	small := maxStep(1.0/600, setup, 0, 700, 90, during)
	if big > 40 { // sanity: a blend of a few hundred px over 0.4 s peaks near 20 px/step
		t.Errorf("%s: step %v px at 60 Hz is too large", name, big)
	}
	if small > big*0.2 {
		t.Errorf("%s: step %v at 600 Hz vs %v at 60 Hz: not shrinking with dt, so the view jumps", name, small, big)
	}
}

func TestRig2DTransitionsAreContinuous(t *testing.T) {
	assertContinuous(t, "offset zone", func(r *Rig2D) {
		r.SetZones([]Zone{{Kind: ZoneOffset, Trigger: Rect{200, 0, 200, 100}, Offset: Vec2{120, -40}}})
	}, nil)
	assertContinuous(t, "vista zone", func(r *Rig2D) {
		r.SetZones([]Zone{{Kind: ZoneVista, Trigger: Rect{200, 0, 200, 100}, Target: Vec2{600, 300}, HasTarget: true}})
	}, nil)
	assertContinuous(t, "lock zone", func(r *Rig2D) {
		r.SetZones([]Zone{{Kind: ZoneLock, Trigger: Rect{200, 0, 200, 100}, Bounds: Rect{150, 0, 260, 100}}})
	}, nil)
	// With the smoothing off the blend alone has to be continuous.
	assertContinuous(t, "vista zone, no smoothing", func(r *Rig2D) {
		r.cfg.SmoothTime = -1
		r.SetZones([]Zone{{Kind: ZoneVista, Trigger: Rect{200, 0, 200, 100}, Target: Vec2{600, 300}, HasTarget: true}})
	}, nil)
	assertContinuous(t, "lock zone, no smoothing", func(r *Rig2D) {
		r.cfg.SmoothTime = -1
		r.SetZones([]Zone{{Kind: ZoneLock, Trigger: Rect{200, 0, 200, 100}, Bounds: Rect{150, 0, 260, 100}}})
	}, nil)
	assertContinuous(t, "arena lock, no smoothing", func(r *Rig2D) { r.cfg.SmoothTime = -1 }, func(r *Rig2D, x float64) {
		if on, _ := r.Locked(); !on && x > 250 && x < 300 {
			r.Lock(LockOptions{Bounds: Rect{0, 0, 330, 120}})
		}
		if on, _ := r.Locked(); on && x > 450 {
			r.ClearLock(0)
		}
	})
	assertContinuous(t, "adjacent zones", func(r *Rig2D) {
		r.SetZones([]Zone{
			{Kind: ZoneVista, Trigger: Rect{200, 0, 100, 100}, Target: Vec2{250, 200}, HasTarget: true},
			{Kind: ZoneOffset, Trigger: Rect{300, 0, 100, 100}, Offset: Vec2{-80, 30}},
		})
	}, nil)
	assertContinuous(t, "zone cut", func(r *Rig2D) {
		r.SetZones([]Zone{{Kind: ZoneOffset, Trigger: Rect{200, 0, 200, 100}, Offset: Vec2{60, 0}, Blend: -1}})
	}, nil)
	assertContinuous(t, "arena lock set and cleared", func(r *Rig2D) {}, func(r *Rig2D, x float64) {
		if on, _ := r.Locked(); !on && x > 250 && x < 300 {
			r.Lock(LockOptions{Bounds: Rect{0, 0, 330, 120}})
		}
		if on, _ := r.Locked(); on && x > 450 {
			r.ClearLock(0)
		}
	})
	assertContinuous(t, "arena lock cut", func(r *Rig2D) {}, func(r *Rig2D, x float64) {
		if on, _ := r.Locked(); !on && x > 250 {
			r.Lock(LockOptions{Bounds: Rect{0, 0, 330, 120}, Blend: 0.4})
		}
	})
}

func TestRig2DShakeIsSeparate(t *testing.T) {
	r := newTestRig(func(c *Rig2DConfig) { c.Bounds = Rect{0, 0, 100, 60}; c.Clamp = true })
	r.Snap(Vec2{50, 30})
	r.AddTrauma(1)
	moved := false
	for i := 0; i < 20; i++ {
		r.Update(dt60, Vec2{50, 30})
		if r.Position() != (Vec2{0, 0}) {
			t.Fatalf("shake moved the clamped view: %v", r.Position())
		}
		o := r.ShakeOffset()
		if math.Abs(o.X) > 6+1e-9 || math.Abs(o.Y) > 4+1e-9 {
			t.Fatalf("shake %v exceeds 6x4", o)
		}
		moved = moved || o != (Vec2{})
	}
	if !moved {
		t.Fatal("no shake offset reported")
	}
	// Hitstop: UpdateShake alone keeps the view still and the shake alive.
	r.AddTrauma(1)
	pos := r.Position()
	r.UpdateShake(dt60)
	if r.Position() != pos || r.ShakeOffset() == (Vec2{}) {
		t.Fatal("UpdateShake should shake without moving the view")
	}
	off := newTestRig(func(c *Rig2DConfig) { c.ShakeScale = func() float64 { return 0 } })
	off.AddTrauma(1)
	off.Update(dt60, Vec2{})
	if off.ShakeOffset() != (Vec2{}) {
		t.Fatal("shake not gated by ShakeScale")
	}
}

func TestRig2DDtIndependenceOfSettling(t *testing.T) {
	// The settled position does not depend on the step size.
	var ends []Vec2
	for _, dt := range []float64{1.0 / 30, 1.0 / 60, 1.0 / 144} {
		r := newTestRig(func(c *Rig2DConfig) { c.DeadZone = Vec2{20, 20} })
		r.Snap(Vec2{0, 0})
		for t := 0.0; t < 3; t += dt {
			r.Update(dt, Vec2{300, 200})
		}
		ends = append(ends, r.Position())
	}
	for _, e := range ends[1:] {
		if !near(e.X, ends[0].X, 1e-6) || !near(e.Y, ends[0].Y, 1e-6) {
			t.Fatalf("settled positions differ: %v", ends)
		}
	}
}

func rigScript() []Vec2 {
	var out []Vec2
	r := newTestRig(func(c *Rig2DConfig) {
		c.DeadZone = Vec2{16, 8}
		c.LookAhead = Vec2{20, 6}
		c.Bounds = Rect{0, 0, 900, 400}
		c.Clamp = true
		c.PixelSnap = true
	})
	r.SetZones([]Zone{
		{Kind: ZoneOffset, Trigger: Rect{100, 0, 200, 400}, Offset: Vec2{30, -10}},
		{Kind: ZoneLock, Trigger: Rect{500, 0, 200, 400}, Bounds: Rect{450, 0, 300, 400}},
	})
	for i := 0; i < 900; i++ {
		x := 450 + 400*math.Sin(float64(i)*0.01)
		if i == 300 {
			r.Lock(LockOptions{Bounds: Rect{200, 50, 400, 300}})
		}
		if i == 500 {
			r.ClearLock(0)
		}
		if i == 100 {
			r.AddTrauma(0.7)
		}
		r.Update(dt60, Vec2{x, 200 + 50*math.Sin(float64(i)*0.03)})
		out = append(out, r.Position(), r.ShakeOffset())
	}
	return out
}

func TestRig2DDeterministic(t *testing.T) {
	a, b := rigScript(), rigScript()
	for i := range a {
		if math.Float64bits(a[i].X) != math.Float64bits(b[i].X) || math.Float64bits(a[i].Y) != math.Float64bits(b[i].Y) {
			t.Fatalf("run differs at %d: %v vs %v", i, a[i], b[i])
		}
	}
}

func TestRig2DUpdateDoesNotAllocate(t *testing.T) {
	r := newTestRig(func(c *Rig2DConfig) {
		c.DeadZone = Vec2{16, 8}
		c.LookAhead = Vec2{20, 6}
		c.Bounds = Rect{0, 0, 900, 400}
		c.Clamp = true
		c.PixelSnap = true
	})
	r.SetZones([]Zone{
		{Kind: ZoneOffset, Trigger: Rect{100, 0, 200, 400}, Offset: Vec2{30, -10}},
		{Kind: ZoneVista, Trigger: Rect{500, 0, 200, 400}},
	})
	r.AddTrauma(1)
	x, n := 0.0, 0
	if a := testing.AllocsPerRun(1000, func() {
		x += 1.7
		n++
		if n%200 == 0 {
			r.Lock(LockOptions{Bounds: Rect{0, 0, 500, 300}})
		} else if n%200 == 100 {
			r.ClearLock(0)
		}
		r.Update(dt60, Vec2{math.Mod(x, 800), 150})
	}); a != 0 {
		t.Fatalf("Update allocates %v per call", a)
	}
}

func TestRig2DBadInput(t *testing.T) {
	r := newTestRig(nil)
	r.Update(math.NaN(), Vec2{math.NaN(), 1}) // first call with bad focus: snaps nowhere harmful
	r.Update(-1, Vec2{math.Inf(1), 0})
	r.Lock(LockOptions{Bounds: Rect{0, 0, -5, 1}})
	if on, _ := r.Locked(); on {
		t.Fatal("invalid lock accepted")
	}
	r.Update(dt60, Vec2{10, 10})
	p := r.Position()
	if !finite(p.X, p.Y) {
		t.Fatalf("position %v", p)
	}
	if !r.Sees(p.X, p.Y, 1, 1, 0) || r.Sees(p.X+500, p.Y, 1, 1, 0) {
		t.Fatal("Sees wrong")
	}
	if i := r.Interp(0.5); !finite(i.X, i.Y) {
		t.Fatal("Interp not finite")
	}
}

func FuzzRig2D(f *testing.F) {
	f.Add(uint64(1), 0.0, 0.0, 400.0, 300.0)
	f.Add(uint64(7), -50.0, 20.0, 40.0, 10.0)
	f.Add(uint64(99), 1e9, -1e9, 1e5, 1e5)
	f.Add(uint64(3), math.NaN(), 0.0, math.Inf(1), 5.0)
	f.Fuzz(func(t *testing.T, seed uint64, bx, by, bw, bh float64) {
		next := func() float64 { // xorshift in [0,1)
			seed ^= seed << 13
			seed ^= seed >> 7
			seed ^= seed << 17
			return float64(seed>>11) / (1 << 53)
		}
		b := Rect{bx, by, bw, bh}
		clamp := b.valid() && math.Abs(bx) < 1e12 && math.Abs(by) < 1e12 && bw < 1e12 && bh < 1e12
		r := NewRig2D(Rig2DConfig{
			View: Vec2{50 + next()*200, 30 + next()*100}, Bounds: b, Clamp: clamp,
			DeadZone: Vec2{next() * 40, next() * 40}, LookAhead: Vec2{next() * 30, next() * 30},
			PixelSnap: next() < 0.5, SmoothTime: next() * 0.3,
		})
		zs := make([]Zone, int(next()*6))
		for i := range zs {
			zs[i] = Zone{
				Kind:    ZoneKind(1 + int(next()*3)),
				Trigger: Rect{next()*600 - 100, next()*400 - 100, next() * 300, next() * 300},
				Bounds:  Rect{next()*600 - 100, next()*400 - 100, next() * 300, next() * 300},
				FreeX:   next() < 0.3, FreeY: next() < 0.3,
				Offset: Vec2{next()*200 - 100, next()*200 - 100},
				Target: Vec2{next() * 800, next() * 600}, HasTarget: next() < 0.5,
				Blend: next()*1.5 - 0.2,
			}
		}
		r.SetZones(zs)
		focus := Vec2{next() * 500, next() * 300}
		for i := 0; i < 400; i++ {
			switch {
			case next() < 0.02:
				focus = Vec2{next()*800 - 100, next()*600 - 100} // teleport
			case next() < 0.02:
				r.Lock(LockOptions{
					Bounds: Rect{next()*600 - 100, next()*400 - 100, next() * 400, next() * 300},
					FreeX:  next() < 0.3, FreeY: next() < 0.3, Blend: next()*1.5 - 0.3,
				})
			case next() < 0.02:
				r.ClearLock(next()*1.5 - 0.3)
			case next() < 0.02:
				r.AddTrauma(next())
			case next() < 0.01:
				r.Snap(focus)
			default:
				focus.X += (next() - 0.5) * 8
				focus.Y += (next() - 0.5) * 8
			}
			r.Update(next()*0.05, focus)
			p, s := r.Position(), r.ShakeOffset()
			if !finite(p.X, p.Y, s.X, s.Y) {
				t.Fatalf("step %d: non-finite position %v shake %v", i, p, s)
			}
			if clamp {
				v := r.cfg.View
				x0, x1 := axisRange(b.X, b.W, v.X)
				y0, y1 := axisRange(b.Y, b.H, v.Y)
				const eps = 1e-6
				tol := eps * (1 + math.Abs(x0) + math.Abs(x1) + math.Abs(y0) + math.Abs(y1))
				if p.X < x0-tol || p.X > x1+tol || p.Y < y0-tol || p.Y > y1+tol {
					t.Fatalf("step %d: view %v outside [%v,%v]x[%v,%v]", i, p, x0, x1, y0, y1)
				}
			}
		}
	})
}
