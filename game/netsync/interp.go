package netsync

import (
	"errors"
	"math"
)

// ChannelKind selects how Interpolator blends a contiguous span of float32
// values inside each entity record.
type ChannelKind uint8

const (
	// ChannelLinear blends 1 float32 linearly.
	ChannelLinear ChannelKind = iota
	// ChannelYaw blends 1 yaw angle (radians) along the shortest wrapped arc.
	ChannelYaw
	// ChannelQuat blends a 4-float32 quaternion [x, y, z, w] via shortest-
	// hemisphere spherical linear interpolation (slerp).
	ChannelQuat
	// ChannelHermitePos blends a 6-float32 [x, y, z, vx, vy, vz] position +
	// velocity span using cubic Hermite position interpolation.
	ChannelHermitePos
)

func (k ChannelKind) width() int {
	switch k {
	case ChannelLinear, ChannelYaw:
		return 1
	case ChannelQuat:
		return 4
	case ChannelHermitePos:
		return 6
	default:
		return 0
	}
}

// Interpolator buffers authoritative values of remote entities by tick and
// samples them between ticks, so other players move smoothly even though
// snapshots arrive at the tick rate and with jitter. Render remote entities at
// a time a little behind the server, such as Client.ServerTick() minus two
// snapshot intervals, and the local player from the predicted simulation.
//
// Each entity has an ID and Width float32 values. By default values blend
// linearly; configure ChannelQuat, ChannelYaw, and ChannelHermitePos via
// NewTypedInterpolator or SetChannels for orientation slerp, wrapped yaw, and
// velocity-guided cubic Hermite position interpolation. Begin, Add, Sample and
// Latest do not allocate once the frames have grown to fit the entity count.
type Interpolator struct {
	width       int
	channels    []ChannelKind
	tickSeconds float32
	frames      []interpFrame
	head        int // index of the newest frame
	size        int
	out         []float32
	open        bool
}

type interpFrame struct {
	tick uint64
	ids  []uint32
	vals []float32
}

// NewInterpolator holds capacity frames of entities with width linear values each.
func NewInterpolator(width, capacity int) *Interpolator {
	width, capacity = max(width, 1), max(capacity, 2)
	return &Interpolator{
		width:       width,
		tickSeconds: 1.0,
		frames:      make([]interpFrame, capacity),
		head:        -1,
		out:         make([]float32, width),
	}
}

// NewTypedInterpolator constructs an Interpolator whose entity records follow
// the given channel layout (e.g. ChannelHermitePos, ChannelQuat).
func NewTypedInterpolator(capacity int, channels ...ChannelKind) (*Interpolator, error) {
	if len(channels) == 0 {
		return nil, errors.New("netsync: NewTypedInterpolator requires at least one channel")
	}
	total := 0
	for _, ch := range channels {
		w := ch.width()
		if w == 0 {
			return nil, errors.New("netsync: unknown interpolator channel kind")
		}
		total += w
	}
	ip := NewInterpolator(total, capacity)
	ip.channels = append([]ChannelKind(nil), channels...)
	return ip, nil
}

// SetChannels sets the channel layout for an existing Interpolator. The sum of
// channel widths must equal b.Width().
func (b *Interpolator) SetChannels(channels ...ChannelKind) error {
	total := 0
	for _, ch := range channels {
		w := ch.width()
		if w == 0 {
			return errors.New("netsync: unknown interpolator channel kind")
		}
		total += w
	}
	if total != b.width {
		return errors.New("netsync: channel widths do not match interpolator width")
	}
	b.channels = append(b.channels[:0], channels...)
	return nil
}

// SetTickDuration sets the seconds per simulation tick used to scale
// snapshot velocities in ChannelHermitePos interpolation (default 1.0).
func (b *Interpolator) SetTickDuration(dtSeconds float32) {
	if dtSeconds > 0 && !math.IsNaN(float64(dtSeconds)) && !math.IsInf(float64(dtSeconds), 0) {
		b.tickSeconds = dtSeconds
	}
}

// SetTickRate sets the simulation tick rate (Hz) used to scale snapshot
// velocities in ChannelHermitePos interpolation.
func (b *Interpolator) SetTickRate(hz int) {
	if hz > 0 {
		b.tickSeconds = float32(1.0 / float64(hz))
	}
}

// Width returns the values per entity.
func (b *Interpolator) Width() int { return b.width }

