// Timing controls adapted from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package game

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"time"

	"m31labs.dev/gosx/physics"
	"m31labs.dev/gosx/sim/simcore"
)

// Phase is a runtime system phase.
type Phase string

const (
	PhaseUpdate      Phase = "update"
	PhaseFixedUpdate Phase = "fixed-update"
	PhaseLateUpdate  Phase = "late-update"
	PhaseRender      Phase = "render"
)

// Frame describes one advanced render frame and its fixed simulation work.
//
// Delta is game time: the clamped real delta times the time scale, and zero
// while paused. RealDelta is the clamped delta before scaling and before any
// jitter snapping. At scale 1, not paused and with jitter snapping off, the two
// are equal; snapping can move Delta to a whole or half fixed step, and slow
// motion lowers it. TimeScale is the persistent scale times the active slow
// motion multiplier. Steps is the total number of fixed steps run since the
// clock started; slots frozen by hitstop are counted in FrozenSteps instead.
//
// DroppedDuration is game time the frame did not run as fixed steps and will
// never run: under CatchUpDrop, what was left after MaxSubsteps steps; under
// both policies, once game time has reached the end of a time.Duration, every
// step's worth that gathers (see Clock.Advance). A frame whose scaled time is
// longer than a Duration reports the excess here too.
//
// Lag is game time that was due as fixed steps but did not run this frame
// because the CatchUpLag wall-time budget ran out. The clock keeps it and runs
// it in later frames, so it is a whole number of FixedSteps. It is always zero
// under CatchUpDrop.
type Frame struct {
	Index           uint64        `json:"index"`
	Delta           time.Duration `json:"delta"`
	RealDelta       time.Duration `json:"realDelta,omitempty"`
	TimeScale       float64       `json:"timeScale,omitempty"`
	Paused          bool          `json:"paused,omitempty"`
	Steps           uint64        `json:"steps,omitempty"`
	FixedStep       time.Duration `json:"fixedStep"`
	FrozenSteps     int           `json:"frozenSteps,omitempty"`
	FixedSteps      int           `json:"fixedSteps"`
	Alpha           float64       `json:"alpha"`
	Time            time.Duration `json:"time"`
	DroppedDuration time.Duration `json:"droppedDuration,omitempty"`
	Lag             time.Duration `json:"lag,omitempty"`
}

// CatchUp selects what the clock does with due fixed steps that one frame
// cannot run.
type CatchUp uint8

const (
	// CatchUpDrop runs at most MaxSubsteps fixed steps per frame and drops the
	// rest of the gathered game time, reported as Frame.DroppedDuration. A stall
	// then does not fast-forward the world, which suits a single-player game.
	// It is the default.
	CatchUpDrop CatchUp = iota
	// CatchUpLag never drops a due fixed step. Each frame runs due steps until
	// the wall-time budget (LoopConfig.CatchUpBudget) is spent, and always at
	// least one when one is due. The steps it did not run stay in the clock,
	// reported as Frame.Lag, and run first in the next frame. MaxSubsteps does
	// not apply. Netplay, replay and server-authoritative clients use it,
	// because a dropped step makes their tick count disagree with the other
	// side's.
	//
	// MaxDelta still clamps each frame's real delta before it becomes game
	// time; time cut by that clamp was never due. A client that must track wall
	// time through long stalls raises MaxDelta.
	CatchUpLag
)

// String returns "drop" or "lag".
func (p CatchUp) String() string {
	switch p {
	case CatchUpDrop:
		return "drop"
	case CatchUpLag:
		return "lag"
	}
	return "CatchUp(" + strconv.Itoa(int(p)) + ")"
}

// DefaultCatchUpBudget is the CatchUpLag wall-time budget when
// LoopConfig.CatchUpBudget is zero: half of a 60 Hz frame, which leaves the
// other half for rendering.
const DefaultCatchUpBudget = 8 * time.Millisecond

// LoopConfig configures the deterministic frame clock.
type LoopConfig struct {
	FixedStep   time.Duration
	MaxDelta    time.Duration
	MaxSubsteps int
	// CatchUp selects the catch-up policy. The zero value is CatchUpDrop.
	CatchUp CatchUp
	// CatchUpBudget bounds the wall time one frame spends running fixed steps
	// under CatchUpLag. Zero selects DefaultCatchUpBudget and a negative value
	// removes the bound. CatchUpDrop ignores it.
	CatchUpBudget time.Duration
	// WallClock reads a monotonic wall clock for CatchUpBudget. Nil uses the
	// process's monotonic clock. Tests inject a fake one so budget decisions are
	// deterministic. The clock reads it only under CatchUpLag with a budget.
	WallClock func() time.Duration
}

// processStart anchors the default monotonic wall clock.
var processStart = time.Now()

func monotonicNow() time.Duration { return time.Since(processStart) }

// Clock converts variable render deltas into bounded fixed simulation steps.
type Clock struct {
	fixedStep    time.Duration
	maxDelta     time.Duration
	maxSubsteps  int
	catchUp      CatchUp
	budget       time.Duration // < 0 means no bound
	wallClock    func() time.Duration
	accumulator  time.Duration
	lag          time.Duration // due steps carried under CatchUpLag, a multiple of fixedStep
	frame        uint64
	elapsed      time.Duration
	steps        uint64
	paused       bool
	scale        float64
	scaleFrac    float64 // sub-nanosecond remainder of scaled deltas
	feel         ClockFeelState
	jitterSnap   bool // display setting; kept out of snapshots and Restore
	frozenUpdate func(time.Duration)
}

// SetPaused freezes or resumes game time. While paused, Advance still returns
// frames (the index advances) but runs no fixed steps and adds no time. Steps
// that CatchUpLag carries wait until the clock resumes.
func (c *Clock) SetPaused(paused bool) {
	if c != nil {
		c.paused = paused
	}
}

// Paused reports whether the clock is paused.
func (c *Clock) Paused() bool { return c != nil && c.paused }

// AlignStep drops the part of a fixed step the clock has gathered and not yet
// run, so the next frame starts on a step boundary: after a frame of whole
// steps its Alpha is 0. The capture clock calls it when a host takes the
// clock (game/loop), so a film's frames lie at the same share of a step on
// every page, however long the page ran on its own time before.
func (c *Clock) AlignStep() {
	if c != nil {
		c.accumulator = 0
	}
}

// SetTimeScale sets how much game time passes per unit of real time: 2 is
// double speed, 0.5 half speed, 0 stops time. Negative, infinite and NaN
// values are ignored.
func (c *Clock) SetTimeScale(scale float64) {
	if c == nil || math.IsNaN(scale) || math.IsInf(scale, 0) || scale < 0 {
		return
	}
	c.scale = scale
}

// TimeScale returns the current time scale (1 by default).
func (c *Clock) TimeScale() float64 {
	if c == nil {
		return 1
	}
	return c.scale
}

// CatchUp returns the clock's catch-up policy.
func (c *Clock) CatchUp() CatchUp {
	if c == nil {
		return CatchUpDrop
	}
	return c.catchUp
}

// Lag returns the game time that CatchUpLag carries: due fixed steps that
// earlier frames did not run. It is zero under CatchUpDrop.
func (c *Clock) Lag() time.Duration {
	if c == nil {
		return 0
	}
	return c.lag
}

