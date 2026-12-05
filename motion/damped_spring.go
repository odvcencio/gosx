// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
//gosx:deterministic

package motion

import "m31labs.dev/gosx/det"

// SpringParams describes a closed-form spring: Frequency in Hz and
// DampingRatio (0 oscillates forever, 1 is critical, >1 is overdamped).
type SpringParams struct{ Frequency, DampingRatio float64 }

// DampedSpring is a stateful scalar spring. A step is exact while its target
// and parameters stay constant. Position and Velocity can be saved directly.
// Unlike Spring, it does not sample a timeline or use an internal timestep.
type DampedSpring struct{ Position, Velocity float64 }

func validDampedStep(p SpringParams, dt float64) bool {
	return p.Frequency > 0 && dt > 0 && !det.IsInf(dt, 0) && !det.IsInf(p.Frequency, 0) && !det.IsNaN(p.DampingRatio) && !det.IsInf(p.DampingRatio, 0)
}

// Limits of the closed form. Below minSpringFrequency a spring has no usable
// restoring force and drifts at its velocity. Above maxSpringFrequency it
// reaches its target within any step and stops there. maxSpringDamping bounds
// the damping ratio, so that its square stays finite. settledDecay is an
// exponent past which exp underflows to zero.
const (
	minSpringFrequency = 1e-12
	maxSpringFrequency = 1e12
	maxSpringDamping   = 1e8
	settledDecay       = 745
	criticalBand       = 1e-8
)

func integrateDamped(y, v float64, p SpringParams, dt float64) (float64, float64) {
	if !validDampedStep(p, dt) {
		return y, v
	}
	if p.Frequency < minSpringFrequency {
		return y + float64(v*dt), v
	}
	if p.Frequency > maxSpringFrequency {
		return 0, 0
	}
	w, z := float64((2*det.Pi)*p.Frequency), det.Min(maxSpringDamping, det.Max(0, p.DampingRatio))
	if det.Abs(z-1) < criticalBand {
		if w*dt > settledDecay {
			return 0, 0
		}
		e := det.Exp(float64(-w * dt))
		k := v + float64(w*y)
		return float64(e * (y + float64(k*dt))), float64(e * (v - float64(w*k*dt)))
	}
	if z < 1 {
		a := float64(z * w)
		if a*dt > settledDecay {
			return 0, 0
		}
		wd := float64(w * det.Sqrt(1-float64(z*z)))
		e := det.Exp(float64(-a * dt))
		c, s := det.Cos(float64(wd*dt)), det.Sin(float64(wd*dt))
		ny := float64(e * (float64(y*c) + float64(((v+float64(a*y))/wd)*s)))
		nv := float64(e * (float64(v*c) - float64(((float64(a*v)+float64(w*w*y))/wd)*s)))
		return ny, nv
	}
	// Overdamped. The roots come from their stable forms: r1 is the slow root,
	// and r1*r2 = w*w, so neither suffers cancellation for z near 1 or huge z.
	q := det.Sqrt(float64(z*z) - 1)
	r2 := -float64(w * (z + q))
	r1 := -w / (z + q)
	if -r1*dt > settledDecay {
		return 0, 0
	}
	c1 := (v - float64(r2*y)) / (r1 - r2)
	c2 := y - c1
	e1, e2 := det.Exp(float64(r1*dt)), det.Exp(float64(r2*dt))
	return float64(c1*e1) + float64(c2*e2), float64(c1*r1*e1) + float64(c2*r2*e2)
}

// Step advances by dt seconds toward target, returning the new position.
// Nonpositive frequency or dt leaves the state unchanged; negative damping
// is treated as zero and damping above 1e8 is clamped to it. A frequency below
// 1e-12 Hz moves the spring at its velocity; one above 1e12 Hz puts it on the
// target with no velocity. A step long enough for the motion to decay beyond
// double precision does the same. Pass the runtime's configured step in seconds.
func (s *DampedSpring) Step(target float64, p SpringParams, dt float64) float64 {
	if !validDampedStep(p, dt) {
		return s.Position
	}
	y, v := integrateDamped(s.Position-target, s.Velocity, p, dt)
	s.Position, s.Velocity = target+y, v
	return s.Position
}

// Kick adds an instantaneous velocity impulse, in position units per second.
func (s *DampedSpring) Kick(dv float64) { s.Velocity += dv }

// Set moves to position and clears velocity.
func (s *DampedSpring) Set(position float64) { s.Position, s.Velocity = position, 0 }

// DampedSpring2 is a pair of scalar springs with common parameters.
type DampedSpring2 struct{ X, Y DampedSpring }

// Step advances both axes and returns their new positions.
func (s *DampedSpring2) Step(x, y float64, p SpringParams, dt float64) (float64, float64) {
	return s.X.Step(x, p, dt), s.Y.Step(y, p, dt)
}

// Kick adds a velocity impulse on each axis.
func (s *DampedSpring2) Kick(x, y float64) { s.X.Kick(x); s.Y.Kick(y) }

// AngleSpring follows angles in radians along the shortest arc while retaining
// a continuous, unwrapped Position. An exact half-turn keeps its input sign.
type AngleSpring struct{ DampedSpring }

// Step advances toward the nearest equivalent of target.
func (s *AngleSpring) Step(target float64, p SpringParams, dt float64) float64 {
	if !validDampedStep(p, dt) {
		return s.Position
	}
	d := det.Mod(s.Position-target, 2*det.Pi)
	if d > det.Pi {
		d -= 2 * det.Pi
	} else if d < -det.Pi {
		d += 2 * det.Pi
	}
	y, v := integrateDamped(d, s.Velocity, p, dt)
	s.Position += y - d
	s.Velocity = v
	return s.Position
}

// SpringBank is an allocation-free step over a caller-owned slice of scalar
// springs. Float64 state preserves the step-size property for every member.
type SpringBank []DampedSpring

// Step advances all members toward their corresponding targets. It panics on
// a length mismatch before changing any state.
func (b SpringBank) Step(targets []float64, p SpringParams, dt float64) {
	if len(b) != len(targets) {
		panic("motion: spring bank target length mismatch")
	}
	for i := range b {
		b[i].Step(targets[i], p, dt)
	}
}

// StepTo advances all members toward one shared target.
func (b SpringBank) StepTo(target float64, p SpringParams, dt float64) {
	for i := range b {
		b[i].Step(target, p, dt)
	}
}