// Begin starts the frame for tick. Ticks must increase; Begin ignores a tick
// at or before the newest frame, and the Add calls that follow it.
func (b *Interpolator) Begin(tick uint64) {
	if b.size > 0 && tick <= b.frames[b.head].tick {
		b.open = false
		return
	}
	b.head = (b.head + 1) % len(b.frames)
	if b.size < len(b.frames) {
		b.size++
	}
	f := &b.frames[b.head]
	f.tick, f.ids, f.vals = tick, f.ids[:0], f.vals[:0]
	b.open = true
}

// Add records entity id's values in the frame Begin started. values must have
// Width entries; extra ones are ignored and missing ones read as zero.
func (b *Interpolator) Add(id uint32, values []float32) {
	if !b.open {
		return
	}
	f := &b.frames[b.head]
	f.ids = append(f.ids, id)
	for i := 0; i < b.width; i++ {
		var v float32
		if i < len(values) {
			v = values[i]
		}
		f.vals = append(f.vals, v)
	}
}

// Latest returns the newest buffered tick, or false when empty.
func (b *Interpolator) Latest() (uint64, bool) {
	if b.size == 0 {
		return 0, false
	}
	return b.frames[b.head].tick, true
}

// frame returns the i-th oldest frame.
func (b *Interpolator) frame(i int) *interpFrame {
	return &b.frames[(b.head-b.size+1+i+len(b.frames))%len(b.frames)]
}

// Sample calls fn once per entity in the frames bracketing tick, with values
// interpolated to tick. Before the oldest frame it uses the oldest; after the
// newest it holds the newest (no extrapolation). The slice passed to fn is
// reused; copy it to keep it.
func (b *Interpolator) Sample(tick float64, fn func(id uint32, values []float32)) {
	if b.size == 0 {
		return
	}
	// Find the last frame at or before tick.
	lo := -1
	for i := 0; i < b.size; i++ {
		if float64(b.frame(i).tick) <= tick {
			lo = i
		} else {
			break
		}
	}
	if lo < 0 || lo == b.size-1 {
		f := b.frame(max(lo, 0)) // before the oldest or after the newest: hold
		for i, id := range f.ids {
			fn(id, b.normalizeHold(f.vals[i*b.width:(i+1)*b.width]))
		}
		return
	}
	a, c := b.frame(lo), b.frame(lo+1)
	spanTicks := float64(c.tick - a.tick)
	t := float32((tick - float64(a.tick)) / spanTicks)
	if t < 0 {
		t = 0
	} else if t > 1 {
		t = 1
	}
	dt := float32(spanTicks) * b.tickSeconds
	j := 0
	for i, id := range a.ids {
		av := a.vals[i*b.width : (i+1)*b.width]
		// IDs usually keep their order between frames; scan forward from the
		// last match, then wrap.
		k := -1
		for n := 0; n < len(c.ids); n++ {
			idx := (j + n) % len(c.ids)
			if c.ids[idx] == id {
				k = idx
				break
			}
		}
		if k < 0 {
			fn(id, b.normalizeHold(av))
			continue
		}
		j = k + 1
		cv := c.vals[k*b.width : (k+1)*b.width]
		if len(b.channels) == 0 {
			for w := 0; w < b.width; w++ {
				b.out[w] = av[w] + (cv[w]-av[w])*t
			}
		} else {
			b.blendTyped(av, cv, dt, t)
		}
		fn(id, b.out)
	}
}

func (b *Interpolator) normalizeHold(vals []float32) []float32 {
	if len(b.channels) == 0 {
		return vals
	}
	copy(b.out, vals)
	off := 0
	for _, ch := range b.channels {
		if ch == ChannelQuat {
			q := NormalizeQuat([4]float32{b.out[off], b.out[off+1], b.out[off+2], b.out[off+3]})
			b.out[off], b.out[off+1], b.out[off+2], b.out[off+3] = q[0], q[1], q[2], q[3]
		}
		off += ch.width()
	}
	return b.out
}

