// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package verlet

import "m31labs.dev/gosx/det"

// ChainConfig sets the forces of a [Chain]. The zero value has no forces, no
// drag, one constraint pass and no stretch limit.
type ChainConfig struct {
	GravityX, GravityY float64
	// Drag is the velocity lost per second (1/s).
	Drag float64
	// Wind is how strongly points take on the wind velocity (1/s).
	Wind float64
	// Iterations is the constraint passes per step; below 1 means 1.
	Iterations int
	// MaxStretch is a hard limit on segment length as a multiple of rest
	// length. Values below 1 disable it.
	MaxStretch float64
	// Pose is the rest-pose spring stiffness (1/s); 0 is a free rope.
	Pose float64
	// PoseTip is the stiffness at the tip as a fraction of Pose.
	PoseTip float64
	// Radius is added to the y of each collision probe, so a point rests
	// Radius above a floor.
	Radius float64
	// Bounce is the vertical velocity kept after landing on a solid, 0..1.
	Bounce float64
}

// DefaultChainConfig returns pixelcore's defaults (chain.js:30-38): gravity
// 300, drag 3, wind 2, 2 passes, max stretch 1.1, pose tip 0.35.
func DefaultChainConfig() ChainConfig {
	return ChainConfig{GravityY: 300, Drag: 3, Wind: 2, Iterations: 2, MaxStretch: 1.1, PoseTip: 0.35}
}

// Chain is a one-way chain for secondary motion: capes, tails, antennae,
// tentacles, hair. It is pulled by its anchor (point 0) and never pulls back.
// X and Y are positions and PX, PY previous positions; they are fixed-size and
// safe to read directly.
type Chain struct {
	Config ChainConfig

	X, Y, PX, PY []float64
	// Len[i] is the rest length between point i and i+1.
	Len []float64
	// RestX, RestY is the rest pose, as offsets from the anchor.
	RestX, RestY []float64
	// Total is the sum of rest lengths.
	Total float64
}

// NewChain returns a chain of n points (at least 2) with equal segments,
// hanging straight down from the origin.
func NewChain(n int, segLen float64, cfg ChainConfig) *Chain {
	if n < 2 {
		n = 2
	}
	lengths := make([]float64, n-1)
	for i := range lengths {
		lengths[i] = segLen
	}
	return NewChainLengths(lengths, cfg)
}

// NewChainLengths returns a chain with len(lengths)+1 points, one rest length
// per segment (non-positive or non-finite values become 0), hanging straight
// down from the origin. At least one length is required.
func NewChainLengths(lengths []float64, cfg ChainConfig) *Chain {
	if len(lengths) < 1 {
		lengths = []float64{0}
	}
	n := len(lengths) + 1
	c := &Chain{
		Config: cfg,
		X:      make([]float64, n), Y: make([]float64, n),
		PX: make([]float64, n), PY: make([]float64, n),
		Len:   make([]float64, n-1),
		RestX: make([]float64, n), RestY: make([]float64, n),
	}
	for i, l := range lengths {
		l = finite(l)
		if l < 0 {
			l = 0
		}
		c.Len[i] = l
		c.Total += l
	}
	c.Reset(0, 0, 0, 1)
	c.SetRestDir(0, 1)
	return c
}

// Count is the number of points.
func (c *Chain) Count() int { return len(c.X) }

func unit(dx, dy float64) (float64, float64) {
	d := det.Sqrt(float64(dx*dx) + float64(dy*dy))
	if d == 0 || d != d || d > maxFinite {
		return 0, 1
	}
	return dx / d, dy / d
}

// Reset lays the chain straight from the anchor along (dx, dy) and stops it.
func (c *Chain) Reset(ax, ay, dx, dy float64) {
	dx, dy = unit(dx, dy)
	c.X[0], c.PX[0], c.Y[0], c.PY[0] = ax, ax, ay, ay
	for i := 1; i < len(c.X); i++ {
		x := c.X[i-1] + float64(dx*c.Len[i-1])
		y := c.Y[i-1] + float64(dy*c.Len[i-1])
		c.X[i], c.PX[i], c.Y[i], c.PY[i] = x, x, y, y
	}
}

