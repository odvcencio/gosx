// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package actions

import (
	"m31labs.dev/gosx/game/actions/internal/pressbuffer"
	"time"
)

// Buffer remembers the latest unconsumed press on the Ticks clock. A press
// starts at age zero in the Tick that delivers it, irrespective of render
// frames. Held levels and RepeatEdges do not refresh it. PulseEdges do.
// Cancellation and Ticks.Clear discard remembered presses.
type Buffer struct {
	ticks           *Ticks
	history         pressbuffer.Buffer
	coyoteRemaining uint64
}

// NewBuffer attaches a press buffer to ticks. Pass the simulation's configured
// fixed step; no frame rate is assumed. It observes future Tick calls only.
func NewBuffer(ticks *Ticks, fixedStep time.Duration) *Buffer {
	if ticks == nil {
		panic("actions: nil Ticks for input buffer")
	}
	b := &Buffer{ticks: ticks, history: pressbuffer.New(fixedStep)}
	ticks.buffers = append(ticks.buffers, b)
	return b
}

func (b *Buffer) tick(edges []Edge) {
	b.history.Tick()
	if b.coyoteRemaining > 0 {
		b.coyoteRemaining--
	}
	for _, e := range edges {
		switch {
		case e.Kind == PressEdge || e.Kind == PulseEdge:
			b.history.Press(e.Name)
		case e.Kind == ReleaseEdge && e.Canceled:
			b.history.Consume(e.Name)
		}
	}
}

// Buffered reports a press younger than within, excluding consumed presses. Age
// is counted in whole fixed steps, so within is compared with age times the
// step as time.Duration truncated it (16666666 ns at 60 Hz).
func (b *Buffer) Buffered(name string, within time.Duration) bool {
	return b.history.Buffered(normalize(name), within)
}

// BufferedTicks reports a press within the last ticks steps including this one.
func (b *Buffer) BufferedTicks(name string, ticks uint64) bool {
	return b.history.BufferedTicks(normalize(name), ticks)
}

// Consume uses up the remembered press, so the same press cannot act twice.
func (b *Buffer) Consume(name string) { b.history.Consume(normalize(name)) }

// Clear forgets all presses without changing the tick clock.
func (b *Buffer) Clear() { b.history.Clear(); b.ResetCoyote() }

// RecordGrounded refreshes the coyote-time window. Call while grounded and
// pass the number of following fixed ticks during which a jump remains valid.
func (b *Buffer) RecordGrounded(ticks uint64) { b.coyoteRemaining = ticks }

// ConsumeCoyote consumes the coyote-time grace window, returning whether one
// was available. Calling it after a teleport is safe because ResetCoyote clears it.
func (b *Buffer) ConsumeCoyote() bool {
	if b.coyoteRemaining == 0 {
		return false
	}
	b.coyoteRemaining = 0
	return true
}

// ResetCoyote clears grounded grace, for example after teleporting.
func (b *Buffer) ResetCoyote() { b.coyoteRemaining = 0 }

// Detach stops observing ticks and clears the buffer.
func (b *Buffer) Detach() {
	if b.ticks == nil {
		return
	}
	for i, v := range b.ticks.buffers {
		if v == b {
			b.ticks.buffers = append(b.ticks.buffers[:i], b.ticks.buffers[i+1:]...)
			break
		}
	}
	b.ticks = nil
	b.Clear()
}
