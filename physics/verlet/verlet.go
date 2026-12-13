// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

//gosx:deterministic

// Package verlet is a 2D position-based dynamics toolkit: points joined by
// distance constraints (sticks), with ropes, cloth grids, a polar pendulum, a
// seeded wind field, and one-way chains for capes and tails.
//
// Units are the caller's: positions in any length unit, time in seconds,
// accelerations in length per second squared. Every step takes dt from the
// caller (a game's fixed step); nothing assumes 60 Hz. Damping is a drag rate
// in 1/s, so the same Config behaves the same at any step size.
//
// Cosmetic sims are one-way: anchors move points, and points never push the
// bodies they hang from.
//
// # Collision
//
// Collision is optional. Pass a [Solid] in [Env] and points stop at solids.
// The interface has one method, SolidAt(x, y) bool, so a tile map can satisfy
// it directly.
//
// # Determinism
//
// The package is //gosx:deterministic. Constraints run in the order sticks were
// added, points in index order, with a fixed iteration count; there is no map
// iteration, goroutine or clock. Exp, sine, cosine and arctangent come from
// package det, and float products that feed sums are rounded explicitly, so the
// same inputs give the same bits on amd64, arm64 and WebAssembly. The step
// functions do not allocate. A [Solid] or [Wind] you pass must be deterministic
// too for the result to be.
//
// Non-finite coordinates passed to setup calls are replaced with zero. A step
// does not guard against forces large enough to overflow float64.
package verlet

import "m31labs.dev/gosx/det"

// Solid reports whether a world position is inside a solid. Points never rest
// inside one.
type Solid interface {
	SolidAt(x, y float64) bool
}

// Wind reports the wind velocity, in length per second, at a world position.
type Wind interface {
	WindAt(x, y float64) (vx, vy float64)
}

// ConstantWind is a uniform wind velocity.
type ConstantWind struct{ X, Y float64 }

// WindAt returns the constant wind.
func (w ConstantWind) WindAt(x, y float64) (float64, float64) { return w.X, w.Y }

// Env carries the optional collaborators of a step. Nil fields are ignored.
type Env struct {
	Wind  Wind
	Solid Solid
}

// Anchor is a moving position a point can be glued to. The caller updates X
// and Y; the sim reads them at the start of each step.
type Anchor struct{ X, Y float64 }

// StickMode says which violations of its rest length a stick corrects.
type StickMode uint8

const (
	// StickBoth is rigid: it corrects stretch and compression.
	StickBoth StickMode = iota
	// StickPull is rope-like: it resists only stretching beyond its length.
	StickPull
	// StickPush is a spacer: it resists only compression below its length.
	StickPush
)

// Config sets the forces and solver quality of a [Sim]. The zero value has no
// forces, no drag and one constraint pass.
type Config struct {
	// GravityX and GravityY are accelerations (length/s^2); +Y is down when
	// the caller's world is y-down, as in pixelcore.
	GravityX, GravityY float64
	// Drag is the velocity lost per second (1/s). Velocity is multiplied by
	// exp(-Drag*dt) each step.
	Drag float64
	// Iterations is the number of constraint passes per step (more is
	// stiffer). Values below 1 mean 1.
	Iterations int
	// WindResponse is how fast points take on the wind velocity (1/s); 0
	// ignores wind.
	WindResponse float64
	// Friction is the tangential velocity lost on contact with a solid, 0..1.
	Friction float64
}

// DefaultConfig returns pixelcore's defaults translated to per-second units:
// gravity 600 (verlet.js:33), 4 passes (:36), wind response 2 (:37) and
// friction 0.5 (:38). Drag 0.9 equals pixelcore's damping 0.985 per 1/60 s
// step, since exp(-0.9/60) is about 0.985 (:35).
func DefaultConfig() Config {
	return Config{GravityY: 600, Drag: 0.9, Iterations: 4, WindResponse: 2, Friction: 0.5}
}

type anchorBinding struct {
	i      int
	target *Anchor
	ox, oy float64
}

// Sim is a set of points and sticks. X and Y hold current positions and PX, PY
// the previous ones (velocity is (X-PX)/dt). They are valid for indices below
// Count; re-read them after AddPoint, which may grow them.
type Sim struct {
	Config Config

	X, Y, PX, PY []float64

	invMass []float64
	collide []bool

	stickA, stickB []int32
	stickLen       []float64
	stickStiff     []float64
	stickMode      []StickMode

	anchors []anchorBinding
}

// New returns an empty sim with room for capacity points.
func New(cfg Config, capacity int) *Sim {
	if capacity < 0 {
		capacity = 0
	}
	return &Sim{
		Config: cfg,
		X:      make([]float64, 0, capacity), Y: make([]float64, 0, capacity),
		PX: make([]float64, 0, capacity), PY: make([]float64, 0, capacity),
		invMass: make([]float64, 0, capacity), collide: make([]bool, 0, capacity),
	}
}

