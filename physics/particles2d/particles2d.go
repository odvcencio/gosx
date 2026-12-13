// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
//gosx:deterministic

// Package particles2d is a pooled, seeded CPU particle simulation in 2D.
//
// A Pool holds a fixed number of particles. Emit adds one, Step advances all of
// them by a caller-chosen dt, and Live returns the live particles for drawing.
// The package draws nothing and knows no colours or sizes: read Particle.Frac
// and Particle.Kind and map them to your own look.
//
// # Determinism
//
// The same seed, kinds, and sequence of Emit, Advance and Step calls (with the
// same dt values and the same Solid answers) give bit-identical particle state
// on every GoSX target. Random numbers come from m31labs.dev/gosx/rng, trig
// from det, and every float product that feeds a sum is rounded explicitly so a
// fused multiply-add cannot change the bits. Nothing iterates a map or starts a
// goroutine. A Pool is not safe for concurrent use.
//
// # Pool policy
//
// The pool never grows. When it is full, Emit drops the new particle and
// counts it in Dropped. Dropping the newest keeps every live particle alive
// until its own lifetime ends, so nothing pops out of view, and it keeps the
// storage order a pure function of the call sequence. Emit still draws its
// random numbers when it drops, so the random stream depends on the number of
// Emit calls and not on how full the pool was.
//
// # Units
//
// Positions, speeds, and accelerations use whatever units the caller likes;
// dt is in seconds. Angles are radians, 0 along +X, with +Y as the caller's
// "down". Nothing assumes 60 Hz.
package particles2d

import (
	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/rng"
)

// Solid reports whether the point (x, y) is inside something particles collide
// with, such as a tile map. Tile size and layout are the implementation's
// business. A nil Solid means "nothing collides".
type Solid interface{ SolidAt(x, y float64) bool }

// Collide selects how a particle reacts when it moves into a solid point.
// pixelcore: assets/engine/phys/particles.js, COLLIDE table.
type Collide uint8

// Collision reactions.
const (
	// CollideNone ignores Solid.
	CollideNone Collide = iota
	// CollideDie removes the particle on contact.
	CollideDie
	// CollideBounce reflects the particle with Bounce and Friction.
	CollideBounce
	// CollideStick freezes the particle in place until its life ends.
	CollideStick
)

// HitCap is the most contacts Hits holds per Step; further ones are dropped.
// pixelcore: HIT_CAP = 64 (particles.js).
const HitCap = 64

// Kind describes how one family of particles is born and moves. The zero
// value emits motionless particles that live zero seconds, so set Life.
type Kind struct {
	// Angle is the emission cone centre, radians; Spread is its full width.
	Angle, Spread float64
	// SpeedMin and SpeedMax bound the initial speed.
	SpeedMin, SpeedMax float64
	// LifeMin and LifeMax bound the lifetime in seconds.
	LifeMin, LifeMax float64
	// Gravity is acceleration along +Y per second squared.
	Gravity float64
	// Drag is the fraction of velocity lost per second (1/s).
	Drag float64
	// Wander is a sideways flutter acceleration, keyed by each particle's phase.
	// pixelcore: particles.js update(), `wander` (frequencies 5.3 and 4.1).
	Wander float64
	// AreaW and AreaH make the spawn point a box centred on the emit point.
	AreaW, AreaH float64
	// Inherit is the fraction of the emitter velocity added at birth.
	Inherit float64
	// Collide, Bounce and Friction control the reaction to Solid. Bounce is
	// the restitution; Friction is the tangential velocity lost per bounce, 0..1.
	Collide  Collide
	Bounce   float64
	Friction float64
	// Report lists this kind's contacts in Hits.
	Report bool
}

// Particle is one live particle. Treat the values returned by Live as read-only.
type Particle struct {
	X, Y, VX, VY float64
	// Age and Life are in seconds; Phase is a per-particle random value in [0, 1).
	Age, Life, Phase float64
	// Kind indexes the kinds given to NewPool.
	Kind uint16
	// Stuck is set once a CollideStick particle has landed.
	Stuck bool
}

// Frac is the particle's progress through its life, 0 at birth and 1 at death.
func (p *Particle) Frac() float64 {
	if !(p.Life > 0) {
		return 1
	}
	return det.Min(1, p.Age/p.Life)
}

// Hit is one contact recorded for a kind with Report set.
type Hit struct {
	X, Y  float64
	Kind  uint16
	What  Collide // CollideDie, CollideBounce or CollideStick
	Speed float64
}

