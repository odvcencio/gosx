package particles2d

import (
	"crypto/sha256"
	"encoding/binary"
	"math"
	"testing"
)

type floor struct{ y float64 }

func (f floor) SolidAt(_, y float64) bool { return y >= f.y }

type box struct{ x0, y0, x1, y1 float64 }

func (b box) SolidAt(x, y float64) bool { return x >= b.x0 && x < b.x1 && y >= b.y0 && y < b.y1 }

func testKinds() []Kind {
	return []Kind{
		{Angle: -math.Pi / 2, Spread: 1, SpeedMin: 10, SpeedMax: 40, LifeMin: 1, LifeMax: 2,
			Gravity: 50, Drag: 0.5, Wander: 5, AreaW: 4, AreaH: 4, Collide: CollideBounce, Bounce: .5, Friction: .2, Report: true},
		{Spread: 2 * math.Pi, SpeedMin: 5, SpeedMax: 5, LifeMin: 3, LifeMax: 3, Collide: CollideStick},
	}
}

func digest(p *Pool) [32]byte {
	h := sha256.New()
	var b [8]byte
	w := func(f float64) { binary.LittleEndian.PutUint64(b[:], math.Float64bits(f)); h.Write(b[:]) }
	for _, q := range p.Live() {
		w(q.X)
		w(q.Y)
		w(q.VX)
		w(q.VY)
		w(q.Age)
		w(q.Life)
		w(q.Phase)
		h.Write([]byte{byte(q.Kind), byte(q.Kind >> 8), 0})
		if q.Stuck {
			h.Write([]byte{1})
		}
	}
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

func run(seed uint64) [32]byte {
	p := NewPool(64, seed, testKinds()...)
	e := Emitter{Kind: 1, X: 3, Y: 4, VX: 1, Rate: 40, Active: true}
	g := floor{100}
	for i := 0; i < 300; i++ {
		if i%10 == 0 {
			p.Burst(0, float64(i), 0, 5)
		}
		p.Advance(&e, 1.0/60)
		p.Step(1.0/60, g)
	}
	return digest(p)
}

func TestDeterminism(t *testing.T) {
	a, b := run(42), run(42)
	if a != b {
		t.Fatal("same seed gave different particle bytes")
	}
	if a == run(43) {
		t.Fatal("different seeds gave the same bytes")
	}
}

func TestEmitFullPoolDropsNewest(t *testing.T) {
	p := NewPool(3, 1, testKinds()...)
	if n := p.Burst(0, 0, 0, 5); n != 3 {
		t.Fatalf("burst added %d, want 3", n)
	}
	first := p.Live()[0]
	if p.Emit(0, 9, 9) || p.Dropped() != 3 || p.Len() != 3 || p.Live()[0] != first {
		t.Fatalf("full pool: len %d dropped %d", p.Len(), p.Dropped())
	}
	if p.Emit(7, 0, 0) || p.Emit(-1, 0, 0) {
		t.Fatal("bad kind accepted")
	}
}

func TestZeroCapacity(t *testing.T) {
	p := NewPool(-5, 1, testKinds()...)
	p.Burst(0, 0, 0, 3)
	p.Step(.1, nil)
	if p.Cap() != 0 || p.Len() != 0 {
		t.Fatal("zero pool grew")
	}
}

func TestEmitCone(t *testing.T) {
	k := Kind{Angle: 0, Spread: 0, SpeedMin: 10, SpeedMax: 10, LifeMin: 1, LifeMax: 1, Inherit: .5}
	p := NewPool(2, 1, k)
	p.EmitDir(0, 1, 2, math.Pi/2, 0, 4, 0)
	q := p.Live()[0]
	if q.X != 1 || q.Y != 2 || math.Abs(q.VX-2) > 1e-9 || math.Abs(q.VY-10) > 1e-9 {
		t.Fatalf("got %+v", q)
	}
}

func TestStepTable(t *testing.T) {
	cases := []struct {
		name   string
		k      Kind
		dt     float64
		steps  int
		solid  Solid
		wantN  int
		check  func(Particle) bool
		hitsAt int
	}{
		{"expires", Kind{LifeMin: .5, LifeMax: .5}, .1, 6, nil, 0, nil, 0},
		{"gravity", Kind{LifeMin: 9, LifeMax: 9, Gravity: 10}, .1, 10, nil, 1, func(q Particle) bool { return math.Abs(q.VY-10) < 1e-9 }, 0},
		{"drag", Kind{LifeMin: 9, LifeMax: 9, SpeedMin: 10, SpeedMax: 10, Drag: 1}, .1, 1, nil, 1, func(q Particle) bool { return math.Abs(q.VX-9) < 1e-9 }, 0},
		{"die", Kind{LifeMin: 9, LifeMax: 9, SpeedMin: 100, SpeedMax: 100, Angle: math.Pi / 2, Collide: CollideDie, Report: true}, .1, 1, floor{5}, 0, nil, 1},
		{"stick", Kind{LifeMin: 9, LifeMax: 9, SpeedMin: 100, SpeedMax: 100, Angle: math.Pi / 2, Collide: CollideStick}, .1, 3, floor{5}, 1, func(q Particle) bool { return q.Stuck && q.VX == 0 && q.VY == 0 }, 0},
		{"bounce", Kind{LifeMin: 9, LifeMax: 9, SpeedMin: 100, SpeedMax: 100, Angle: math.Pi / 2, Collide: CollideBounce, Bounce: .5, Report: true}, .1, 1, floor{5}, 1, func(q Particle) bool { return q.VY < -49 && q.VY > -51 && q.Y == 0 }, 1},
		{"no solid", Kind{LifeMin: 9, LifeMax: 9, SpeedMin: 100, SpeedMax: 100, Angle: math.Pi / 2, Collide: CollideDie}, .1, 1, nil, 1, nil, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := NewPool(4, 1, c.k)
			p.Emit(0, 0, 0)
			for i := 0; i < c.steps; i++ {
				p.Step(c.dt, c.solid)
			}
			if p.Len() != c.wantN {
				t.Fatalf("len %d, want %d", p.Len(), c.wantN)
			}
			if c.check != nil && !c.check(p.Live()[0]) {
				t.Fatalf("bad particle %+v", p.Live()[0])
			}
			if c.hitsAt > 0 && len(p.Hits()) != 1 && c.steps == 1 {
				t.Fatalf("hits %d", len(p.Hits()))
			}
		})
	}
}

