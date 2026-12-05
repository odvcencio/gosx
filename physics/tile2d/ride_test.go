package tile2d

import (
	"math"
	"testing"
)

type rideLog struct{ evs []RideEvent }

func (l *rideLog) on(ev RideEvent, stop, riders int) { l.evs = append(l.evs, ev) }

func newOpenWorld(t testing.TB, w, h, tile int) *World {
	return NewWorld(NewMap(mustGrid(t, w, h, tile), Options{Outside: OutsideOpen}))
}

func TestRideTravelsAndWaits(t *testing.T) {
	w := newOpenWorld(t, 20, 4, 8)
	var log rideLog
	r, err := NewRide(w, RideConfig{Path: []Point{{0, 8}, {40, 8}}, W: 16, H: 4, Speed: 20, Wait: 1, NoEase: true, OnEvent: log.on})
	if err != nil {
		t.Fatal(err)
	}
	const dt = 0.25
	var xs []int
	for i := 0; i < 24; i++ {
		w.BeginStep(dt)
		r.Update(dt)
		xs = append(xs, r.Solid.X)
	}
	// waits 1 s (4 steps), travels 40 units at 20/s (5 units a step), waits, comes back
	if xs[2] != 0 || xs[3] != 5 {
		t.Fatalf("it must wait 4 steps, then move 5 units a step: %v", xs)
	}
	if xs[10] != 40 || xs[13] != 40 || xs[14] != 35 || r.Stop != 0 {
		t.Fatalf("it must arrive, wait and return: %v stop=%d", xs, r.Stop)
	}
	if xs[20] != 5 || xs[21] != 0 {
		t.Fatalf("it must be back at the start: %v", xs)
	}
	if len(log.evs) < 3 || log.evs[0] != RideDepart || log.evs[1] != RideArrive || log.evs[2] != RideDepart {
		t.Fatalf("events = %v", log.evs)
	}
}

func TestRideDoesNotDependOnStepSize(t *testing.T) {
	end := func(dt float64, n int) Point {
		w := newOpenWorld(t, 40, 4, 8)
		r, _ := NewRide(w, RideConfig{Path: []Point{{0, 8}, {100, 8}}, W: 16, H: 4, Speed: 10, NoEase: true})
		for i := 0; i < n; i++ {
			w.BeginStep(dt)
			r.Update(dt)
		}
		return Point{float64(r.Solid.X), r.Along()}
	}
	a, b := end(1.0/60, 600), end(1.0/30, 300) // 10 s either way
	if a.X != 100 || b.X != 100 {
		t.Fatalf("both must reach x=100 after 10 s: %v %v", a, b)
	}
	if math.Abs(a.Y-b.Y) > 1e-6 {
		t.Fatalf("arc length differs with the step: %v vs %v", a, b)
	}
}

func TestRideModes(t *testing.T) {
	path := []Point{{0, 0}, {16, 0}, {16, 16}}
	run := func(mode RideMode) (stops []int) {
		w := newOpenWorld(t, 10, 10, 8)
		r, err := NewRide(w, RideConfig{Path: path, W: 8, H: 2, Speed: 16, Mode: mode, NoEase: true,
			OnEvent: func(ev RideEvent, stop, _ int) {
				if ev == RideArrive {
					stops = append(stops, stop)
				}
			}})
		if err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 8*10; i++ {
			w.BeginStep(0.125)
			r.Update(0.125)
		}
		return stops
	}
	if got := run(RidePingPong); len(got) < 4 || got[0] != 1 || got[1] != 2 || got[2] != 1 || got[3] != 0 {
		t.Errorf("pingpong: %v", got)
	}
	if got := run(RideLoop); len(got) < 4 || got[0] != 1 || got[1] != 2 || got[2] != 0 || got[3] != 1 {
		t.Errorf("loop: %v", got)
	}
	if got := run(RideOnce); len(got) != 2 || got[1] != 2 {
		t.Errorf("once: %v", got)
	}
}

func TestRideCarriesAndBoards(t *testing.T) {
	w := newOpenWorld(t, 20, 6, 8)
	var log rideLog
	r, err := NewRide(w, RideConfig{Path: []Point{{0, 24}, {64, 24}}, W: 24, H: 4, Speed: 32, StartOnBoard: true,
		FullSolid: true, Material: 3, OnEvent: log.on})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 40; i++ { // waits for a passenger
		w.BeginStep(0.05)
		r.Update(0.05)
	}
	if r.Solid.X != 0 || r.Moving() {
		t.Fatalf("a board-start ride must wait: x=%d", r.Solid.X)
	}
	a := w.AddActor(4, 24-6, 4, 6)
	for i := 0; i < 20; i++ {
		w.BeginStep(0.05)
		r.Update(0.05)
		a.UpdateContacts()
	}
	if r.Solid.X == 0 || a.X != r.Solid.X+4 || !a.OnGround || a.GroundMat != 3 || r.Riders != 1 {
		t.Fatalf("rider: ride x=%d actor x=%d ground=%v mat=%d riders=%d", r.Solid.X, a.X, a.OnGround, a.GroundMat, r.Riders)
	}
	boarded := false
	for _, e := range log.evs {
		boarded = boarded || e == RideBoard
	}
	if !boarded {
		t.Fatalf("no board event in %v", log.evs)
	}
}

func TestRideResetReplays(t *testing.T) {
	w := newOpenWorld(t, 20, 4, 8)
	r, _ := NewRide(w, RideConfig{Path: []Point{{0, 8}, {50, 20}, {10, 30}}, W: 8, H: 4, Speed: 25, Wait: 0.3})
	run := func(n int) (int, int, float64) {
		for i := 0; i < n; i++ {
			w.BeginStep(0.04)
			r.Update(0.04)
		}
		return r.Solid.X, r.Solid.Y, r.Time()
	}
	x1, y1, t1 := run(137)
	r.Reset()
	x2, y2, t2 := run(137)
	if x1 != x2 || y1 != y2 || t1 != t2 {
		t.Fatalf("replay differs: %d,%d,%v vs %d,%d,%v", x1, y1, t1, x2, y2, t2)
	}
}

func TestRideConfigErrors(t *testing.T) {
	w := newOpenWorld(t, 4, 4, 8)
	bad := []RideConfig{
		{W: 4, H: 4, Speed: 1},
		{Path: []Point{{0, 0}}, W: 0, H: 4, Speed: 1},
		{Path: []Point{{0, 0}}, W: 4, H: 4},
		{Path: []Point{{0, 0}}, W: 4, H: 4, Speed: math.NaN()},
		{Path: []Point{{math.Inf(1), 0}}, W: 4, H: 4, Speed: 1},
	}
	for i, c := range bad {
		if _, err := NewRide(w, c); err == nil {
			t.Errorf("config %d: want error", i)
		}
	}
	r, err := NewRide(w, RideConfig{Path: []Point{{3, 3}}, W: 4, H: 4, Speed: 1})
	if err != nil {
		t.Fatal(err)
	}
	w.BeginStep(0.1)
	r.Update(0.1)
	r.Update(math.NaN()) // ignored
	r.Remove()
	if len(w.Solids()) != 0 {
		t.Fatal("Remove")
	}
}
