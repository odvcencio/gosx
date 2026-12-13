package tile2d

// Actor is an integer-positioned box that moves one unit at a time, X first
// then Y, and never ends a move overlapping solid geometry it did not already
// overlap. Moving is the only way it changes position, so it cannot tunnel at
// any speed. Make actors with World.AddActor.
//
// The exported fields are the owner's switches (set them freely) and the
// contacts (written by UpdateContacts; treat them as read-only).
type Actor struct {
	world *World

	// X, Y is the top-left corner; W, H is the size. Move with MoveX, MoveY and
	// Place rather than by writing X and Y.
	X, Y, W, H int
	// RX, RY are the sub-unit remainders, in (-0.5, 0.5].
	RX, RY float64

	// Data is free for the owner (an entity id, a controller).
	Data any

	// Collidable actors are pushed and carried by solids.
	Collidable bool
	// IgnoreOneWay passes through one-way tops (climbing, swimming).
	IgnoreOneWay bool
	// Climbing means the actor is on a ladder: it passes a one-way top only where
	// a climbable tile continues under it.
	Climbing bool
	// DropTimer is the seconds left of "fall through one-way tops". BeginStep
	// counts it down.
	DropTimer float64
	// Rising is set by the owner while the actor moves up: a one-way top it is
	// rising through is not ground.
	Rising bool
	// StepUp is how many units a grounded actor is lifted per unit of blocked
	// horizontal move (1 = walk up 45 degree slopes; 0 = slopes are walls). In
	// the air at most 1.
	StepUp int
	// StepDown is how many units a grounded actor follows the ground down per
	// unit moved (1 = 45 degrees).
	StepDown int
	// StickDown keeps the actor on the ground when it walks downhill.
	StickDown bool
	// LadderGrab is the half-width of the strip down the body centre that must
	// overlap a ladder for OnLadder: 1 means a strip 2 units wide.
	LadderGrab int
	// Squish is called when a solid pushes this actor into geometry.
	Squish func(a *Actor, by *Solid)

	// Contacts, refreshed by UpdateContacts.

	OnGround bool
	// OnOneWay is true while standing on a one-way top (drop-through is possible).
	OnOneWay bool
	// OnWall is -1 with a wall on the left, +1 on the right, 0 none (right wins).
	OnWall       int
	WallL, WallR bool
	OnCeiling    bool
	// OnLadder is true when the body centre overlaps a climbable tile; LadderX is
	// that tile's centre x.
	OnLadder bool
	LadderX  int
	// LadderBelow is true when a ladder top is directly under the feet, at
	// LadderBelowX.
	LadderBelow  bool
	LadderBelowX int
	// OnSlope is -1 on a slope that rises to the left, +1 rising to the right, 0 otherwise.
	OnSlope int
	// GroundKind and GroundMat describe what is underfoot (KindEmpty in the air).
	GroundKind Kind
	GroundMat  uint8
	// Riding is the solid the actor stands on, if any.
	Riding *Solid
	// LiftVX and LiftVY are the velocity (units per second) of the solid last
	// ridden; they stay valid while LiftTimer > 0.
	LiftVX, LiftVY, LiftTimer float64

	rider   bool
	removed bool // marked by RemoveActor during a Solid.Move; compacted when it ends
}

// Right returns X+W.
func (a *Actor) Right() int { return a.X + a.W }

// Bottom returns Y+H.
func (a *Actor) Bottom() int { return a.Y + a.H }

// Box returns the actor's box.
func (a *Actor) Box() Box { return Box{a.X, a.Y, a.W, a.H} }

// Place teleports the actor with no collision test and clears the remainders.
func (a *Actor) Place(x, y int) {
	a.X, a.Y, a.RX, a.RY = x, y, 0, 0
}

// PassesOneWay reports whether one-way tops currently do not hold this actor.
func (a *Actor) PassesOneWay() bool { return a.IgnoreOneWay || a.DropTimer > 0 }

// passesTopAt reports whether the actor, with its feet on row feet at column x,
// passes a one-way top there: always when PassesOneWay, and while Climbing only
// where a climbable tile lies in the row under the feet.
func (a *Actor) passesTopAt(x, feet int) bool {
	if a.PassesOneWay() {
		return true
	}
	if !a.Climbing {
		return false
	}
	lg := max(a.LadderGrab, 1)
	_, ok := a.world.Map.ClimbAt(x+a.W>>1-lg, feet, lg*2, 1)
	return ok
}

// CollideAt reports whether the actor would overlap solid geometry at (x, y).
func (a *Actor) CollideAt(x, y int) bool { return a.world.Collide(a, x, y) }

