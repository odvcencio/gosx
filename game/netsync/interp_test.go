package netsync

import (
	"math"
	"testing"
)

func TestInterpolatorSamplesBetweenTicks(t *testing.T) {
	ip := NewInterpolator(2, 4)
	if _, ok := ip.Latest(); ok {
		t.Fatal("empty buffer reports a tick")
	}
	ip.Begin(10)
	ip.Add(1, []float32{0, 0})
	ip.Add(2, []float32{10, 10})
	ip.Begin(12)
	ip.Add(2, []float32{20, 30}) // order changed
	ip.Add(1, []float32{4, -4})
	ip.Begin(11) // out of order: ignored with its Adds
	ip.Add(1, []float32{999, 999})

	got := map[uint32][2]float32{}
	collect := func(id uint32, v []float32) { got[id] = [2]float32{v[0], v[1]} }
	ip.Sample(11, collect)
	if got[1] != [2]float32{2, -2} || got[2] != [2]float32{15, 20} {
		t.Fatalf("midpoint %v", got)
	}
	ip.Sample(5, collect) // before the oldest: hold the oldest
	if got[1] != [2]float32{0, 0} {
		t.Fatalf("before oldest %v", got)
	}
	ip.Sample(50, collect) // after the newest: hold the newest
	if got[1] != [2]float32{4, -4} || got[2] != [2]float32{20, 30} {
		t.Fatalf("after newest %v", got)
	}
	if tick, _ := ip.Latest(); tick != 12 {
		t.Fatalf("latest %d", tick)
	}
}

func TestInterpolatorEntityAppearsAndLeaves(t *testing.T) {
	ip := NewInterpolator(1, 3)
	ip.Begin(1)
	ip.Add(7, []float32{1})
	ip.Begin(2)
	ip.Add(8, []float32{5})
	seen := map[uint32]float32{}
	ip.Sample(1.5, func(id uint32, v []float32) { seen[id] = v[0] })
	if seen[7] != 1 || len(seen) != 1 {
		t.Fatalf("an entity missing from the next frame should hold: %v", seen)
	}
	// Ring wraps: four frames into three slots drops the oldest.
	ip.Begin(3)
	ip.Add(8, []float32{6})
	ip.Begin(4)
	ip.Add(8, []float32{8})
	clear(seen)
	ip.Sample(1, func(id uint32, v []float32) { seen[id] = v[0] })
	if seen[8] != 5 {
		t.Fatalf("oldest kept frame should be tick 2: %v", seen)
	}
	clear(seen)
	ip.Sample(3.25, func(id uint32, v []float32) { seen[id] = v[0] })
	if math.Abs(float64(seen[8]-6.5)) > 1e-6 {
		t.Fatalf("tick 3.25: %v", seen)
	}
}

func TestInterpolatorAllocations(t *testing.T) {
	ip := NewInterpolator(3, 8)
	vals := []float32{1, 2, 3}
	tick := uint64(0)
	push := func() {
		tick++
		ip.Begin(tick)
		for id := uint32(0); id < 16; id++ {
			ip.Add(id, vals)
		}
	}
	for range 16 {
		push()
	}
	sink := float32(0)
	if n := testing.AllocsPerRun(100, func() {
		push()
		ip.Sample(float64(tick)-1.5, func(_ uint32, v []float32) { sink += v[0] })
	}); n != 0 {
		t.Fatalf("%v allocations per push and sample", n)
	}
}

func TestInterpolatorSlerpYawAndHermite(t *testing.T) {
	ip, err := NewTypedInterpolator(4, ChannelHermitePos, ChannelQuat, ChannelYaw)
	if err != nil {
		t.Fatal(err)
	}
	ip.SetTickDuration(1.0)

	// Entity 1:
	// Hermite pos: (0,0,0) with vel (2,0,0) -> (2,0,0) with vel (0,0,0) over dt=1
	//   At u=0.5: h00=0.5, h10=0.125, h01=0.5, h11=-0.125 => x = 0.5*0 + 0.125*2 + 0.5*2 + 0 = 1.25
	// Quat: identity -> negated 90deg-around-Y (tests shortest-hemisphere flip!)
	// Yaw: 3.0 -> -3.0 (wraps across +Pi / -Pi, shortest arc is +0.283185 rad, midpoint ~ Pi)
	s45 := float32(math.Sin(math.Pi / 4))
	c45 := float32(math.Cos(math.Pi / 4))
	q0 := [4]float32{0, 0, 0, 1}
	q1Neg := [4]float32{0, -s45, 0, -c45} // antipodal representation of +90deg Y rotation

	ip.Begin(1)
	ip.Add(1, []float32{
		0, 0, 0, 2, 0, 0,
		q0[0], q0[1], q0[2], q0[3],
		3.0,
	})
	ip.Begin(2)
	ip.Add(1, []float32{
		2, 0, 0, 0, 0, 0,
		q1Neg[0], q1Neg[1], q1Neg[2], q1Neg[3],
		-3.0,
	})

	var out [11]float32
	ip.Sample(1.5, func(id uint32, v []float32) {
		copy(out[:], v)
	})

	if math.Abs(float64(out[0]-1.25)) > 1e-5 {
		t.Fatalf("Hermite x = %v, want 1.25", out[0])
	}
	// Midpoint slerp between 0deg and +90deg around Y is 45deg around Y.
	wantQ := [4]float32{0, float32(math.Sin(math.Pi / 8)), 0, float32(math.Cos(math.Pi / 8))}
	normSq := out[6]*out[6] + out[7]*out[7] + out[8]*out[8] + out[9]*out[9]
	if math.Abs(float64(normSq-1)) > 1e-5 {
		t.Fatalf("slerp quaternion not unit length: normSq=%v", normSq)
	}
	dot := out[6]*wantQ[0] + out[7]*wantQ[1] + out[8]*wantQ[2] + out[9]*wantQ[3]
	if math.Abs(float64(dot))-1 > 1e-5 || math.Abs(float64(dot)) < 0.9999 {
		t.Fatalf("slerp quat = %v, want %v (dot=%v)", out[6:10], wantQ, dot)
	}
	// Midpoint yaw between 3.0 and -3.0 is near +/-Pi (distance from 0 > 3.0).
	if math.Abs(float64(out[10])) < 3.0 {
		t.Fatalf("wrapped yaw went through 0 instead of Pi: %v", out[10])
	}

	// Verify 0 allocations in typed Sample.
	if n := testing.AllocsPerRun(100, func() {
		ip.Sample(1.25, func(_ uint32, v []float32) { out[0] = v[0] })
	}); n != 0 {
		t.Fatalf("typed Sample allocated %v times", n)
	}
}

