package tile2d

import "testing"

func TestActorFallsAndLandsOnFloor(t *testing.T) {
	for _, T := range tileSizes {
		w := testWorld(t, T, "....", "....", "....", "####")
		a := w.AddActor(T, 0, max(T/2, 1), max(T/2, 1))
		blocked := a.MoveY(float64(10*T), 0, 0)
		a.UpdateContacts()
		if !blocked || a.Bottom() != 3*T || !a.OnGround || a.GroundKind != KindSolid || a.GroundMat != 1 {
			t.Errorf("T=%d: y=%d bottom=%d blocked=%v ground=%v kind=%d mat=%d", T, a.Y, a.Bottom(), blocked, a.OnGround, a.GroundKind, a.GroundMat)
		}
	}
}

func TestActorWallAndRemainder(t *testing.T) {
	w := testWorld(t, 8, "......#.", "######..")
	a := w.AddActor(0, 0, 4, 4)
	// 0.3 per step: moves on the 2nd step (0.6 rounds to 1), then every 3rd or so
	moved := 0
	for i := 0; i < 10; i++ {
		before := a.X
		a.MoveX(0.3, 0, 0)
		moved += a.X - before
	}
	if moved != 3 || a.X != 3 {
		t.Fatalf("sub-unit moves: moved %d, x %d", moved, a.X)
	}
	if !a.MoveX(100, 0, 0) || a.Right() != 6*8 {
		t.Fatalf("wall stop: right=%d", a.Right())
	}
	if a.RX != 0 {
		t.Fatalf("remainder after a block = %v", a.RX)
	}
	if a.MoveX(0, 0, 0) {
		t.Fatal("zero move reports blocked")
	}
}

func TestZeroMoveNeverMovesAtHalfRemainder(t *testing.T) {
	w := testWorld(t, 8, "....", "....")
	a := w.AddActor(0, 0, 2, 2)
	a.RX, a.RY = -0.5, -0.5
	for i := 0; i < 5; i++ {
		a.MoveX(0, 0, 0)
		a.MoveY(0, 0, 0)
	}
	if a.X != 0 || a.Y != 0 {
		t.Fatalf("moved to %d,%d", a.X, a.Y)
	}
}

func TestMoveClampsAndIgnoresNaN(t *testing.T) {
	w := NewWorld(NewMap(mustGrid(t, 4, 1, 8), Options{Outside: OutsideOpen}))
	a := w.AddActor(0, 0, 2, 2)
	nan := 0.0
	nan /= nan
	a.MoveX(nan, 0, 0)
	a.MoveX(1e300, 0, 0)
	if a.X != MaxMove {
		t.Fatalf("x = %d, want clamp to %d", a.X, MaxMove)
	}
}

func mustGrid(t testing.TB, w, h, tile int) *Grid {
	g, err := NewGrid(w, h, tile)
	if err != nil {
		t.Fatal(err)
	}
	return g
}

func TestWalkUpAndDownSlopes(t *testing.T) {
	for _, T := range []int{4, 8, 16} {
		w := testWorld(t, T,
			"......",
			"......",
			".../##",
			"######",
		)
		a := w.AddActor(0, 3*T-4, 3, 4)
		a.UpdateContacts()
		if !a.OnGround {
			t.Fatalf("T=%d: not grounded at start", T)
		}
		sawSlope := false
		for i := 0; i < 8*T; i++ {
			a.MoveX(1, 0, 0)
			a.UpdateContacts()
			if !a.OnGround {
				t.Fatalf("T=%d: left the ground going up at x=%d y=%d", T, a.X, a.Y)
			}
			sawSlope = sawSlope || a.OnSlope == 1
			if w.Map.RectSolid(a.X, a.Y, a.W, a.H) {
				t.Fatalf("T=%d: inside a solid at %d,%d", T, a.X, a.Y)
			}
		}
		if !sawSlope || a.Right() != 6*T || a.Bottom() != 2*T {
			t.Fatalf("T=%d: slope %v, ended at right=%d bottom=%d", T, sawSlope, a.Right(), a.Bottom())
		}
		// and back down: glued to the surface the whole way
		for i := 0; i < 8*T; i++ {
			a.MoveX(-1, 0, 0)
			a.UpdateContacts()
			if !a.OnGround {
				t.Fatalf("T=%d: left the ground going down at x=%d y=%d", T, a.X, a.Y)
			}
		}
		if a.X != 0 || a.Bottom() != 3*T {
			t.Fatalf("T=%d: ended at %d,%d", T, a.X, a.Bottom())
		}
		// without StickDown the actor leaves the slope on the way down
		a.Place(6*T-3, 2*T-4)
		a.StickDown = false
		air := false
		for i := 0; i < 8*T; i++ {
			a.MoveX(-1, 0, 0)
			a.UpdateContacts()
			air = air || !a.OnGround
		}
		if !air {
			t.Fatalf("T=%d: StickDown=false never left the ground", T)
		}
		// StepUp 0 turns the slope into a wall
		b := w.AddActor(0, 3*T-4, 3, 4)
		b.StepUp = 0
		b.UpdateContacts()
		for i := 0; i < 5*T; i++ {
			b.MoveX(1, 0, 0)
			b.UpdateContacts()
		}
		if b.Y != 3*T-4 {
			t.Fatalf("T=%d: StepUp=0 climbed to y=%d", T, b.Y)
		}
	}
}

