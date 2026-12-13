package verlet

import (
	"math"
	"testing"
)

const dt60 = 1.0 / 60

// floor is a Solid below y = Y.
type floor struct{ Y float64 }

func (f floor) SolidAt(x, y float64) bool { return y >= f.Y }

func finiteAll(t *testing.T, s *Sim) {
	t.Helper()
	for i := range s.X {
		for _, v := range []float64{s.X[i], s.Y[i], s.PX[i], s.PY[i]} {
			if math.IsNaN(v) || math.IsInf(v, 0) {
				t.Fatalf("point %d is not finite: %v %v", i, s.X[i], s.Y[i])
			}
		}
	}
}

// A hanging rope keeps every stick near its rest length (the property the
// constraint solver exists for).
func TestRopeSticksKeepRestLength(t *testing.T) {
	cases := []struct {
		name  string
		n     int
		iters int
		steps int
		tol   float64 // allowed relative error per stick
	}{
		{"short", 4, 8, 400, 0.02},
		{"medium", 12, 16, 400, 0.05},
		{"long", 30, 64, 600, 0.05},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := DefaultConfig()
			cfg.Iterations = tc.iters
			s := New(cfg, 0)
			r := s.AddRope(0, 0, 100, 0, tc.n, RopeOptions{Slack: 0})
			seg := r.Length() / float64(tc.n)
			worst := 0.0
			for step := 0; step < tc.steps; step++ {
				s.Step(dt60, Env{})
				for j := 0; j < s.StickCount(); j++ {
					a, b := int(s.stickA[j]), int(s.stickB[j])
					d := math.Hypot(s.X[b]-s.X[a], s.Y[b]-s.Y[a])
					if e := math.Abs(d-seg) / seg; e > worst {
						worst = e
					}
				}
			}
			finiteAll(t, s)
			if worst > tc.tol {
				t.Fatalf("worst stick error %.4f exceeds %.4f", worst, tc.tol)
			}
			if got := s.X[r.First]; got != 0 {
				t.Fatalf("pinned start moved to %v", got)
			}
		})
	}
}

func TestStickModes(t *testing.T) {
	cases := []struct {
		name      string
		mode      StickMode
		sep, want float64 // starting separation, expected separation after solving
	}{
		{"both stretched", StickBoth, 20, 10},
		{"both compressed", StickBoth, 5, 10},
		{"pull stretched", StickPull, 20, 10},
		{"pull compressed", StickPull, 5, 5},
		{"push stretched", StickPush, 20, 20},
		{"push compressed", StickPush, 5, 10},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := New(Config{Iterations: 50}, 2)
			a := s.AddPoint(0, 0, PointOptions{})
			b := s.AddPoint(tc.sep, 0, PointOptions{})
			s.AddStick(a, b, StickOptions{Length: 10, Mode: tc.mode})
			s.Step(dt60, Env{})
			if d := s.X[b] - s.X[a]; math.Abs(d-tc.want) > 1e-6 {
				t.Fatalf("separation %v, want %v", d, tc.want)
			}
		})
	}
}

func TestStickDefaultsToCurrentDistance(t *testing.T) {
	s := New(Config{}, 2)
	a := s.AddPoint(0, 0, PointOptions{})
	b := s.AddPoint(3, 4, PointOptions{})
	j := s.AddStick(a, b, StickOptions{})
	if got := s.StickLength(j); got != 5 {
		t.Fatalf("length %v, want 5", got)
	}
}

func TestPinAttachUnpin(t *testing.T) {
	s := New(Config{GravityY: 100}, 2)
	p := s.AddPoint(1, 2, PointOptions{})
	s.PinAt(p, 5, 6)
	s.Step(dt60, Env{})
	if s.X[p] != 5 || s.Y[p] != 6 {
		t.Fatalf("pinned point moved to %v,%v", s.X[p], s.Y[p])
	}
	target := &Anchor{X: 10, Y: 10}
	s.Attach(p, target, 1, 2)
	target.X = 20
	s.Step(dt60, Env{})
	if s.X[p] != 21 || s.Y[p] != 12 {
		t.Fatalf("attached point at %v,%v, want 21,12", s.X[p], s.Y[p])
	}
	s.Unpin(p, 1)
	target.X = 99
	s.Step(dt60, Env{})
	if s.X[p] == 100 {
		t.Fatal("unpinned point still follows the anchor")
	}
	if s.Y[p] <= 12 {
		t.Fatalf("unpinned point did not fall: y=%v", s.Y[p])
	}
}

