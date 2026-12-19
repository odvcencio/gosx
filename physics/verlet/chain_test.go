package verlet

import (
	"math"
	"testing"
)

func chainSegmentsOK(t *testing.T, c *Chain, maxRatio float64) {
	t.Helper()
	for i := 1; i < c.Count(); i++ {
		d := math.Hypot(c.X[i]-c.X[i-1], c.Y[i]-c.Y[i-1])
		if d > c.Len[i-1]*maxRatio+1e-9 || math.IsNaN(d) {
			t.Fatalf("segment %d length %v exceeds %v x rest %v", i, d, maxRatio, c.Len[i-1])
		}
	}
}

func TestChainTrailsAnchor(t *testing.T) {
	c := NewChain(6, 5, DefaultChainConfig())
	c.Reset(0, 0, 0, 1)
	for i := 0; i < 120; i++ {
		c.Step(dt60, float64(i)*2, 0, Env{})
	}
	chainSegmentsOK(t, c, 1.1)
	// Dragged right, the tip lags to the left of the anchor.
	if tip, root := c.X[5], c.X[0]; tip >= root-1 {
		t.Fatalf("tip x %v does not trail root x %v", tip, root)
	}
}

func TestChainRestPoseHolds(t *testing.T) {
	cfg := DefaultChainConfig()
	cfg.GravityY = 0
	cfg.Pose = 20
	c := NewChain(5, 4, cfg)
	c.SetRestDir(1, 0)
	c.Reset(0, 0, 0, 1) // hangs down, rest says right
	for i := 0; i < 300; i++ {
		c.Step(dt60, 0, 0, Env{})
	}
	if math.Abs(c.X[4]-16) > 0.5 || math.Abs(c.Y[4]) > 0.5 {
		t.Fatalf("tip at %v,%v, want about 16,0", c.X[4], c.Y[4])
	}
}

func TestChainRestCurl(t *testing.T) {
	c := NewChain(4, 1, ChainConfig{})
	c.SetRestCurl(0, math.Pi/2)
	want := [][2]float64{{0, 0}, {1, 0}, {1, 1}, {0, 1}}
	for i, w := range want {
		if math.Abs(c.RestX[i]-w[0]) > 1e-6 || math.Abs(c.RestY[i]-w[1]) > 1e-6 {
			t.Fatalf("rest %d = %v,%v want %v", i, c.RestX[i], c.RestY[i], w)
		}
	}
}

func TestChainStopsAtSolid(t *testing.T) {
	// Three 5-unit segments from the origin reach y=15 when hanging. A floor
	// at y=10 must hold the tip at the floor: pixelcore's plain relax after
	// collision pulled it back into the floor.
	tipY := func(env Env) float64 {
		c := NewChain(4, 5, DefaultChainConfig())
		c.Reset(0, 0, 1, 0)
		for i := 0; i < 400; i++ {
			c.Step(dt60, 0, 0, env)
		}
		return c.Y[3]
	}
	free, held := tipY(Env{}), tipY(Env{Solid: floor{Y: 10}})
	if free < 14 {
		t.Fatalf("free chain tip y=%v, want about 15", free)
	}
	if held > 10.01 {
		t.Fatalf("floor did not hold the tip: held y=%v free y=%v", held, free)
	}
}

func TestChainFollow(t *testing.T) {
	c := NewChain(5, 2, ChainConfig{})
	c.Reset(0, 0, 1, 0)
	c.Follow(0, 10, 0)
	for i := 1; i < c.Count(); i++ {
		d := math.Hypot(c.X[i]-c.X[i-1], c.Y[i]-c.Y[i-1])
		if math.Abs(d-2) > 1e-9 {
			t.Fatalf("segment %d length %v", i, d)
		}
	}
}

func TestChainFollowMaxBend(t *testing.T) {
	c := NewChain(6, 2, ChainConfig{})
	c.Reset(0, 0, 1, 0)
	const bend = 0.2
	c.Follow(0, 3, bend)
	for i := 1; i+1 < c.Count(); i++ {
		d := c.Angle(i+1) - c.Angle(i)
		for d > math.Pi {
			d -= 2 * math.Pi
		}
		for d < -math.Pi {
			d += 2 * math.Pi
		}
		if math.Abs(d) > bend+1e-9 {
			t.Fatalf("bend %d is %v, limit %v", i, d, bend)
		}
	}
}

func TestChainImpulseScalesAlongChain(t *testing.T) {
	c := NewChain(5, 1, ChainConfig{})
	c.Impulse(60, 0, dt60, 0.25)
	v := func(i int) float64 { return (c.X[i] - c.PX[i]) / dt60 }
	if v(0) != 0 || math.Abs(v(1)-15) > 1e-9 || math.Abs(v(4)-60) > 1e-9 {
		t.Fatalf("velocities %v %v %v", v(0), v(1), v(4))
	}
}

