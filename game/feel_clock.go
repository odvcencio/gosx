// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package game

import (
	"m31labs.dev/gosx/game/internal/clockfeel"
	"time"
)

// PhaseFrozenUpdate replaces PhaseFixedUpdate and physics for a hitstop slot.
// Update, LateUpdate and Render still run once per drawn frame.
const PhaseFrozenUpdate Phase = "frozen-update"

// ClockFeelState is the snapshot state of the optional timing effects.
type ClockFeelState = clockfeel.State

// Hitstop freezes the next ticks fixed-step slots. Requests retain the larger
// remaining freeze. Frozen slots do not advance simulation time or step count.
//
// A frozen slot is a fixed step of the clock's scaled time, so a hitstop lasts
// ticks steps of game time, not real time: at time scale 0.5 it lasts twice as
// long on the wall clock. While the clock is paused or its time scale is 0, no
// slot is planned and a hitstop never ends.
func (c *Clock) Hitstop(ticks int) {
	if c != nil {
		c.feel.Hitstop(ticks)
	}
}

// HitstopFor is Hitstop for a duration of game time, rounded up to whole fixed
// steps (ceil(d / FixedStep)). A nonpositive d is ignored.
func (c *Clock) HitstopFor(d time.Duration) {
	if c != nil {
		c.feel.Hitstop(clockfeel.TicksFor(d, c.fixedStep))
	}
}

// SlowMo multiplies the persistent time scale for ticks simulation updates.
// Frozen slots and pauses do not consume the duration. It affects accumulation
// from the next frame; the frame already in progress keeps its planned slots.
// A weaker request does not replace a stronger active one: the active effect
// stays unless the new scale is smaller, or equal with more ticks than remain.
// Nonpositive ticks and a scale outside (0, 1] are ignored; see CancelSlowMo.
func (c *Clock) SlowMo(scale float64, ticks int) {
	if c != nil {
		c.feel.SlowMo(scale, ticks)
	}
}

// SlowMoFor is SlowMo for a duration of game time, rounded up to whole fixed
// steps (ceil(d / FixedStep)). A nonpositive d is ignored.
func (c *Clock) SlowMoFor(scale float64, d time.Duration) {
	if c != nil {
		c.feel.SlowMo(scale, clockfeel.TicksFor(d, c.fixedStep))
	}
}

// CancelSlowMo ends any timed slow motion at once. Pending hitstop remains.
func (c *Clock) CancelSlowMo() {
	if c != nil {
		c.feel.CancelSlowMo()
	}
}

// SetJitterSnap enables display-harmonic snapping. It is off by default. It is
// a display setting: snapshots and State do not carry it and Restore leaves it
// as set.
func (c *Clock) SetJitterSnap(enabled bool) {
	if c != nil {
		c.jitterSnap = enabled
		if !enabled {
			c.feel.HalfRemainder = false
		}
	}
}

// SetFrozenUpdate installs the hook called instead of AdvanceFunc's simulation
// callback during each frozen slot, with the configured fixed step.
func (c *Clock) SetFrozenUpdate(fn func(time.Duration)) {
	if c != nil {
		c.frozenUpdate = fn
	}
}

// Hitstop, SlowMo, their duration forms, CancelSlowMo and SetJitterSnap control the runtime's fixed-step clock.
func (r *Runtime) Hitstop(ticks int) {
	if r != nil {
		r.clock.Hitstop(ticks)
	}
}
func (r *Runtime) SlowMo(scale float64, ticks int) {
	if r != nil {
		r.clock.SlowMo(scale, ticks)
	}
}
func (r *Runtime) HitstopFor(d time.Duration) {
	if r != nil {
		r.clock.HitstopFor(d)
	}
}
func (r *Runtime) SlowMoFor(scale float64, d time.Duration) {
	if r != nil {
		r.clock.SlowMoFor(scale, d)
	}
}
func (r *Runtime) CancelSlowMo() {
	if r != nil {
		r.clock.CancelSlowMo()
	}
}
func (r *Runtime) SetJitterSnap(enabled bool) {
	if r != nil {
		r.clock.SetJitterSnap(enabled)
	}
}

// runSlots executes a planned frame, allowing effects requested by one update
// to freeze later slots of the same frame. settle returns only unvisited slots
// to lag; frozen slots are consumed, with no simulation time or physics.
func (c *Clock) runSlots(frame Frame, step func(tick uint64, index int), frozen func(index int)) Frame {
	first := frame.Steps - uint64(frame.FixedSteps)
	// Advance's plan-only contract does not enforce a wall-time budget.
	budgeted := c.budgeted() && step != nil
	var start time.Duration
	if budgeted && frame.FixedSteps > 1 {
		start = c.wallClock()
	}
	ran, updates, freezes := 0, 0, 0
	for ; ran < frame.FixedSteps; ran++ {
		if ran > 0 && budgeted && c.wallClock()-start >= c.budget {
			break
		}
		if c.feel.TakeFrozen() {
			freezes++
			if frozen != nil {
				frozen(ran)
			}
			if c.frozenUpdate != nil {
				c.frozenUpdate(c.fixedStep)
			}
		} else {
			if step != nil {
				step(first+uint64(updates)+1, updates)
			}
			updates++
			c.feel.Updated()
		}
	}
	frame = c.settle(frame, ran)
	c.steps -= uint64(freezes)
	c.elapsed -= time.Duration(freezes) * c.fixedStep
	frame.FixedSteps, frame.FrozenSteps = updates, freezes
	frame.Steps, frame.Time = c.steps, c.elapsed
	return frame
}
