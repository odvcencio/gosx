# Feedback and time controls

`game.Clock` and `game.Runtime` support three optional timing controls. All use
the configured fixed step; none assumes 60 Hz.

- `Hitstop(n)` consumes the next `n` tick slots without advancing simulation
  time, physics or the simulation step count. Another request retains the
  larger remaining freeze. Runtime systems in `game.PhaseFrozenUpdate` run
  instead of `PhaseFixedUpdate` during those slots. Standalone clocks can use
  `SetFrozenUpdate(func(time.Duration))`. Update, LateUpdate and Render still
  run per drawn frame; keep authoritative simulation in FixedUpdate. A frozen
  slot lasts one fixed step of the clock's scaled time, so a hitstop of `n`
  slots lasts `n` steps of game time, which is longer on the wall clock at a
  time scale below 1. While the time scale is 0 or the clock is paused, no slot
  is planned and a hitstop never ends. `HitstopFor(d)` takes a duration and
  freezes `ceil(d / fixedStep)` slots.
- `SlowMo(scale, n)` multiplies the persistent time scale for `n` simulation
  updates, then restores it. Scale must be in `(0, 1]`; a nonpositive `n` or an
  invalid scale is ignored. A weaker request never replaces a stronger active
  one: the active effect stays unless the new scale is smaller, or equal with
  more ticks than remain. `CancelSlowMo()` ends it at once. `SlowMoFor(scale,
  d)` takes a duration and uses `ceil(d / fixedStep)` updates. Frozen slots and
  pauses do not consume its duration. Accumulation uses the multiplier at the
  start of each drawn frame; changes during updates affect the next frame's
  accumulation. `Frame.TimeScale` is the persistent scale times this
  multiplier.
- `SetJitterSnap(true)` snaps frame intervals near one, half or twice the fixed
  step, with tolerances of 9%, 6% and 12% of that step. It is off by default.
  `Frame.RealDelta` retains the clamped input interval, and a snapped delta
  never exceeds `MaxDelta`. It is a display setting, not simulation state: it
  is in no snapshot or state, so `replay.Hash` does not depend on it, and
  Restore leaves it as you set it. Set it again after constructing a runtime.

`Frame.FixedSteps` and `Steps` count simulation updates; `FrozenSteps` counts
this frame's frozen slots. `Frame.Delta` is the time accumulated for tick slots,
including frozen work. `Frame.Time` excludes frozen slots. Default snapshots
preserve the remaining hitstop, slow motion and odd half-step remainder in both
JSON and binary formats. A snapshot with any of these active is written as
version 3 (binary header `GSR2`); with none active it is the same version 2
bytes as before, so older builds still load it. A build that predates version 3
refuses a version 3 snapshot instead of misreading it. Older snapshots restore
and reset the effects.

## Map events to feedback

```go
bridge := feel.New(feel.Table{
    "impact": {Sound: "impact", Particles: "sparks", Trauma: 0.2, HitstopTicks: 3},
}, feel.Targets{Sounds: sfx, Camera: shake, Clock: runtime, Particles: bursts})
err := bridge.Handle("impact", &position) // handle audio errors here
applied := bridge.Flush()                // once at the end of each tick
```

Entries can give time controls as durations, which do not depend on the fixed
step: `Hitstop: 50 * time.Millisecond` and `SlowMotion{Scale: .3, Duration:
200 * time.Millisecond}` become `ceil(d / fixedStep)` ticks in the clock.
`HitstopTicks` and `Hitstop` may both be set; the clock keeps the longer.

`*audio.SFX`, `*camera.Shake` (or `*camera.Director`) and `*game.Runtime` satisfy
the small target interfaces directly. A particle system implements
`Burst(id string, position game.Vec3)`. Any target can be nil. The bridge imports
no renderer. Sound IDs are `game.AssetID`; particle IDs are application names.

Sounds and particle bursts fire per event, as in pixelcore. Within one tick,
camera trauma and hitstop use their largest values once. Slow motion uses the
smallest scale; equal scales use the longest duration. They never add together.
`Flush` clears the batch, so another flush is inert. Unknown names are ignored.
Audio errors are returned without suppressing the other feedback. `Disabled`
drops new events and clears pending effects when Handle or Flush is called.
