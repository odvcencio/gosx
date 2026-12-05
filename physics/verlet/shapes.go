// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package verlet

import "m31labs.dev/gosx/det"

// RopeOptions configures AddRope. The zero value is a rope pinned at its
// start with no slack.
type RopeOptions struct {
	// Slack is extra rest length as a fraction of the span (0.2 hangs in a
	// shallow curve). Ignored when Length is set.
	Slack float64
	// Length is the total rest length; zero means span*(1+Slack).
	Length float64
	// FreeStart leaves the first point free instead of pinned.
	FreeStart bool
	// PinEnd pins the last point.
	PinEnd bool
	// Stiffness of each stick, see [StickOptions].
	Stiffness float64
	// Mass of each free point; zero means 1. TipMass overrides the last
	// point's mass when positive (a hook or weight).
	Mass, TipMass float64
	// NoCollide makes the points ignore [Env.Solid].
	NoCollide bool
}

// Rope is a chain of sticks inside a [Sim].
type Rope struct {
	Sim *Sim
	// First is the index of the first point and Last the index of the last.
	First, Last int
	// Segments is the stick count; the rope has Segments+1 points.
	Segments int

	firstStick int
	total      float64
}

// AddRope adds a rope of the given number of segments (at least 1) from
// (ax, ay) to (bx, by) and returns it (verlet.js:282-363).
func (s *Sim) AddRope(ax, ay, bx, by float64, segments int, o RopeOptions) *Rope {
	if segments < 1 {
		segments = 1
	}
	span := det.Hypot(bx-ax, by-ay)
	total := o.Length
	if !(total > 0) {
		total = float64(span * (1 + o.Slack))
	}
	seg := total / float64(segments)
	r := &Rope{Sim: s, First: s.Count(), Segments: segments, firstStick: s.StickCount(), total: total}
	r.Last = r.First + segments
	for i := 0; i <= segments; i++ {
		t := float64(i) / float64(segments)
		mass := o.Mass
		if i == segments && o.TipMass > 0 {
			mass = o.TipMass
		}
		s.AddPoint(ax+float64((bx-ax)*t), ay+float64((by-ay)*t), PointOptions{
			Pinned:    (i == 0 && !o.FreeStart) || (i == segments && o.PinEnd),
			Mass:      mass,
			NoCollide: o.NoCollide,
		})
		if i > 0 {
			s.AddStick(r.First+i-1, r.First+i, StickOptions{Length: seg, Stiffness: o.Stiffness})
		}
	}
	return r
}

// Length is the total rest length.
func (r *Rope) Length() float64 { return r.total }

// SetLength sets the total rest length, shared equally by all segments, with a
// small positive floor.
func (r *Rope) SetLength(length float64) {
	if !(length >= 0.001) {
		length = 0.001
	}
	r.total = length
	seg := length / float64(r.Segments)
	for j := 0; j < r.Segments; j++ {
		r.Sim.SetStickLength(r.firstStick+j, seg)
	}
}

// Reel pays out (positive) or reels in (negative) delta, clamped to [min, max],
// and returns the new length.
func (r *Rope) Reel(delta, min, max float64) float64 {
	l := r.total + delta
	if l < min {
		l = min
	} else if l > max {
		l = max
	}
	r.SetLength(l)
	return r.total
}

// PinStart pins the first point at (x, y).
func (r *Rope) PinStart(x, y float64) { r.Sim.PinAt(r.First, x, y) }

// PinEnd pins the last point at (x, y).
func (r *Rope) PinEnd(x, y float64) { r.Sim.PinAt(r.Last, x, y) }

// AttachStart glues the first point to an anchor.
func (r *Rope) AttachStart(t *Anchor, ox, oy float64) { r.Sim.Attach(r.First, t, ox, oy) }

// AttachEnd glues the last point to an anchor.
func (r *Rope) AttachEnd(t *Anchor, ox, oy float64) { r.Sim.Attach(r.Last, t, ox, oy) }