// Shift translates the whole chain (teleports, room changes) without adding
// velocity.
func (c *Chain) Shift(dx, dy float64) {
	for i := range c.X {
		c.X[i] += dx
		c.PX[i] += dx
		c.Y[i] += dy
		c.PY[i] += dy
	}
}

// SetRestDir sets the rest pose to a straight line along (dx, dy).
func (c *Chain) SetRestDir(dx, dy float64) {
	dx, dy = unit(dx, dy)
	c.RestX[0], c.RestY[0] = 0, 0
	for i := 1; i < len(c.X); i++ {
		c.RestX[i] = c.RestX[i-1] + float64(dx*c.Len[i-1])
		c.RestY[i] = c.RestY[i-1] + float64(dy*c.Len[i-1])
	}
}

// SetRestCurl sets the rest pose to a curl: the first segment leaves the
// anchor at angle (radians, atan2 convention) and every further segment turns
// by curl radians.
func (c *Chain) SetRestCurl(angle, curl float64) {
	c.RestX[0], c.RestY[0] = 0, 0
	a := angle
	for i := 1; i < len(c.X); i++ {
		s, co := det.Sincos(a)
		c.RestX[i] = c.RestX[i-1] + float64(co*c.Len[i-1])
		c.RestY[i] = c.RestY[i-1] + float64(s*c.Len[i-1])
		a += curl
	}
}

// relax pulls each point to its rest distance from its parent, root to tip
// (chain.js:93-102).
func (c *Chain) relax() {
	x, y := c.X, c.Y
	for i := 1; i < len(x); i++ {
		dx, dy := x[i]-x[i-1], y[i]-y[i-1]
		d := det.Sqrt(float64(dx*dx) + float64(dy*dy))
		if d < 1e-6 {
			x[i], y[i] = x[i-1], y[i-1]+c.Len[i-1]
			continue
		}
		k := c.Len[i-1] / d
		x[i], y[i] = x[i-1]+float64(dx*k), y[i-1]+float64(dy*k)
	}
}

// Step advances the chain by dt with the anchor at (ax, ay): inertia, gravity,
// wind, drag, an optional rest-pose spring, root-to-tip distance constraints,
// optional solid collision and the stretch limit (chain.js:128-187). The
// anchor's motion alone makes the chain trail and overshoot. A dt that is not
// positive does nothing.
//
// Use the same fixed dt in seconds on every tick. For example, split a 250 ms
// frame into 15 steps of 1/60 s and interpolate the anchor for each step.
// Tests cover a moving anchor at 60, 120 and 240 Hz without external forces.
// Check stretch and stability with your own forces and iteration count.
func (c *Chain) Step(dt, ax, ay float64, env Env) {
	if !(dt > 0) || dt > maxFinite {
		return
	}
	cfg := c.Config
	n := len(c.X)
	x, y, px, py := c.X, c.Y, c.PX, c.PY
	keep := det.Exp(-float64(cfg.Drag * dt))
	dt2 := float64(dt * dt)
	gdx, gdy := float64(cfg.GravityX*dt2), float64(cfg.GravityY*dt2)
	windK := 1 - det.Exp(-float64(cfg.Wind*dt))

	x[0], y[0], px[0], py[0] = ax, ay, ax, ay
	for i := 1; i < n; i++ {
		vx, vy := float64((x[i]-px[i])*keep), float64((y[i]-py[i])*keep)
		if env.Wind != nil {
			wx, wy := env.Wind.WindAt(x[i], y[i])
			if wx != 0 || wy != 0 {
				vx += float64((float64(wx*dt) - vx) * windK)
				vy += float64((float64(wy*dt) - vy) * windK)
			}
		}
		px[i], py[i] = x[i], y[i]
		x[i] += vx + gdx
		y[i] += vy + gdy
	}

	if cfg.Pose > 0 {
		// Weaker toward the tip so the end stays loose (chain.js:152-161).
		inv := 0.0
		if n > 2 {
			inv = 1 / float64(n-2)
		}
		for i := 1; i < n; i++ {
			fall := 1 + float64((cfg.PoseTip-1)*float64(float64(i-1)*inv))
			k := 1 - det.Exp(-float64(float64(cfg.Pose*fall)*dt))
			x[i] += float64((ax + c.RestX[i] - x[i]) * k)
			y[i] += float64((ay + c.RestY[i] - y[i]) * k)
		}
	}

	iters := cfg.Iterations
	if iters < 1 {
		iters = 1
	}
	for it := 0; it < iters; it++ {
		c.relax()
	}

	if env.Solid != nil {
		c.collide(env.Solid)
		c.relaxSolid(env.Solid)
	}

	if cfg.MaxStretch >= 1 {
		for i := 1; i < n; i++ {
			dx, dy := x[i]-x[i-1], y[i]-y[i-1]
			d := det.Sqrt(float64(dx*dx) + float64(dy*dy))
			m := float64(c.Len[i-1] * cfg.MaxStretch)
			if d > m {
				k := m / d
				x[i], y[i] = x[i-1]+float64(dx*k), y[i-1]+float64(dy*k)
			}
		}
	}
}

