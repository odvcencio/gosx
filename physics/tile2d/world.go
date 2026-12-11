package tile2d

import "math"

// DefaultLiftMomentum is the default time, in seconds, an actor keeps a solid's
// velocity after leaving it, so jumping off a rising lift keeps the lift's
// speed (pixelcore LIFT_MOMENTUM_TIME, phys/mover.js:35).
const DefaultLiftMomentum = 0.1

// MaxMove is the largest distance one move call travels. A longer request is
// clamped, so a corrupt speed cannot stall a step.
const MaxMove = 1 << 14

// World holds the actors and solids that move over one Map.
type World struct {
	// Map is the tile collision data.
	Map *Map
	// LiftMomentum is how long, in seconds, a lift's velocity stays on an actor
	// that left it (LiftVX, LiftVY). The default is DefaultLiftMomentum.
	LiftMomentum float64

	actors   []*Actor
	solids   []*Solid
	dt       float64
	carrying bool
	scratch  []*Actor
	// solidMoves counts Solid.Move calls in progress (nested included).
	// RemoveActor during a move only marks the actor; the slice is
	// compacted when the outermost move finishes, so the move loops never
	// range over a shifted slice with a cleared tail slot.
	solidMoves int
}

// NewWorld returns a world over m.
func NewWorld(m *Map) *World {
	return &World{Map: m, LiftMomentum: DefaultLiftMomentum}
}

// Actors returns the registered actors in creation order. Do not modify the slice.
func (w *World) Actors() []*Actor { return w.actors }

// Solids returns the registered solids in creation order. Do not modify the slice.
func (w *World) Solids() []*Solid { return w.solids }

// AddActor creates and registers an actor with top-left (x, y) and size (aw, ah),
// each at least 1.
func (w *World) AddActor(x, y, aw, ah int) *Actor {
	a := &Actor{world: w, X: x, Y: y, W: max(aw, 1), H: max(ah, 1),
		Collidable: true, StepUp: 1, StepDown: 1, StickDown: true, LadderGrab: 1}
	w.actors = append(w.actors, a)
	return a
}

// RemoveActor unregisters a, keeping the order of the others. Called from
// a Squish callback (i.e. during Solid.Move) it only marks a for removal;
// the compaction runs when the outermost move returns.
func (w *World) RemoveActor(a *Actor) {
	for i, b := range w.actors {
		if b == a {
			if w.solidMoves > 0 {
				a.removed = true
				return
			}
			copy(w.actors[i:], w.actors[i+1:])
			w.actors[len(w.actors)-1] = nil
			w.actors = w.actors[:len(w.actors)-1]
			return
		}
	}
}

// flushRemovedActors compacts away actors marked during a Solid.Move.
func (w *World) flushRemovedActors() {
	out := w.actors[:0]
	for _, a := range w.actors {
		if a.removed {
			a.removed = false
			continue
		}
		out = append(out, a)
	}
	for i := len(out); i < len(w.actors); i++ {
		w.actors[i] = nil
	}
	w.actors = out
}

// SolidOpts configure AddSolid.
type SolidOpts struct {
	// OneWay makes only the top edge solid, and only from above (a jump-through lift).
	OneWay bool
	// Material is reported to riders as Actor.GroundMat (0 = none).
	Material uint8
}

// AddSolid creates and registers a moving solid with top-left (x, y) and size (sw, sh).
func (w *World) AddSolid(x, y, sw, sh int, o SolidOpts) *Solid {
	s := &Solid{world: w, X: x, Y: y, W: max(sw, 1), H: max(sh, 1),
		Collidable: true, OneWay: o.OneWay, Material: o.Material}
	w.solids = append(w.solids, s)
	return s
}

// RemoveSolid unregisters s, keeping the order of the others.
func (w *World) RemoveSolid(s *Solid) {
	for i, b := range w.solids {
		if b == s {
			copy(w.solids[i:], w.solids[i+1:])
			w.solids[len(w.solids)-1] = nil
			w.solids = w.solids[:len(w.solids)-1]
			return
		}
	}
}