// FreeStart releases the first point with mass 1.
func (r *Rope) FreeStart() { r.Sim.Unpin(r.First, 1) }

// FreeEnd releases the last point with mass 1.
func (r *Rope) FreeEnd() { r.Sim.Unpin(r.Last, 1) }

// Reset lays the rope straight between two points with zero velocity
// (teleports, re-attachment).
func (r *Rope) Reset(ax, ay, bx, by float64) {
	s := r.Sim
	for i := 0; i <= r.Segments; i++ {
		t := float64(i) / float64(r.Segments)
		k := r.First + i
		x, y := ax+float64((bx-ax)*t), ay+float64((by-ay)*t)
		s.X[k], s.PX[k] = x, x
		s.Y[k], s.PY[k] = y, y
	}
}

// Measure returns the current polyline length (at least the rest length
// when stretched).
func (r *Rope) Measure() float64 {
	s, d := r.Sim, 0.0
	for i := r.First + 1; i <= r.Last; i++ {
		d += det.Hypot(s.X[i]-s.X[i-1], s.Y[i]-s.Y[i-1])
	}
	return d
}

// ClothPin chooses which top-row points a cloth pins.
type ClothPin uint8

const (
	// PinTopRow pins the whole top row (the zero value).
	PinTopRow ClothPin = iota
	// PinCorners pins only the two top corners.
	PinCorners
	// PinNone pins nothing.
	PinNone
)

// ClothOptions configures AddCloth.
type ClothOptions struct {
	// X, Y is the top-left point.
	X, Y float64
	// Spacing is the rest distance between neighbours. It has no default
	// because the unit is the caller's: zero or less means 1.
	Spacing float64
	Pin     ClothPin
	// Shear adds diagonal sticks, stiffer and shape-keeping.
	Shear     bool
	Stiffness float64
	// Collide makes points collide with [Env.Solid] (cloth is usually
	// cosmetic, so the default is off).
	Collide bool
}

// Cloth is a w by h grid of points inside a [Sim].
type Cloth struct {
	Sim        *Sim
	First      int
	Cols, Rows int
	Spacing    float64
}

// AddCloth adds a grid of cols by rows points (each at least 1) with
// structural sticks between neighbours (verlet.js:387-429).
func (s *Sim) AddCloth(cols, rows int, o ClothOptions) *Cloth {
	if cols < 1 {
		cols = 1
	}
	if rows < 1 {
		rows = 1
	}
	sp := o.Spacing
	if !(sp > 0) {
		sp = 1
	}
	c := &Cloth{Sim: s, First: s.Count(), Cols: cols, Rows: rows, Spacing: sp}
	for r := 0; r < rows; r++ {
		for col := 0; col < cols; col++ {
			pinned := r == 0 && (o.Pin == PinTopRow || (o.Pin == PinCorners && (col == 0 || col == cols-1)))
			s.AddPoint(o.X+float64(float64(col)*sp), o.Y+float64(float64(r)*sp),
				PointOptions{Pinned: pinned, NoCollide: !o.Collide})
		}
	}
	st := StickOptions{Stiffness: o.Stiffness}
	for r := 0; r < rows; r++ {
		for col := 0; col < cols; col++ {
			i := c.First + r*cols + col
			if col+1 < cols {
				s.AddStick(i, i+1, st)
			}
			if r+1 < rows {
				s.AddStick(i, i+cols, st)
			}
			if o.Shear && col+1 < cols && r+1 < rows {
				s.AddStick(i, i+cols+1, st)
				s.AddStick(i+1, i+cols, st)
			}
		}
	}
	return c
}

// Index returns the point index of column col, row row.
func (c *Cloth) Index(col, row int) int { return c.First + row*c.Cols + col }

// AttachTop hangs the top row from a moving anchor: column col sits at the
// anchor plus (offX + col*Spacing, offY).
func (c *Cloth) AttachTop(t *Anchor, offX, offY float64) {
	for col := 0; col < c.Cols; col++ {
		c.Sim.Attach(c.First+col, t, offX+float64(float64(col)*c.Spacing), offY)
	}
}