// NewClock creates a deterministic fixed-step clock.
func NewClock(cfg LoopConfig) *Clock {
	fixed := cfg.FixedStep
	if fixed <= 0 {
		fixed = time.Second / 60
	}
	maxDelta := cfg.MaxDelta
	if maxDelta <= 0 {
		maxDelta = 250 * time.Millisecond
	}
	maxSubsteps := cfg.MaxSubsteps
	if maxSubsteps <= 0 {
		maxSubsteps = 5
	}
	budget := cfg.CatchUpBudget
	if budget == 0 {
		budget = DefaultCatchUpBudget
	}
	wallClock := cfg.WallClock
	if wallClock == nil {
		wallClock = monotonicNow
	}
	catchUp := cfg.CatchUp
	if catchUp != CatchUpLag {
		catchUp = CatchUpDrop
	}
	return &Clock{
		fixedStep:   fixed,
		maxDelta:    maxDelta,
		maxSubsteps: maxSubsteps,
		catchUp:     catchUp,
		budget:      budget,
		wallClock:   wallClock,
		scale:       1,
	}
}

// maxDuration is the largest game time a time.Duration holds: about 292 years.
const maxDuration = time.Duration(math.MaxInt64)

// twoPow63 is the smallest float64 that is not a Duration. float64(maxDuration)
// rounds up to it.
const twoPow63 = float64(1 << 63)

// addDuration returns a+b for a, b >= 0. When the sum would pass maxDuration it
// returns maxDuration and the part of b that did not fit.
func addDuration(a, b time.Duration) (sum, over time.Duration) {
	if room := maxDuration - a; b > room {
		return maxDuration, b - room
	}
	return a + b, 0
}

// floorDuration converts nanoseconds to a Duration, rounding toward zero. A value
// beyond maxDuration gives maxDuration, and a negative value or NaN gives 0.
func floorDuration(ns float64) time.Duration {
	switch {
	case ns >= twoPow63:
		return maxDuration
	case ns > 0:
		return time.Duration(ns)
	}
	return 0
}

// Advance advances the clock and returns the frame plan. The caller runs
// Frame.FixedSteps fixed steps.
//
// Under CatchUpLag, Advance has no step work to time, so the budget does not
// apply: the frame plans every due step and Frame.Lag is zero. Use AdvanceFunc
// to run steps within the budget.
//
// Game time is a time.Duration, so it ends at about 292 years (math.MaxInt64
// nanoseconds), which is about 4.9 hours of play at a time scale of 525,600. The
// clock does not wrap past that. A frame whose scaled time is longer than a
// Duration counts as maxDuration, and the clock runs no fixed step that would
// take Frame.Time past maxDuration: from then on Time stays where it is and each
// frame reports the time it could not run in Frame.DroppedDuration, under
// either policy.
func (c *Clock) Advance(delta time.Duration) Frame {
	if c == nil {
		return Frame{}
	}
	frame := c.plan(delta)
	if c.feel.HitstopTicks > 0 || c.feel.SlowTicks > 0 {
		return c.runSlots(frame, nil, nil)
	}
	return frame
}

// AdvanceFunc advances the clock by delta and runs the frame's fixed steps
// itself: it calls step once per fixed step, in order, with tick, the 1-based
// number of that step since the clock started. Under CatchUpLag with a budget,
// it reads the wall clock before every step after the first and stops once the
// steps have used the budget; the due steps it did not run stay in the clock
// and the returned Frame reports them as Lag. Under CatchUpDrop it is Advance
// followed by Frame.FixedSteps calls to step.
//
// The returned Frame counts only the steps that ran. A nil step runs nothing
// but still advances the clock as Advance does.
func (c *Clock) AdvanceFunc(delta time.Duration, step func(tick uint64)) Frame {
	if c == nil {
		return Frame{}
	}
	if step == nil {
		return c.Advance(delta)
	}
	return c.runSlots(c.plan(delta), func(tick uint64, _ int) { step(tick) }, nil)
}

// budgeted reports whether the frame's fixed steps run within a wall-time
// budget.
func (c *Clock) budgeted() bool {
	return c.catchUp == CatchUpLag && c.budget > 0
}

// plan adds delta to the clock and moves it past every fixed step the frame may
// run: up to MaxSubsteps under CatchUpDrop, every due step under CatchUpLag.
// settle gives back the steps a budget stopped.
func (c *Clock) plan(delta time.Duration) Frame {
	if delta < 0 {
		delta = 0
	}
	if delta > c.maxDelta {
		delta = c.maxDelta
	}
	realDelta := delta
	if c.jitterSnap && !c.paused {
		delta = c.feel.SnapDelta(delta, c.fixedStep)
		// A snapped delta, including an odd-step remainder, never passes MaxDelta.
		if delta > c.maxDelta {
			delta = c.maxDelta
		}
	}
	effectiveScale := float64(c.scale * c.feel.Scale())
	var scaled, dropped time.Duration
	if !c.paused {
		exact := float64(float64(delta)*effectiveScale) + c.scaleFrac
		switch {
		case exact < twoPow63:
			whole := math.Floor(exact)
			c.scaleFrac = exact - whole
			scaled = time.Duration(whole)
		case exact >= twoPow63: // more than a Duration, or infinite
			scaled, dropped = maxDuration, floorDuration(exact-twoPow63)
			c.scaleFrac = 0
		default: // NaN
			c.scaleFrac = 0
		}
	}
	var over time.Duration
	limit := c.maxSubsteps
	if c.catchUp == CatchUpLag {
		limit = math.MaxInt
	}
	if !c.paused && c.lag > 0 {
		// Carried steps run first; a paused clock keeps them. Only CatchUpLag
		// carries steps, but a restored snapshot can hand them to either policy.
		c.accumulator, over = addDuration(c.accumulator, c.lag)
		dropped, _ = addDuration(dropped, over)
		c.lag = 0
	}
	c.accumulator, over = addDuration(c.accumulator, scaled)
	dropped, _ = addDuration(dropped, over)
	// The number of steps is the gathered time in whole steps, bounded by the
	// frame limit and by the steps left before game time reaches maxDuration.
	due := int64(c.accumulator / c.fixedStep)
	if room := int64((maxDuration - c.elapsed) / c.fixedStep); due > room {
		due = room
	}
	if due > int64(limit) {
		due = int64(limit)
	}
	steps := int(due)
	c.accumulator -= time.Duration(due) * c.fixedStep
	c.elapsed += time.Duration(due) * c.fixedStep
	c.steps += uint64(steps)
	if c.accumulator >= c.fixedStep {
		// The frame used its MaxSubsteps, or game time has reached the end of a
		// Duration: drop what is left, which the next frame could not run either.
		dropped, _ = addDuration(dropped, c.accumulator)
		c.accumulator = 0
	}
	c.frame++
	alpha := 0.0
	if c.fixedStep > 0 {
		alpha = float64(c.accumulator) / float64(c.fixedStep)
		alpha = math.Max(0, math.Min(1, alpha))
	}
	return Frame{
		Index:           c.frame,
		Delta:           scaled,
		RealDelta:       realDelta,
		TimeScale:       effectiveScale,
		Paused:          c.paused,
		Steps:           c.steps,
		FixedStep:       c.fixedStep,
		FixedSteps:      steps,
		Alpha:           alpha,
		Time:            c.elapsed,
		DroppedDuration: dropped,
		Lag:             c.lag,
	}
}

// settle completes a planned frame in which only ran of its FixedSteps ran. The
// clock takes back the rest as lag, so a later frame runs them.
func (c *Clock) settle(frame Frame, ran int) Frame {
	if ran < 0 {
		ran = 0
	}
	if back := frame.FixedSteps - ran; back > 0 {
		owed := time.Duration(back) * c.fixedStep
		c.elapsed -= owed
		c.steps -= uint64(back)
		c.lag, _ = addDuration(c.lag, owed)
		frame.FixedSteps = ran
		frame.Steps = c.steps
		frame.Time = c.elapsed
	}
	frame.Lag = c.lag
	return frame
}

