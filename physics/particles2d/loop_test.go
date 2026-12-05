package particles2d

import "testing"

type rec struct {
	age, r1, r2 float64
	cycle       int
}

func collect(l *Loop, t float64) []rec {
	out := make([]rec, 0, l.Count())
	l.Each(t, func(_ int, age, r1, r2 float64, c int) { out = append(out, rec{age, r1, r2, c}) })
	return out
}

// near allows the last-bit rounding that adding the period to t introduces.
func near(a, b rec) bool {
	d := func(x, y float64) bool { return x-y < 1e-9 && y-x < 1e-9 }
	return a.cycle == b.cycle && d(a.age, b.age) && a.r1 == b.r1 && a.r2 == b.r2
}

func TestLoopSeamless(t *testing.T) {
	l := NewLoop(32, 1.3, 6, 5)
	// life snaps to 6/round(6/1.3) = 6/5.
	if l.Life() != 1.2 {
		t.Fatalf("life %v", l.Life())
	}
	for _, tt := range []float64{0, .37, 2.9} {
		a, b, c := collect(l, tt), collect(l, tt+6), collect(l, tt-6)
		for i := range a {
			if !near(a[i], b[i]) || !near(a[i], c[i]) {
				t.Fatalf("t=%v particle %d differs across the loop: %+v %+v %+v", tt, i, a[i], b[i], c[i])
			}
		}
	}
}

func TestLoopRanges(t *testing.T) {
	l := NewLoop(50, 2, 8, 1)
	for _, r := range collect(l, 3.3) {
		if r.age < 0 || r.age >= 1 || r.r1 < 0 || r.r1 >= 1 || r.r2 < 0 || r.r2 >= 1 || r.cycle < 0 || r.cycle >= 4 {
			t.Fatalf("out of range %+v", r)
		}
	}
	if NewLoop(0, 1, 1, 1).Count() != 0 || NewLoop(3, 0, 1, 1).Count() != 0 {
		t.Fatal("degenerate loop not empty")
	}
}

func TestLoopNoPeriod(t *testing.T) {
	l := NewLoop(4, 1, 0, 1)
	if r := collect(l, 5); len(r) != 4 {
		t.Fatal("no-period loop")
	}
}

func TestLoopDeterminismAndAllocs(t *testing.T) {
	a, b := collect(NewLoop(16, 1, 4, 9), 1.5), collect(NewLoop(16, 1, 4, 9), 1.5)
	for i := range a {
		if a[i] != b[i] {
			t.Fatal("not deterministic")
		}
	}
	l := NewLoop(64, 1, 4, 3)
	sum := 0.0
	fn := func(_ int, age, r1, r2 float64, c int) { sum += age + r1 + r2 + float64(c) }
	if n := testing.AllocsPerRun(100, func() { l.Each(1.7, fn) }); n != 0 {
		t.Fatalf("%v allocs", n)
	}
}