func TestBounceCorner(t *testing.T) {
	// Moving diagonally into a block corner reverses both axes.
	k := Kind{LifeMin: 9, LifeMax: 9, SpeedMin: 10, SpeedMax: 10, Angle: math.Pi / 4, Collide: CollideBounce, Bounce: 1}
	p := NewPool(1, 1, k)
	p.Emit(0, 0, 0)
	p.Step(.1, box{x0: -1, y0: -1, x1: 9, y1: 9})
	q := p.Live()[0]
	if q.VX >= 0 || q.VY >= 0 {
		t.Fatalf("not reflected: %+v", q)
	}
}

func TestEmitterRate(t *testing.T) {
	p := NewPool(100, 1, Kind{LifeMin: 9, LifeMax: 9})
	e := Emitter{Rate: 10, Active: true}
	for i := 0; i < 10; i++ {
		p.Advance(&e, .1)
	}
	if p.Len() != 10 {
		t.Fatalf("emitted %d, want 10", p.Len())
	}
	e.Active = false
	p.Advance(&e, 5)
	if p.Len() != 10 {
		t.Fatal("inactive emitter emitted")
	}
}

func TestHitCap(t *testing.T) {
	k := Kind{LifeMin: 9, LifeMax: 9, SpeedMin: 50, SpeedMax: 50, Angle: math.Pi / 2, Collide: CollideBounce, Bounce: 1, Report: true}
	p := NewPool(HitCap+10, 1, k)
	p.Burst(0, 0, 0, HitCap+10)
	p.Step(.1, floor{1})
	if len(p.Hits()) != HitCap {
		t.Fatalf("hits %d", len(p.Hits()))
	}
	p.Step(0, nil)
	if len(p.Hits()) != 0 {
		t.Fatal("hits not cleared")
	}
}

