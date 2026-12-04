package game

import (
	"bytes"
	"encoding/json"
	"m31labs.dev/gosx/physics"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestHitstopTickSequence(t *testing.T) {
	for _, dt := range []time.Duration{10 * time.Millisecond, 25 * time.Millisecond} {
		c := NewClock(LoopConfig{FixedStep: dt, MaxSubsteps: 10})
		var got []uint64
		c.SetFrozenUpdate(func(step time.Duration) {
			if step != dt {
				t.Fatal(step)
			}
			got = append(got, 0)
		})
		c.Hitstop(2)
		c.Hitstop(1)
		frame := c.AdvanceFunc(4*dt, func(tick uint64) { got = append(got, tick) })
		if !reflect.DeepEqual(got, []uint64{0, 0, 1, 2}) || frame.FixedSteps != 2 || frame.FrozenSteps != 2 || frame.Steps != 2 || frame.Time != 2*dt || frame.Lag != 0 {
			t.Fatalf("sequence=%v frame=%+v", got, frame)
		}
		t.Logf("step=%v sequence=%v simulationTime=%v", dt, got, frame.Time)
	}
}

func TestTimedSlowMotionTickSequence(t *testing.T) {
	dt := 10 * time.Millisecond
	c := NewClock(LoopConfig{FixedStep: dt})
	c.SlowMo(.5, 2)
	var got []int
	for range 5 {
		got = append(got, c.Advance(dt).FixedSteps)
	}
	if !reflect.DeepEqual(got, []int{0, 1, 0, 1, 1}) || c.TimeScale() != 1 || c.feel.SlowTicks != 0 {
		t.Fatal(got, c.feel)
	}
	t.Logf("slowScale=0.5 ticks=2 stepsPerFrame=%v", got)
	c.SetTimeScale(.5)
	c.SlowMo(.5, 1)
	for range 4 {
		c.Advance(dt)
	}
	if c.TimeScale() != .5 || c.feel.Scale() != 1 {
		t.Fatal("persistent scale not restored")
	}
}

func TestEffectsDuringCatchUpAndPause(t *testing.T) {
	dt := 10 * time.Millisecond
	c := NewClock(LoopConfig{FixedStep: dt})
	var seq []uint64
	c.SetFrozenUpdate(func(time.Duration) { seq = append(seq, 0) })
	f := c.AdvanceFunc(3*dt, func(tick uint64) {
		seq = append(seq, tick)
		if tick == 1 {
			c.Hitstop(1)
		}
	})
	if !reflect.DeepEqual(seq, []uint64{1, 0, 2}) || f.Steps != 2 {
		t.Fatal(seq, f)
	}
	c.Hitstop(1)
	c.SlowMo(.5, 1)
	c.SetPaused(true)
	f = c.Advance(dt)
	if f.FixedSteps != 0 || c.feel.HitstopTicks != 1 || c.feel.SlowTicks != 1 {
		t.Fatal("pause consumed effects")
	}
	c.SetPaused(false)
	c.Advance(2 * dt)
	if c.feel.HitstopTicks != 0 || c.feel.SlowTicks != 1 {
		t.Fatal("freeze consumed slow duration")
	}
	c.Advance(2 * dt)
	if c.feel.SlowTicks != 0 {
		t.Fatal("slow duration never expired")
	}
}

func TestRuntimeFrozenUpdateReplacesSimulation(t *testing.T) {
	dt := 10 * time.Millisecond
	updates, freezes := 0, 0
	phys := physics.NewWorld(physics.WorldConfig{FixedTimestep: dt.Seconds()})
	body := phys.AddBody(physics.BodyConfig{ID: "moving", Mass: 1, Velocity: physics.Vec3{X: 1}})
	control := physics.NewWorld(physics.WorldConfig{FixedTimestep: dt.Seconds()})
	controlBody := control.AddBody(physics.BodyConfig{ID: "moving", Mass: 1, Velocity: physics.Vec3{X: 1}})
	r := New(Config{FixedStep: dt, Physics: phys, Systems: []System{
		Func("update", PhaseFixedUpdate, func(ctx *Context) error {
			updates++
			if ctx.Tick != uint64(updates) {
				t.Fatalf("tick %d want %d", ctx.Tick, updates)
			}
			return nil
		}),
		Func("frozen", PhaseFrozenUpdate, func(ctx *Context) error {
			freezes++
			if ctx.Delta != dt {
				t.Fatal(ctx.Delta)
			}
			return nil
		}),
	}})
	r.Hitstop(2)
	f, err := r.Step(4 * dt)
	if err != nil || updates != 2 || freezes != 2 || f.Time != 2*dt {
		t.Fatal(updates, freezes, f, err)
	}
	control.StepFixed()
	control.StepFixed()
	if body.Position != controlBody.Position || body.Position.X <= 0 {
		t.Fatal("physics advanced during hitstop", body.Position, controlBody.Position)
	}
	// The feature is disabled until explicitly enabled.
	c := NewClock(LoopConfig{FixedStep: dt})
	if c.Advance(dt-time.Millisecond/2).FixedSteps != 0 {
		t.Fatal("snapping enabled by default")
	}
	c = NewClock(LoopConfig{FixedStep: dt})
	c.SetJitterSnap(true)
	f = c.Advance(dt - time.Millisecond/2)
	if f.FixedSteps != 1 || f.RealDelta != dt-time.Millisecond/2 {
		t.Fatal("snap", f)
	}
}

func TestOddHalfStepSnapsDoNotLoseTicks(t *testing.T) {
	dt := time.Second / 120
	c := NewClock(LoopConfig{FixedStep: dt})
	c.SetJitterSnap(true)
	var last Frame
	for range 20 {
		last = c.Advance(dt / 2)
	}
	if last.Steps != 10 || last.Alpha != 0 {
		t.Fatal(last)
	}
}

func TestFeelSnapshotRoundTrip(t *testing.T) {
	for _, binary := range []bool{false, true} {
		cfg := Config{FixedStep: 10 * time.Millisecond}
		if binary {
			cfg.Physics = physics.NewWorld(physics.WorldConfig{FixedTimestep: .01})
		}
		a := New(cfg)
		a.Hitstop(3)
		a.SlowMo(.5, 2)
		a.SetJitterSnap(true)
		a.Step(10 * time.Millisecond)
		snapshot := a.Snapshot()
		if binary {
			cfg.Physics = physics.NewWorld(physics.WorldConfig{FixedTimestep: .01})
		}
		b := New(cfg)
		if err := b.RestoreSnapshot(snapshot); err != nil {
			t.Fatal(binary, err)
		}
		for range 12 {
			fa, ea := a.Step(10 * time.Millisecond)
			fb, eb := b.Step(10 * time.Millisecond)
			if ea != nil || eb != nil || fa != fb {
				t.Fatalf("binary=%v: %+v != %+v (%v,%v)", binary, fa, fb, ea, eb)
			}
		}
		// Restoring a legacy state must forget effects from the abandoned future.
		b.Hitstop(20)
		b.SlowMo(.1, 20)
		if err := b.RestoreSnapshot([]byte(`{"frame":0,"timeSeconds":0}`)); err != nil {
			t.Fatal(err)
		}
		if b.clock.feel != (ClockFeelState{}) {
			t.Fatal("legacy restore retained effects")
		}
	}
	r := New(Config{FixedStep: 10 * time.Millisecond})
	s := r.runtimeState(true)
	s.Feel = &ClockFeelState{SlowTicks: 1, SlowScale: 0}
	data, _ := json.Marshal(s)
	if err := r.RestoreSnapshot(data); err == nil {
		t.Fatal("invalid feel state restored")
	}
}

func TestSlowMoWeakerRequestKeepsStrongerActive(t *testing.T) {
	c := NewClock(LoopConfig{FixedStep: 10 * time.Millisecond})
	c.SlowMo(.25, 10)
	c.SlowMo(.5, 100) // weaker and longer
	if c.feel.SlowScale != .25 || c.feel.SlowTicks != 10 {
		t.Fatal("weaker request replaced the stronger one", c.feel)
	}
	c.SlowMo(.25, 5) // equal scale, fewer ticks left
	if c.feel.SlowTicks != 10 {
		t.Fatal("shorter equal request replaced the active one", c.feel)
	}
	c.SlowMo(.25, 12) // equal scale, more ticks
	if c.feel.SlowTicks != 12 {
		t.Fatal(c.feel)
	}
	c.SlowMo(.1, 1) // stronger wins even if shorter
	if c.feel.SlowScale != .1 || c.feel.SlowTicks != 1 {
		t.Fatal(c.feel)
	}
	c.SlowMo(.5, 0) // a zero length request is not a cancel
	if c.feel.SlowTicks != 1 {
		t.Fatal("zero ticks cancelled", c.feel)
	}
	c.CancelSlowMo()
	if c.feel.SlowTicks != 0 || c.feel.Scale() != 1 {
		t.Fatal("cancel", c.feel)
	}
	c.SlowMo(.5, 2) // after expiry or cancel, anything may start
	if c.feel.SlowScale != .5 {
		t.Fatal(c.feel)
	}
}

func TestDurationFormsRoundUpToFixedSteps(t *testing.T) {
	dt := 16 * time.Millisecond
	c := NewClock(LoopConfig{FixedStep: dt})
	c.HitstopFor(dt) // exactly one step
	if c.feel.HitstopTicks != 1 {
		t.Fatal(c.feel)
	}
	c.HitstopFor(dt + 1) // ceil
	if c.feel.HitstopTicks != 2 {
		t.Fatal(c.feel)
	}
	c.HitstopFor(0)
	c.HitstopFor(-dt)
	if c.feel.HitstopTicks != 2 {
		t.Fatal("nonpositive duration changed hitstop", c.feel)
	}
	c.SlowMoFor(.5, 100*time.Millisecond) // ceil(100/16) = 7
	if c.feel.SlowTicks != 7 || c.feel.SlowScale != .5 {
		t.Fatal(c.feel)
	}
	c.SlowMoFor(.5, 0)
	if c.feel.SlowTicks != 7 {
		t.Fatal(c.feel)
	}
	r := New(Config{FixedStep: dt})
	r.HitstopFor(3*dt - 1)
	r.SlowMoFor(.5, dt)
	if r.clock.feel.HitstopTicks != 3 || r.clock.feel.SlowTicks != 1 {
		t.Fatal(r.clock.feel)
	}
}

// Time scale 0 plans no slots, so a hitstop never ends under it.
func TestHitstopNeverEndsAtTimeScaleZero(t *testing.T) {
	dt := 10 * time.Millisecond
	c := NewClock(LoopConfig{FixedStep: dt})
	c.SetTimeScale(0)
	c.Hitstop(2)
	for range 50 {
		c.Advance(dt)
	}
	if c.feel.HitstopTicks != 2 {
		t.Fatal(c.feel)
	}
	c.SetTimeScale(.5) // one slot per two real steps
	c.Advance(dt)
	if c.feel.HitstopTicks != 2 {
		t.Fatal("half a slot consumed", c.feel)
	}
	c.Advance(dt)
	if c.feel.HitstopTicks != 1 {
		t.Fatal("slot lasts one scaled step", c.feel)
	}
}

func TestJitterSnapNeverExceedsMaxDelta(t *testing.T) {
	dt := 10 * time.Millisecond
	c := NewClock(LoopConfig{FixedStep: dt, MaxDelta: 19 * time.Millisecond})
	c.SetJitterSnap(true)
	f := c.Advance(19 * time.Millisecond) // within 12% of 2*dt, which is 20 ms
	if f.Delta > 19*time.Millisecond || f.RealDelta != 19*time.Millisecond {
		t.Fatalf("snapped past MaxDelta: %+v", f)
	}
	odd := time.Second / 120
	c = NewClock(LoopConfig{FixedStep: odd, MaxDelta: odd / 2})
	c.SetJitterSnap(true)
	for range 6 {
		if f := c.Advance(odd / 2); f.Delta > odd/2 {
			t.Fatalf("odd remainder passed MaxDelta: %+v", f)
		}
	}
}

func feelRuntime(binary bool) *Runtime {
	cfg := Config{FixedStep: 10 * time.Millisecond}
	if binary {
		cfg.Physics = physics.NewWorld(physics.WorldConfig{FixedTimestep: .01})
	}
	return New(cfg)
}

// JitterSnap is a display setting: it is in no snapshot, state or hash input,
// and Restore leaves it alone.
func TestJitterSnapIsNotSnapshotState(t *testing.T) {
	for _, binary := range []bool{false, true} {
		on, off := feelRuntime(binary), feelRuntime(binary)
		on.SetJitterSnap(true)
		for _, r := range []*Runtime{on, off} {
			r.Hitstop(3)
			r.Step(10 * time.Millisecond)
		}
		if string(on.Snapshot()) != string(off.Snapshot()) || string(on.State()) != string(off.State()) {
			t.Fatalf("binary=%v: snapshot or state depends on JitterSnap", binary)
		}
		snap := off.Snapshot()
		if err := on.RestoreSnapshot(snap); err != nil || !on.clock.jitterSnap {
			t.Fatalf("binary=%v: Restore reset JitterSnap (%v)", binary, err)
		}
		if err := off.RestoreSnapshot(snap); err != nil || off.clock.jitterSnap {
			t.Fatalf("binary=%v: Restore enabled JitterSnap (%v)", binary, err)
		}
	}
}

func TestFeelSnapshotVersioning(t *testing.T) {
	// No active effect: main's version 2 bytes, with the old magic.
	j := feelRuntime(false)
	if !strings.Contains(string(j.Snapshot()), `"version":2`) || strings.Contains(string(j.Snapshot()), "feel") {
		t.Fatalf("%s", j.Snapshot())
	}
	b := feelRuntime(true)
	if !bytes.HasPrefix(b.Snapshot(), []byte("GSR1")) {
		t.Fatalf("%q", b.Snapshot())
	}
	// Active effect: version 3, and the binary header changes too.
	j.Hitstop(2)
	b.Hitstop(2)
	if !strings.Contains(string(j.Snapshot()), `"version":3`) || !strings.Contains(string(j.Snapshot()), `"feel"`) {
		t.Fatalf("%s", j.Snapshot())
	}
	if !bytes.HasPrefix(b.Snapshot(), []byte("GSR2")) || b.Snapshot()[4]&(1<<3) == 0 {
		t.Fatalf("%q", b.Snapshot())
	}
	// State carries no feel state either way.
	if strings.Contains(string(j.State()), "feel") || !bytes.HasPrefix(b.State(), []byte("GSR1")) {
		t.Fatal("State carries feel state")
	}
	// A snapshot from before version 3 restores, and clears the effects.
	v2 := feelRuntime(false)
	v2snap := v2.Snapshot()
	j.Hitstop(5)
	if err := j.RestoreSnapshot(v2snap); err != nil || j.clock.feel != (ClockFeelState{}) {
		t.Fatal(err, j.clock.feel)
	}
	if err := b.RestoreSnapshot(feelRuntime(true).Snapshot()); err != nil || b.clock.feel != (ClockFeelState{}) {
		t.Fatal(err, b.clock.feel)
	}
}

func TestSnapshotDecodersRejectUnknownFormats(t *testing.T) {
	r := feelRuntime(false)
	for name, doc := range map[string]string{
		"newer version":           `{"version":4,"frame":0,"timeSeconds":0,"timeNanos":0,"fixedStepNanos":10000000}`,
		"feel under version 2":    `{"version":2,"frame":0,"timeSeconds":0,"timeNanos":0,"fixedStepNanos":10000000,"feel":{"hitstopTicks":1}}`,
		"feel without a version":  `{"frame":0,"timeSeconds":0,"feel":{"hitstopTicks":1}}`,
		"negative version":        `{"version":-1,"frame":0,"timeSeconds":0}`,
		"invalid feel in version": `{"version":3,"frame":0,"timeSeconds":0,"timeNanos":0,"fixedStepNanos":10000000,"feel":{"slowTicks":1}}`,
	} {
		if err := r.RestoreSnapshot([]byte(doc)); err == nil {
			t.Errorf("%s: restored", name)
		}
	}
	if err := r.RestoreSnapshot([]byte(`{"version":4}`)); err == nil || !strings.Contains(err.Error(), "version 4 is not supported") {
		t.Errorf("unclear error: %v", err)
	}
	b := feelRuntime(true)
	b.Hitstop(2)
	good := b.Snapshot()
	if err := b.RestoreSnapshot(good); err != nil {
		t.Fatal(err)
	}
	mutate := func(f func([]byte)) []byte {
		c := append([]byte(nil), good...)
		f(c)
		return c
	}
	for name, data := range map[string][]byte{
		"unknown flag bit":     mutate(func(c []byte) { c[4] |= 1 << 5 }),
		"newer magic":          mutate(func(c []byte) { c[3] = '9' }),
		"magic without flag":   mutate(func(c []byte) { c[4] &^= 1 << 3 }),
		"feel flag, old magic": mutate(func(c []byte) { c[3] = '1' }),
		"bad remainder byte":   mutate(func(c []byte) { c[5+24+24] = 2 }),
		"unknown flag in GSR1": append([]byte("GSR1\xff"), good[5:]...),
		"truncated feel":       good[:20],
	} {
		if err := b.RestoreSnapshot(data); err == nil {
			t.Errorf("%s: restored", name)
		}
	}
}