// Impulse and Velocity use the caller's dt, not 1/60.
func TestImpulseUsesCallerStep(t *testing.T) {
	for _, dt := range []float64{1.0 / 30, 1.0 / 60, 1.0 / 144} {
		s := New(Config{}, 1)
		p := s.AddPoint(0, 0, PointOptions{})
		s.Impulse(p, 120, -60, dt)
		vx, vy := s.Velocity(p, dt)
		if math.Abs(vx-120) > 1e-9 || math.Abs(vy+60) > 1e-9 {
			t.Fatalf("dt=%v velocity %v,%v", dt, vx, vy)
		}
		s.Step(dt, Env{})
		if want := 120 * dt; math.Abs(s.X[p]-want) > 1e-9 {
			t.Fatalf("dt=%v moved %v, want %v", dt, s.X[p], want)
		}
	}
}

func TestDisturbScalesByProximity(t *testing.T) {
	s := New(Config{}, 3)
	near := s.AddPoint(0, 0, PointOptions{})
	mid := s.AddPoint(5, 0, PointOptions{})
	far := s.AddPoint(50, 0, PointOptions{})
	pin := s.AddPoint(1, 0, PointOptions{Pinned: true})
	s.Disturb(0, 0, 10, 100, 0, dt60)
	vn, _ := s.Velocity(near, dt60)
	vm, _ := s.Velocity(mid, dt60)
	vf, _ := s.Velocity(far, dt60)
	vp, _ := s.Velocity(pin, dt60)
	if !(vn > vm && vm > 0) || vf != 0 || vp != 0 {
		t.Fatalf("velocities near=%v mid=%v far=%v pinned=%v", vn, vm, vf, vp)
	}
}

func TestSolidStopsPoints(t *testing.T) {
	s := New(DefaultConfig(), 2)
	free := s.AddPoint(0, 0, PointOptions{})
	ghost := s.AddPoint(10, 0, PointOptions{NoCollide: true})
	env := Env{Solid: floor{Y: 50}}
	for i := 0; i < 300; i++ {
		s.Step(dt60, env)
	}
	if s.Y[free] >= 50 {
		t.Fatalf("collider entered the solid: y=%v", s.Y[free])
	}
	if s.Y[ghost] < 50 {
		t.Fatalf("NoCollide point stopped at y=%v", s.Y[ghost])
	}
}

func TestWindPushesPoints(t *testing.T) {
	s := New(Config{WindResponse: 4}, 1)
	p := s.AddPoint(0, 0, PointOptions{})
	for i := 0; i < 120; i++ {
		s.Step(dt60, Env{Wind: ConstantWind{X: 60}})
	}
	vx, _ := s.Velocity(p, dt60)
	if math.Abs(vx-60) > 1 {
		t.Fatalf("velocity %v did not approach the wind (60)", vx)
	}
}

func TestStepIgnoresBadDt(t *testing.T) {
	s := New(DefaultConfig(), 1)
	p := s.AddPoint(1, 1, PointOptions{})
	for _, dt := range []float64{0, -1, math.NaN(), math.Inf(1)} {
		s.Step(dt, Env{})
		if s.X[p] != 1 || s.Y[p] != 1 {
			t.Fatalf("dt=%v moved the point", dt)
		}
	}
}

func TestClothGrid(t *testing.T) {
	s := New(DefaultConfig(), 0)
	c := s.AddCloth(5, 4, ClothOptions{X: 10, Y: 20, Spacing: 3, Shear: true})
	if s.Count() != 20 {
		t.Fatalf("points %d, want 20", s.Count())
	}
	// 4*4 horizontal + 5*3 vertical + 2*4*3 shear
	if want := 16 + 15 + 24; s.StickCount() != want {
		t.Fatalf("sticks %d, want %d", s.StickCount(), want)
	}
	for i := 0; i < 200; i++ {
		s.Step(dt60, Env{Wind: ConstantWind{X: 30}})
	}
	finiteAll(t, s)
	for col := 0; col < 5; col++ {
		if s.Y[c.Index(col, 0)] != 20 {
			t.Fatalf("top row point %d moved", col)
		}
	}
	if s.Y[c.Index(2, 3)] <= 20+3*3-1 {
		t.Fatal("bottom row did not hang")
	}
}

func TestClothPinModes(t *testing.T) {
	for _, tc := range []struct {
		pin  ClothPin
		want []bool // pinned state of the top row
	}{
		{PinTopRow, []bool{true, true, true}},
		{PinCorners, []bool{true, false, true}},
		{PinNone, []bool{false, false, false}},
	} {
		s := New(Config{}, 0)
		c := s.AddCloth(3, 2, ClothOptions{Spacing: 1, Pin: tc.pin})
		for col, want := range tc.want {
			if got := s.invMass[c.Index(col, 0)] == 0; got != want {
				t.Fatalf("pin mode %d col %d pinned=%v, want %v", tc.pin, col, got, want)
			}
		}
	}
}