func (b *Interpolator) blendTyped(av, cv []float32, dt, t float32) {
	off := 0
	for _, ch := range b.channels {
		switch ch {
		case ChannelLinear:
			b.out[off] = av[off] + (cv[off]-av[off])*t
			off++
		case ChannelYaw:
			b.out[off] = LerpYaw(av[off], cv[off], t)
			off++
		case ChannelQuat:
			qa := [4]float32{av[off], av[off+1], av[off+2], av[off+3]}
			qc := [4]float32{cv[off], cv[off+1], cv[off+2], cv[off+3]}
			q := SlerpQuat(qa, qc, t)
			b.out[off], b.out[off+1], b.out[off+2], b.out[off+3] = q[0], q[1], q[2], q[3]
			off += 4
		case ChannelHermitePos:
			p0 := [3]float32{av[off], av[off+1], av[off+2]}
			v0 := [3]float32{av[off+3], av[off+4], av[off+5]}
			p1 := [3]float32{cv[off], cv[off+1], cv[off+2]}
			v1 := [3]float32{cv[off+3], cv[off+4], cv[off+5]}
			p := HermitePos(p0, v0, p1, v1, dt, t)
			v := HermiteVel(p0, v0, p1, v1, dt, t)
			b.out[off], b.out[off+1], b.out[off+2] = p[0], p[1], p[2]
			b.out[off+3], b.out[off+4], b.out[off+5] = v[0], v[1], v[2]
			off += 6
		}
	}
}

// WrapAngle wraps an angle in radians into (-Pi, Pi].
func WrapAngle(rad float32) float32 {
	const twoPi = 2 * math.Pi
	r := math.Mod(float64(rad)+math.Pi, twoPi)
	if r < 0 {
		r += twoPi
	}
	r -= math.Pi
	if r <= -math.Pi {
		r += twoPi
	}
	return float32(r)
}

// LerpYaw interpolates between two yaw angles (radians) along the shortest arc.
func LerpYaw(a, b, t float32) float32 {
	diff := WrapAngle(b - a)
	return WrapAngle(a + diff*t)
}

// NormalizeQuat normalizes a [x, y, z, w] quaternion, returning identity on
// near-zero length.
func NormalizeQuat(q [4]float32) [4]float32 {
	n := math.Sqrt(float64(q[0])*float64(q[0]) + float64(q[1])*float64(q[1]) + float64(q[2])*float64(q[2]) + float64(q[3])*float64(q[3]))
	if n < 1e-12 || math.IsNaN(n) || math.IsInf(n, 0) {
		return [4]float32{0, 0, 0, 1}
	}
	inv := float32(1.0 / n)
	return [4]float32{q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv}
}

// SlerpQuat performs shortest-hemisphere spherical linear interpolation between
// [x, y, z, w] quaternions a and b at t in [0, 1], returning a unit quaternion.
func SlerpQuat(a, b [4]float32, t float32) [4]float32 {
	a = NormalizeQuat(a)
	b = NormalizeQuat(b)
	dot := float64(a[0])*float64(b[0]) + float64(a[1])*float64(b[1]) + float64(a[2])*float64(b[2]) + float64(a[3])*float64(b[3])
	if dot < 0 {
		dot = -dot
		b = [4]float32{-b[0], -b[1], -b[2], -b[3]}
	}
	if dot > 1 {
		dot = 1
	}
	if dot > 0.9995 {
		return NormalizeQuat([4]float32{
			a[0] + (b[0]-a[0])*t,
			a[1] + (b[1]-a[1])*t,
			a[2] + (b[2]-a[2])*t,
			a[3] + (b[3]-a[3])*t,
		})
	}
	theta := math.Acos(dot)
	sinTheta := math.Sin(theta)
	if sinTheta < 1e-12 {
		return a
	}
	ft := float64(t)
	w0 := float32(math.Sin((1.0-ft)*theta) / sinTheta)
	w1 := float32(math.Sin(ft*theta) / sinTheta)
	return NormalizeQuat([4]float32{
		a[0]*w0 + b[0]*w1,
		a[1]*w0 + b[1]*w1,
		a[2]*w0 + b[2]*w1,
		a[3]*w0 + b[3]*w1,
	})
}

// HermitePos performs cubic Hermite position interpolation between (p0, v0)
// and (p1, v1) over interval dt at normalized parameter t in [0, 1].
func HermitePos(p0, v0, p1, v1 [3]float32, dt, t float32) [3]float32 {
	t2 := t * t
	t3 := t2 * t
	h00 := 2*t3 - 3*t2 + 1
	h10 := t3 - 2*t2 + t
	h01 := -2*t3 + 3*t2
	h11 := t3 - t2
	return [3]float32{
		h00*p0[0] + h10*(dt*v0[0]) + h01*p1[0] + h11*(dt*v1[0]),
		h00*p0[1] + h10*(dt*v0[1]) + h01*p1[1] + h11*(dt*v1[1]),
		h00*p0[2] + h10*(dt*v0[2]) + h01*p1[2] + h11*(dt*v1[2]),
	}
}