// Emitter is a continuous source. The caller owns it and moves it by writing
// X and Y; Pool.Advance emits Rate particles per second from it.
type Emitter struct {
	Kind   int
	X, Y   float64
	VX, VY float64 // emitter velocity, scaled by Kind.Inherit
	Rate   float64 // particles per second
	Active bool
	acc    float64
}

// Pool is the fixed-size particle pool.
type Pool struct {
	kinds   []Kind
	parts   []Particle
	count   int
	rnd     rng.Rand
	dropped uint64
	hits    [HitCap]Hit
	nhits   int
}

// NewPool makes a pool of capacity particles (negative means zero) that draws
// randomness from seed. It copies kinds; this is the only allocation the pool
// makes.
func NewPool(capacity int, seed uint64, kinds ...Kind) *Pool {
	if capacity < 0 {
		capacity = 0
	}
	return &Pool{
		kinds: append([]Kind(nil), kinds...),
		parts: make([]Particle, capacity),
		rnd:   *rng.New(seed),
	}
}

// Cap is the pool capacity.
func (p *Pool) Cap() int { return len(p.parts) }

// Len is the number of live particles.
func (p *Pool) Len() int { return p.count }

// Dropped counts emits refused because the pool was full.
func (p *Pool) Dropped() uint64 { return p.dropped }

// Reset kills every particle and clears Dropped and Hits. It keeps the random
// stream where it is; build a new Pool to restart a seed.
func (p *Pool) Reset() {
	p.count, p.dropped, p.nhits = 0, 0, 0
}

// Live is a view of the live particles, valid until the next Emit or Step.
// It allocates nothing. Do not append to it or keep it across calls.
func (p *Pool) Live() []Particle { return p.parts[:p.count] }

// Hits lists the contacts of the last Step for kinds with Report set, at most
// HitCap. The slice is valid until the next Step.
func (p *Pool) Hits() []Hit { return p.hits[:p.nhits] }

// Emit adds one particle of kind at (x, y) using the kind's own cone. It
// reports whether the particle was added (false if the pool was full or kind is
// out of range).
func (p *Pool) Emit(kind int, x, y float64) bool {
	if kind < 0 || kind >= len(p.kinds) {
		return false
	}
	k := &p.kinds[kind]
	return p.spawn(kind, x, y, 0, 0, k.Angle, k.Spread)
}

// EmitDir is Emit with the cone centre and width overridden, and a base
// velocity (vx, vy) that is scaled by the kind's Inherit.
func (p *Pool) EmitDir(kind int, x, y, angle, spread, vx, vy float64) bool {
	if kind < 0 || kind >= len(p.kinds) {
		return false
	}
	return p.spawn(kind, x, y, vx, vy, angle, spread)
}

// Burst emits n particles of kind at (x, y) and returns how many fit.
func (p *Pool) Burst(kind int, x, y float64, n int) int {
	added := 0
	for i := 0; i < n; i++ {
		if p.Emit(kind, x, y) {
			added++
		}
	}
	return added
}

// spawn draws six numbers per call in a fixed order, as pixelcore does
// (particles.js spawn()), whether or not the particle fits.
func (p *Pool) spawn(kind int, x, y, bvx, bvy, angle, spread float64) bool {
	r0, r1, r2, r3, r4, r5 := p.rnd.Float64(), p.rnd.Float64(), p.rnd.Float64(),
		p.rnd.Float64(), p.rnd.Float64(), p.rnd.Float64()
	if p.count >= len(p.parts) {
		p.dropped++
		return false
	}
	k := &p.kinds[kind]
	a := angle + float64((r0-.5)*spread)
	s := k.SpeedMin + float64((k.SpeedMax-k.SpeedMin)*r1)
	sn, cs := det.Sincos(a)
	p.parts[p.count] = Particle{
		X:     x + float64((r2-.5)*k.AreaW),
		Y:     y + float64((r3-.5)*k.AreaH),
		VX:    float64(cs*s) + float64(bvx*k.Inherit),
		VY:    float64(sn*s) + float64(bvy*k.Inherit),
		Life:  k.LifeMin + float64((k.LifeMax-k.LifeMin)*r4),
		Phase: r5,
		Kind:  uint16(kind),
	}
	p.count++
	return true
}