// collide tries the previous position per axis (slide), then sticks to the
// previous point (chain.js:165-175). pixelcore's bounce line there,
// py = oy + (oy - py)*bounce, is always zero because oy is py; here the
// vertical velocity at impact is reflected and scaled by Bounce.
func (c *Chain) collide(solid Solid) {
	r, bounce := c.Config.Radius, c.Config.Bounce
	for i := 1; i < len(c.X); i++ {
		if !solid.SolidAt(c.X[i], c.Y[i]+r) {
			continue
		}
		ox, oy := c.PX[i], c.PY[i]
		switch {
		case !solid.SolidAt(c.X[i], oy+r):
			vy := c.Y[i] - oy
			c.Y[i] = oy
			c.PY[i] = oy + float64(vy*bounce)
		case !solid.SolidAt(ox, c.Y[i]+r):
			c.X[i], c.PX[i] = ox, ox
		default:
			c.X[i], c.Y[i] = ox, oy
		}
	}
}

// slideSteps is how many rotations relaxSolid tries on each side.
const slideSteps = 8

// slideTable holds cos and sin of k*pi/slideSteps for k = 1..slideSteps.
var slideTable = func() (t [slideSteps][2]float64) {
	for k := range t {
		s, co := det.Sincos(float64(k+1) * pi / slideSteps)
		t[k] = [2]float64{co, s}
	}
	return
}()

// relaxSolid is relax for a chain next to solids. pixelcore runs a plain relax
// after collision (chain.js:175), which pulls a point hanging above a floor
// straight back into it. Here a child whose rest-length position is solid is
// rotated about its parent, trying +/-22.5 degree steps (toward its previous
// side first) up to 180 degrees, and takes the first free position. If none
// is free it keeps the plain relax position.
func (c *Chain) relaxSolid(solid Solid) {
	x, y, r := c.X, c.Y, c.Config.Radius
	for i := 1; i < len(x); i++ {
		dx, dy := x[i]-x[i-1], y[i]-y[i-1]
		d := det.Sqrt(float64(dx*dx) + float64(dy*dy))
		ux, uy := 0.0, 1.0
		if d >= 1e-6 {
			ux, uy = dx/d, dy/d
		}
		l := c.Len[i-1]
		tx, ty := x[i-1]+float64(ux*l), y[i-1]+float64(uy*l)
		if solid.SolidAt(tx, ty+r) {
			side := 1.0
			if float64(ux*(c.PY[i]-y[i-1]))-float64(uy*(c.PX[i]-x[i-1])) < 0 {
				side = -1
			}
			for k := 0; k < slideSteps; k++ {
				co, sn := slideTable[k][0], slideTable[k][1]
				for s := 0; s < 2; s++ {
					sg := side
					if s == 1 {
						sg = -side
					}
					rx := float64(ux*co) - float64(uy*float64(sg*sn))
					ry := float64(ux*float64(sg*sn)) + float64(uy*co)
					qx, qy := x[i-1]+float64(rx*l), y[i-1]+float64(ry*l)
					if !solid.SolidAt(qx, qy+r) {
						tx, ty = qx, qy
						k = slideSteps
						break
					}
				}
			}
		}
		x[i], y[i] = tx, ty
	}
}

