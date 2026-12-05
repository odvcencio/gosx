// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package verlet

import "m31labs.dev/gosx/det"

// Pendulum is a body swinging on a line, integrated in polar form around the
// anchor with velocity Verlet (energy error O(dt^2), verlet.js:431-528). A
// kinematic body cannot be a verlet point because it must move through its
// own collision code; the controller moves it to (X, Y) each tick.
type Pendulum struct {
	// AX, AY is the anchor; Len the rope length.
	AX, AY, Len float64
	// Theta is the angle from straight down, positive toward +X (radians).
	Theta float64
	// Omega is the angular velocity (rad/s).
	Omega float64
}

// Attach hangs a body at (bx, by) moving at (vx, vy) from anchor (ax, ay).
// The rope length becomes the current distance (at least 1) and only the
// tangential part of the velocity survives.
func (p *Pendulum) Attach(ax, ay, bx, by, vx, vy float64) {
	dx, dy := bx-ax, by-ay
	p.AX, p.AY = ax, ay
	p.Len = det.Max(1, det.Hypot(dx, dy))
	p.Theta = det.Atan2(dx, dy)
	s, c := det.Sincos(p.Theta)
	p.Omega = (float64(vx*c) - float64(vy*s)) / p.Len
}

// Step advances the swing by dt. gravity is the acceleration toward +Y.
// tangential is extra tangential acceleration (positive toward +Theta, for
// pumping) and damping the fraction of angular velocity lost per second. It
// does nothing when dt is not positive or Len is not positive.
func (p *Pendulum) Step(dt, gravity, tangential, damping float64) {
	if !(dt > 0) || !(p.Len > 0) {
		return
	}
	a0 := (float64(-gravity*det.Sin(p.Theta)) + tangential) / p.Len
	half := p.Omega + float64(a0*dt*0.5)
	p.Theta += float64(half * dt)
	a1 := (float64(-gravity*det.Sin(p.Theta)) + tangential) / p.Len
	p.Omega = half + float64(a1*dt*0.5)
	if damping > 0 {
		p.Omega = float64(p.Omega * det.Max(0, 1-float64(damping*dt)))
	}
}

// Reel changes the rope length by delta (negative reels in), clamped to
// [min, max], conserving angular momentum so reeling in speeds the swing up.
// It returns the new length.
func (p *Pendulum) Reel(delta, min, max float64) float64 {
	next := det.Min(max, det.Max(min, p.Len+delta))
	if next != p.Len && next > 0 {
		r := p.Len / next
		p.Omega = float64(p.Omega * float64(r*r))
		p.Len = next
	}
	return p.Len
}

// X is the body's x position.
func (p *Pendulum) X() float64 { return p.AX + float64(p.Len*det.Sin(p.Theta)) }

// Y is the body's y position.
func (p *Pendulum) Y() float64 { return p.AY + float64(p.Len*det.Cos(p.Theta)) }

// VX is the body's x velocity.
func (p *Pendulum) VX() float64 { return float64(float64(p.Len*p.Omega) * det.Cos(p.Theta)) }

// VY is the body's y velocity.
func (p *Pendulum) VY() float64 { return -float64(float64(p.Len*p.Omega) * det.Sin(p.Theta)) }

// Energy is the mechanical energy per unit mass (kinetic plus potential,
// potential zero at the anchor's height).
func (p *Pendulum) Energy(gravity float64) float64 {
	v := float64(p.Len * p.Omega)
	return float64(0.5*v*v) - float64(float64(gravity*p.Len)*det.Cos(p.Theta))
}

// Body is a free point with explicit velocity, for [ConstrainDistance].
type Body struct{ X, Y, VX, VY float64 }

// ConstrainDistance is the pull bond: if body is further than maxLen from
// (ax, ay) it moves back onto the circle and loses its outward velocity. It
// reports whether the rope is taut.
func ConstrainDistance(b *Body, ax, ay, maxLen float64) bool {
	dx, dy := b.X-ax, b.Y-ay
	d := det.Hypot(dx, dy)
	if d <= maxLen || d < 1e-6 {
		return false
	}
	nx, ny := dx/d, dy/d
	b.X = ax + float64(nx*maxLen)
	b.Y = ay + float64(ny*maxLen)
	if vr := float64(b.VX*nx) + float64(b.VY*ny); vr > 0 {
		b.VX -= float64(nx * vr)
		b.VY -= float64(ny * vr)
	}
	return true
}
