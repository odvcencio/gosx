package camera

import "math"

// Vec2 is a 2D vector in world pixels, Y down.
type Vec2 struct{ X, Y float64 }

// Rect is an axis-aligned rectangle in world pixels: X and Y are the top-left
// corner, W and H the size.
type Rect struct{ X, Y, W, H float64 }

func (r Rect) valid() bool {
	return finite(r.X, r.Y, r.W, r.H) && r.W >= 0 && r.H >= 0
}

func (r Rect) contains(p Vec2) bool {
	return p.X >= r.X && p.X < r.X+r.W && p.Y >= r.Y && p.Y < r.Y+r.H
}

// ZoneKind says how a Zone changes the framing while the focus is inside it.
type ZoneKind uint8

const (
	// ZoneOffset adds Offset to the focus, to look further ahead, up or down.
	ZoneOffset ZoneKind = iota + 1
	// ZoneVista centres the view on Target (or on the trigger's centre).
	ZoneVista
	// ZoneLock confines the view to Bounds, on one or both axes.
	ZoneLock
)

// Zone is a region that changes the camera's framing while the focus is inside
// its Trigger. The first matching zone in the slice wins. The camera blends in
// and out of a zone, so the view never jumps.
//
// Adapted from the camera zones in pixelcore world/camera.js (the "camera-lock",
// "camera-offset" and "camera-vista" records).
type Zone struct {
	Kind    ZoneKind
	Trigger Rect
	// Bounds is the rectangle a ZoneLock confines the view to. A zero Bounds
	// selects Trigger. An axis no longer than the view is fixed on its centre.
	Bounds Rect
	// FreeX and FreeY leave that axis unconfined by a ZoneLock.
	FreeX, FreeY bool
	// Offset is added to the focus by a ZoneOffset.
	Offset Vec2
	// Target is the world point a ZoneVista centres on, if HasTarget is set;
	// otherwise the vista centres on Trigger's centre.
	Target    Vec2
	HasTarget bool
	// Blend is the blend time in seconds into and out of this zone. Zero
	// selects Rig2DConfig.ZoneBlend; a negative value cuts with no blend.
	Blend float64
}

func (z Zone) valid() bool {
	if z.Kind < ZoneOffset || z.Kind > ZoneLock || !z.Trigger.valid() ||
		!finite(z.Offset.X, z.Offset.Y, z.Target.X, z.Target.Y, z.Blend) {
		return false
	}
	return z.Kind != ZoneLock || z.Bounds.valid()
}

// Rig2DConfig configures a Rig2D. The zero value of each tuning field selects
// the default named in its comment.
type Rig2DConfig struct {
	// View is the view size in world pixels (the internal render size).
	// Non-positive axes select 320 by 180.
	View Vec2
	// Bounds is the world rectangle the view stays inside when Clamp is set.
	// An axis smaller than the view is centred on that axis.
	Bounds Rect
	Clamp  bool
	// DeadZone is the size of the box around the focus inside which the focus
	// moves freely without scrolling the view. Zero means no dead zone.
	DeadZone Vec2
	// LookAhead is how far, in pixels, the view centre leads the focus in the
	// direction of travel on each axis. Zero means no look-ahead.
	LookAhead Vec2
	// LookSpeed is how fast the look-ahead slides toward its goal, px/s.
	// Zero selects 110.
	LookSpeed float64
	// LookFlipDist and LookFlipTime say how much travel in a new direction
	// (px, or seconds) flips the committed look direction, so a quick turn
	// does not swing the view. Zero selects 24 px and 0.3 s.
	LookFlipDist, LookFlipTime float64
	// SmoothTime is the SmoothDamp time of the view chasing its goal, in
	// seconds. Zero selects 0.1; negative snaps to the goal.
	SmoothTime float64
	// ZoneBlend is the default zone blend time. Zero selects 0.4 s.
	ZoneBlend float64
	// LockBlend is the default arena lock blend time. Zero selects 0.6 s. A
	// lock that must carry the view further than LockBlend*LockPanSpeed pixels
	// takes distance/LockPanSpeed seconds instead (pixelcore camera.js
	// LOCK_BLEND_TIME 0.6 and LOCK_PAN_SPEED 200).
	LockBlend float64
	// LockPanSpeed is the mean speed of a default-length lock pan, px/s.
	// Zero selects 200; negative turns the distance sizing off.
	LockPanSpeed float64
	// PixelSnap rounds Position to whole pixels (inside the bounds) for
	// pixel-art output. The smoothing state keeps its fractions.
	PixelSnap bool
	// Shake tunes the shake. If MaxOffset is zero the rig uses 6 by 4 px at
	// full trauma with a linear response (pixelcore SHAKE_MAX_X, SHAKE_MAX_Y).
	Shake      ShakeConfig
	ShakeScale func() float64
}

