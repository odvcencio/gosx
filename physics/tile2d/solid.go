package tile2d

// Solid is a moving box: a lift, a moving platform, a crusher. Nothing stops a
// solid. When it moves it carries the actors standing on it and pushes the
// actors it runs into; an actor that cannot be pushed further gets its Squish
// callback. Make solids with World.AddSolid.
type Solid struct {
	world *World

	// X, Y is the top-left corner; W, H the size. Move with Move and MoveTo.
	X, Y, W, H int
	// RX, RY are the sub-unit remainders.
	RX, RY float64
	// Collidable solids block actors (it is cleared internally while the solid moves).
	Collidable bool
	// OneWay makes only the top edge solid, and only from above.
	OneWay bool
	// Material is reported to riders as Actor.GroundMat.
	Material uint8
	// VX, VY are the velocity of the last move in units per second, 0 after a
	// step with no move. They need World.BeginStep to have set the step length.
	VX, VY float64
	// Data is free for the owner.
	Data any

	moved  bool
	inMove bool // true while this solid's Move is processing actors
}

// Overlaps reports whether the actor's box overlaps this solid's box.
func (s *Solid) Overlaps(a *Actor) bool {
	return a.X < s.X+s.W && a.X+a.W > s.X && a.Y < s.Y+s.H && a.Y+a.H > s.Y
}

// Move moves by a float distance, carrying riders and pushing whatever is in the
// way. Call it at most once per step. The solid moves in one jump, so a move
// longer than the solid itself can pass over an actor that stands in its path:
// keep each step's move shorter than the solid's size, or call Move in pieces.
func (s *Solid) Move(dx, dy float64) {
	w := s.world
	w.solidMoves++
	defer func() {
		w.solidMoves--
		if w.solidMoves == 0 {
			w.flushRemovedActors()
		}
	}()
	dx, dy = clampMove(dx), clampMove(dy)
	s.RX += dx
	s.RY += dy
	// an axis with no motion asked does not move: a remainder of exactly +-0.5
	// would otherwise flip the solid 1 unit back and forth every step
	mx, my := 0, 0
	if dx != 0 {
		mx = roundSym(s.RX)
	}
	if dy != 0 {
		my = roundSym(s.RY)
	}
	if w.dt > 0 {
		s.VX, s.VY = dx/w.dt, dy/w.dt
	} else {
		s.VX, s.VY = 0, 0
	}
	s.moved = true
	if !s.Collidable && !s.inMove {
		// Disabled by the owner: travel without pushing or carrying, and
		// stay disabled (inMove distinguishes this from the transient
		// cleared flag of a move already in progress).
		if mx != 0 {
			s.RX -= float64(mx)
			s.X += mx
		}
		if my != 0 {
			s.RY -= float64(my)
			s.Y += my
		}
		return
	}
	s.inMove = true
	defer func() { s.inMove = false }()
	if mx == 0 && my == 0 {
		s.tagRiders() // sub-unit creep still counts as moving for lift momentum
		return
	}
	riders := w.scratch[:0]
	for _, a := range w.actors {
		a.rider = false
		if a.removed {
			continue
		}
		if a.Collidable && a.IsRiding(s) {
			a.rider = true
			riders = append(riders, a)
		}
	}
	s.Collidable = false // pushed actors must not collide with the thing pushing them
	w.carrying = true    // and carried actors must not glue themselves down into it
	if mx != 0 {
		s.RX -= float64(mx)
		s.X += mx
		for _, a := range w.actors {
			if a.removed || !a.Collidable {
				continue
			}
			if !s.OneWay && s.Overlaps(a) {
				d := s.X - (a.X + a.W)
				if mx > 0 {
					d = s.X + s.W - a.X
				}
				a.moveXExact(d, 0, 0, s)
				a.LiftVX, a.LiftTimer = s.VX, w.LiftMomentum
			} else if a.rider {
				a.moveXExact(mx, 0, 0, nil)
			}
		}
	}
	if my != 0 {
		s.RY -= float64(my)
		oldTop := s.Y
		s.Y += my
		for _, a := range w.actors {
			if a.removed || !a.Collidable {
				continue
			}
			if !s.OneWay && s.Overlaps(a) {
				d := s.Y - (a.Y + a.H)
				if my > 0 {
					d = s.Y + s.H - a.Y
				}
				a.moveYExact(d, 0, 0, s)
			} else if a.rider {
				a.moveYExact(my, 0, 0, nil)
			} else if s.OneWay && my < 0 && !a.passesTopAt(a.X, s.Y) {
				// a rising one-way platform scoops up actors whose feet it passes
				feet := a.Y + a.H
				if feet > s.Y && feet <= oldTop && a.X < s.X+s.W && a.X+a.W > s.X {
					a.moveYExact(s.Y-feet, 0, 0, nil)
				}
			}
		}
	}
	s.Collidable = true
	w.carrying = false
	for _, a := range riders {
		a.rider = false
		a.LiftVX, a.LiftVY, a.LiftTimer = s.VX, s.VY, w.LiftMomentum
	}
	for i := range riders {
		riders[i] = nil
	}
	w.scratch = riders[:0]
}

// MoveTo moves so the top-left reaches (x, y), carrying and pushing as Move does.
func (s *Solid) MoveTo(x, y float64) {
	s.Move(x-(float64(s.X)+s.RX), y-(float64(s.Y)+s.RY))
}

// Place teleports the solid with no carrying or pushing and clears the remainders.
func (s *Solid) Place(x, y int) { s.X, s.Y, s.RX, s.RY = x, y, 0, 0 }

func (s *Solid) tagRiders() {
	w := s.world
	for _, a := range w.actors {
		if !a.removed && a.Collidable && a.IsRiding(s) {
			a.LiftVX, a.LiftVY, a.LiftTimer = s.VX, s.VY, w.LiftMomentum
		}
	}
}
