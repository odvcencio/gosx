// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package motion

import (
	"math"
	"testing"
)

// Expected values are from pixelcore's closed-form equations, calculated
// independently for each damping regime, with x=2, v=-.75, target=5, f=3.
func TestPixelcoreClosedFormSpring(t *testing.T) {
	for _, tt := range []struct{ z, x, v float64 }{{.3, 5.547982146188401, 23.112860819853147}, {1, 4.036811748737753, 12.724890191250594}, {2, 3.274869814096666, 8.71074243803798}} {
		s := DampedSpring{Position: 2, Velocity: -.75}
		s.Step(5, SpringParams{3, tt.z}, .125)
		if math.Abs(s.Position-tt.x) > 1e-12 || math.Abs(s.Velocity-tt.v) > 1e-12 {
			t.Fatalf("z=%g: %+v, want x=%g v=%g", tt.z, s, tt.x, tt.v)
		}
	}
}

func TestDampedSpringStepSizeProperty(t *testing.T) {
	for _, f := range []float64{.5, 3, 14} {
		for _, z := range []float64{-1, 0, .3, .99995, 1, 1.00005, 2, 10} {
			for _, dt := range []float64{1.0 / 30, 1.0 / 120, .125, .333, 2} {
				a := DampedSpring{Position: 2.4, Velocity: -1.1}
				b := a
				p := SpringParams{f, z}
				a.Step(-3.2, p, dt)
				b.Step(-3.2, p, dt/2)
				b.Step(-3.2, p, dt/2)
				if math.Abs(a.Position-b.Position) > 1e-12 || math.Abs(a.Velocity-b.Velocity) > 1e-12 {
					t.Fatalf("f=%g z=%g dt=%g: %+v != %+v", f, z, dt, a, b)
				}
			}
		}
	}
}

func TestDampedSpringVariantsAndImpulse(t *testing.T) {
	p := SpringParams{Frequency: 4, DampingRatio: .7}
	s := DampedSpring{Position: 2}
	s.Kick(3)
	if s.Velocity != 3 {
		t.Fatal(s)
	}
	pair := DampedSpring2{X: s, Y: DampedSpring{Position: -2, Velocity: -3}}
	x, y := pair.Step(5, -5, p, .02)
	want := s
	want.Step(5, p, .02)
	if x != want.Position || y != -want.Position {
		t.Fatal("2D axes", pair, want)
	}
	pair.Kick(1, 2)
	if pair.X.Velocity != want.Velocity+1 {
		t.Fatal("2D kick")
	}
	a := AngleSpring{DampedSpring{Position: 179 * math.Pi / 180}}
	ref := a.DampedSpring
	ref.Step(181*math.Pi/180, p, .02)
	a.Step(-179*math.Pi/180, p, .02)
	if a.Position < 179*math.Pi/180 || math.Abs(a.Position-ref.Position) > 1e-14 {
		t.Fatal("shortest continuous arc", a, ref)
	}
	bank := SpringBank{{Position: 2, Velocity: 3}, {Position: -2, Velocity: -3}}
	bank.Step([]float64{5, -5}, p, .02)
	if bank[0] != want || bank[1].Position != -want.Position {
		t.Fatal("bank", bank, want)
	}
	bank.StepTo(0, p, .02)
	bank[0].Kick(2)
	s.Set(7)
	if s != (DampedSpring{Position: 7}) {
		t.Fatal("set", s)
	}
	for _, dt := range []float64{0, -1} {
		before := s
		s.Step(100, p, dt)
		if s != before {
			t.Fatal("nonpositive dt")
		}
	}
	before := s
	s.Step(100, SpringParams{}, 1)
	if s != before {
		t.Fatal("disabled frequency")
	}
	defer func() {
		if recover() == nil {
			t.Fatal("mismatched bank accepted")
		}
	}()
	bank.Step(nil, p, .1)
}

// rk4Spring integrates y” = -2 z w y' - w^2 y with a fine fixed step.
func rk4Spring(y, v, z, hz, dt float64, n int) (float64, float64) {
	w := 2 * math.Pi * hz
	acc := func(y, v float64) float64 { return -2*z*w*v - w*w*y }
	h := dt / float64(n)
	for range n {
		k1y, k1v := v, acc(y, v)
		k2y, k2v := v+h/2*k1v, acc(y+h/2*k1y, v+h/2*k1v)
		k3y, k3v := v+h/2*k2v, acc(y+h/2*k2y, v+h/2*k2v)
		k4y, k4v := v+h*k3v, acc(y+h*k3y, v+h*k3v)
		y += h / 6 * (k1y + 2*k2y + 2*k3y + k4y)
		v += h / 6 * (k1v + 2*k2v + 2*k3v + k4v)
	}
	return y, v
}

// Near critical damping the closed form must stay on the true solution; the
// old 1e-4 band approximated it by the critical formula and erred near 1e-5.
func TestDampedSpringNearCriticalMatchesReference(t *testing.T) {
	for _, z := range []float64{.9999, .99995, 1, 1.0001, 1.00005} {
		wantY, wantV := rk4Spring(1.5, -2, z, 3, .2, 200000)
		s := DampedSpring{Position: 1.5, Velocity: -2}
		s.Step(0, SpringParams{3, z}, .2)
		if math.Abs(s.Position-wantY) > 1e-10 || math.Abs(s.Velocity-wantV) > 1e-10 {
			t.Errorf("z=%v: got (%.15g, %.15g) want (%.15g, %.15g)", z, s.Position, s.Velocity, wantY, wantV)
		}
	}
}

func TestDampedSpringExtremeFrequencyAndDamping(t *testing.T) {
	finite := func(name string, s DampedSpring) {
		t.Helper()
		if math.IsNaN(s.Position) || math.IsInf(s.Position, 0) || math.IsNaN(s.Velocity) || math.IsInf(s.Velocity, 0) {
			t.Errorf("%s: non-finite %+v", name, s)
		}
	}
	for _, z := range []float64{0, .3, 1, 2, 1e300} {
		tiny := DampedSpring{Position: 2, Velocity: 3}
		tiny.Step(0, SpringParams{1e-320, z}, .5)
		finite("tiny", tiny)
		if math.Abs(tiny.Position-3.5) > 1e-9 || tiny.Velocity != 3 {
			t.Errorf("z=%v: tiny frequency should drift at velocity, got %+v", z, tiny)
		}
		huge := DampedSpring{Position: 2, Velocity: 3}
		huge.Step(5, SpringParams{1e160, z}, .5)
		finite("huge", huge)
		if huge.Position != 5 || huge.Velocity != 0 {
			t.Errorf("z=%v: huge frequency should land on target, got %+v", z, huge)
		}
		long := DampedSpring{Position: 2, Velocity: 3}
		long.Step(5, SpringParams{3, z}, 1e300)
		finite("long step", long)
	}
	big := DampedSpring{Position: 2, Velocity: 3}
	big.Step(0, SpringParams{3, 1e300}, .1)
	finite("huge damping", big)
}
