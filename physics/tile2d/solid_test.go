package tile2d

import "testing"

func TestSolidCarriesRider(t *testing.T) {
	for _, T := range []int{4, 8, 16} {
		w := testWorld(t, T, "........", "........", "........", "........")
		w.Map = NewMap(mustGrid(t, 8, 4, T), Options{Outside: OutsideOpen})
		s := w.AddSolid(0, 2*T, 3*T, T/2+1, SolidOpts{Material: 5})
		a := w.AddActor(T, 2*T-4, 4, 4)
		a.UpdateContacts()
		if !a.OnGround || a.Riding != s || a.GroundMat != 5 {
			t.Fatalf("T=%d: ground %v riding %v mat %d", T, a.OnGround, a.Riding == s, a.GroundMat)
		}
		w.BeginStep(0.05)
		s.Move(3, 0)
		a.UpdateContacts()
		if a.X != T+3 || s.X != 3 || !a.OnGround {
			t.Fatalf("T=%d: rider x=%d solid x=%d", T, a.X, s.X)
		}
		if s.VX != 60 || a.LiftVX != 60 || a.LiftTimer != w.LiftMomentum {
			t.Fatalf("T=%d: vx=%v liftvx=%v timer=%v", T, s.VX, a.LiftVX, a.LiftTimer)
		}
		w.BeginStep(0.05)
		s.Move(0, -2)
		if a.Y != 2*T-4-2 || a.Bottom() != s.Y {
			t.Fatalf("T=%d: rider y=%d solid y=%d", T, a.Y, s.Y)
		}
		// a step with no move clears the speed, and lift momentum expires
		w.BeginStep(0.05)
		w.BeginStep(0.05)
		w.BeginStep(0.05)
		if s.VX != 0 || s.VY != 0 || a.LiftTimer != 0 || a.LiftVX != 0 {
			t.Fatalf("T=%d: vx=%v timer=%v", T, s.VX, a.LiftTimer)
		}
	}
}

func TestSolidPushesAndSquishes(t *testing.T) {
	w := NewWorld(NewMap(mustGrid(t, 12, 4, 8), Options{Outside: OutsideOpen}))
	w.Map.grid.Fill(10, 0, 11, 3, Cell{KindSolid, 1})
	w.Map.Reset()
	s := w.AddSolid(0, 0, 4, 8, SolidOpts{})
	a := w.AddActor(5, 0, 4, 4)
	var squished *Solid
	a.Squish = func(_ *Actor, by *Solid) { squished = by }
	w.BeginStep(0.1)
	s.Move(3, 0) // right edge reaches 7: pushes the actor from 5 to 7
	if a.X != 7 || squished != nil {
		t.Fatalf("push: x=%d squish=%v", a.X, squished != nil)
	}
	s.Place(0, 0)
	for i := 0; i < 80; i++ { // drives the actor into the wall at x=80
		w.BeginStep(0.1)
		s.Move(1, 0)
	}
	if a.Right() != 80 || squished != s {
		t.Fatalf("squish: right=%d squished=%v", a.Right(), squished != nil)
	}
	if w.Map.RectSolid(a.X, a.Y, a.W, a.H) {
		t.Fatal("a squished actor must not enter the wall")
	}
	if !s.Collidable {
		t.Fatal("solid must be collidable again after moving")
	}
}

func TestSolidPushesActorVertically(t *testing.T) {
	w := NewWorld(NewMap(mustGrid(t, 4, 6, 8), Options{Outside: OutsideOpen}))
	s := w.AddSolid(0, 0, 16, 4, SolidOpts{})
	a := w.AddActor(2, 3, 4, 4) // overlaps the solid's last row
	a.UpdateContacts()
	w.BeginStep(0.1)
	s.Move(0, 5) // bottom goes from 4 to 9: the actor ends at y=9
	if a.Y != 9 {
		t.Fatalf("y=%d", a.Y)
	}
}

func TestOneWaySolid(t *testing.T) {
	w := NewWorld(NewMap(mustGrid(t, 6, 6, 8), Options{Outside: OutsideOpen}))
	s := w.AddSolid(0, 24, 24, 4, SolidOpts{OneWay: true})
	// walk-through from the side and below
	a := w.AddActor(30, 22, 4, 4)
	if a.MoveX(-20, 0, 0) || a.X != 10 {
		t.Fatalf("one-way solid blocked sideways: x=%d", a.X)
	}
	// land on it from above
	a.Place(4, 0)
	a.MoveY(100, 0, 0)
	a.UpdateContacts()
	if a.Bottom() != 24 || !a.OnGround || !a.OnOneWay || a.Riding != s {
		t.Fatalf("landing: bottom=%d ground=%v oneway=%v riding=%v", a.Bottom(), a.OnGround, a.OnOneWay, a.Riding == s)
	}
	// a rising one-way solid scoops up an actor whose feet it passes
	below := w.AddActor(8, 29-4, 4, 4) // feet at 29: under the deck, not scooped
	f := w.AddActor(14, 17, 4, 4)      // feet at 21: between the new top (18) and the old (24)
	w.BeginStep(0.1)
	s.Move(0, -6) // top 24 -> 18
	if a.Bottom() != s.Y {
		t.Fatalf("rider stays on the rising deck: bottom=%d top=%d", a.Bottom(), s.Y)
	}
	if f.Bottom() != s.Y {
		t.Fatalf("an actor the deck passes is scooped up: bottom=%d", f.Bottom())
	}
	if below.Bottom() != 29 {
		t.Fatalf("an actor below the deck is not lifted: bottom=%d", below.Bottom())
	}
}