// Advance emits the particles an emitter owes after dt seconds. It is a no-op
// for an inactive emitter or a nonpositive rate.
func (p *Pool) Advance(e *Emitter, dt float64) {
	if !e.Active || !(e.Rate > 0) || !(dt > 0) {
		return
	}
	e.acc += float64(e.Rate * dt)
	if det.IsNaN(e.acc) || det.IsInf(e.acc, 0) {
		// An overflowing rate*dt has no finite emission count; drop the
		// debt instead of looping on a counter that cannot decrease.
		e.acc = 0
		return
	}
	n := det.Floor(e.acc)
	if n < 1 {
		return
	}
	e.acc -= n
	if e.Kind < 0 || e.Kind >= len(p.kinds) {
		return // EmitDir would refuse each one without drawing or counting
	}
	// Spawn only what can fit. The rest would all drop (the pool stays
	// full for the whole call), so count them and fast-forward the RNG by
	// the six draws each spawn performs, preserving the documented stream
	// progression in bounded work.
	free := float64(len(p.parts) - p.count)
	if free < 0 {
		free = 0
	}
	spawn := n
	if spawn > free {
		spawn = free
	}
	for i := 0.0; i < spawn; i++ {
		p.EmitDir(e.Kind, e.X, e.Y, p.angleOf(e.Kind), p.spreadOf(e.Kind), e.VX, e.VY)
	}
	if excess := n - spawn; excess > 0 {
		if excess > 1.8e19 {
			p.dropped = ^uint64(0)
			return
		}
		count := uint64(excess)
		if ^uint64(0)-p.dropped < count {
			p.dropped = ^uint64(0)
		} else {
			p.dropped += count
		}
		p.rnd.Skip(count * 6)
	}
}

func (p *Pool) angleOf(kind int) float64 {
	if kind < 0 || kind >= len(p.kinds) {
		return 0
	}
	return p.kinds[kind].Angle
}

func (p *Pool) spreadOf(kind int) float64 {
	if kind < 0 || kind >= len(p.kinds) {
		return 0
	}
	return p.kinds[kind].Spread
}

// Step advances every live particle by dt seconds: gravity, drag, wander, then
// movement and collision against solid (which may be nil). Particles whose age
// reaches their life are removed by moving the last live particle into the
// gap, so storage order is deterministic but not birth order.
func (p *Pool) Step(dt float64, solid Solid) {
	p.nhits = 0
	if !(dt > 0) {
		return
	}
	for i := 0; i < p.count; i++ {
		q := &p.parts[i]
		age := q.Age + dt
		if age >= q.Life {
			p.count--
			p.parts[i] = p.parts[p.count]
			i--
			continue
		}
		q.Age = age
		if q.Stuck {
			continue
		}
		k := &p.kinds[q.Kind]
		vx, vy := q.VX, q.VY
		vy += float64(k.Gravity * dt)
		if k.Drag > 0 {
			keep := det.Max(0, 1-float64(k.Drag*dt))
			vx = float64(vx * keep)
			vy = float64(vy * keep)
		}
		if k.Wander > 0 {
			// Two incommensurate sines keyed by phase (particles.js: 5.3, 4.1, 1.7, 0.6).
			ph := float64(q.Phase * (2 * det.Pi))
			vx += float64(float64(det.Sin(float64(age*5.3)+ph)*k.Wander) * dt)
			vy += float64(float64(float64(det.Cos(float64(age*4.1)+float64(ph*1.7))*k.Wander)*dt) * .6)
		}
		nx, ny := q.X+float64(vx*dt), q.Y+float64(vy*dt)
		if solid != nil && k.Collide != CollideNone && solid.SolidAt(nx, ny) {
			if k.Report {
				p.hit(q, k.Collide, nx, ny, vx, vy)
			}
			switch k.Collide {
			case CollideDie:
				p.count--
				p.parts[i] = p.parts[p.count]
				i--
				continue
			case CollideStick:
				q.Stuck, q.VX, q.VY = true, 0, 0
				continue
			}
			keep := 1 - k.Friction
			if !solid.SolidAt(nx, q.Y) {
				vy = -float64(vy * k.Bounce)
				vx = float64(vx * keep)
				ny = q.Y
			} else if !solid.SolidAt(q.X, ny) {
				vx = -float64(vx * k.Bounce)
				vy = float64(vy * keep)
				nx = q.X
			} else {
				vx = -float64(vx * k.Bounce)
				vy = -float64(vy * k.Bounce)
				nx, ny = q.X, q.Y
			}
		}
		q.VX, q.VY, q.X, q.Y = vx, vy, nx, ny
	}
}

func (p *Pool) hit(q *Particle, what Collide, x, y, vx, vy float64) {
	if p.nhits >= HitCap {
		return
	}
	p.hits[p.nhits] = Hit{X: x, Y: y, Kind: q.Kind, What: what,
		Speed: det.Sqrt(float64(vx*vx) + float64(vy*vy))}
	p.nhits++
}