// Count is the number of points.
func (s *Sim) Count() int { return len(s.X) }

// StickCount is the number of sticks.
func (s *Sim) StickCount() int { return len(s.stickA) }

func finite(v float64) float64 {
	if v != v || v > maxFinite || v < -maxFinite {
		return 0
	}
	return v
}

const maxFinite = 1.7976931348623157e308

// PointOptions configures AddPoint. The zero value is a free point of mass 1
// that collides.
type PointOptions struct {
	Pinned bool
	// Mass of a free point; values at or below zero mean 1.
	Mass float64
	// NoCollide makes the point ignore [Env.Solid].
	NoCollide bool
}

// AddPoint adds a point at rest and returns its index.
func (s *Sim) AddPoint(x, y float64, o PointOptions) int {
	x, y = finite(x), finite(y)
	inv := 0.0
	if !o.Pinned {
		inv = 1
		if o.Mass > 0 {
			inv = 1 / o.Mass
		}
	}
	s.X, s.Y = append(s.X, x), append(s.Y, y)
	s.PX, s.PY = append(s.PX, x), append(s.PY, y)
	s.invMass = append(s.invMass, inv)
	s.collide = append(s.collide, !o.NoCollide)
	return len(s.X) - 1
}

// StickOptions configures AddStick.
type StickOptions struct {
	// Length is the rest length; zero or less means the current distance.
	Length float64
	// Stiffness is the fraction of the error corrected per pass, clamped to
	// 0..1; zero means 1.
	Stiffness float64
	Mode      StickMode
}

// AddStick joins points a and b and returns the stick index. It panics if a
// or b is not a valid point index.
func (s *Sim) AddStick(a, b int, o StickOptions) int {
	n := len(s.X)
	if a < 0 || a >= n || b < 0 || b >= n {
		panic("verlet: AddStick point index out of range")
	}
	length := o.Length
	if !(length > 0) {
		length = det.Hypot(s.X[b]-s.X[a], s.Y[b]-s.Y[a])
	}
	stiff := o.Stiffness
	if !(stiff > 0) || stiff > 1 {
		stiff = 1
	}
	s.stickA = append(s.stickA, int32(a))
	s.stickB = append(s.stickB, int32(b))
	s.stickLen = append(s.stickLen, length)
	s.stickStiff = append(s.stickStiff, stiff)
	s.stickMode = append(s.stickMode, o.Mode)
	return len(s.stickA) - 1
}

// SetStickLength changes a stick's rest length (negative values become 0).
func (s *Sim) SetStickLength(j int, length float64) {
	if !(length > 0) {
		length = 0
	}
	s.stickLen[j] = length
}

// StickLength returns a stick's rest length.
func (s *Sim) StickLength(j int) float64 { return s.stickLen[j] }

// Pin fixes point i where it is.
func (s *Sim) Pin(i int) { s.PinAt(i, s.X[i], s.Y[i]) }

// PinAt moves point i to (x, y) with no velocity and fixes it there.
func (s *Sim) PinAt(i int, x, y float64) {
	s.removeAnchors(i)
	s.invMass[i] = 0
	s.X[i], s.PX[i] = x, x
	s.Y[i], s.PY[i] = y, y
}

// removeAnchors drops every anchor binding for point i.
func (s *Sim) removeAnchors(i int) {
	k := 0
	for _, a := range s.anchors {
		if a.i != i {
			s.anchors[k] = a
			k++
		}
	}
	s.anchors = s.anchors[:k]
}

// Unpin releases a pinned or attached point with the given mass (at or below
// zero means 1).
func (s *Sim) Unpin(i int, mass float64) {
	if !(mass > 0) {
		mass = 1
	}
	s.invMass[i] = 1 / mass
	s.removeAnchors(i)
}

// Attach glues point i to a moving anchor: every step it is placed at the
// anchor plus (ox, oy).
func (s *Sim) Attach(i int, target *Anchor, ox, oy float64) {
	s.Unpin(i, 1)
	s.invMass[i] = 0
	s.anchors = append(s.anchors, anchorBinding{i, target, ox, oy})
	s.X[i], s.PX[i] = target.X+ox, target.X+ox
	s.Y[i], s.PY[i] = target.Y+oy, target.Y+oy
}

// Impulse adds a velocity (length/s) to a free point. dt is the step the sim
// runs at.
func (s *Sim) Impulse(i int, vx, vy, dt float64) {
	if s.invMass[i] == 0 {
		return
	}
	s.PX[i] -= float64(vx * dt)
	s.PY[i] -= float64(vy * dt)
}