// HermiteVel evaluates the derivative velocity dp/ds (in units/sec) of the
// cubic Hermite spline defined by (p0, v0, p1, v1) over interval dt at t in [0, 1].
func HermiteVel(p0, v0, p1, v1 [3]float32, dt, t float32) [3]float32 {
	if dt <= 1e-6 {
		return [3]float32{
			v0[0] + (v1[0]-v0[0])*t,
			v0[1] + (v1[1]-v0[1])*t,
			v0[2] + (v1[2]-v0[2])*t,
		}
	}
	t2 := t * t
	dh00 := 6*t2 - 6*t
	dh10 := 3*t2 - 4*t + 1
	dh01 := -dh00
	dh11 := 3*t2 - 2*t
	invDT := 1 / dt
	return [3]float32{
		(dh00*p0[0]+dh01*p1[0])*invDT + dh10*v0[0] + dh11*v1[0],
		(dh00*p0[1]+dh01*p1[1])*invDT + dh10*v0[1] + dh11*v1[1],
		(dh00*p0[2]+dh01*p1[2])*invDT + dh10*v0[2] + dh11*v1[2],
	}
}

// SmootherConfig configures exponential visual misprediction error decay.
type SmootherConfig struct {
	// HalfLife is the error decay half-life in seconds (default 0.08s).
	HalfLife float64
	// DecayRate, when > 0, overrides HalfLife as k in exp(-k * dt).
	DecayRate float64
	// SnapThreshold, when > 0, immediately clears positional corrections whose
	// magnitude meets or exceeds SnapThreshold (teleports / respawns).
	SnapThreshold float32
	// Epsilon clamps residual offsets below this threshold to zero (default 1e-4).
	Epsilon float32
}

func (c SmootherConfig) normalized() SmootherConfig {
	if c.DecayRate <= 0 {
		hl := c.HalfLife
		if hl <= 0 || math.IsNaN(hl) || math.IsInf(hl, 0) {
			hl = 0.08
		}
		c.HalfLife = hl
		c.DecayRate = math.Ln2 / hl
	}
	if c.Epsilon <= 0 {
		c.Epsilon = 1e-4
	}
	return c
}

// ErrorSmoother tracks and exponentially decays visual reconciliation error
// offsets so mispredictions blend out smoothly instead of snapping.
type ErrorSmoother struct {
	cfg     SmootherConfig
	posErr  [3]float32
	rotErr  [4]float32
	yawErr  float32
}

// NewErrorSmoother constructs an ErrorSmoother with cfg.
func NewErrorSmoother(cfg SmootherConfig) *ErrorSmoother {
	return &ErrorSmoother{
		cfg:    cfg.normalized(),
		rotErr: [4]float32{0, 0, 0, 1},
	}
}

// Reset clears all visual error offsets to zero / identity.
func (s *ErrorSmoother) Reset() {
	s.posErr = [3]float32{}
	s.rotErr = [4]float32{0, 0, 0, 1}
	s.yawErr = 0
}

// RecordPosCorrection records a reconciliation jump from oldPos to newPos so
// the rendered position decays smoothly from oldPos toward newPos.
func (s *ErrorSmoother) RecordPosCorrection(oldPos, newPos [3]float32) {
	dx := oldPos[0] - newPos[0]
	dy := oldPos[1] - newPos[1]
	dz := oldPos[2] - newPos[2]
	if s.cfg.SnapThreshold > 0 {
		distSq := dx*dx + dy*dy + dz*dz
		if distSq >= s.cfg.SnapThreshold*s.cfg.SnapThreshold {
			s.posErr = [3]float32{}
			return
		}
	}
	s.posErr = [3]float32{dx, dy, dz}
}

// RecordYawCorrection records a yaw reconciliation jump from oldYaw to newYaw.
func (s *ErrorSmoother) RecordYawCorrection(oldYaw, newYaw float32) {
	s.yawErr = WrapAngle(oldYaw - newYaw)
}

