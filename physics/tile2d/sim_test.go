package tile2d

import (
	"hash/fnv"
	"testing"

	"m31labs.dev/gosx/rng"
)

// simFixture is a small platformer-like scene used by the determinism and
// allocation tests: gravity-driven actors, a lift, a ride, zones and a hash.
type simFixture struct {
	w      *World
	actors []*Actor
	vx, vy []float64
	lift   *Solid
	ride   *Ride
	zones  Zones
	touch  []Toucher
	hash   *BoxHash
	hits   []int
	events int
	r      *rng.Rand
	zoneFn func(ZoneEvent, *Zone)
	frame  int
}

const simStep = 1.0 / 48 // deliberately not 1/60

func newSim(t testing.TB, seed uint64, tile int) *simFixture {
	rows := []string{
		"................................",
		"................................",
		"......-----.....................",
		"...........H....................",
		"...........H.......//\\\\.........",
		"..........#H#...../####\\........",
		".........###...../######\\.......",
		"################################",
	}
	w := testWorld(t, tile, rows...)
	f := &simFixture{w: w, r: rng.New(seed), hash: NewBoxHash(2 * tile)}
	for i := 0; i < 5; i++ {
		a := w.AddActor(tile*(2+3*i), tile, max(tile/2, 2), max(tile-1, 2))
		f.actors = append(f.actors, a)
		f.vx = append(f.vx, 0)
		f.vy = append(f.vy, 0)
		f.touch = append(f.touch, Toucher{})
	}
	f.lift = w.AddSolid(14*tile, 5*tile, 3*tile, max(tile/2, 1), SolidOpts{OneWay: true})
	r, err := NewRide(w, RideConfig{Path: []Point{{float64(20 * tile), float64(3 * tile)}, {float64(26 * tile), float64(3 * tile)}},
		W: 3 * tile, H: max(tile/2, 1), Speed: float64(4 * tile), Wait: 0.2})
	if err != nil {
		t.Fatal(err)
	}
	f.ride = r
	f.zones.Add(Zone{ID: 1, Box: Box{4 * tile, 0, 3 * tile, 8 * tile}})
	f.zones.Add(Zone{ID: 2, Box: Box{12 * tile, 4 * tile, 2 * tile, 2 * tile}, Once: true})
	f.zoneFn = func(ZoneEvent, *Zone) { f.events++ }
	return f
}

// step advances the scene one fixed step.
func (f *simFixture) step() {
	f.frame++
	w := f.w
	w.BeginStep(simStep)
	// the lift oscillates by whole steps of a fixed pattern
	dy := -1.5
	if (f.frame/40)%2 == 1 {
		dy = 1.5
	}
	f.lift.Move(0, dy)
	f.ride.Update(simStep)
	f.hash.Clear()
	for i, a := range f.actors {
		if f.frame%7 == i {
			f.vx[i] = float64(int(f.r.Int(-6, 7))) * 10 // units per second
			if f.r.Float64() < 0.4 && a.OnGround {
				f.vy[i] = -140
			}
		}
		f.vy[i] += 400 * simStep
		if f.vy[i] > 300 {
			f.vy[i] = 300
		}
		a.Rising = f.vy[i] < 0
		if a.MoveX(f.vx[i]*simStep, 2, 0) {
			f.vx[i] = 0
		}
		if a.MoveY(f.vy[i]*simStep, 2, 0) {
			f.vy[i] = 0
		}
		a.UpdateContacts()
		f.zones.Update(&f.touch[i], a.Box(), f.zoneFn)
		f.hash.Insert(i, a.Box())
	}
	f.hits = f.hash.Query(Box{0, 0, 40 * w.Map.Tile(), 8 * w.Map.Tile()}, f.hits[:0])
	_ = w.Map.Raycast(float64(w.Map.PxW())/2, 0, float64(w.Map.PxW())/3, float64(w.Map.PxH()), RayOneWay)
	_ = w.SolidAt(float64(f.frame%w.Map.PxW()), float64(w.Map.PxH()-1))
}

func (f *simFixture) digest() uint64 {
	h := fnv.New64a()
	put := func(v int) {
		var b [8]byte
		for i := range b {
			b[i] = byte(uint64(v) >> (8 * i))
		}
		h.Write(b[:])
	}
	for _, a := range f.actors {
		put(a.X)
		put(a.Y)
		put(int(a.RX * 1e6))
		put(int(a.RY * 1e6))
	}
	put(f.lift.X)
	put(f.lift.Y)
	put(f.ride.Solid.X)
	put(f.ride.Solid.Y)
	put(f.events)
	return h.Sum64()
}

func TestSimulationDeterministic(t *testing.T) {
	for _, tile := range []int{4, 8, 13} {
		a, b := newSim(t, 99, tile), newSim(t, 99, tile)
		for i := 0; i < 3000; i++ {
			a.step()
			b.step()
			if a.digest() != b.digest() {
				t.Fatalf("tile %d: runs diverged at step %d", tile, i)
			}
		}
		c := newSim(t, 100, tile)
		for i := 0; i < 3000; i++ {
			c.step()
		}
		if c.digest() == a.digest() {
			t.Errorf("tile %d: a different seed must change the result", tile)
		}
		for _, ac := range a.actors {
			if a.w.Map.RectSolid(ac.X, ac.Y, ac.W, ac.H) {
				t.Errorf("tile %d: actor inside a tile at %d,%d", tile, ac.X, ac.Y)
			}
		}
	}
}

// goldenDigest pins the result so a change that alters behaviour (or differs by
// platform) shows up. Integers and additions only: it is the same on every target.
func TestSimulationGolden(t *testing.T) {
	f := newSim(t, 7, 8)
	for i := 0; i < 2000; i++ {
		f.step()
	}
	const want = uint64(0x7f7a07984f970896)
	if got := f.digest(); got != want {
		t.Fatalf("digest = %#x, want %#x", got, want)
	}
}

func TestStepsDoNotAllocate(t *testing.T) {
	f := newSim(t, 3, 8)
	for i := 0; i < 600; i++ { // warm up: slices grow once
		f.step()
	}
	if n := testing.AllocsPerRun(200, f.step); n != 0 {
		t.Fatalf("a step allocates %v times", n)
	}
	m := f.w.Map
	if n := testing.AllocsPerRun(100, func() {
		_ = m.RectSolid(10, 10, 12, 12)
		_ = m.SolidAt(33.5, 44.25)
		_ = m.Raycast(1, 1, 200, 60, 0)
		_, _ = m.GroundBelow(20, 0, 100)
	}); n != 0 {
		t.Fatalf("map queries allocate %v times", n)
	}
	var out []int
	h := f.hash
	out = h.Query(Box{0, 0, 64, 64}, out[:0])
	if n := testing.AllocsPerRun(100, func() { out = h.Query(Box{0, 0, 64, 64}, out[:0]) }); n != 0 {
		t.Fatalf("hash query allocates %v times", n)
	}
}

func BenchmarkStep(b *testing.B) {
	f := newSim(b, 3, 8)
	for i := 0; i < 600; i++ {
		f.step()
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		f.step()
	}
}