func TestLiftMomentumConfigurable(t *testing.T) {
	w := NewWorld(NewMap(mustGrid(t, 4, 4, 8), Options{Outside: OutsideOpen}))
	w.LiftMomentum = 0.3
	s := w.AddSolid(0, 16, 16, 4, SolidOpts{})
	a := w.AddActor(2, 12, 4, 4)
	w.BeginStep(0.1)
	s.Move(2, 0)
	for i, want := range []float64{0.2, 0.1, 0} {
		w.BeginStep(0.1)
		if got := a.LiftTimer; got-want > 1e-9 || want-got > 1e-9 {
			t.Fatalf("after %d steps timer = %v want %v", i+1, got, want)
		}
	}
	if a.LiftVX != 0 {
		t.Fatal("lift velocity must clear with the timer")
	}
}

func TestSolidCollisionAndSolidAt(t *testing.T) {
	w := NewWorld(NewMap(mustGrid(t, 4, 4, 8), Options{Outside: OutsideOpen}))
	s := w.AddSolid(8, 8, 8, 8, SolidOpts{})
	if !w.SolidAt(9.5, 9.5) || w.SolidAt(7.9, 9) || w.SolidAt(16, 9) {
		t.Fatal("World.SolidAt must cover the solid's box")
	}
	s.Collidable = false
	if w.SolidAt(9, 9) {
		t.Fatal("a non-collidable solid is not solid")
	}
	a := w.AddActor(0, 8, 4, 4)
	if a.MoveX(20, 0, 0) {
		t.Fatal("non-collidable solid must not block")
	}
	w.RemoveSolid(s)
	if len(w.Solids()) != 0 {
		t.Fatal("RemoveSolid")
	}
}

func TestSolidSquishRemovingActorDoesNotCrashMove(t *testing.T) {
	w := NewWorld(NewMap(mustGrid(t, 20, 4, 8), Options{Outside: OutsideOpen}))
	w.Map.grid.Fill(8, 0, 8, 3, Cell{KindSolid, 1})
	w.Map.Reset()
	s := w.AddSolid(0, 16, 16, 16, SolidOpts{})
	first := w.AddActor(20, 16, 16, 16)
	rider := w.AddActor(0, 0, 16, 16) // stands on the solid
	squished := false
	first.Squish = func(a *Actor, _ *Solid) {
		squished = true
		w.RemoveActor(a)
	}
	for i := 0; i < 80 && !squished; i++ {
		w.BeginStep(0.1)
		s.Move(1, 0)
	}
	if !squished {
		t.Fatal("actor was never squished into the wall")
	}
	if got := w.Actors(); len(got) != 1 || got[0] != rider {
		t.Fatalf("actors after squish removal = %v, want only the rider", got)
	}
	if rider.X != s.X {
		t.Fatalf("rider x=%d solid x=%d: rider not carried exactly once on the squish move", rider.X, s.X)
	}
	w.BeginStep(0.1)
	s.Move(1, 0)
	if rider.X != s.X {
		t.Fatalf("rider x=%d solid x=%d after removal", rider.X, s.X)
	}
}

func TestDisabledSolidMovesWithoutPushingOrEnabling(t *testing.T) {
	// Whole-pixel move into an actor.
	w := NewWorld(NewMap(mustGrid(t, 12, 4, 8), Options{Outside: OutsideOpen}))
	s := w.AddSolid(0, 8, 16, 16, SolidOpts{})
	s.Collidable = false
	a := w.AddActor(20, 8, 16, 16)
	w.BeginStep(0.1)
	s.Move(8, 0)
	if s.X != 8 {
		t.Fatalf("disabled solid x=%d, want 8", s.X)
	}
	if a.X != 20 {
		t.Fatalf("actor pushed by disabled solid: x=%d, want 20", a.X)
	}
	if s.Collidable {
		t.Fatal("disabled solid became collidable after Move")
	}

	// Fractional (subpixel) moves carry no rider momentum.
	w2 := NewWorld(NewMap(mustGrid(t, 12, 4, 8), Options{Outside: OutsideOpen}))
	s2 := w2.AddSolid(0, 16, 16, 16, SolidOpts{})
	s2.Collidable = false
	rider := w2.AddActor(0, 0, 16, 16)
	for i := 0; i < 3; i++ {
		w2.BeginStep(0.1)
		s2.Move(0.4, 0)
	}
	if s2.X != 1 {
		t.Fatalf("disabled solid x=%d after fractional moves, want 1", s2.X)
	}
	if rider.X != 0 || rider.LiftTimer != 0 {
		t.Fatalf("rider carried by disabled solid: x=%d liftTimer=%v, want 0/0", rider.X, rider.LiftTimer)
	}
	if s2.Collidable {
		t.Fatal("disabled solid became collidable after fractional moves")
	}
}