func TestOneWayLandingDropAndRising(t *testing.T) {
	w := testWorld(t, 8, "....", "....", "-...", "....", "####")
	a := w.AddActor(0, 0, 4, 4)
	a.MoveY(100, 0, 0)
	a.UpdateContacts()
	if a.Bottom() != 2*8 || !a.OnGround || !a.OnOneWay {
		t.Fatalf("landing: bottom %d ground %v oneway %v", a.Bottom(), a.OnGround, a.OnOneWay)
	}
	// rising through from below is free
	a.Place(0, 3*8+4)
	a.Rising = true
	a.MoveY(-30, 0, 0)
	if a.Bottom() > 2*8 {
		t.Fatalf("rise through one-way blocked at %d", a.Bottom())
	}
	a.Rising = false
	// drop through
	a.Place(0, 2*8-4)
	a.UpdateContacts()
	a.DropTimer = 0.2
	a.MoveY(3, 0, 0)
	a.UpdateContacts()
	if a.Bottom() != 2*8+3 {
		t.Fatalf("drop through failed: bottom %d", a.Bottom())
	}
	w.BeginStep(0.1)
	w.BeginStep(0.1)
	w.BeginStep(0.1)
	if a.DropTimer != 0 {
		t.Fatalf("drop timer %v", a.DropTimer)
	}
}

func TestLedgePopAndCornerNudge(t *testing.T) {
	w := testWorld(t, 8,
		"........",
		"........",
		"........",
		"....#...",
		"########",
	)
	a := w.AddActor(0, 3*8, 4, 8)
	if !a.MoveX(100, 0, 0) {
		t.Fatal("expected a block at the lip")
	}
	a.Place(0, 4*8-8)
	// the block is 1 tile high: an 8-unit nudge pops over it
	if a.MoveX(100, 8, 0); a.X < 5*8 {
		t.Fatalf("ledge pop: x=%d", a.X)
	}
	// corner correction: rising into a ceiling corner slides sideways
	w2 := testWorld(t, 8, "........", "..##....", "........", "........")
	b := w2.AddActor(8*2-2, 2*8, 4, 8) // overlaps the block's left edge by 2
	if !b.MoveY(-20, 0, 0) {
		t.Fatal("expected ceiling block without nudge")
	}
	b.Place(8*2-2, 2*8)
	b.MoveY(-20, 2, 0)
	if b.Y != 0 {
		t.Fatalf("corner nudge: y=%d x=%d", b.Y, b.X)
	}
}

func TestContactsWallCeilingLadder(t *testing.T) {
	w := testWorld(t, 8,
		"#.....",
		"#H....",
		"#H.###",
		"######",
	)
	a := w.AddActor(8, 8, 8, 16)
	a.Place(8, 2*8-8)
	a.MoveY(100, 0, 0)
	a.UpdateContacts()
	if !a.OnGround || !a.WallL || a.WallR || a.OnWall != -1 {
		t.Fatalf("ground %v wallL %v wallR %v onWall %d", a.OnGround, a.WallL, a.WallR, a.OnWall)
	}
	if !a.OnLadder || a.LadderX != 8+4 {
		t.Fatalf("ladder %v %d", a.OnLadder, a.LadderX)
	}
	a.Place(2*8, 8)
	a.UpdateContacts()
	if a.OnLadder {
		t.Fatal("ladder detected away from the column")
	}
	b := w.AddActor(8, 0, 8, 8)
	b.LadderGrab = 5
	b.Place(14, 8) // centre x = 18: only the wide strip (13..22) reaches the ladder at 8..15
	b.UpdateContacts()
	if !b.OnLadder {
		t.Fatal("wide grab strip should reach the ladder")
	}
	c := w.AddActor(14, 8, 8, 8)
	c.UpdateContacts()
	if c.OnLadder {
		t.Fatal("narrow grab must not reach the ladder")
	}
}

func TestDepenetrate(t *testing.T) {
	w := testWorld(t, 8, "....", "....", "####")
	a := w.AddActor(4, 2*8-2, 4, 4) // 2 units into the floor
	if !a.Depenetrate(8) || a.Bottom() != 2*8 {
		t.Fatalf("y=%d", a.Y)
	}
	b := w.AddActor(0, 2*8, 4, 4)
	b.Place(0, 20)
	if b.Depenetrate(1) {
		t.Fatal("cannot free in 1 unit")
	}
}

func TestActorBookkeeping(t *testing.T) {
	w := testWorld(t, 8, "..")
	a, b, c := w.AddActor(0, 0, 0, -5), w.AddActor(1, 1, 2, 2), w.AddActor(2, 2, 2, 2)
	if a.W != 1 || a.H != 1 {
		t.Fatal("size must be at least 1")
	}
	w.RemoveActor(b)
	w.RemoveActor(b)
	if got := w.Actors(); len(got) != 2 || got[0] != a || got[1] != c {
		t.Fatal("RemoveActor must keep order")
	}
	if !w.ActorIn(0, 0, 1, 1) || w.ActorIn(10, 10, 2, 2) {
		t.Fatal("ActorIn")
	}
}