func TestInterpolatorNormalizesQuatInAllBranchesAndHermiteVel(t *testing.T) {
	ip, err := NewTypedInterpolator(4, ChannelHermitePos, ChannelQuat)
	if err != nil {
		t.Fatal(err)
	}
	ip.SetTickDuration(0.5)

	// Entity 1: zero quat (should become identity [0,0,0,1]) and only present at tick 1 (missing in tick 2).
	// Entity 2: unnormalized quat [0, 3, 0, 4] (norm=5 -> [0, 0.6, 0, 0.8]) at ticks 1 and 2.
	ip.Begin(1)
	ip.Add(1, []float32{0, 0, 0, 0, 0, 0, 0, 0, 0, 0})
	ip.Add(2, []float32{0, 0, 0, 0, 0, 0, 0, 3, 0, 4})
	ip.Begin(2)
	ip.Add(2, []float32{10, 0, 0, 0, 0, 0, 0, 6, 0, 8})

	checkUnit := func(label string, v []float32) {
		t.Helper()
		q := [4]float32{v[6], v[7], v[8], v[9]}
		n2 := q[0]*q[0] + q[1]*q[1] + q[2]*q[2] + q[3]*q[3]
		if math.Abs(float64(n2-1)) > 1e-5 {
			t.Fatalf("%s quat not normalized: %v (n2=%v)", label, q, n2)
		}
	}

	// Before oldest tick: entity 1 gets identity [0,0,0,1], entity 2 normalized [0,0.6,0,0.8].
	ip.Sample(0.5, func(id uint32, v []float32) {
		checkUnit("before-oldest", v)
		if id == 1 && v[9] != 1 {
			t.Fatalf("zero quat fallback = %v, want identity", v[6:10])
		}
	})
	// After newest tick: entity 2 normalized.
	ip.Sample(5, func(_ uint32, v []float32) { checkUnit("after-newest", v) })

	// Between ticks 1 and 2 (dt = 0.5s): entity 1 missing from tick 2 -> still normalized;
	// entity 2 at midpoint t=0.5 has p0=(0,0,0), v0=0, p1=(10,0,0), v1=0 -> true derivative vx = 6*(-0.25)*(-10)/0.5 = 30.
	ip.Sample(1.5, func(id uint32, v []float32) {
		checkUnit("mid", v)
		if id == 2 && math.Abs(float64(v[3]-30.0)) > 1e-4 {
			t.Fatalf("Hermite derivative vx = %v, want 30", v[3])
		}
	})
}

func TestErrorSmootherExponentialDecayAndSnap(t *testing.T) {
	sm := NewErrorSmoother(SmootherConfig{
		HalfLife:      0.1,
		SnapThreshold: 10.0,
		Epsilon:       1e-4,
	})

	q0 := [4]float32{0, 0, 0, 1}
	q1 := [4]float32{0, float32(math.Sin(0.25)), 0, float32(math.Cos(0.25))}
	sm.RecordCorrection([3]float32{2, 0, 0}, [3]float32{0, 0, 0}, q0, q1)
	sm.RecordYawCorrection(3.0, -3.0)

	// Initially at t=0, Apply(newPos, newRot) reconstructs oldPos and oldRot.
	p0, r0 := sm.Apply([3]float32{0, 0, 0}, q1)
	if math.Abs(float64(p0[0]-2.0)) > 1e-5 {
		t.Fatalf("initial smoothed pos = %v, want (2,0,0)", p0)
	}
	if math.Abs(float64(r0[3]-1.0)) > 1e-5 {
		t.Fatalf("initial smoothed rot = %v, want identity", r0)
	}

	// After 1 half-life (0.1s), position error halves from 2.0 -> 1.0.
	sm.Step(0.1)
	if math.Abs(float64(sm.PosOffset()[0]-1.0)) > 1e-4 {
		t.Fatalf("after 1 half-life posErr.x = %v, want 1.0", sm.PosOffset()[0])
	}
	// After 10 more half-lives, error decays cleanly to 0.
	for i := 0; i < 20; i++ {
		sm.Step(0.1)
	}
	if sm.PosOffset() != [3]float32{} || sm.YawOffset() != 0 {
		t.Fatalf("expected residual error clamped to zero, got pos=%v yaw=%v", sm.PosOffset(), sm.YawOffset())
	}

	// Jumps >= SnapThreshold snap immediately.
	sm.RecordPosCorrection([3]float32{0, 0, 0}, [3]float32{15, 0, 0})
	if sm.PosOffset() != [3]float32{} {
		t.Fatalf("expected teleport snap to zero error, got %v", sm.PosOffset())
	}
}
