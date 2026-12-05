// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
//gosx:deterministic

// Package feel maps named events to audio, particles, camera trauma and time
// controls. It has no renderer dependency. Call Handle per event and Flush
// once at the end of each simulation tick.
package feel

import (
	"time"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/game"
	"m31labs.dev/gosx/game/audio"
)

// Sounds is implemented by *audio.SFX. Errors are returned to Handle's caller.
type Sounds interface {
	Play(audio.SFXRequest) (*audio.SFXVoice, error)
}

// Camera is implemented by *camera.Shake and *camera.Director.
type Camera interface{ AddTrauma(float64) }

// Clock is implemented by *game.Clock and *game.Runtime.
type Clock interface {
	Hitstop(int)
	HitstopFor(time.Duration)
	SlowMo(float64, int)
	SlowMoFor(float64, time.Duration)
}

// Particles emits a named burst at a world position.
type Particles interface{ Burst(string, game.Vec3) }

// SlowMotion is a transient multiplier lasting Ticks simulation updates, or
// Duration of game time rounded up to whole fixed steps. An entry may set both;
// the clock then keeps the longer. Duration is the form to use in a table that
// should not depend on the fixed step.
type SlowMotion struct {
	Scale    float64
	Ticks    int
	Duration time.Duration
}

// Feedback describes one event. Empty IDs and zero magnitudes omit an effect.
// Sounds and particles fire per event; camera and time effects coalesce.
// HitstopTicks and Hitstop both freeze fixed-step slots, and the clock keeps
// the longer. A hitstop slot lasts one scaled fixed step, so a time scale of 0
// or a pause never ends it.
type Feedback struct {
	Sound        game.AssetID
	Particles    string
	Trauma       float64
	HitstopTicks int
	Hitstop      time.Duration
	SlowMotion   SlowMotion
}

// Table maps application event names to generic feedback data.
type Table map[string]Feedback

// Targets supplies the existing engine systems. Any target can be nil.
type Targets struct {
	Sounds    Sounds
	Particles Particles
	Camera    Camera
	Clock     Clock
}

// Applied describes this tick's largest camera and time effects.
type Applied struct {
	Trauma       float64
	HitstopTicks int
	// HitstopFor is the longest requested hitstop duration.
	HitstopFor time.Duration
	// SlowMotion is the strongest tick-count request; SlowMotionFor the
	// strongest duration request, whose Ticks is zero.
	SlowMotion    SlowMotion
	SlowMotionFor SlowMotion
}

// Bridge routes feedback. It is not safe for concurrent use. Disabled discards
// events and pending feedback, so re-enabling cannot release an old impact.
type Bridge struct {
	Table    Table
	Targets  Targets
	Disabled bool
	pending  Applied
}

// New creates a bridge. The caller owns table and may tune entries between ticks.
func New(table Table, targets Targets) *Bridge { return &Bridge{Table: table, Targets: targets} }

// Handle emits per-event sounds and particles and remembers the largest impact.
// A nil position emits unpositioned sound and a burst at the origin. Unknown
// events are ignored. Audio errors do not prevent the other feedback.
func (b *Bridge) Handle(name string, position *game.Vec3) error {
	if b.Disabled {
		b.pending = Applied{}
		return nil
	}
	f, ok := b.Table[name]
	if !ok {
		return nil
	}
	var err error
	if f.Sound != "" && b.Targets.Sounds != nil {
		_, err = b.Targets.Sounds.Play(audio.SFXRequest{Playback: game.AudioPlayback{Clip: f.Sound, Position: position}})
	}
	if f.Particles != "" && b.Targets.Particles != nil {
		var p game.Vec3
		if position != nil {
			p = *position
		}
		b.Targets.Particles.Burst(f.Particles, p)
	}
	if f.Trauma > b.pending.Trauma {
		b.pending.Trauma = det.Min(1, f.Trauma)
	}
	if f.HitstopTicks > b.pending.HitstopTicks {
		b.pending.HitstopTicks = f.HitstopTicks
	}
	if f.Hitstop > b.pending.HitstopFor {
		b.pending.HitstopFor = f.Hitstop
	}
	if sm := f.SlowMotion; sm.Scale > 0 && sm.Scale <= 1 {
		old := b.pending.SlowMotion
		if sm.Ticks > 0 && (old.Ticks == 0 || sm.Scale < old.Scale || (sm.Scale == old.Scale && sm.Ticks > old.Ticks)) {
			b.pending.SlowMotion = SlowMotion{Scale: sm.Scale, Ticks: sm.Ticks}
		}
		old = b.pending.SlowMotionFor
		if sm.Duration > 0 && (old.Duration == 0 || sm.Scale < old.Scale || (sm.Scale == old.Scale && sm.Duration > old.Duration)) {
			b.pending.SlowMotionFor = SlowMotion{Scale: sm.Scale, Duration: sm.Duration}
		}
	}
	return err
}

// Flush applies each accumulated camera/time effect once and resets the batch.
// The smallest slow scale wins; equal scales retain the longest duration.
func (b *Bridge) Flush() Applied {
	out := b.pending
	b.pending = Applied{}
	if b.Disabled {
		return Applied{}
	}
	if out.Trauma > 0 && b.Targets.Camera != nil {
		b.Targets.Camera.AddTrauma(out.Trauma)
	}
	if b.Targets.Clock != nil {
		if out.HitstopTicks > 0 {
			b.Targets.Clock.Hitstop(out.HitstopTicks)
		}
		if out.HitstopFor > 0 {
			b.Targets.Clock.HitstopFor(out.HitstopFor)
		}
		if out.SlowMotion.Ticks > 0 {
			b.Targets.Clock.SlowMo(out.SlowMotion.Scale, out.SlowMotion.Ticks)
		}
		if out.SlowMotionFor.Duration > 0 {
			b.Targets.Clock.SlowMoFor(out.SlowMotionFor.Scale, out.SlowMotionFor.Duration)
		}
	}
	return out
}