func (c *Clock) restore(frame uint64, elapsed time.Duration) {
	if c == nil {
		return
	}
	c.frame = frame
	c.elapsed = elapsed
	c.steps = uint64(elapsed / c.fixedStep)
	c.accumulator = 0
	c.lag = 0
	c.scaleFrac = 0
	c.feel = ClockFeelState{}
}

// System runs runtime work in a specific phase.
type System interface {
	Name() string
	Phase() Phase
	Update(*Context) error
}

// SystemFunc adapts a function into a System.
type SystemFunc struct {
	SystemName  string
	SystemPhase Phase
	Fn          func(*Context) error
}

// Func creates a system from fn.
func Func(name string, phase Phase, fn func(*Context) error) SystemFunc {
	if phase == "" {
		phase = PhaseUpdate
	}
	return SystemFunc{SystemName: name, SystemPhase: phase, Fn: fn}
}

func (s SystemFunc) Name() string {
	return s.SystemName
}

func (s SystemFunc) Phase() Phase {
	if s.SystemPhase == "" {
		return PhaseUpdate
	}
	return s.SystemPhase
}

func (s SystemFunc) Update(ctx *Context) error {
	if s.Fn == nil {
		return nil
	}
	return s.Fn(ctx)
}

// Event is a runtime event emitted by systems.
type Event struct {
	Type   string `json:"type"`
	Target string `json:"target,omitempty"`
	Data   any    `json:"data,omitempty"`
}

// Context is passed to systems for each phase.
//
// Frame is the frame being advanced. In PhaseUpdate and PhaseFixedUpdate it is
// the clock's plan for the frame. The plan counts every slot, frozen or not.
// Slots frozen by hitstop do not advance time, and under CatchUpLag the
// wall-time budget can stop the fixed steps early. PhaseLateUpdate and
// PhaseRender see the settled frame: FixedSteps, Steps and Time count the
// steps that ran, FrozenSteps the frozen slots and Lag the steps that the
// budget deferred. Without hitstop or a budget stop, the plan is final. Tick is
// exact in every phase.
//
// The runtime reuses one Context, its NetworkInputs map and the input bytes in
// it for every Step, so a steady-state Step allocates nothing. Do not keep the
// Context, the map or an Input's Data after the system returns; copy what you
// need.
type Context struct {
	Runtime   *Runtime
	World     *World
	Input     *Input
	Assets    *Assets
	Physics   *physics.World
	Frame     Frame
	Phase     Phase
	Delta     time.Duration
	FixedStep int
	// Tick numbers the work for cadence: in PhaseFixedUpdate it is the
	// 1-based count of fixed steps since the clock started; in other phases it
	// is the frame index. See Every and EveryInterval.
	Tick          uint64
	NetworkInputs map[string]simcore.Input
}

// Emit records a runtime event for this frame.
func (ctx *Context) Emit(event Event) {
	if ctx == nil || ctx.Runtime == nil || event.Type == "" {
		return
	}
	ctx.Runtime.events = append(ctx.Runtime.events, event)
}

// InvalidateScene marks the scene declaration as changed, so the runtime runs
// the SceneBuilder at the end of this Step. See Runtime.InvalidateScene.
func (ctx *Context) InvalidateScene() {
	if ctx != nil {
		ctx.Runtime.InvalidateScene()
	}
}

// Config describes a game/simulation runtime.
type Config struct {
	Name        string
	Profile     Profile
	World       *World
	Input       *Input
	Assets      *Assets
	Physics     *physics.World
	FixedStep   time.Duration
	MaxDelta    time.Duration
	MaxSubsteps int
	// CatchUp, CatchUpBudget and WallClock set the clock's catch-up policy; see
	// LoopConfig. The zero values keep CatchUpDrop.
	CatchUp       CatchUp
	CatchUpBudget time.Duration
	WallClock     func() time.Duration
	Systems       []System
	Scene         SceneBuilder
	Snapshot      SnapshotCodec
	ManualPhysics bool
	// JSONSnapshots opts into legacy JSON snapshots when a physics.World is
	// attached instead of the default GSXP binary format.
	JSONSnapshots bool
}

// Runtime coordinates input, systems, physics, assets, and scene output.
type Runtime struct {
	name             string
	profile          Profile
	world            *World
	input            *Input
	assets           *Assets
	physics          *physics.World
	clock            *Clock
	systems          []System
	sceneBuilder     SceneBuilder
	snapshot         SnapshotCodec
	manualPhysics    bool
	physicsFromScene bool
	jsonSnapshots    bool

	frame         Frame
	ctx           Context // reused by every Step
	events        []Event
	networkInputs map[string]simcore.Input // this Step's inputs, or nil
	netInputs     map[string]simcore.Input // reused storage behind networkInputs
	netBytes      []byte                   // reused storage behind the Data of netInputs
	latestScene   latestScene
	sceneDirty    bool
}

// Runtime implements simcore.CheckedRestorer (sim.CheckedRestorer on a
// server), so Runner.RestoreSnapshot sees why it refuses a snapshot.
var (
	_ simcore.Simulation      = (*Runtime)(nil)
	_ simcore.CheckedRestorer = (*Runtime)(nil)
)

// New creates a runtime from cfg.
func New(cfg Config) *Runtime {
	profile := normalizeProfile(cfg.Profile)
	fixedStep := cfg.FixedStep
	if fixedStep <= 0 {
		fixedStep = profile.FixedStep
	}
	maxDelta := cfg.MaxDelta
	maxSubsteps := cfg.MaxSubsteps
	if maxSubsteps <= 0 {
		maxSubsteps = profile.MaxSubsteps
	}
	if maxDelta <= 0 {
		maxDelta = profile.MaxDelta
		// A coarse fixed step (say one game hour) must not be clamped away
		// by a default meant for 60 Hz.
		if maxDelta < fixedStep {
			maxDelta = fixedStep * time.Duration(maxSubsteps)
		}
	}
	world := cfg.World
	if world == nil {
		world = NewWorld()
	}
	input := cfg.Input
	if input == nil {
		input = NewInput(profile.Bindings...)
	}
	assets := cfg.Assets
	if assets == nil {
		assets = NewAssets()
	}
	return &Runtime{
		name:    cfg.Name,
		profile: profile,
		world:   world,
		input:   input,
		assets:  assets,
		physics: cfg.Physics,
		clock: NewClock(LoopConfig{
			FixedStep:     fixedStep,
			MaxDelta:      maxDelta,
			MaxSubsteps:   maxSubsteps,
			CatchUp:       cfg.CatchUp,
			CatchUpBudget: cfg.CatchUpBudget,
			WallClock:     cfg.WallClock,
		}),
		systems:          append([]System(nil), cfg.Systems...),
		sceneBuilder:     cfg.Scene,
		snapshot:         cfg.Snapshot,
		manualPhysics:    cfg.ManualPhysics,
		physicsFromScene: cfg.Physics == nil && !cfg.ManualPhysics,
		jsonSnapshots:    cfg.JSONSnapshots,
		sceneDirty:       true,
	}
}

