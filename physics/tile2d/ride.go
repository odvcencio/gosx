package tile2d

import (
	"errors"
	"math"
	"sort"
)

// Point is a position in world units.
type Point struct{ X, Y float64 }

// RideMode is how a Ride behaves at the end of its path.
type RideMode uint8

const (
	// RidePingPong (the default) travels back and forth.
	RidePingPong RideMode = iota
	// RideLoop goes from the last stop back to the first.
	RideLoop
	// RideOnce stops for good at the last stop.
	RideOnce
)

// RideEvent is reported to RideConfig.OnEvent.
type RideEvent uint8

const (
	// RideDepart is reported when the ride leaves a stop; the stop is its path index.
	RideDepart RideEvent = iota + 1
	// RideArrive is reported on arrival at a stop.
	RideArrive
	// RideBoard is reported when an actor steps on after the ride was empty.
	RideBoard
	// RideLeave is reported when the ride has been empty for a short time.
	RideLeave
)

// RideConfig describes a Ride.
type RideConfig struct {
	// Path lists the solid's top-left positions in travel order. One point means
	// the ride stays put.
	Path []Point
	// W and H are the size of the solid, at least 1.
	W, H int
	// FullSolid makes the solid a full box that also pushes actors it runs into.
	// The default is a one-way top: actors jump up through it.
	FullSolid bool
	// Material is reported to riders as Actor.GroundMat.
	Material uint8
	// Speed is the travel speed along the path in units per second; it must be
	// greater than 0.
	Speed float64
	// Wait is how many seconds the ride rests at each stop.
	Wait float64
	// Stops lists the path indices that are stops. Empty means every point.
	// Index 0 is always a stop.
	Stops []int
	// Mode is what happens at the end of the path.
	Mode RideMode
	// StartOnBoard makes the ride leave a stop only after an actor has stepped on
	// since it arrived. The default leaves after Wait.
	StartOnBoard bool
	// NoEase turns off the slow-in, slow-out of each leg (smoothstep, peak
	// speed 1.5 times Speed).
	NoEase bool
	// OnEvent, when set, is called with the event, the stop index (for depart and
	// arrive) and the rider count (for board).
	OnEvent func(ev RideEvent, stop, riders int)
}

// emptySeconds is how long a deck must stay empty before a rider counts as having
// left (pixelcore EMPTY_S, phys/ride.js:43): a rider's feet can flicker off a
// moving deck for one step.
const emptySeconds = 0.15

// Ride drives a Solid along a path on its own clock: legs between stops, a wait
// at each stop, and ease in and out. The solid carries whoever stands on it.
// Adapted from phys/ride.js without the bob, rock and dip effects.
//
// Order each fixed step: World.BeginStep(dt), Ride.Update(dt), then the actors.
// A Ride is deterministic: its only clock is the dt you pass, and there is no
// random number.
type Ride struct {
	// Solid is the moving box; read X and Y to draw it.
	Solid *Solid
	// Stop is the path index of the stop the ride is at or last left.
	Stop int
	// Riders is the number of actors standing on it at the last Update.
	Riders int

	world        *World
	cfg          RideConfig
	px, py, cum  []float64
	stopIdx      []int
	stopS        []float64
	speed        float64
	loop, once   bool
	k, dir, next int
	legT, legD   float64
	held, s      float64
	clock        float64
	moving       bool
	boarded      bool
	finished     bool
	emptyT       float64
	aboard       bool
}

// NewRide creates the solid and the ride in w.
func NewRide(w *World, c RideConfig) (*Ride, error) {
	if len(c.Path) < 1 {
		return nil, errors.New("tile2d: ride path needs at least one point")
	}
	if c.W < 1 || c.H < 1 {
		return nil, errors.New("tile2d: ride size must be at least 1x1")
	}
	if !(c.Speed > 0) || math.IsInf(c.Speed, 1) {
		return nil, errors.New("tile2d: ride speed must be a positive number")
	}
	for _, p := range c.Path {
		if p.X != p.X || p.Y != p.Y || math.IsInf(p.X, 0) || math.IsInf(p.Y, 0) {
			return nil, errors.New("tile2d: ride path has a non-finite point")
		}
	}
	r := &Ride{world: w, cfg: c, speed: c.Speed, dir: 1, emptyT: emptySeconds}
	r.cfg.Path = append([]Point(nil), c.Path...)
	r.cfg.Stops = nil
	r.loop = c.Mode == RideLoop && len(c.Path) > 1
	r.once = c.Mode == RideOnce
	n := len(c.Path)
	if r.loop {
		n++ // a loop closes back onto the first point
	}
	r.px, r.py, r.cum = make([]float64, n), make([]float64, n), make([]float64, n)
	for i := 0; i < n; i++ {
		p := c.Path[i%len(c.Path)]
		r.px[i], r.py[i] = p.X, p.Y
		if i > 0 {
			dx, dy := r.px[i]-r.px[i-1], r.py[i]-r.py[i-1]
			r.cum[i] = r.cum[i-1] + math.Sqrt(float64(dx*dx)+float64(dy*dy))
		}
	}
	if len(c.Stops) > 0 {
		for _, i := range c.Stops {
			if i >= 0 && i < len(c.Path) {
				r.stopIdx = append(r.stopIdx, i)
			}
		}
	} else {
		for i := range c.Path {
			r.stopIdx = append(r.stopIdx, i)
		}
	}
	sort.Ints(r.stopIdx)
	if len(r.stopIdx) == 0 || r.stopIdx[0] != 0 {
		r.stopIdx = append([]int{0}, r.stopIdx...) // it starts at the first point
	}
	for _, i := range r.stopIdx {
		r.stopS = append(r.stopS, r.cum[i])
	}
	if r.loop { // and arrives back at it at the end of the loop
		r.stopIdx = append(r.stopIdx, 0)
		r.stopS = append(r.stopS, r.cum[n-1])
	}
	r.Solid = w.AddSolid(floorInt(r.px[0]+0.5), floorInt(r.py[0]+0.5), c.W, c.H,
		SolidOpts{OneWay: !c.FullSolid, Material: c.Material})
	r.Stop = r.stopIdx[0]
	return r, nil
}