// Disturb shoves every free point within radius of (x, y) by a velocity scaled
// by proximity: a body brushing through vines, an explosion, a gust.
func (s *Sim) Disturb(x, y, radius, vx, vy, dt float64) {
	r2 := float64(radius * radius)
	for i := range s.X {
		if s.invMass[i] == 0 {
			continue
		}
		dx, dy := s.X[i]-x, s.Y[i]-y
		d2 := float64(dx*dx) + float64(dy*dy)
		if d2 >= r2 {
			continue
		}
		k := float64((1 - d2/r2) * dt)
		s.PX[i] -= float64(vx * k)
		s.PY[i] -= float64(vy * k)
	}
}

// Velocity returns the velocity of point i in length/s for a step of dt.
func (s *Sim) Velocity(i int, dt float64) (vx, vy float64) {
	return (s.X[i] - s.PX[i]) / dt, (s.Y[i] - s.PY[i]) / dt
}

// Step advances the sim by dt seconds. A dt that is not positive and finite
// does nothing.
func (s *Sim) Step(dt float64, env Env) {
	if !(dt > 0) || dt > maxFinite {
		return
	}
	cfg := s.Config
	keep := det.Exp(-float64(cfg.Drag * dt))
	dt2 := float64(dt * dt)
	gx, gy := float64(cfg.GravityX*dt2), float64(cfg.GravityY*dt2)
	wr := 0.0
	if env.Wind != nil && cfg.WindResponse > 0 {
		// pixelcore uses the linear WindResponse*dt (verlet.js:196); the
		// exponential form stays below 1 for any dt.
		wr = 1 - det.Exp(-float64(cfg.WindResponse*dt))
	}

	for _, a := range s.anchors {
		x, y := a.target.X+a.ox, a.target.Y+a.oy
		s.X[a.i], s.PX[a.i] = x, x
		s.Y[a.i], s.PY[a.i] = y, y
	}

	for i := range s.X {
		if s.invMass[i] == 0 {
			continue
		}
		vx, vy := float64((s.X[i]-s.PX[i])*keep), float64((s.Y[i]-s.PY[i])*keep)
		if wr > 0 {
			wx, wy := env.Wind.WindAt(s.X[i], s.Y[i])
			vx += float64((float64(wx*dt) - vx) * wr)
			vy += float64((float64(wy*dt) - vy) * wr)
		}
		s.PX[i], s.PY[i] = s.X[i], s.Y[i]
		s.X[i] += vx + gx
		s.Y[i] += vy + gy
	}

	iters := cfg.Iterations
	if iters < 1 {
		iters = 1
	}
	for it := 0; it < iters; it++ {
		for j := range s.stickA {
			s.solveStick(j)
		}
	}

	if env.Solid != nil {
		s.collideSolids(env.Solid, 1-cfg.Friction)
	}
}

func (s *Sim) solveStick(j int) {
	a, b := s.stickA[j], s.stickB[j]
	wa, wb := s.invMass[a], s.invMass[b]
	wsum := wa + wb
	if wsum == 0 {
		return
	}
	dx, dy := s.X[b]-s.X[a], s.Y[b]-s.Y[a]
	d := det.Sqrt(float64(dx*dx) + float64(dy*dy))
	if d < 1e-6 {
		return
	}
	length := s.stickLen[j]
	switch s.stickMode[j] {
	case StickPull:
		if d <= length {
			return
		}
	case StickPush:
		if d >= length {
			return
		}
	}
	k := float64(s.stickStiff[j]*(d-length)) / float64(d*wsum)
	s.X[a] += float64(dx * k * wa)
	s.Y[a] += float64(dy * k * wa)
	s.X[b] -= float64(dx * k * wb)
	s.Y[b] -= float64(dy * k * wb)
}

// collideSolids is pixelcore's point-in-tile response (verlet.js:237-253),
// with the tile map replaced by a Solid.
func (s *Sim) collideSolids(solid Solid, keep float64) {
	for i := range s.X {
		if s.invMass[i] == 0 || !s.collide[i] || !solid.SolidAt(s.X[i], s.Y[i]) {
			continue
		}
		switch {
		case !solid.SolidAt(s.X[i], s.PY[i]): // came in vertically: rest, rub sideways
			s.Y[i] = s.PY[i]
			s.PX[i] = s.X[i] - float64((s.X[i]-s.PX[i])*keep)
		case !solid.SolidAt(s.PX[i], s.Y[i]): // came in horizontally
			s.X[i] = s.PX[i]
			s.PY[i] = s.Y[i] - float64((s.Y[i]-s.PY[i])*keep)
		default:
			s.X[i], s.Y[i] = s.PX[i], s.PY[i]
		}
	}
}
