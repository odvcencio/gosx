// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
//gosx:deterministic

// Package pressbuffer owns deterministic tick ages independently of host input.
package pressbuffer

import "time"

// Buffer tracks the latest unconsumed press of each named action.
type Buffer struct {
	step    time.Duration
	tick    uint64
	presses map[string]uint64
}

// New requires a positive, configured fixed step.
func New(step time.Duration) Buffer {
	if step <= 0 {
		panic("actions: input buffer needs a positive fixed step")
	}
	return Buffer{step: step, presses: make(map[string]uint64)}
}

// Tick starts the next fixed step. A press recorded now has age zero.
func (b *Buffer) Tick() { b.tick++ }

// Press replaces the previous press of name, including a consumed press.
func (b *Buffer) Press(name string) { b.presses[name] = b.tick }

// BufferedTicks reports age < ticks. The pressing step counts as the first.
func (b *Buffer) BufferedTicks(name string, ticks uint64) bool {
	at, ok := b.presses[name]
	return ok && b.tick-at < ticks
}

// Buffered reports age*step < within without multiplying and overflowing.
func (b *Buffer) Buffered(name string, within time.Duration) bool {
	if within <= 0 {
		return false
	}
	n := uint64(within / b.step)
	if within%b.step != 0 {
		n++
	}
	return b.BufferedTicks(name, n)
}

// Consume forgets a press. Calling it again has no effect.
func (b *Buffer) Consume(name string) { delete(b.presses, name) }

// Clear forgets every press, retaining storage for the next step.
func (b *Buffer) Clear() { clear(b.presses) }