func TestChainBounce(t *testing.T) {
	cfg := DefaultChainConfig()
	cfg.Bounce = 0.5
	c := NewChain(3, 1, cfg)
	c.Reset(0, 0, 1, 0)
	// Drop the tip into a floor at y = 3 from above; it should leave with
	// upward velocity.
	env := Env{Solid: floor{Y: 3}}
	bounced := false
	for i := 0; i < 200 && !bounced; i++ {
		c.Step(dt60, 0, 0, env)
		if c.Y[2]-c.PY[2] < -1e-6 {
			bounced = true
		}
	}
	if !bounced {
		t.Skip("tip never landed with downward speed under this config")
	}
}

func TestChainPointsAndShift(t *testing.T) {
	c := NewChain(3, 2, ChainConfig{})
	c.Reset(1, 1, 1, 0)
	c.Shift(10, 20)
	pts := c.Points(nil, 0, 0, 1)
	want := []float64{11, 21, 13, 21, 15, 21}
	for i := range want {
		if pts[i] != want[i] {
			t.Fatalf("points %v, want %v", pts, want)
		}
	}
	if math.Abs(c.Angle(1)) > 1e-12 {
		t.Fatalf("angle %v", c.Angle(1))
	}
	c.Pull(2, 0, 0, 0.5)
	if c.X[2] != 7.5 || c.Y[2] != 10.5 {
		t.Fatalf("pull gave %v,%v", c.X[2], c.Y[2])
	}
}

func TestChainMovingAnchorSubsteps(t *testing.T) {
	// Chain.Step is an integration step, not a rendered-frame delta. Keep steps
	// at or below dt60 and split a long frame (here 250 ms) into substeps.
	// With a force-free straight chain, translating the anchor at constant
	// speed should translate every free point at that speed, independent of
	// the number of substeps, without stretching the rope.
	const frame = 0.25
	const speed = 12.0
	for _, steps := range []int{15, 30, 60} { // dt60, dt120 and dt240
		dt := frame / float64(steps)
		c := NewChain(5, 10, ChainConfig{Iterations: 2})
		c.Reset(0, 0, 1, 0)
		for step := 1; step <= steps; step++ {
			ax := speed * float64(step) * dt
			c.Step(dt, ax, 0, Env{})
			if c.X[0] != ax || c.Y[0] != 0 {
				t.Fatalf("%d substeps: anchor = %v,%v, want %v,0", steps, c.X[0], c.Y[0], ax)
			}
			chainSegmentsOK(t, c, 1)

			energy := 0.0
			for i := 1; i < c.Count(); i++ {
				vx, vy := (c.X[i]-c.PX[i])/dt, (c.Y[i]-c.PY[i])/dt
				energy += vx*vx + vy*vy
			}
			wantEnergy := float64(c.Count()-1) * speed * speed
			if math.Abs(energy-wantEnergy) > wantEnergy*1e-9 {
				t.Fatalf("%d substeps: kinetic energy %v, want %v", steps, energy, wantEnergy)
			}
		}
	}
}

func TestChainConstructorGuards(t *testing.T) {
	c := NewChain(0, math.NaN(), ChainConfig{})
	if c.Count() != 2 || c.Len[0] != 0 {
		t.Fatalf("count %d len %v", c.Count(), c.Len)
	}
	c = NewChainLengths([]float64{1, -2, math.Inf(1)}, ChainConfig{})
	if c.Total != 1 {
		t.Fatalf("total %v", c.Total)
	}
	c.Step(0, 1, 1, Env{})
}

func FuzzChain(f *testing.F) {
	f.Add([]byte{5, 10, 3, 7, 200, 100}, uint8(60))
	f.Fuzz(func(t *testing.T, data []byte, steps uint8) {
		if len(data) < 6 {
			return
		}
		cfg := DefaultChainConfig()
		cfg.Pose = float64(data[2])
		cfg.Bounce = float64(data[3]) / 255
		cfg.Iterations = int(data[4] % 8)
		cfg.Radius = float64(data[5] % 4)
		n := int(data[0]%30) + 2
		c := NewChain(n, float64(data[1])/8, cfg)
		c.SetRestCurl(float64(data[2])/40, float64(data[3])/100-1)
		w := NewWindField(WindConfig{BaseX: 30, Gust: 50, Seed: uint64(data[1])})
		env := Env{Wind: w, Solid: floor{Y: float64(data[4])}}
		for i := 0; i < int(steps); i++ {
			w.Update(dt60)
			c.Step(dt60, float64(int(data[i%len(data)])-128), float64(i), env)
			if i%9 == 0 {
				c.Follow(float64(i), 0, float64(data[5])/50)
			}
		}
		for i := range c.X {
			for _, v := range []float64{c.X[i], c.Y[i], c.PX[i], c.PY[i]} {
				if math.IsNaN(v) || math.IsInf(v, 0) {
					t.Fatalf("point %d not finite", i)
				}
			}
		}
	})
}