// Follow is the follow-the-leader step: the root goes to (ax, ay) and every
// point is dragged to its rest distance from the one before, with no inertia
// and no gravity (worms, eels, tails that trace the body's path). maxBend
// limits the angle between consecutive segments in radians; zero or at least
// pi means no limit (chain.js:196-214).
func (c *Chain) Follow(ax, ay, maxBend float64) {
	n := len(c.X)
	copy(c.PX, c.X)
	copy(c.PY, c.Y)
	c.X[0], c.Y[0] = ax, ay
	c.relax()
	if maxBend <= 0 || maxBend >= pi || n <= 2 {
		return
	}
	x, y := c.X, c.Y
	pa := det.Atan2(y[1]-y[0], x[1]-x[0])
	for i := 1; i < n-1; i++ {
		a := det.Atan2(y[i+1]-y[i], x[i+1]-x[i])
		d := a - pa
		for d > pi {
			d -= 2 * pi
		}
		for d < -pi {
			d += 2 * pi
		}
		if d > maxBend {
			a = pa + maxBend
		} else if d < -maxBend {
			a = pa - maxBend
		}
		s, co := det.Sincos(a)
		x[i+1] = x[i] + float64(co*c.Len[i])
		y[i+1] = y[i] + float64(s*c.Len[i])
		pa = a
	}
}

const pi = 3.141592653589793

// Impulse adds a velocity to every free point, scaled from rootScale at the
// first free point to 1 at the tip: gusts, hits, a cape thrown forward by a
// sudden stop. dt is the step the chain runs at.
func (c *Chain) Impulse(vx, vy, dt, rootScale float64) {
	n := len(c.X)
	inv := 0.0
	if n > 2 {
		inv = 1 / float64(n-2)
	}
	for i := 1; i < n; i++ {
		k := rootScale + float64((1-rootScale)*float64(float64(i-1)*inv))
		c.PX[i] -= float64(float64(vx*dt) * k)
		c.PY[i] -= float64(float64(vy*dt) * k)
	}
}

// Pull moves point i toward (tx, ty) by fraction k (0..1): "pin a particle
// to a target" IK for a tentacle tip or a pointing tail.
func (c *Chain) Pull(i int, tx, ty, k float64) {
	c.X[i] += float64((tx - c.X[i]) * k)
	c.Y[i] += float64((ty - c.Y[i]) * k)
}

// Points appends the points as x0, y0, x1, y1, ... to dst[:0], offset by
// (ox, oy) and interpolated between previous (alpha 0) and current (alpha 1)
// positions, and returns the result. It does not allocate when dst has room
// for 2*Count() values.
func (c *Chain) Points(dst []float64, ox, oy, alpha float64) []float64 {
	dst = dst[:0]
	for i := range c.X {
		dst = append(dst,
			c.PX[i]+float64((c.X[i]-c.PX[i])*alpha)+ox,
			c.PY[i]+float64((c.Y[i]-c.PY[i])*alpha)+oy)
	}
	return dst
}

// Angle returns the angle in radians of the segment ending at point i
// (i >= 1).
func (c *Chain) Angle(i int) float64 {
	return det.Atan2(c.Y[i]-c.Y[i-1], c.X[i]-c.X[i-1])
}