// LockOptions describes an arena lock.
type LockOptions struct {
	// Bounds is the rectangle the view is held inside.
	Bounds Rect
	// FreeX and FreeY leave that axis unconfined.
	FreeX, FreeY bool
	// Blend is the ease-in time in seconds. Zero selects Rig2DConfig.LockBlend,
	// lengthened to suit the distance; a negative value cuts. A cut moves the
	// goal at once; the view still follows it with its usual smoothing.
	Blend float64
}

// lookAxis tracks the look-ahead on one axis.
type lookAxis struct {
	last   float64
	side   float64 // committed direction: -1, 0 or 1
	run    float64
	runPx  float64
	runT   float64
	look   float64
	primed bool
}

func (l *lookAxis) reset(f float64) { *l = lookAxis{last: f, primed: true} }

func (l *lookAxis) step(f, dt, reach, speed, flipDist, flipTime float64) {
	dx := f - l.last
	l.last = f
	if dx == 0 {
		return
	}
	d := 1.0
	if dx < 0 {
		d = -1
	}
	if d != l.run {
		l.run, l.runPx, l.runT = d, 0, 0
	}
	l.runPx += dx * d
	l.runT += dt
	if l.run != l.side && (l.runPx >= flipDist || l.runT >= flipTime-1e-6) {
		l.side = l.run
	}
	if d == l.side {
		l.look = approach(l.look, l.side*reach, speed*dt)
	}
}

func approach(v, goal, step float64) float64 {
	if v < goal {
		return math.Min(goal, v+step)
	}
	return math.Max(goal, v-step)
}

func smoothstep(t float64) float64 { return t * t * (3 - 2*t) }

// axisRange returns the lowest and highest view origin that keeps a view of
// the given length inside [lo, lo+size]. If the span is no longer than the
// view, both are its centring position.
func axisRange(lo, size, view float64) (float64, float64) {
	if size <= view {
		c := lo + (size-view)/2
		return c, c
	}
	return lo, lo + size - view
}