func TestRopeReelAndMeasure(t *testing.T) {
	s := New(Config{Iterations: 8}, 0)
	r := s.AddRope(0, 0, 100, 0, 10, RopeOptions{Slack: 0.2})
	if math.Abs(r.Length()-120) > 1e-9 {
		t.Fatalf("length %v, want 120", r.Length())
	}
	if got := r.Reel(-1000, 4, 200); got != 4 {
		t.Fatalf("reel floor %v", got)
	}
	if got := r.Reel(1000, 4, 200); got != 200 {
		t.Fatalf("reel ceiling %v", got)
	}
	r.SetLength(100)
	r.Reset(0, 0, 100, 0)
	if m := r.Measure(); math.Abs(m-100) > 1e-9 {
		t.Fatalf("measure %v", m)
	}
}

func TestPendulumConservesEnergy(t *testing.T) {
	var p Pendulum
	p.Attach(0, 0, 50, 50, 0, 0) // at 45 degrees, at rest
	e0 := p.Energy(600)
	for i := 0; i < 2000; i++ {
		p.Step(dt60, 600, 0, 0)
	}
	if e := p.Energy(600); math.Abs(e-e0) > 0.01*math.Abs(e0) {
		t.Fatalf("energy drifted from %v to %v", e0, e)
	}
	// Reeling in conserves angular momentum: omega*len^2 is constant.
	h := p.Omega * p.Len * p.Len
	p.Reel(-p.Len/2, 1, 1000)
	if got := p.Omega * p.Len * p.Len; math.Abs(got-h) > 1e-6*math.Abs(h) {
		t.Fatalf("angular momentum %v, want %v", got, h)
	}
}

func TestConstrainDistance(t *testing.T) {
	b := Body{X: 20, Y: 0, VX: 5, VY: 3}
	if !ConstrainDistance(&b, 0, 0, 10) {
		t.Fatal("rope should be taut")
	}
	if math.Abs(b.X-10) > 1e-9 || b.VX != 0 || b.VY != 3 {
		t.Fatalf("body %+v", b)
	}
	if ConstrainDistance(&b, 0, 0, 10.5) {
		t.Fatal("rope inside its length reported taut")
	}
}

func TestWindFieldDeterministicAndPuffs(t *testing.T) {
	cfg := WindConfig{BaseX: 10, Gust: 30, Seed: 7}
	a, b := NewWindField(cfg), NewWindField(cfg)
	for i := 0; i < 100; i++ {
		a.Update(dt60)
		b.Update(dt60)
	}
	ax, ay := a.WindAt(40, 12)
	bx, by := b.WindAt(40, 12)
	if ax != bx || ay != by {
		t.Fatal("same config and updates gave different wind")
	}
	c := NewWindField(WindConfig{BaseX: 10, Gust: 30, Seed: 8})
	for i := 0; i < 100; i++ {
		c.Update(dt60)
	}
	if cx, _ := c.WindAt(40, 12); cx == ax {
		t.Fatal("different seeds gave the same wind")
	}
	calm := NewWindField(WindConfig{})
	calm.Puff(0, 0, 10, 50, 0, 1)
	if x, _ := calm.WindAt(0, 0); x != 50 {
		t.Fatalf("puff centre wind %v, want 50", x)
	}
	if x, _ := calm.WindAt(20, 0); x != 0 {
		t.Fatalf("wind outside the puff %v", x)
	}
	calm.Update(2)
	if x, _ := calm.WindAt(0, 0); x != 0 {
		t.Fatalf("expired puff still blows: %v", x)
	}
}

func TestSanitizesNonFinite(t *testing.T) {
	s := New(DefaultConfig(), 0)
	p := s.AddPoint(math.NaN(), math.Inf(1), PointOptions{})
	if s.X[p] != 0 || s.Y[p] != 0 {
		t.Fatalf("point at %v,%v", s.X[p], s.Y[p])
	}
}

// build makes a rope, a cloth and a free stick so the determinism and
// allocation tests cover every constraint kind.
func build() (*Sim, *Chain, *WindField) {
	s := New(DefaultConfig(), 0)
	s.AddRope(0, 0, 80, 0, 10, RopeOptions{Slack: 0.1})
	s.AddCloth(6, 5, ClothOptions{X: 100, Spacing: 4, Shear: true})
	a := s.AddPoint(0, 100, PointOptions{})
	b := s.AddPoint(10, 100, PointOptions{Mass: 2})
	s.AddStick(a, b, StickOptions{Mode: StickPull})
	cfg := DefaultChainConfig()
	cfg.Pose = 5
	c := NewChain(8, 6, cfg)
	return s, c, NewWindField(WindConfig{BaseX: 20, Gust: 40, Seed: 3})
}