// Depenetrate moves an actor that overlaps solid geometry (it was teleported
// into a slope, a solid became collidable around it) to the nearest free
// position within maxDist units: straight up first, then left, right and down at
// the same distance. It reports whether the actor is free afterwards.
func (a *Actor) Depenetrate(maxDist int) bool {
	w := a.world
	x, y := a.X, a.Y
	if !w.Collide(a, x, y) {
		return true
	}
	for d := 1; d <= maxDist; d++ {
		switch {
		case !w.Collide(a, x, y-d):
			a.Y, a.RY = y-d, 0
		case !w.Collide(a, x-d, y):
			a.X, a.RX = x-d, 0
		case !w.Collide(a, x+d, y):
			a.X, a.RX = x+d, 0
		case !w.Collide(a, x, y+d):
			a.Y, a.RY = y+d, 0
		default:
			continue
		}
		return true
	}
	return false
}

// MoveX moves by a float distance. The remainder accumulates, whole units are
// stepped one at a time, and a blocked move stops at the obstacle and reports
// true (the caller knows the direction from the sign of amount). A distance of 0
// never moves, and NaN is ignored; a longer move than MaxMove is clamped.
//
// nudgeUp is how many extra units the actor may pop up to clear a lip (ledge
// pop, dash correction); nudgeDown is how many it may duck down.
func (a *Actor) MoveX(amount float64, nudgeUp, nudgeDown int) bool {
	amount = clampMove(amount)
	if amount == 0 { // a remainder of exactly +-0.5 must not turn "no move" into 1 unit
		return false
	}
	a.RX += amount
	n := roundSym(a.RX)
	if n == 0 {
		return false
	}
	a.RX -= float64(n)
	return a.moveXExact(n, nudgeUp, nudgeDown, nil)
}

// MoveY moves by a float distance (positive is down); see MoveX.
//
// cornerNudge is how many units the actor may slide sideways to clear a ceiling
// corner while rising; prefer is -1 or +1 to nudge only that way, 0 for either
// (nearest first).
func (a *Actor) MoveY(amount float64, cornerNudge, prefer int) bool {
	amount = clampMove(amount)
	if amount == 0 {
		return false
	}
	a.RY += amount
	n := roundSym(a.RY)
	if n == 0 {
		return false
	}
	a.RY -= float64(n)
	return a.moveYExact(n, cornerNudge, prefer, nil)
}

// moveXExact moves n whole units. pusher is the solid shoving the actor: a
// block then calls Squish instead of reporting to the caller.
func (a *Actor) moveXExact(n, nudgeUp, nudgeDown int, pusher *Solid) bool {
	w := a.world
	s := 1
	if n < 0 {
		s = -1
	}
	glue := a.StickDown && a.OnGround && !w.carrying
	for n != 0 {
		if !w.Collide(a, a.X+s, a.Y) {
			a.X += s
			n -= s
			if glue && !w.supportAt(a, a.X, a.Y) {
				// the ground fell away by up to StepDown units: walking downhill, follow it
				d := 1
				for d <= a.StepDown && !w.supportAt(a, a.X, a.Y+d) {
					d++
				}
				if d <= a.StepDown {
					a.Y += d
				} else {
					glue = false // a real ledge: let go
				}
			}
			continue
		}
		// blocked: a rise of up to StepUp units (1 in the air) is a slope or a lip: walk up it
		up := 0
		if a.OnGround {
			up = a.StepUp
		} else if a.StepUp > 0 {
			up = 1
		}
		climbed := false
		for i := 1; i <= up; i++ {
			if !w.Collide(a, a.X+s, a.Y-i) {
				a.X += s
				a.Y -= i
				n -= s
				climbed = true
				break
			}
		}
		if climbed {
			continue
		}
		nudged := false
		for i := 1; i <= nudgeUp; i++ {
			if !w.Collide(a, a.X+s, a.Y-i) {
				a.X += s
				a.Y -= i
				nudged = true
				break
			}
		}
		if !nudged {
			for i := 1; i <= nudgeDown; i++ {
				if !w.Collide(a, a.X+s, a.Y+i) {
					a.X += s
					a.Y += i
					nudged = true
					break
				}
			}
		}
		if nudged {
			n -= s
			glue = false
			continue
		}
		a.RX = 0
		if pusher != nil && a.Squish != nil {
			a.Squish(a, pusher)
		}
		return true
	}
	return false
}