func TestFrac(t *testing.T) {
	if (&Particle{Age: 1, Life: 4}).Frac() != .25 || (&Particle{}).Frac() != 1 {
		t.Fatal("frac")
	}
}

func TestAllocs(t *testing.T) {
	p := NewPool(256, 7, testKinds()...)
	e := Emitter{Kind: 0, Rate: 100, Active: true}
	var g Solid = floor{50}
	allocs := testing.AllocsPerRun(200, func() {
		p.Emit(0, 1, 2)
		p.EmitDir(1, 1, 2, 0, 1, 1, 1)
		p.Burst(0, 0, 0, 3)
		p.Advance(&e, 1.0/60)
		p.Step(1.0/60, g)
		for _, q := range p.Live() {
			_ = q.Frac()
		}
	})
	if allocs != 0 {
		t.Fatalf("%v allocs per run", allocs)
	}
}

func FuzzPool(f *testing.F) {
	f.Add(uint64(1), 8, .016, 3.0, 40.0)
	f.Add(uint64(9), -1, 0.0, math.NaN(), math.Inf(1))
	f.Fuzz(func(t *testing.T, seed uint64, capacity int, dt, life, speed float64) {
		if capacity > 512 {
			capacity %= 512
		}
		k := Kind{LifeMin: life, LifeMax: life, SpeedMin: speed, SpeedMax: speed, Spread: 6, Gravity: 9, Drag: 1, Wander: 1,
			Collide: CollideBounce, Bounce: .5, Report: true}
		p := NewPool(capacity, seed, k)
		for i := 0; i < 20; i++ {
			p.Burst(0, float64(i), 0, 5)
			p.Step(dt, floor{10})
			if p.Len() > p.Cap() || len(p.Live()) != p.Len() {
				t.Fatalf("pool invariant broken: len %d cap %d", p.Len(), p.Cap())
			}
		}
	})
}

func BenchmarkStep(b *testing.B) {
	p := NewPool(1024, 1, testKinds()...)
	p.Burst(1, 0, 0, 1024)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		p.Step(1.0/60, floor{100})
	}
}

func TestAdvanceHugeRateCompletesAndPreservesRNGStream(t *testing.T) {
	// Zero-capacity pool at a rate whose float64 counter cannot decrease
	// by one: Advance must still return, counting every drop.
	p := NewPool(0, 42, testKinds()...)
	e := &Emitter{Kind: 0, Rate: 1 << 54, Active: true}
	p.Advance(e, 1)
	if got, want := p.Dropped(), uint64(1)<<54; got != want {
		t.Fatalf("dropped = %d, want %d", got, want)
	}
	if p.Len() != 0 {
		t.Fatalf("live = %d, want 0", p.Len())
	}

	// Skipped draws land the RNG exactly where performing them would.
	fast := NewPool(1, 7, testKinds()...)
	fe := &Emitter{Kind: 1, Rate: 1000, Active: true}
	fast.Advance(fe, 1)
	slow := NewPool(1, 7, testKinds()...)
	for i := 0; i < 1000; i++ {
		slow.EmitDir(1, 0, 0, 0, 0, 0, 0)
	}
	if fast.Dropped() != slow.Dropped() || fast.Len() != 1 {
		t.Fatalf("fast dropped=%d len=%d, slow dropped=%d", fast.Dropped(), fast.Len(), slow.Dropped())
	}
	// Expire the stored particle (kind 1 lives exactly 3s), then emit:
	// the next particle's draws reveal the stream position.
	fast.Step(3, nil)
	slow.Step(3, nil)
	fast.Emit(1, 0, 0)
	slow.Emit(1, 0, 0)
	if fast.Live()[0] != slow.Live()[0] {
		t.Fatalf("next particle after skipped draws = %+v, want %+v", fast.Live()[0], slow.Live()[0])
	}
}