// BeginStep starts a fixed step of dt seconds. Call it once per step, before
// moving solids and actors. It records dt (to turn solid moves into speeds),
// counts down drop-through and lift-momentum timers, and clears the speed of
// solids that did not move last step.
func (w *World) BeginStep(dt float64) {
	if !(dt > 0) || math.IsInf(dt, 1) {
		dt = 0
	}
	w.dt = dt
	for _, a := range w.actors {
		if a.DropTimer > 0 {
			a.DropTimer -= dt
			if a.DropTimer <= 1e-6 {
				a.DropTimer = 0
			}
		}
		if a.LiftTimer > 0 {
			a.LiftTimer -= dt
			if a.LiftTimer <= 1e-6 {
				a.LiftTimer, a.LiftVX, a.LiftVY = 0, 0, 0
			}
		}
	}
	for _, s := range w.solids {
		if !s.moved {
			s.VX, s.VY = 0, 0
		}
		s.moved = false
	}
}

// Collide reports whether actor a placed at (x, y) would overlap solid tiles or
// collidable full solids.
func (w *World) Collide(a *Actor, x, y int) bool {
	return w.CollideRect(x, y, a.W, a.H, nil)
}

// CollideRect reports whether a rectangle overlaps solid tiles or collidable
// full solids, skipping ignore.
func (w *World) CollideRect(x, y, rw, rh int, ignore *Solid) bool {
	if w.Map.RectSolid(x, y, rw, rh) {
		return true
	}
	for _, s := range w.solids {
		if s != ignore && s.Collidable && !s.OneWay &&
			x < s.X+s.W && x+rw > s.X && y < s.Y+s.H && y+rh > s.Y {
			return true
		}
	}
	return false
}

// SolidAt reports whether the world point is inside a solid tile or a
// collidable full solid. It fits interface{ SolidAt(x, y float64) bool }.
func (w *World) SolidAt(x, y float64) bool {
	if x != x || y != y {
		return false
	}
	ix, iy := floorInt(x), floorInt(y)
	if w.Map.solidPx(ix, iy) {
		return true
	}
	for _, s := range w.solids {
		if s.Collidable && !s.OneWay && ix >= s.X && ix < s.X+s.W && iy >= s.Y && iy < s.Y+s.H {
			return true
		}
	}
	return false
}

// supportAt reports whether actor a placed at (x, y) is held up: solid ground
// directly below, or a one-way top exactly under the feet.
func (w *World) supportAt(a *Actor, x, y int) bool {
	if w.Collide(a, x, y+1) {
		return true
	}
	feet := y + a.H
	if a.passesTopAt(x, feet) {
		return false
	}
	if w.Map.OneWayAt(x, feet, a.W) {
		return true
	}
	for _, s := range w.solids {
		if s.Collidable && s.OneWay && s.Y == feet && x < s.X+s.W && x+a.W > s.X {
			return true
		}
	}
	return false
}

// solidUnder returns the solid directly under the actor's feet, or nil. With
// oneWay it looks for one-way solids instead of full ones.
func (w *World) solidUnder(a *Actor, oneWay bool) *Solid {
	feet := a.Y + a.H
	for _, s := range w.solids {
		if s.Collidable && s.OneWay == oneWay && s.Y == feet && a.X < s.X+s.W && a.X+a.W > s.X {
			return s
		}
	}
	return nil
}

// ActorIn reports whether any actor overlaps the rectangle.
func (w *World) ActorIn(x, y, rw, rh int) bool {
	for _, a := range w.actors {
		if a.X < x+rw && a.X+a.W > x && a.Y < y+rh && a.Y+a.H > y {
			return true
		}
	}
	return false
}

// roundSym rounds half away from zero (pixelcore roundSym, phys/mover.js:38).
func roundSym(v float64) int {
	if v >= 0 {
		return int(math.Floor(v + 0.5))
	}
	return -int(math.Floor(-v + 0.5))
}

// clampMove drops NaN and limits |v| to MaxMove.
func clampMove(v float64) float64 {
	if v != v {
		return 0
	}
	if v > MaxMove {
		return MaxMove
	}
	if v < -MaxMove {
		return -MaxMove
	}
	return v
}
