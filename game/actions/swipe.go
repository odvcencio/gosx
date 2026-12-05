package actions

import "math"

// Swipe reads a finger's stroke as one flick of four directions, the touch
// counterpart of Flick: a stick that is pushed and let go becomes a stroke
// that is dragged and lifted. Feed it the pointer events of a swipe surface
// (Down, Move, Up); Move reports the direction once the finger has travelled
// Distance, as soon as it does, so a page turns under the finger and not
// after it lifts.
//
// A stroke fires once. With Repeat set it fires again each time the finger
// travels another Distance along the same stroke, from the point where it last
// fired: a long drag then turns several pages. A stroke whose longer axis is
// less than Slope times its shorter axis (a diagonal) does not fire until it
// straightens out.
//
// Positions are in CSS pixels, y growing downward. Swipe keeps one stroke per
// pointer, so two fingers swipe on their own.
type Swipe struct {
	// Distance is the travel that fires, in pixels. Zero selects 56.
	Distance float64
	// Slope is how much longer the stroke's main axis must be than the other.
	// Zero selects 1.5.
	Slope float64
	// Repeat lets one stroke fire more than once.
	Repeat bool

	strokes map[int]*stroke
}

type stroke struct {
	x, y  float64
	fired bool
}

func (s *Swipe) distance() float64 {
	if s.Distance > 0 {
		return s.Distance
	}
	return 56
}

func (s *Swipe) slope() float64 {
	if s.Slope > 0 {
		return s.Slope
	}
	return 1.5
}

// Down starts a stroke for a pointer at a position.
func (s *Swipe) Down(pointer int, x, y float64) {
	if s.strokes == nil {
		s.strokes = map[int]*stroke{}
	}
	s.strokes[pointer] = &stroke{x: x, y: y}
}

// Move reads the pointer's new position. It returns the direction and true
// when the stroke fires.
func (s *Swipe) Move(pointer int, x, y float64) (Direction, bool) {
	st, ok := s.strokes[pointer]
	if !ok || st.fired && !s.Repeat {
		return DirNone, false
	}
	dx, dy := x-st.x, y-st.y
	ax, ay := math.Abs(dx), math.Abs(dy)
	long, short := ax, ay
	if ay > ax {
		long, short = ay, ax
	}
	if long < s.distance() || long < s.slope()*short {
		return DirNone, false
	}
	st.fired = true
	st.x, st.y = x, y
	switch {
	case ax > ay && dx < 0:
		return DirLeft, true
	case ax > ay:
		return DirRight, true
	case dy < 0:
		return DirUp, true
	}
	return DirDown, true
}

// Up ends the pointer's stroke, lifted or taken away, and reports whether it
// had fired, so a page can drop the click the browser would make of the lift.
func (s *Swipe) Up(pointer int) (fired bool) {
	st, ok := s.strokes[pointer]
	delete(s.strokes, pointer)
	return ok && st.fired
}

// Active is the number of strokes in progress.
func (s *Swipe) Active() int { return len(s.strokes) }