// RecordRotCorrection records a quaternion reconciliation jump from oldRot to
// newRot along the shortest hemisphere.
func (s *ErrorSmoother) RecordRotCorrection(oldRot, newRot [4]float32) {
	oldN := NormalizeQuat(oldRot)
	newN := NormalizeQuat(newRot)
	conjNew := [4]float32{-newN[0], -newN[1], -newN[2], newN[3]}
	// qErr = old * conj(new)
	q := [4]float32{
		oldN[3]*conjNew[0] + oldN[0]*conjNew[3] + oldN[1]*conjNew[2] - oldN[2]*conjNew[1],
		oldN[3]*conjNew[1] - oldN[0]*conjNew[2] + oldN[1]*conjNew[3] + oldN[2]*conjNew[0],
		oldN[3]*conjNew[2] + oldN[0]*conjNew[1] - oldN[1]*conjNew[0] + oldN[2]*conjNew[3],
		oldN[3]*conjNew[3] - oldN[0]*conjNew[0] - oldN[1]*conjNew[1] - oldN[2]*conjNew[2],
	}
	if q[3] < 0 {
		q = [4]float32{-q[0], -q[1], -q[2], -q[3]}
	}
	s.rotErr = NormalizeQuat(q)
}

// RecordCorrection records both position and quaternion reconciliation jumps.
func (s *ErrorSmoother) RecordCorrection(oldPos, newPos [3]float32, oldRot, newRot [4]float32) {
	s.RecordPosCorrection(oldPos, newPos)
	s.RecordRotCorrection(oldRot, newRot)
}

// Step decays all active visual error offsets by dt seconds using exp(-rate*dt).
func (s *ErrorSmoother) Step(dt float64) {
	if dt <= 0 || math.IsNaN(dt) || math.IsInf(dt, 0) {
		return
	}
	factor := float32(math.Exp(-s.cfg.DecayRate * dt))
	s.posErr[0] *= factor
	s.posErr[1] *= factor
	s.posErr[2] *= factor
	epsSq := s.cfg.Epsilon * s.cfg.Epsilon
	if s.posErr[0]*s.posErr[0]+s.posErr[1]*s.posErr[1]+s.posErr[2]*s.posErr[2] < epsSq {
		s.posErr = [3]float32{}
	}

	s.yawErr *= factor
	if math.Abs(float64(s.yawErr)) < float64(s.cfg.Epsilon) {
		s.yawErr = 0
	}

	s.rotErr = SlerpQuat([4]float32{0, 0, 0, 1}, s.rotErr, factor)
	if 1-math.Abs(float64(s.rotErr[3])) < float64(s.cfg.Epsilon)*1e-2 {
		s.rotErr = [4]float32{0, 0, 0, 1}
	}
}

// Apply returns the visually smoothed position and quaternion for rendering.
func (s *ErrorSmoother) Apply(pos [3]float32, rot [4]float32) ([3]float32, [4]float32) {
	outPos := [3]float32{
		pos[0] + s.posErr[0],
		pos[1] + s.posErr[1],
		pos[2] + s.posErr[2],
	}
	r := NormalizeQuat(rot)
	e := s.rotErr
	outRot := NormalizeQuat([4]float32{
		e[3]*r[0] + e[0]*r[3] + e[1]*r[2] - e[2]*r[1],
		e[3]*r[1] - e[0]*r[2] + e[1]*r[3] + e[2]*r[0],
		e[3]*r[2] + e[0]*r[1] - e[1]*r[0] + e[2]*r[3],
		e[3]*r[3] - e[0]*r[0] - e[1]*r[1] - e[2]*r[2],
	})
	return outPos, outRot
}

// ApplyYaw returns the visually smoothed position and yaw for rendering.
func (s *ErrorSmoother) ApplyYaw(pos [3]float32, yaw float32) ([3]float32, float32) {
	outPos := [3]float32{
		pos[0] + s.posErr[0],
		pos[1] + s.posErr[1],
		pos[2] + s.posErr[2],
	}
	return outPos, WrapAngle(yaw + s.yawErr)
}

// PosOffset returns the current visual position error offset.
func (s *ErrorSmoother) PosOffset() [3]float32 { return s.posErr }

// RotOffset returns the current visual quaternion error offset.
func (s *ErrorSmoother) RotOffset() [4]float32 { return s.rotErr }

// YawOffset returns the current visual yaw error offset.
func (s *ErrorSmoother) YawOffset() float32 { return s.yawErr }