// Step advances the runtime by delta. It runs PhaseUpdate, then the frame's
// fixed steps (PhaseFixedUpdate and physics), then PhaseLateUpdate and
// PhaseRender. Under CatchUpLag the fixed steps run within the clock's
// wall-time budget, and the returned Frame reports the steps left over as Lag.
func (r *Runtime) Step(delta time.Duration) (Frame, error) {
	if r == nil {
		return Frame{}, nil
	}
	frame := r.clock.plan(delta)
	r.frame = frame
	clear(r.events) // drop references held by last frame's event data
	r.events = r.events[:0]
	ctx := &r.ctx
	*ctx = Context{
		Runtime:       r,
		World:         r.world,
		Input:         r.input,
		Assets:        r.assets,
		Physics:       r.physics,
		Frame:         frame,
		NetworkInputs: r.networkInputs,
	}
	var firstErr error
	capture := func(err error) {
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	capture(r.runPhase(ctx, PhaseUpdate, frame.Delta, 0))
	frame = r.clock.runSlots(frame, func(_ uint64, index int) {
		r.input.BeginFixedStep()
		capture(r.runPhase(ctx, PhaseFixedUpdate, frame.FixedStep, index))
		if r.physics != nil && !r.manualPhysics {
			r.physics.StepFixed()
		}
		r.input.EndFixedStep()
	}, func(index int) { capture(r.runPhase(ctx, PhaseFrozenUpdate, frame.FixedStep, index)) })
	r.frame, ctx.Frame = frame, frame
	capture(r.runPhase(ctx, PhaseLateUpdate, frame.Delta, 0))
	capture(r.runPhase(ctx, PhaseRender, frame.Delta, 0))
	if r.sceneDirty {
		r.rebuildScene(ctx)
	}
	r.input.EndFrame()
	r.networkInputs = nil
	ctx.NetworkInputs = nil
	return frame, firstErr
}

func (r *Runtime) runPhase(ctx *Context, phase Phase, delta time.Duration, fixedStep int) error {
	ctx.Phase = phase
	ctx.Delta = delta
	ctx.FixedStep = fixedStep
	if phase == PhaseFixedUpdate {
		ctx.Tick = ctx.Frame.Steps - uint64(ctx.Frame.FixedSteps) + uint64(fixedStep) + 1
	} else {
		ctx.Tick = ctx.Frame.Index
	}
	var firstErr error
	for _, system := range r.systems {
		if system == nil || system.Phase() != phase {
			continue
		}
		if err := system.Update(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// Tick lets Runtime satisfy sim.Simulation. It applies collected network input
// and advances the clock by one fixed step of real time. That yields one
// simulation step at time scale 1. A frozen hitstop slot, a time scale or slow
// motion below 1, or a pause can yield none, and a scale above 1 can yield more.
func (r *Runtime) Tick(inputs map[string]simcore.Input) {
	if r == nil {
		return
	}
	r.ApplyNetworkInputs(inputs)
	_, _ = r.Step(r.FixedStep())
}

// ApplyNetworkInputs stores inputs for systems and maps JSON InputEvent payloads
// into the frame input state when possible.
func (r *Runtime) ApplyNetworkInputs(inputs map[string]simcore.Input) {
	if r == nil || len(inputs) == 0 {
		return
	}
	r.networkInputs = r.copyNetworkInputs(inputs)
	// Ascending player order keeps event order and last-writer fields
	// (pointer position) identical across runs and replays.
	simcore.EachInput(inputs, func(playerID string, input simcore.Input) {
		if len(input.Data) == 0 {
			return
		}
		r.applyNetworkInput(playerID, input.Data)
	})
}

func (r *Runtime) applyNetworkInput(playerID string, data []byte) {
	var events []InputEvent
	if err := json.Unmarshal(data, &events); err == nil {
		for _, event := range events {
			event.PlayerID = playerID
			r.input.Apply(event)
		}
		return
	}
	var event InputEvent
	if err := json.Unmarshal(data, &event); err == nil {
		event.PlayerID = playerID
		r.input.Apply(event)
	}
}

// SetPaused pauses or resumes game time. See Clock.SetPaused.
func (r *Runtime) SetPaused(paused bool) {
	if r != nil {
		r.clock.SetPaused(paused)
	}
}

// AlignStep starts the next frame on a fixed step (Clock.AlignStep).
func (r *Runtime) AlignStep() {
	if r != nil {
		r.clock.AlignStep()
	}
}

// Paused reports whether game time is paused.
func (r *Runtime) Paused() bool { return r != nil && r.clock.Paused() }

// SetTimeScale sets the game-time multiplier. See Clock.SetTimeScale. For a
// large factor, raise FixedStep so each frame needs only a few steps (one game
// hour per step reaches a game year per real minute at scale 525600); also
// raise MaxSubsteps if a frame can need more than the default 5.
func (r *Runtime) SetTimeScale(scale float64) {
	if r != nil {
		r.clock.SetTimeScale(scale)
	}
}

// TimeScale returns the game-time multiplier.
func (r *Runtime) TimeScale() float64 {
	if r == nil {
		return 1
	}
	return r.clock.TimeScale()
}

// FixedStep returns the runtime's deterministic simulation step.
func (r *Runtime) FixedStep() time.Duration {
	if r == nil || r.clock == nil {
		return time.Second / 60
	}
	return r.clock.fixedStep
}

// Frame returns the most recent frame.
func (r *Runtime) Frame() Frame {
	if r == nil {
		return Frame{}
	}
	return r.frame
}

// World returns the runtime entity/component world.
func (r *Runtime) World() *World {
	if r == nil {
		return nil
	}
	return r.world
}

// Input returns the runtime input mapper.
func (r *Runtime) Input() *Input {
	if r == nil {
		return nil
	}
	return r.input
}

// Assets returns the runtime asset registry.
func (r *Runtime) Assets() *Assets {
	if r == nil {
		return nil
	}
	return r.assets
}

// Physics returns the runtime physics world, if one is attached.
func (r *Runtime) Physics() *physics.World {
	if r == nil {
		return nil
	}
	return r.physics
}

// Events returns events emitted during the most recent Step.
func (r *Runtime) Events() []Event {
	if r == nil || len(r.events) == 0 {
		return nil
	}
	out := make([]Event, len(r.events))
	copy(out, r.events)
	return out
}

// SnapshotCodec customizes runtime snapshot/state serialization. A codec whose
// restore can fail should also implement SnapshotRestorer.
type SnapshotCodec interface {
	Snapshot(*Runtime) []byte
	Restore(*Runtime, []byte)
	State(*Runtime) []byte
}

// SnapshotRestorer is the optional part of a SnapshotCodec that reports a
// snapshot it cannot apply. Runtime.RestoreSnapshot calls it in place of
// Restore and returns its error.
type SnapshotRestorer interface {
	RestoreSnapshot(*Runtime, []byte) error
}

// SnapshotCodecFuncs adapts functions into a SnapshotCodec. RestoreSnapshotFunc
// is the restore that can fail. When both it and RestoreFunc are set, every
// restore runs RestoreSnapshotFunc and RestoreFunc is ignored; Restore drops the
// error.
type SnapshotCodecFuncs struct {
	SnapshotFunc        func(*Runtime) []byte
	RestoreFunc         func(*Runtime, []byte)
	StateFunc           func(*Runtime) []byte
	RestoreSnapshotFunc func(*Runtime, []byte) error
}

func (f SnapshotCodecFuncs) Snapshot(r *Runtime) []byte {
	if f.SnapshotFunc == nil {
		return nil
	}
	return f.SnapshotFunc(r)
}

func (f SnapshotCodecFuncs) Restore(r *Runtime, data []byte) {
	_ = f.RestoreSnapshot(r, data)
}

// RestoreSnapshot implements SnapshotRestorer. It reports the error of
// RestoreSnapshotFunc, and runs RestoreFunc, which cannot fail, when that is
// nil.
func (f SnapshotCodecFuncs) RestoreSnapshot(r *Runtime, data []byte) error {
	switch {
	case f.RestoreSnapshotFunc != nil:
		return f.RestoreSnapshotFunc(r, data)
	case f.RestoreFunc != nil:
		f.RestoreFunc(r, data)
	}
	return nil
}

func (f SnapshotCodecFuncs) State(r *Runtime) []byte {
	if f.StateFunc != nil {
		return f.StateFunc(r)
	}
	if f.SnapshotFunc != nil {
		return f.SnapshotFunc(r)
	}
	return nil
}

// RuntimeStateVersion is the snapshot format Runtime.Snapshot writes. Version 1
// is the format before the field existed: the clock, time control and physics.
// Version 2 adds the fixed step that wrote the snapshot (FixedStepNanos), the
// clock remainder (AccumulatorNanos and ScaleFrac) and the gathered time of
// Every and EveryInterval wrappers (Cadence). Version 3 adds Feel, the timed
// hitstop, slow motion and half-step remainder of the clock. Snapshot writes
// version 3 only while that state is non-empty, and version 2 otherwise, so a
// runtime with no active effect writes the same bytes as before and an older
// build still loads it. Restore reads versions 1 to 3.
const RuntimeStateVersion = 3

// snapshotVersion is the version a restorable snapshot of r is written with.
func (r *Runtime) snapshotVersion() int {
	if r.clock != nil && r.clock.feel != (ClockFeelState{}) {
		return 3
	}
	return 2
}

// RuntimeState is the default snapshot/state payload.
type RuntimeState struct {
	// Version is the snapshot format. Snapshots written before it existed omit it
	// and count as version 1. Restore refuses a version above RuntimeStateVersion.
	// State carries no version 2 fields and so no version.
	Version int    `json:"version,omitempty"`
	Frame   uint64 `json:"frame"`
	// TimeSeconds is a human-readable copy of the time. It loses nanoseconds
	// after about 104 game days; Restore prefers TimeNanos when present.
	TimeSeconds float64 `json:"timeSeconds"`
	// TimeNanos is the exact elapsed time. Snapshots written before this field
	// existed omit it, and Restore falls back to TimeSeconds.
	TimeNanos *int64 `json:"timeNanos,omitempty"`
	// TimeScale and Paused save the time control settings. Older snapshots
	// omit them and Restore then leaves the current settings alone.
	TimeScale *float64            `json:"timeScale,omitempty"`
	Paused    *bool               `json:"paused,omitempty"`
	Physics   *physics.WorldState `json:"physics,omitempty"`
	// FixedStepNanos is the fixed step of the runtime that wrote the snapshot.
	// AccumulatorNanos and ScaleFrac are the clock remainder: game time gathered
	// toward the next fixed step, always less than one FixedStepNanos, and the
	// sub-nanosecond part of scaled deltas, in [0, 1). Cadence is the time each
	// Every and EveryInterval wrapper has gathered. Only a version 2 snapshot
	// writes them. Restore sets all of them exactly in a runtime with the same
	// fixed step. A runtime with another step starts the clock remainder from
	// zero, because it was gathered in steps of another size, and still sets
	// Cadence. From an older snapshot or from State, which carry none of these,
	// Restore starts the clock remainder and every wrapper from zero, so the
	// restored runtime depends on the snapshot alone and not on what it did
	// before.
	FixedStepNanos   int64          `json:"fixedStepNanos,omitempty"`
	AccumulatorNanos int64          `json:"accumulatorNanos,omitempty"`
	ScaleFrac        float64        `json:"scaleFrac,omitempty"`
	Cadence          []CadenceState `json:"cadence,omitempty"`
	// LagNanos is the game time that CatchUpLag carried when the snapshot was
	// written: due fixed steps not yet run, a whole number of FixedStepNanos.
	// Only a version 2 snapshot of a lagging runtime writes it. Restore sets it
	// with the clock remainder, under the same fixed-step rule; a runtime
	// under CatchUpDrop runs the carried steps within its MaxSubsteps.
	LagNanos int64 `json:"lagNanos,omitempty"`
	// World holds registered world content. Only a SaveCodec snapshot writes
	// it; the default snapshot leaves it out.
	World *WorldSave `json:"world,omitempty"`
	// Feel saves the timed clock controls (version 3). Snapshots without it,
	// and legacy ones, reset them on Restore. JitterSnap is a display setting
	// and is not saved.
	Feel *ClockFeelState `json:"feel,omitempty"`
}

// Snapshot returns a restorable runtime checkpoint for sim.Runner. Unlike State
// it holds the clock remainder and the Every and EveryInterval accumulators,
// which a restored runtime needs to run as if it had never stopped.
func (r *Runtime) Snapshot() []byte {
	if r == nil {
		return nil
	}
	if r.snapshot != nil {
		return r.snapshot.Snapshot(r)
	}
	return r.defaultState(true)
}

// SnapshotAndState returns a restorable checkpoint and broadcast state captured
// together. The default physics encodings share one physics serialization while
// retaining independent, caller-owned result slices.
func (r *Runtime) SnapshotAndState() (snapshot, state []byte) {
	if r == nil {
		return nil, nil
	}
	if r.snapshot != nil {
		snapshot = copyRuntimeSnapshotBytes(r.snapshot.Snapshot(r))
		state = copyRuntimeSnapshotBytes(r.snapshot.State(r))
		return snapshot, state
	}
	if r.physics != nil && !r.jsonSnapshots {
		return r.defaultBinaryStates()
	}
	if r.physics != nil {
		physicsState := r.physics.StateSnapshot()
		return r.defaultJSONStateWithPhysics(true, &physicsState), r.defaultJSONStateWithPhysics(false, &physicsState)
	}
	return r.defaultState(true), r.defaultState(false)
}

func copyRuntimeSnapshotBytes(data []byte) []byte {
	if data == nil {
		return nil
	}
	copied := make([]byte, len(data))
	copy(copied, data)
	return copied
}

// Restore applies a previously captured checkpoint. It is the sim.Simulation
// method, which has no result, so it drops a snapshot that is empty, does not
// decode or does not fit this runtime, and says nothing. Call RestoreSnapshot to
// learn why. To load a save into a sim.Runner, call Runner.RestoreSnapshot, which
// returns the same error and keeps the runner's frame and replay log when the
// runtime refuses.
func (r *Runtime) Restore(snapshot []byte) {
	_ = r.RestoreSnapshot(snapshot)
}

// RestoreSnapshot applies a checkpoint like Restore and returns the reason when
// it cannot: the snapshot is empty, is not valid JSON, is newer than
// RuntimeStateVersion, or holds a time, clock remainder or gathered time that is
// out of range. The default codec and SaveCodec leave the runtime unchanged after
// an error. A custom SnapshotCodec reports errors only if it implements
// SnapshotRestorer. A version 2 snapshot written with another fixed step still
// loads; its clock remainder starts from zero.
//
// Do not call it while a sim.Runner drives the runtime: it races with the tick.
// Use Runner.RestoreSnapshot, which takes the runner's lock.
func (r *Runtime) RestoreSnapshot(snapshot []byte) error {
	if r == nil {
		return errors.New("game: nil Runtime")
	}
	if len(snapshot) == 0 {
		return errors.New("game: empty snapshot")
	}
	if r.snapshot != nil {
		if codec, ok := r.snapshot.(SnapshotRestorer); ok {
			return codec.RestoreSnapshot(r, snapshot)
		}
		r.snapshot.Restore(r, snapshot)
		return nil
	}
	return r.restoreDefaultSnapshot(snapshot)
}

func (r *Runtime) restoreDefaultSnapshot(snapshot []byte) error {
	if bytes.HasPrefix(snapshot, []byte("GSR")) {
		state, physBytes, err := decodeBinaryRuntimeState(snapshot)
		if err != nil {
			return err
		}
		if r.physics != nil && len(physBytes) > 0 {
			if err := r.physics.UnmarshalBinary(physBytes); err != nil {
				return fmt.Errorf("game: decode physics snapshot: %w", err)
			}
		}
		r.applyRuntimeState(state)
		return nil
	}
	if bytes.HasPrefix(snapshot, []byte("GSXP")) {
		if r.physics == nil {
			return errors.New("game: GSXP physics snapshot requires an attached physics.World")
		}
		if err := r.physics.UnmarshalBinary(snapshot); err != nil {
			return fmt.Errorf("game: decode physics snapshot: %w", err)
		}
		r.sceneDirty = true
		return nil
	}
	state, err := decodeRuntimeState(snapshot)
	if err != nil {
		return err
	}
	r.applyRuntimeState(state)
	return nil
}

// JSONSnapshotCodec returns a SnapshotCodec that explicitly forces JSON
// encoding for Snapshot and State even when a physics.World is attached.
func JSONSnapshotCodec() SnapshotCodec {
	return SnapshotCodecFuncs{
		SnapshotFunc: func(r *Runtime) []byte {
			if r == nil {
				return nil
			}
			return r.defaultJSONState(true)
		},
		StateFunc: func(r *Runtime) []byte {
			if r == nil {
				return nil
			}
			return r.defaultJSONState(false)
		},
		RestoreSnapshotFunc: func(r *Runtime, data []byte) error {
			if r == nil {
				return errors.New("game: nil Runtime")
			}
			if len(data) == 0 {
				return errors.New("game: empty snapshot")
			}
			return r.restoreDefaultSnapshot(data)
		},
	}
}

// decodeRuntimeState parses and checks a snapshot without touching the runtime,
// so a restore applies all of it or none. It accepts every state that the clock
// and the Every and EveryInterval wrappers of a runtime can reach, so a runtime
// can always load the snapshot it wrote.
func decodeRuntimeState(snapshot []byte) (RuntimeState, error) {
	var state RuntimeState
	if err := json.Unmarshal(snapshot, &state); err != nil {
		return state, fmt.Errorf("game: decode snapshot: %w", err)
	}
	if state.Version < 0 || state.Version > RuntimeStateVersion {
		return state, fmt.Errorf("game: snapshot version %d is not supported (newest is %d)", state.Version, RuntimeStateVersion)
	}
	if _, err := state.elapsed(); err != nil {
		return state, err
	}
	if state.Feel != nil && state.Version < 3 {
		return state, fmt.Errorf("game: snapshot version %d carries clock feel state, which needs version 3", state.Version)
	}
	if state.Feel != nil && !state.Feel.Valid() {
		return state, errors.New("game: invalid clock feel state")
	}
	if state.Version < 2 {
		return state, nil
	}
	// The remainder is checked against the step that wrote it, not against this
	// runtime's step, which may have changed since.
	step := time.Duration(state.FixedStepNanos)
	if step <= 0 {
		return state, fmt.Errorf("game: snapshot fixed step %v is not positive", step)
	}
	if acc := time.Duration(state.AccumulatorNanos); acc < 0 || acc >= step {
		return state, fmt.Errorf("game: snapshot clock accumulator %v is not within one fixed step (%v)", acc, step)
	}
	if state.ScaleFrac < 0 || state.ScaleFrac >= 1 {
		return state, fmt.Errorf("game: snapshot scale fraction %v is not in [0, 1)", state.ScaleFrac)
	}
	if lag := time.Duration(state.LagNanos); lag < 0 || lag%step != 0 {
		return state, fmt.Errorf("game: snapshot lag %v is not a whole number of fixed steps (%v)", lag, step)
	}
	for _, c := range state.Cadence {
		if c.GatheredNanos < 0 {
			return state, fmt.Errorf("game: snapshot cadence %q has negative gathered time %v", c.System, time.Duration(c.GatheredNanos))
		}
		// An interval wrapper runs as soon as it has gathered its interval (every
		// tick if that is not positive), so between runs it holds less. A wrapper
		// that gathered more would hand its system a Delta that no run produces.
		if c.Kind == cadenceKindInterval && c.GatheredNanos >= max(c.Param, 1) {
			return state, fmt.Errorf("game: snapshot cadence %q has gathered time %v, but an interval of %v runs before that much gathers",
				c.System, time.Duration(c.GatheredNanos), time.Duration(c.Param))
		}
	}
	return state, nil
}

// elapsed returns the game time of the snapshot: TimeNanos, or TimeSeconds in a
// snapshot that predates it. It refuses a time below zero or beyond what a
// time.Duration holds.
func (s RuntimeState) elapsed() (time.Duration, error) {
	if s.TimeNanos != nil {
		if *s.TimeNanos < 0 {
			return 0, fmt.Errorf("game: snapshot time %v is negative", time.Duration(*s.TimeNanos))
		}
		return time.Duration(*s.TimeNanos), nil
	}
	if nanos := s.TimeSeconds * float64(time.Second); nanos >= 0 && nanos < 1<<63 {
		return time.Duration(nanos), nil
	}
	return 0, fmt.Errorf("game: snapshot timeSeconds %v is outside the range of a duration", s.TimeSeconds)
}

// applyRuntimeState restores the clock, time control settings, cadence and
// physics. It cannot fail: decodeRuntimeState has checked state.
func (r *Runtime) applyRuntimeState(state RuntimeState) {
	if r.clock != nil {
		elapsed, _ := state.elapsed() // decodeRuntimeState has checked it
		r.clock.restore(state.Frame, elapsed)
		if state.Feel != nil {
			r.clock.feel = *state.Feel
		}
		// The remainder fits the step that wrote it. With another step it starts
		// from zero, as it does for a version 1 snapshot.
		if state.Version >= 2 && time.Duration(state.FixedStepNanos) == r.clock.fixedStep {
			r.clock.accumulator = time.Duration(state.AccumulatorNanos)
			r.clock.scaleFrac = state.ScaleFrac
			r.clock.lag = time.Duration(state.LagNanos)
		}
		r.frame.Lag = r.clock.lag
		r.frame.Index = state.Frame
		r.frame.Time = elapsed
		r.frame.FixedStep = r.FixedStep()
		r.frame.Steps = r.clock.steps
		if state.TimeScale != nil {
			r.clock.SetTimeScale(*state.TimeScale)
		}
		if state.Paused != nil {
			r.clock.SetPaused(*state.Paused)
		}
	}
	// A version 1 snapshot or a State payload has no wrapper times. Every wrapper
	// then starts from zero, as the clock remainder does.
	var gathered []CadenceState
	if state.Version >= 2 {
		gathered = state.Cadence
	}
	r.restoreCadences(gathered)
	if r.physics != nil && state.Physics != nil {
		r.physics.ApplyState(*state.Physics)
	}
	// The restored state can change what the SceneBuilder returns.
	r.sceneDirty = true
}

// State returns the current authoritative state for sim.Runner broadcasts. It
// leaves out what only a restore needs, so a broadcast stays small; see
// Snapshot.
func (r *Runtime) State() []byte {
	if r == nil {
		return nil
	}
	if r.snapshot != nil {
		return r.snapshot.State(r)
	}
	return r.defaultState(false)
}

// binaryRuntimeMagic opens a binary snapshot whose clock carries no feel state
// (snapshot version 1 or 2). binaryRuntimeMagicFeel opens one that does (version
// 3); an older build then rejects it by its header instead of misparsing it.
const (
	binaryRuntimeMagic     = "GSR1"
	binaryRuntimeMagicFeel = "GSR2"
)

func (r *Runtime) defaultState(restorable bool) []byte {
	if r.physics != nil && !r.jsonSnapshots {
		return r.defaultBinaryState(restorable)
	}
	return r.defaultJSONState(restorable)
}

func (r *Runtime) defaultJSONState(restorable bool) []byte {
	data, err := json.Marshal(r.runtimeState(restorable))
	if err != nil {
		return nil
	}
	return data
}

func (r *Runtime) defaultJSONStateWithPhysics(restorable bool, physicsState *physics.WorldState) []byte {
	data, err := json.Marshal(r.runtimeStateWithPhysics(restorable, physicsState))
	if err != nil {
		return nil
	}
	return data
}

func (r *Runtime) defaultBinaryState(restorable bool) []byte {
	buf, lenOff, physStart := r.defaultBinaryStatePrefix(restorable)
	var err error
	buf, err = r.physics.AppendBinary(buf)
	if err != nil {
		return nil
	}
	binary.LittleEndian.PutUint32(buf[lenOff:lenOff+4], uint32(len(buf)-physStart))
	return buf
}

func (r *Runtime) defaultBinaryStates() (snapshot, state []byte) {
	snapshotBuf, lenOff, physStart := r.defaultBinaryStatePrefix(true)
	var err error
	snapshotBuf, err = r.physics.AppendBinary(snapshotBuf)
	if err != nil {
		return nil, nil
	}
	physicsState := snapshotBuf[physStart:]
	binary.LittleEndian.PutUint32(snapshotBuf[lenOff:lenOff+4], uint32(len(physicsState)))

	stateBuf, stateLenOff, statePhysStart := r.defaultBinaryStatePrefix(false)
	stateBuf = append(stateBuf, physicsState...)
	binary.LittleEndian.PutUint32(stateBuf[stateLenOff:stateLenOff+4], uint32(len(stateBuf)-statePhysStart))
	return snapshotBuf, stateBuf
}

func (r *Runtime) defaultBinaryStatePrefix(restorable bool) (buf []byte, lenOff, physStart int) {
	nanos := int64(r.frame.Time)
	var flags uint8
	if restorable {
		flags |= 1 << 0
	}
	var scale float64 = 1
	var paused bool
	if r.clock != nil {
		flags |= 1 << 1
		scale = r.clock.TimeScale()
		paused = r.clock.Paused()
		if paused {
			flags |= 1 << 2
		}
	}
	magic := binaryRuntimeMagic
	if restorable && r.snapshotVersion() >= 3 {
		flags |= 1 << 3
		magic = binaryRuntimeMagicFeel
	}
	var cadence []CadenceState
	if restorable {
		cadence = r.cadenceStates()
	}
	physSize := r.physics.BinarySize()
	buf = make([]byte, 0, 64+len(cadence)*32+physSize)
	buf = append(buf, magic...)
	buf = append(buf, flags)
	buf = binary.LittleEndian.AppendUint64(buf, r.frame.Index)
	buf = binary.LittleEndian.AppendUint64(buf, uint64(nanos))
	buf = binary.LittleEndian.AppendUint64(buf, math.Float64bits(scale))
	if flags&(1<<3) != 0 {
		f := r.clock.feel
		buf = binary.LittleEndian.AppendUint64(buf, f.HitstopTicks)
		buf = binary.LittleEndian.AppendUint64(buf, f.SlowTicks)
		buf = binary.LittleEndian.AppendUint64(buf, math.Float64bits(f.SlowScale))
		var half byte
		if f.HalfRemainder {
			half = 1
		}
		buf = append(buf, half)
	}
	if restorable {
		var acc, lag int64
		var frac float64
		if r.clock != nil {
			acc = int64(r.clock.accumulator)
			frac = r.clock.scaleFrac
			lag = int64(r.clock.lag)
		}
		buf = binary.LittleEndian.AppendUint64(buf, uint64(r.FixedStep()))
		buf = binary.LittleEndian.AppendUint64(buf, uint64(acc))
		buf = binary.LittleEndian.AppendUint64(buf, math.Float64bits(frac))
		buf = binary.LittleEndian.AppendUint64(buf, uint64(lag))
		buf = binary.LittleEndian.AppendUint32(buf, uint32(len(cadence)))
		for _, c := range cadence {
			buf = appendBinString(buf, c.System)
			buf = appendBinString(buf, string(c.Phase))
			buf = appendBinString(buf, c.Kind)
			buf = binary.LittleEndian.AppendUint64(buf, uint64(c.Param))
			buf = binary.LittleEndian.AppendUint32(buf, uint32(int32(c.Depth)))
			buf = binary.LittleEndian.AppendUint64(buf, uint64(c.GatheredNanos))
		}
	}
	lenOff = len(buf)
	buf = binary.LittleEndian.AppendUint32(buf, 0)
	physStart = len(buf)
	return buf, lenOff, physStart
}

func appendBinString(dst []byte, s string) []byte {
	dst = binary.LittleEndian.AppendUint16(dst, uint16(len(s)))
	return append(dst, s...)
}

func readBinString(data []byte, off *int) (string, error) {
	if *off+2 > len(data) {
		return "", errors.New("game: truncated binary snapshot")
	}
	n := int(binary.LittleEndian.Uint16(data[*off : *off+2]))
	*off += 2
	if *off+n > len(data) {
		return "", errors.New("game: truncated binary snapshot")
	}
	s := string(data[*off : *off+n])
	*off += n
	return s, nil
}

func decodeBinaryRuntimeState(data []byte) (RuntimeState, []byte, error) {
	var state RuntimeState
	const minHdr = 4 + 1 + 8 + 8 + 8
	if len(data) < minHdr || string(data[:3]) != "GSR" {
		return state, nil, errors.New("game: invalid binary snapshot header")
	}
	var knownFlags uint8 = 1<<0 | 1<<1 | 1<<2
	switch string(data[:4]) {
	case binaryRuntimeMagic:
	case binaryRuntimeMagicFeel:
		knownFlags |= 1 << 3
	default:
		return state, nil, fmt.Errorf("game: binary snapshot format %q is not supported (newest is %q)", data[:4], binaryRuntimeMagicFeel)
	}
	flags := data[4]
	if flags&^knownFlags != 0 {
		return state, nil, fmt.Errorf("game: binary snapshot has unknown flag bits %#x", flags&^knownFlags)
	}
	if feelMagic := string(data[:4]) == binaryRuntimeMagicFeel; feelMagic != (flags&(1<<3) != 0) {
		return state, nil, errors.New("game: binary snapshot header and clock feel flag disagree")
	}
	restorable := flags&(1<<0) != 0
	hasClock := flags&(1<<1) != 0
	paused := flags&(1<<2) != 0
	off := 5

	state.Frame = binary.LittleEndian.Uint64(data[off : off+8])
	off += 8
	nanos := int64(binary.LittleEndian.Uint64(data[off : off+8]))
	off += 8
	state.TimeNanos = &nanos
	state.TimeSeconds = time.Duration(nanos).Seconds()
	scale := math.Float64frombits(binary.LittleEndian.Uint64(data[off : off+8]))
	off += 8
	if hasClock {
		state.TimeScale = &scale
		state.Paused = &paused
	}
	if flags&(1<<3) != 0 {
		if !restorable || off+25 > len(data) {
			return state, nil, errors.New("game: truncated binary clock feel state")
		}
		f := &ClockFeelState{}
		f.HitstopTicks = binary.LittleEndian.Uint64(data[off : off+8])
		off += 8
		f.SlowTicks = binary.LittleEndian.Uint64(data[off : off+8])
		off += 8
		f.SlowScale = math.Float64frombits(binary.LittleEndian.Uint64(data[off : off+8]))
		off += 8
		if data[off] > 1 || !f.Valid() {
			return state, nil, errors.New("game: invalid binary clock feel state")
		}
		f.HalfRemainder = data[off] == 1
		off++
		state.Feel = f
	}
	if restorable {
		if off+36 > len(data) {
			return state, nil, errors.New("game: truncated binary snapshot clock state")
		}
		state.Version = 2
		if flags&(1<<3) != 0 {
			state.Version = 3
		}
		state.FixedStepNanos = int64(binary.LittleEndian.Uint64(data[off : off+8]))
		off += 8
		state.AccumulatorNanos = int64(binary.LittleEndian.Uint64(data[off : off+8]))
		off += 8
		state.ScaleFrac = math.Float64frombits(binary.LittleEndian.Uint64(data[off : off+8]))
		off += 8
		state.LagNanos = int64(binary.LittleEndian.Uint64(data[off : off+8]))
		off += 8
		nCadence := int(binary.LittleEndian.Uint32(data[off : off+4]))
		off += 4
		if nCadence < 0 || nCadence > 65536 {
			return state, nil, errors.New("game: invalid binary snapshot cadence count")
		}
		if nCadence > 0 {
			state.Cadence = make([]CadenceState, nCadence)
			for i := 0; i < nCadence; i++ {
				sys, err := readBinString(data, &off)
				if err != nil {
					return state, nil, err
				}
				phase, err := readBinString(data, &off)
				if err != nil {
					return state, nil, err
				}
				kind, err := readBinString(data, &off)
				if err != nil {
					return state, nil, err
				}
				if off+20 > len(data) {
					return state, nil, errors.New("game: truncated binary snapshot cadence entry")
				}
				param := int64(binary.LittleEndian.Uint64(data[off : off+8]))
				off += 8
				depth := int(int32(binary.LittleEndian.Uint32(data[off : off+4])))
				off += 4
				gathered := int64(binary.LittleEndian.Uint64(data[off : off+8]))
				off += 8
				state.Cadence[i] = CadenceState{
					System:        sys,
					Phase:         Phase(phase),
					Kind:          kind,
					Param:         param,
					Depth:         depth,
					GatheredNanos: gathered,
				}
			}
		}
	} else {
		state.Version = 1
	}

	if off+4 > len(data) {
		return state, nil, errors.New("game: truncated binary snapshot physics length")
	}
	physLen := int(binary.LittleEndian.Uint32(data[off : off+4]))
	off += 4
	if physLen < 0 || off+physLen != len(data) {
		return state, nil, errors.New("game: corrupt binary snapshot physics section")
	}
	physBytes := data[off : off+physLen]

	if _, err := state.elapsed(); err != nil {
		return state, nil, err
	}
	if state.Version >= 2 {
		step := time.Duration(state.FixedStepNanos)
		if step <= 0 {
			return state, nil, fmt.Errorf("game: snapshot fixed step %v is not positive", step)
		}
		if acc := time.Duration(state.AccumulatorNanos); acc < 0 || acc >= step {
			return state, nil, fmt.Errorf("game: snapshot clock accumulator %v is not within one fixed step (%v)", acc, step)
		}
		if state.ScaleFrac < 0 || state.ScaleFrac >= 1 || math.IsNaN(state.ScaleFrac) {
			return state, nil, fmt.Errorf("game: snapshot scale fraction %v is not in [0, 1)", state.ScaleFrac)
		}
		if lag := time.Duration(state.LagNanos); lag < 0 || lag%step != 0 {
			return state, nil, fmt.Errorf("game: snapshot lag %v is not a whole number of fixed steps (%v)", lag, step)
		}
		for _, c := range state.Cadence {
			if c.GatheredNanos < 0 {
				return state, nil, fmt.Errorf("game: snapshot cadence %q has negative gathered time %v", c.System, time.Duration(c.GatheredNanos))
			}
			if c.Kind == cadenceKindInterval && c.GatheredNanos >= max(c.Param, 1) {
				return state, nil, fmt.Errorf("game: snapshot cadence %q has gathered time %v, but an interval of %v runs before that much gathers",
					c.System, time.Duration(c.GatheredNanos), time.Duration(c.Param))
			}
		}
	}
	return state, physBytes, nil
}

// runtimeState captures the clock, time control settings and physics. A
// restorable state adds the version, the fixed step, the clock remainder and the
// cadence accumulators.
func (r *Runtime) runtimeState(restorable bool) RuntimeState {
	return r.runtimeStateWithPhysics(restorable, nil)
}

func (r *Runtime) runtimeStateWithPhysics(restorable bool, physicsState *physics.WorldState) RuntimeState {
	nanos := int64(r.frame.Time)
	state := RuntimeState{
		Frame:       r.frame.Index,
		TimeSeconds: r.frame.Time.Seconds(),
		TimeNanos:   &nanos,
	}
	if r.clock != nil {
		scale, paused := r.clock.TimeScale(), r.clock.Paused()
		state.TimeScale, state.Paused = &scale, &paused
	}
	if restorable {
		state.Version = r.snapshotVersion()
		state.FixedStepNanos = int64(r.FixedStep())
		if r.clock != nil {
			state.AccumulatorNanos = int64(r.clock.accumulator)
			state.ScaleFrac = r.clock.scaleFrac
			state.LagNanos = int64(r.clock.lag)
			if f := r.clock.feel; f != (ClockFeelState{}) {
				state.Feel = &f
			}
		}
		state.Cadence = r.cadenceStates()
	}
	if r.physics != nil {
		if physicsState == nil {
			captured := r.physics.StateSnapshot()
			physicsState = &captured
		}
		if len(physicsState.Bodies) > 0 {
			state.Physics = physicsState
		}
	}
	return state
}

// copyNetworkInputs copies inputs into storage the runtime reuses from Step to
// Step, so the caller may reuse its map and buffers once
// ApplyNetworkInputs returns.
func (r *Runtime) copyNetworkInputs(inputs map[string]simcore.Input) map[string]simcore.Input {
	if r.netInputs == nil {
		r.netInputs = make(map[string]simcore.Input, len(inputs))
	}
	clear(r.netInputs)
	size := 0
	for _, input := range inputs {
		size += len(input.Data)
	}
	if cap(r.netBytes) < size {
		r.netBytes = make([]byte, 0, size)
	}
	r.netBytes = r.netBytes[:0]
	for key, input := range inputs {
		if len(input.Data) > 0 {
			start := len(r.netBytes)
			r.netBytes = append(r.netBytes, input.Data...)
			input.Data = r.netBytes[start:len(r.netBytes):len(r.netBytes)]
		}
		r.netInputs[key] = input
	}
	return r.netInputs
}