func clampRange(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func clampAxis(v, lo, size, view float64) float64 {
	a, b := axisRange(lo, size, view)
	return clampRange(v, a, b)
}

// snapAxis rounds v to a whole pixel inside [lo, hi]. If the range holds no
// whole number it returns v unrounded, so it stays inside the range.
func snapAxis(v, lo, hi float64) float64 {
	r := math.Round(v)
	if r < lo {
		r = math.Ceil(lo)
	}
	if r > hi {
		r = math.Floor(hi)
	}
	if r < lo || r > hi {
		return v
	}
	return r
}

// Rig2D is a 2D side-view or top-down follow camera. It keeps a focus point
// (usually the player) in view with a dead zone, a committed look-ahead,
// camera zones, an arena lock and a bounds clamp. Time comes from the caller:
// pass the fixed step or the frame time to Update; nothing assumes 60 Hz.
//
// Position is the top-left corner of the view in world pixels, clamped to the
// bounds and free of shake. Shake is reported separately by ShakeOffset, as a
// screen-space shift, so it still works in a scene exactly one screen wide.
//
// Continuity: the view chases its goal with SmoothDamp, zone and lock changes
// blend their effect in and out with a smoothstep weight, and each blend
// starts from the goal of the previous frame. A zone or lock therefore never
// moves the view by more than a normal step.
//
// Determinism: the same configuration and the same sequence of calls give the
// same results on one platform. The follow code uses only +, -, *, / and
// comparisons. The shake uses math.Sin and math.Pow, and Go may fuse
// multiply-add on arm64, so bit-identical results across architectures are
// not claimed. Update does not allocate.
//
// The dead zone, look-ahead flip rule, zones, arena lock and shake follow
// pixelcore world/camera.js (see THIRD_PARTY_NOTICES.md).
type Rig2D struct {
	cfg   Rig2DConfig
	zones []Zone

	started    bool
	window     Vec2 // dead-zone filtered focus
	lookX      lookAxis
	lookY      lookAxis
	pos, vel   Vec2 // smoothed view top-left, before snapping
	out, prev  Vec2 // reported position now and one update ago
	shake      *Shake
	shakeOff   Vec2
	zone       int // index into zones, or -1
	zoneW      float64
	zoneBlend  float64
	from, last Vec2 // blend start, and the blended goal of the last update

	lockOn, lockMeasure bool
	lockW, lockBlend    float64
	lock                LockOptions
	lockFrom            Vec2
}

// NewRig2D creates a Rig2D. It allocates once; Update does not.
func NewRig2D(cfg Rig2DConfig) *Rig2D {
	if !(cfg.View.X > 0) || !finite(cfg.View.X) {
		cfg.View.X = 320
	}
	if !(cfg.View.Y > 0) || !finite(cfg.View.Y) {
		cfg.View.Y = 180
	}
	if cfg.Clamp && !cfg.Bounds.valid() {
		cfg.Clamp = false
	}
	def := func(v *float64, d float64) {
		if !finite(*v) || *v == 0 {
			*v = d
		}
	}
	def(&cfg.LookSpeed, 110)
	def(&cfg.LookFlipDist, 24)
	def(&cfg.LookFlipTime, 0.3)
	def(&cfg.SmoothTime, 0.1)
	def(&cfg.ZoneBlend, 0.4)
	def(&cfg.LockBlend, 0.6)
	def(&cfg.LockPanSpeed, 200)
	if cfg.Shake.MaxOffset == (Vec3{}) {
		cfg.Shake.MaxOffset = Vec3{6, 4, 0}
		if cfg.Shake.Exponent == 0 {
			cfg.Shake.Exponent = 1
		}
	}
	return &Rig2D{cfg: cfg, zone: -1, zoneW: 1, shake: NewShake(cfg.Shake, cfg.ShakeScale)}
}

// SetBounds sets the clamp rectangle and turns the clamp on. A non-finite or
// negative rectangle is ignored. The view jumps if it was outside the new
// bounds; call Snap after a scene change.
func (r *Rig2D) SetBounds(b Rect) {
	if b.valid() {
		r.cfg.Bounds, r.cfg.Clamp = b, true
	}
}

// ClearBounds turns the bounds clamp off.
func (r *Rig2D) ClearBounds() { r.cfg.Clamp = false }

// SetZones replaces the zones with a copy of z, dropping invalid ones, and
// leaves any current zone. Setup only: it allocates.
func (r *Rig2D) SetZones(z []Zone) {
	r.zones = r.zones[:0]
	for _, zn := range z {
		if zn.valid() {
			if zn.Kind == ZoneLock && zn.Bounds == (Rect{}) {
				zn.Bounds = zn.Trigger
			}
			r.zones = append(r.zones, zn)
		}
	}
	r.zone, r.zoneW = -1, 1
}

// Lock holds the view inside o.Bounds, easing in over the blend time. The
// scene bounds still clamp, and a camera zone keeps working inside the lock.
// The focus is not kept in view outside the lock: seal the arena. Repeating
// the same lock every frame is safe and changes nothing. An invalid lock is
// ignored.
func (r *Rig2D) Lock(o LockOptions) {
	if !o.Bounds.valid() || !finite(o.Blend) {
		return
	}
	if r.lockOn && r.lock == o {
		return
	}
	r.lock, r.lockOn = o, true
	r.lockFrom = r.pos
	r.lockW = 0
	r.lockBlend = o.Blend
	r.lockMeasure = o.Blend == 0
	if r.lockMeasure {
		r.lockBlend = r.cfg.LockBlend
	}
	if !r.started || o.Blend < 0 {
		r.lockW, r.lockMeasure = 1, false
	}
}

// ClearLock releases the arena lock; the view eases back to the free follow.
// blend is in seconds: zero selects the default (lengthened for the
// distance), negative cuts. It is safe to call with no lock set.
func (r *Rig2D) ClearLock(blend float64) {
	if !finite(blend) {
		return
	}
	if blend != 0 {
		r.lockBlend, r.lockMeasure = math.Max(0, blend), false
	} else if r.lockOn {
		r.lockBlend, r.lockMeasure = r.cfg.LockBlend, true
	}
	r.lockOn = false
	if !r.started || blend < 0 {
		r.lockW = 0
	}
}

// Locked reports whether an arena lock is set, and its eased weight in [0,1].
func (r *Rig2D) Locked() (bool, float64) { return r.lockOn, r.lockW }

// AddTrauma adds shake trauma in [0,1]. See Shake.AddTrauma.
func (r *Rig2D) AddTrauma(amount float64) { r.shake.AddTrauma(amount) }

// Position returns the top-left of the view in world pixels, without shake.
// With PixelSnap it is a whole number on each axis that has one inside the
// bounds.
func (r *Rig2D) Position() Vec2 { return r.out }

// Prev returns Position as of the update before the last, for render
// interpolation.
func (r *Rig2D) Prev() Vec2 { return r.prev }

// Interp returns the position between the last two updates; alpha is in [0,1].
func (r *Rig2D) Interp(alpha float64) Vec2 {
	return Vec2{r.prev.X + (r.out.X-r.prev.X)*alpha, r.prev.Y + (r.out.Y-r.prev.Y)*alpha}
}

// Center returns the centre of the view in world pixels.
func (r *Rig2D) Center() Vec2 {
	return Vec2{r.out.X + r.cfg.View.X/2, r.out.Y + r.cfg.View.Y/2}
}

// ShakeOffset returns the screen-space shake shift in pixels. It is not
// clamped by the bounds.
func (r *Rig2D) ShakeOffset() Vec2 { return r.shakeOff }

// Zone returns the index of the zone steering the view, or -1.
func (r *Rig2D) Zone() int { return r.zone }

// Sees reports whether the world rectangle, grown by margin, overlaps the view.
func (r *Rig2D) Sees(x, y, w, h, margin float64) bool {
	p, v := r.out, r.cfg.View
	return x+w > p.X-margin && x < p.X+v.X+margin && y+h > p.Y-margin && y < p.Y+v.Y+margin
}

// UpdateShake advances only the shake. Call it instead of Update during a
// hitstop, so the world holds still and the impact still rattles the view.
func (r *Rig2D) UpdateShake(dt float64) {
	off, _ := r.shake.Update(dt)
	r.shakeOff = Vec2{off.X, off.Y}
}

// Snap puts the view where it wants to be for focus, with no smoothing, and
// resets the dead zone and look-ahead. Use it after a teleport or scene change.
func (r *Rig2D) Snap(focus Vec2) {
	if !finite(focus.X, focus.Y) {
		return
	}
	r.window = focus
	r.lookX.reset(focus.X)
	r.lookY.reset(focus.Y)
	r.zone = r.zoneAt(focus)
	r.zoneW = 1
	if r.lockOn {
		r.lockW = 1
	}
	r.lockMeasure = false
	g := r.resolve(true)
	r.pos, r.vel = r.clampPos(g), Vec2{}
	r.from, r.last = g, g
	r.finish()
	r.prev = r.out
	r.shakeOff = Vec2{}
	r.started = true
}

func (r *Rig2D) zoneAt(f Vec2) int {
	for i := range r.zones {
		if r.zones[i].Trigger.contains(f) {
			return i
		}
	}
	return -1
}

// resolve returns the view top-left the current mode asks for, before the
// zone blend, smoothing and bounds clamp.
func (r *Rig2D) resolve(withLock bool) Vec2 {
	c := Vec2{r.window.X + r.lookX.look, r.window.Y + r.lookY.look}
	v := r.cfg.View
	if r.zone >= 0 {
		z := &r.zones[r.zone]
		switch z.Kind {
		case ZoneOffset:
			c.X += z.Offset.X
			c.Y += z.Offset.Y
		case ZoneVista:
			if z.HasTarget {
				c = z.Target
			} else {
				c = Vec2{z.Trigger.X + z.Trigger.W/2, z.Trigger.Y + z.Trigger.H/2}
			}
		}
	}
	p := Vec2{c.X - v.X/2, c.Y - v.Y/2}
	if r.zone >= 0 && r.zones[r.zone].Kind == ZoneLock {
		z := &r.zones[r.zone]
		if !z.FreeX {
			p.X = clampAxis(p.X, z.Bounds.X, z.Bounds.W, v.X)
		}
		if !z.FreeY {
			p.Y = clampAxis(p.Y, z.Bounds.Y, z.Bounds.H, v.Y)
		}
	}
	if withLock && r.lockW > 0 {
		e := smoothstep(r.lockW)
		b := r.lock.Bounds
		if !r.lock.FreeX {
			lx := clampAxis(p.X, b.X, b.W, v.X)
			if r.lockOn {
				p.X = r.lockFrom.X + (lx-r.lockFrom.X)*e
			} else {
				p.X += (lx - p.X) * e
			}
		}
		if !r.lock.FreeY {
			ly := clampAxis(p.Y, b.Y, b.H, v.Y)
			if r.lockOn {
				p.Y = r.lockFrom.Y + (ly-r.lockFrom.Y)*e
			} else {
				p.Y += (ly - p.Y) * e
			}
		}
	}
	return p
}

func (r *Rig2D) clampPos(p Vec2) Vec2 {
	if !r.cfg.Clamp {
		return p
	}
	b, v := r.cfg.Bounds, r.cfg.View
	return Vec2{clampAxis(p.X, b.X, b.W, v.X), clampAxis(p.Y, b.Y, b.H, v.Y)}
}

// finish sets the reported position from the smoothed one.
func (r *Rig2D) finish() {
	r.out = r.pos
	if !r.cfg.PixelSnap {
		return
	}
	if !r.cfg.Clamp {
		r.out = Vec2{math.Round(r.pos.X), math.Round(r.pos.Y)}
		return
	}
	b, v := r.cfg.Bounds, r.cfg.View
	x0, x1 := axisRange(b.X, b.W, v.X)
	y0, y1 := axisRange(b.Y, b.H, v.Y)
	r.out = Vec2{snapAxis(r.pos.X, x0, x1), snapAxis(r.pos.Y, y0, y1)}
}

// Update advances the camera by dt seconds toward focus, the point to keep in
// view (for example a character's centre). A non-finite dt counts as zero and
// a non-finite focus is ignored. The first call snaps.
func (r *Rig2D) Update(dt float64, focus Vec2) {
	if !finite(dt) || dt < 0 {
		dt = 0
	}
	if !finite(focus.X, focus.Y) {
		focus = r.window
	}
	if !r.started {
		r.Snap(focus)
	}
	r.prev = r.out
	cfg := &r.cfg

	// Dead zone: the window moves only when the focus pushes an edge.
	hx, hy := cfg.DeadZone.X/2, cfg.DeadZone.Y/2
	if focus.X > r.window.X+hx {
		r.window.X = focus.X - hx
	} else if focus.X < r.window.X-hx {
		r.window.X = focus.X + hx
	}
	if focus.Y > r.window.Y+hy {
		r.window.Y = focus.Y - hy
	} else if focus.Y < r.window.Y-hy {
		r.window.Y = focus.Y + hy
	}

	r.lookX.step(focus.X, dt, cfg.LookAhead.X, cfg.LookSpeed, cfg.LookFlipDist, cfg.LookFlipTime)
	r.lookY.step(focus.Y, dt, cfg.LookAhead.Y, cfg.LookSpeed, cfg.LookFlipDist, cfg.LookFlipTime)

	// Arena lock: size a default-length ease to its distance, then advance it.
	if r.lockMeasure {
		r.lockMeasure = false
		free := r.resolve(false)
		sx, sy := free.X, free.Y
		if r.lockOn {
			sx, sy = r.lockFrom.X, r.lockFrom.Y
		}
		b, v := r.lock.Bounds, cfg.View
		far := 0.0
		if !r.lock.FreeX {
			far = math.Abs(clampAxis(free.X, b.X, b.W, v.X) - sx)
		}
		if !r.lock.FreeY {
			far = math.Max(far, math.Abs(clampAxis(free.Y, b.Y, b.H, v.Y)-sy))
		}
		if cfg.LockPanSpeed > 0 && far/cfg.LockPanSpeed > r.lockBlend {
			r.lockBlend = far / cfg.LockPanSpeed
		}
	}
	goal := 0.0
	if r.lockOn {
		goal = 1
	}
	if r.lockW != goal {
		if r.lockBlend > 0 {
			r.lockW = approach(r.lockW, goal, dt/r.lockBlend)
		} else {
			r.lockW = goal
		}
	}

	// Zones: a change starts a blend from the goal of the last update.
	if z := r.zoneAt(focus); z != r.zone {
		blend := cfg.ZoneBlend
		switch {
		case z >= 0 && r.zones[z].Blend != 0:
			blend = r.zones[z].Blend
		case z < 0 && r.zone >= 0 && r.zones[r.zone].Blend != 0:
			blend = r.zones[r.zone].Blend
		}
		r.from, r.zone = r.last, z
		r.zoneBlend = blend
		r.zoneW = 1
		if blend > 0 {
			r.zoneW = 0
		}
	}
	if r.zoneW < 1 {
		r.zoneW = math.Min(1, r.zoneW+dt/r.zoneBlend)
	}
	want := r.resolve(true)
	e := smoothstep(r.zoneW)
	goalPos := Vec2{r.from.X + (want.X-r.from.X)*e, r.from.Y + (want.Y-r.from.Y)*e}
	r.last = goalPos

	// Smooth, then clamp. A clamped axis loses its speed so it does not
	// build up against the wall.
	nx, vx := SmoothDamp(r.pos.X, goalPos.X, r.vel.X, cfg.SmoothTime, dt)
	ny, vy := SmoothDamp(r.pos.Y, goalPos.Y, r.vel.Y, cfg.SmoothTime, dt)
	c := r.clampPos(Vec2{nx, ny})
	if c.X != nx {
		vx = 0
	}
	if c.Y != ny {
		vy = 0
	}
	r.pos, r.vel = c, Vec2{vx, vy}
	r.finish()
	r.UpdateShake(dt)
}