func (a *Actor) moveYExact(n, cornerNudge, prefer int, pusher *Solid) bool {
	w := a.world
	s := 1
	if n < 0 {
		s = -1
	}
	for n != 0 {
		var blocked bool
		if s > 0 {
			blocked = w.supportAt(a, a.X, a.Y)
		} else {
			blocked = w.Collide(a, a.X, a.Y-1)
		}
		if !blocked {
			a.Y += s
			n -= s
			continue
		}
		if s < 0 && cornerNudge > 0 {
			nudged := false
			for i := 1; i <= cornerNudge && !nudged; i++ {
				if prefer >= 0 && !w.Collide(a, a.X+i, a.Y-1) {
					a.X += i
					nudged = true
				} else if prefer <= 0 && !w.Collide(a, a.X-i, a.Y-1) {
					a.X -= i
					nudged = true
				}
			}
			if nudged {
				a.Y--
				n++
				continue
			}
		}
		a.RY = 0
		if pusher != nil && a.Squish != nil {
			a.Squish(a, pusher)
		}
		return true
	}
	return false
}

// WallAt reports whether a wall lies within dist units on side dir (-1 or +1).
// Slopes do not count: the probe box is shortened from the bottom so a rising
// slope ahead is not taken for a wall.
func (a *Actor) WallAt(dir, dist int) bool {
	cut := min(dist+1, max(a.H-4, 0))
	return a.world.CollideRect(a.X+dir*dist, a.Y, a.W, a.H-cut, nil)
}

// IsRiding reports whether the actor stands on s.
func (a *Actor) IsRiding(s *Solid) bool {
	if a.Y+a.H != s.Y || a.X >= s.X+s.W || a.X+a.W <= s.X {
		return false
	}
	return !(s.OneWay && a.passesTopAt(a.X, s.Y))
}

func (a *Actor) standable(k Kind, px, py int) bool {
	m := a.world.Map
	if m.Blocks(k) || k == KindSlopeR || k == KindSlopeL {
		return true
	}
	t := m.tile
	return m.OneWayTop(fdiv(px, t), fdiv(py, t))
}

// UpdateContacts refreshes every contact field from the current position. Call
// it after moving.
func (a *Actor) UpdateContacts() {
	w := a.world
	m := w.Map
	x, y, aw, ah := a.X, a.Y, a.W, a.H
	footY := y + ah
	midX := x + aw>>1

	ground, oneWay := false, false
	var riding *Solid
	if w.Collide(a, x, y+1) {
		ground = true
		riding = w.solidUnder(a, false)
	} else if !a.passesTopAt(x, footY) && !a.Rising {
		if m.OneWayAt(x, footY, aw) {
			ground, oneWay = true, true
		} else if riding = w.solidUnder(a, true); riding != nil {
			ground, oneWay = true, true
		}
	}
	a.OnGround, a.OnOneWay, a.Riding = ground, oneWay, riding

	gk, gm, slope := KindEmpty, uint8(0), 0
	if ground {
		if m.KindAt(x+aw-1, footY) == KindSlopeR {
			slope = 1
		} else if m.KindAt(x, footY) == KindSlopeL {
			slope = -1
		}
		if riding != nil {
			gk, gm = KindSolid, riding.Material
		} else {
			px := midX
			gk = m.KindAt(px, footY)
			if !a.standable(gk, px, footY) {
				px = x
				gk = m.KindAt(px, footY)
			}
			if !a.standable(gk, px, footY) {
				px = x + aw - 1
				gk = m.KindAt(px, footY)
			}
			if !a.standable(gk, px, footY) {
				gk = KindEmpty
			} else {
				gm = m.MatAt(px, footY)
			}
		}
	}
	a.GroundKind, a.GroundMat, a.OnSlope = gk, gm, slope

	a.WallR = a.WallAt(1, 1)
	a.WallL = a.WallAt(-1, 1)
	switch {
	case a.WallR:
		a.OnWall = 1
	case a.WallL:
		a.OnWall = -1
	default:
		a.OnWall = 0
	}
	a.OnCeiling = w.Collide(a, x, y-1)

	// ladders: the 2 unit centre strip first (the nearer of two neighbouring
	// ladders wins), then the wider grab strip
	lg := a.LadderGrab
	lx, ok := m.ClimbAt(midX-1, y, 2, ah)
	if !ok && lg > 1 {
		lx, ok = m.ClimbAt(midX-lg, y, lg*2, ah)
	}
	a.LadderX, a.OnLadder = lx, ok
	lb, okb := 0, false
	if fmod(footY, m.tile) == 0 {
		lb, okb = m.ClimbAt(midX-1, footY, 2, 1)
		if !okb && lg > 1 {
			lb, okb = m.ClimbAt(midX-lg, footY, lg*2, 1)
		}
	}
	a.LadderBelowX, a.LadderBelow = lb, okb
}
