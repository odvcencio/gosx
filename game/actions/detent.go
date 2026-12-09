package actions

import "time"

// Detents turns motion summed over a frame, such as the mouse wheel, into
// whole steps. A wheel notch reports about 100 pixels in one browser and 3
// lines in another, and a trackpad reports a stream of small amounts: a menu
// that steps once per notch wants the amounts added up and cut into steps.
//
// Update takes the frame's motion and the frame's time and returns the signed
// number of steps it completed (positive for positive motion). The part of a
// step not yet reached carries over to the next frame, and goes when the motion
// has been still for Idle, so a lone small nudge does not wait half a step
// forever for the next one. Reversing direction drops the carry the other way
// at once.
type Detents struct {
	// Step is the motion that makes one step. Zero selects 100.
	Step float64
	// Idle is the stillness that clears the carry. Zero selects 150 ms.
	Idle time.Duration

	carry float64
	still time.Duration
}

func (d *Detents) step() float64 {
	if d.Step > 0 {
		return d.Step
	}
	return 100
}

// Update adds one frame's motion and returns the steps it completed.
func (d *Detents) Update(motion float64, dt time.Duration) int {
	idle := d.Idle
	if idle <= 0 {
		idle = 150 * time.Millisecond
	}
	if motion == 0 {
		if d.still += dt; d.still >= idle {
			d.carry = 0
		}
		return 0
	}
	d.still = 0
	if d.carry*motion < 0 {
		d.carry = 0
	}
	d.carry += motion
	n := int(d.carry / d.step())
	d.carry -= float64(n) * d.step()
	return n
}

// Reset forgets the carry: at a screen change, a wheel that was half a step
// along belongs to the screen that has gone.
func (d *Detents) Reset() { d.carry, d.still = 0, 0 }