func (r *Ride) emit(ev RideEvent, stop, riders int) {
	if r.cfg.OnEvent != nil {
		r.cfg.OnEvent(ev, stop, riders)
	}
}

// Moving reports whether the ride is on a leg (false while held at a stop).
func (r *Ride) Moving() bool { return r.moving }

// Time returns the seconds since creation or Reset.
func (r *Ride) Time() float64 { return r.clock }

// Along returns the arc length travelled along the path, in units.
func (r *Ride) Along() float64 { return r.s }

// Reset puts the ride back at the first point, at rest. A replay seeks with
// Reset and n Updates.
func (r *Ride) Reset() {
	r.k, r.dir, r.next = 0, 1, 0
	r.legT, r.legD, r.held = 0, 0, 0
	r.moving, r.boarded, r.finished = false, false, false
	r.s, r.clock = 0, 0
	r.emptyT, r.aboard = emptySeconds, false
	r.Stop, r.Riders = r.stopIdx[0], 0
	r.Solid.Place(floorInt(r.px[0]+0.5), floorInt(r.py[0]+0.5))
}

func (r *Ride) depart() {
	nx := r.k + r.dir
	if nx >= len(r.stopS) || nx < 0 {
		switch {
		case r.once:
			r.finished = true
			return
		case r.loop:
			r.k, r.s, nx = 0, 0, 1
		default:
			r.dir = -r.dir
			nx = r.k + r.dir
		}
	}
	if nx < 0 || nx >= len(r.stopS) {
		r.finished = true
		return
	}
	r.next, r.legT, r.moving = nx, 0, true
	r.legD = math.Abs(r.stopS[nx]-r.stopS[r.k]) / r.speed
	r.emit(RideDepart, r.stopIdx[r.k], 0)
}

func (r *Ride) arrive() {
	r.k, r.s, r.moving, r.held = r.next, r.stopS[r.next], false, 0
	r.boarded = false // a board-start ride waits for someone to step on again
	if r.loop && r.k == len(r.stopS)-1 {
		r.k, r.s = 0, 0
	}
	r.Stop = r.stopIdx[r.k]
	r.emit(RideArrive, r.Stop, 0)
}

// Update runs one fixed step of dt seconds: it counts riders, advances the
// schedule and moves the solid, carrying riders. Call it after World.BeginStep.
func (r *Ride) Update(dt float64) {
	if !(dt > 0) || math.IsInf(dt, 1) {
		return
	}
	r.clock += dt
	riders := 0
	for _, a := range r.world.actors {
		if a.Collidable && a.IsRiding(r.Solid) {
			riders++
		}
	}
	// boarding counts after the deck was empty for emptySeconds
	if riders == 0 {
		r.emptyT += dt
		if r.aboard && r.emptyT >= emptySeconds {
			r.aboard = false
			r.emit(RideLeave, r.Stop, 0)
		}
	} else {
		if !r.aboard {
			r.aboard, r.boarded = true, true
			r.emit(RideBoard, r.Stop, riders)
		}
		r.emptyT = 0
	}
	r.Riders = riders

	if len(r.stopS) > 1 && !r.finished {
		if !r.moving {
			r.held += dt
			if r.held >= r.cfg.Wait && (!r.cfg.StartOnBoard || (r.boarded && riders > 0)) {
				r.depart()
			}
		}
		if r.moving {
			r.legT += dt
			u := 1.0
			if r.legD > 0 {
				u = math.Min(1, r.legT/r.legD)
			}
			e := u
			if !r.cfg.NoEase {
				e = float64(float64(u*u) * (3 - 2*u)) // smoothstep
			}
			r.s = r.stopS[r.k] + float64((r.stopS[r.next]-r.stopS[r.k])*e)
			if u >= 1 {
				r.arrive()
			}
		}
	}
	// position along the polyline at arc length s
	n := len(r.cum)
	i := 1
	for i < n-1 && r.cum[i] < r.s {
		i++
	}
	bx, by := r.px[0], r.py[0]
	if n > 1 {
		seg := r.cum[i] - r.cum[i-1]
		t := 0.0
		if seg > 0 {
			t = math.Min(1, math.Max(0, (r.s-r.cum[i-1])/seg))
		}
		bx = r.px[i-1] + float64((r.px[i]-r.px[i-1])*t)
		by = r.py[i-1] + float64((r.py[i]-r.py[i-1])*t)
	}
	r.Solid.MoveTo(bx, by)
}

// Remove unregisters the solid.
func (r *Ride) Remove() { r.world.RemoveSolid(r.Solid) }