func run(steps int) []float64 {
	s, c, w := build()
	env := Env{Wind: w, Solid: floor{Y: 160}}
	for i := 0; i < steps; i++ {
		w.Update(dt60)
		s.Step(dt60, env)
		c.Step(dt60, float64(i), 5, env)
	}
	out := append([]float64(nil), s.X...)
	out = append(out, s.Y...)
	return append(out, c.X...)
}

func TestDeterministic(t *testing.T) {
	a, b := run(300), run(300)
	for i := range a {
		if math.Float64bits(a[i]) != math.Float64bits(b[i]) {
			t.Fatalf("value %d differs: %v vs %v", i, a[i], b[i])
		}
	}
}

func TestStepDoesNotAllocate(t *testing.T) {
	s, c, w := build()
	env := Env{Wind: w, Solid: floor{Y: 160}}
	buf := make([]float64, 0, 2*c.Count())
	pend := Pendulum{AX: 0, AY: 0, Len: 10}
	n := testing.AllocsPerRun(100, func() {
		w.Update(dt60)
		s.Step(dt60, env)
		c.Step(dt60, 1, 2, env)
		c.Follow(1, 2, 0.5)
		c.Impulse(1, 1, dt60, 0.3)
		buf = c.Points(buf, 0, 0, 0.5)
		pend.Step(dt60, 600, 0, 0.1)
		s.Disturb(0, 0, 20, 5, 5, dt60)
	})
	if n != 0 {
		t.Fatalf("%v allocations per step, want 0", n)
	}
}

func BenchmarkStep(b *testing.B) {
	s, _, w := build()
	env := Env{Wind: w}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		s.Step(dt60, env)
	}
}

// FuzzGraph builds a random point and stick graph and steps it with random
// forces; every coordinate must stay finite.
func FuzzGraph(f *testing.F) {
	f.Add([]byte{3, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12}, uint8(4), uint8(30))
	f.Add([]byte{255, 0, 0, 0, 0, 0, 9, 9, 9}, uint8(1), uint8(200))
	f.Fuzz(func(t *testing.T, data []byte, iters, steps uint8) {
		if len(data) < 4 {
			return
		}
		pos := 0
		next := func() byte {
			b := data[pos%len(data)]
			pos++
			return b
		}
		cfg := DefaultConfig()
		cfg.Iterations = int(iters % 16)
		cfg.Friction = float64(next()) / 255
		cfg.GravityX = float64(int(next())-128) * 4
		s := New(cfg, 0)
		n := int(next()%24) + 2
		for i := 0; i < n; i++ {
			s.AddPoint(float64(int(next())-128)*2, float64(int(next())-128)*2, PointOptions{
				Pinned: next()%5 == 0, Mass: float64(next()%8) / 2, NoCollide: next()%7 == 0,
			})
		}
		m := int(next() % 48)
		for j := 0; j < m; j++ {
			s.AddStick(int(next())%n, int(next())%n, StickOptions{
				Length:    float64(next()%64) - 8,
				Stiffness: float64(next()) / 200,
				Mode:      StickMode(next() % 3),
			})
		}
		w := NewWindField(WindConfig{BaseX: float64(int(next()) - 128), Gust: float64(next()), Seed: uint64(next())})
		env := Env{Wind: w, Solid: floor{Y: float64(next())}}
		for i := 0; i < int(steps); i++ {
			w.Update(dt60)
			s.Step(dt60, env)
			if i%16 == 0 {
				s.Impulse(int(next())%n, float64(int(next())-128)*10, 0, dt60)
			}
		}
		finiteAll(t, s)
	})
}

func TestPinAtAfterAttachDetachesAnchor(t *testing.T) {
	s := New(Config{GravityY: 100}, 1)
	p := s.AddPoint(0, 0, PointOptions{})
	target := &Anchor{X: 1, Y: 2}
	s.Attach(p, target, 0, 0)
	s.PinAt(p, 8, 9)
	target.X, target.Y = 100, 100
	s.Step(dt60, Env{})
	if s.X[p] != 8 || s.Y[p] != 9 {
		t.Fatalf("re-pinned point at (%v,%v), want (8,9): old anchor still active", s.X[p], s.Y[p])
	}
}
