package room

import (
	"math"
	"sync"
)

const (
	defaultRewindCapacity = 128
	defaultMaxRewindTicks = 60
)

// HitboxCapsule is one world-space capsule hitbox for an entity at a recorded tick.
type HitboxCapsule struct {
	EntityID uint32
	PartID   uint32
	A        [3]float64
	B        [3]float64
	Radius   float64
}

// EntityPose stores an entity's world position and capsule hitboxes for a tick.
type EntityPose struct {
	EntityID uint32
	Position [3]float64
	Capsules []HitboxCapsule
}

// RewindConfig configures a HitboxRewindBuffer.
type RewindConfig struct {
	Capacity       int
	MaxRewindTicks uint64
}

func (c RewindConfig) normalized() RewindConfig {
	if c.Capacity <= 0 {
		c.Capacity = defaultRewindCapacity
	}
	if c.MaxRewindTicks == 0 {
		c.MaxRewindTicks = defaultMaxRewindTicks
	}
	return c
}

// RewindHit describes the closest capsule intersection at a compensated tick.
type RewindHit struct {
	Hit      bool
	EntityID uint32
	PartID   uint32
	Distance float64
	Point    [3]float64
	Normal   [3]float64
	Tick     float64
}

// RewindExplanation describes the exact historical frames and outcome used by
// an explainable lag-compensated raycast.
type RewindExplanation struct {
	RequestedTick float64
	ClampedTick   float64
	LowerTick     uint64
	UpperTick     uint64
	Alpha         float64
	Hit           RewindHit
	Reason        string
}
type rewindFrame struct {
	tick  uint64
	poses map[uint32]EntityPose
}

// HitboxRewindBuffer is a fixed-capacity thread-safe ring buffer storing
// authoritative entity hitbox poses by simulation tick for server-side
// lag-compensated ray/capsule hit validation.
type HitboxRewindBuffer struct {
	mu     sync.RWMutex
	cfg    RewindConfig
	frames []rewindFrame
	head   int
	size   int
	rayIDs []uint32
	slabs  [][]HitboxCapsule
}

// NewHitboxRewindBuffer constructs a HitboxRewindBuffer with cfg.
func NewHitboxRewindBuffer(cfg RewindConfig) *HitboxRewindBuffer {
	cfg = cfg.normalized()
	frames := make([]rewindFrame, cfg.Capacity)
	for i := range frames {
		frames[i].poses = make(map[uint32]EntityPose)
	}
	return &HitboxRewindBuffer{
		cfg:    cfg,
		frames: frames,
		head:   -1,
	}
}

func (b *HitboxRewindBuffer) frameAt(i int) *rewindFrame {
	n := len(b.frames)
	return &b.frames[(b.head-b.size+1+i+n)%n]
}

// LatestTick returns the newest recorded tick, or false when empty.
func (b *HitboxRewindBuffer) LatestTick() (uint64, bool) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.size == 0 {
		return 0, false
	}
	return b.frames[b.head].tick, true
}

// OldestTick returns the oldest retained tick, or false when empty.
func (b *HitboxRewindBuffer) OldestTick() (uint64, bool) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.size == 0 {
		return 0, false
	}
	return b.frameAt(0).tick, true
}

// Len returns the number of ticks currently buffered.
func (b *HitboxRewindBuffer) Len() int {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.size
}

// RecordPose records poses at tick into the ring buffer. If tick equals the
// newest recorded tick, poses are merged into that frame; older ticks are
// ignored.
func (b *HitboxRewindBuffer) RecordPose(tick uint64, poses ...EntityPose) {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()

	var f *rewindFrame
	if b.size > 0 {
		newest := b.frames[b.head].tick
		if tick < newest {
			return
		}
		if tick == newest {
			f = &b.frames[b.head]
		}
	}
	if f == nil {
		b.head = (b.head + 1) % len(b.frames)
		if b.size < len(b.frames) {
			b.size++
		}
		f = &b.frames[b.head]
		f.tick = tick
		for _, old := range f.poses {
			if cap(old.Capsules) > 0 {
				b.slabs = append(b.slabs, old.Capsules[:0])
			}
		}
		clear(f.poses)
	}

	for _, p := range poses {
		if !finite3(p.Position) {
			continue
		}
		cp := EntityPose{
			EntityID: p.EntityID,
			Position: p.Position,
		}
		if len(p.Capsules) > 0 {
			var slab []HitboxCapsule
			for i := len(b.slabs) - 1; i >= 0; i-- {
				if cap(b.slabs[i]) >= len(p.Capsules) {
					slab = b.slabs[i][:0]
					b.slabs[i] = b.slabs[len(b.slabs)-1]
					b.slabs = b.slabs[:len(b.slabs)-1]
					break
				}
			}
			if slab == nil {
				slab = make([]HitboxCapsule, 0, len(p.Capsules))
			}
			cp.Capsules = slab
			for _, c := range p.Capsules {
				if !finite3(c.A) || !finite3(c.B) || math.IsNaN(c.Radius) || math.IsInf(c.Radius, 0) || c.Radius < 0 {
					continue
				}
				c.EntityID = p.EntityID
				cp.Capsules = append(cp.Capsules, c)
			}
		}
		f.poses[p.EntityID] = cp
	}
}

// RecordCapsules is a convenience helper to record a single entity's capsule
// hitboxes at tick.
func (b *HitboxRewindBuffer) RecordCapsules(tick uint64, entityID uint32, pos [3]float64, capsules ...HitboxCapsule) {
	b.RecordPose(tick, EntityPose{
		EntityID: entityID,
		Position: pos,
		Capsules: capsules,
	})
}

func (b *HitboxRewindBuffer) minAllowedTickLocked() uint64 {
	newest := b.frames[b.head].tick
	if newest > b.cfg.MaxRewindTicks {
		return newest - b.cfg.MaxRewindTicks
	}
	return 0
}

func (b *HitboxRewindBuffer) clampTickLocked(compensatedTick float64) (float64, bool) {
	if b.size == 0 || math.IsNaN(compensatedTick) || math.IsInf(compensatedTick, 0) {
		return 0, false
	}
	newest := float64(b.frames[b.head].tick)
	oldest := float64(b.frameAt(0).tick)
	if minAllowed := float64(b.minAllowedTickLocked()); minAllowed > oldest {
		oldest = minAllowed
	}
	if compensatedTick < oldest {
		compensatedTick = oldest
	}
	if compensatedTick > newest {
		compensatedTick = newest
	}
	return compensatedTick, true
}

func (b *HitboxRewindBuffer) bracketLocked(tick float64) (lo, hi *rewindFrame, alpha float64) {
	minTick := b.minAllowedTickLocked()
	firstAllowed := b.size - 1
	for i := 0; i < b.size; i++ {
		if b.frameAt(i).tick >= minTick {
			firstAllowed = i
			break
		}
	}
	loIdx := firstAllowed
	for i := firstAllowed; i < b.size; i++ {
		if float64(b.frameAt(i).tick) <= tick {
			loIdx = i
		} else {
			break
		}
	}
	lo = b.frameAt(loIdx)
	if loIdx >= b.size-1 {
		return lo, lo, 0
	}
	hi = b.frameAt(loIdx + 1)
	span := float64(hi.tick - lo.tick)
	if span <= 0 {
		return lo, lo, 0
	}
	alpha = (tick - float64(lo.tick)) / span
	if alpha < 0 {
		alpha = 0
	} else if alpha > 1 {
		alpha = 1
	}
	return lo, hi, alpha
}

// PoseAt returns the interpolated EntityPose for entityID at compensatedTick.
func (b *HitboxRewindBuffer) PoseAt(compensatedTick float64, entityID uint32) (EntityPose, bool) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	t, ok := b.clampTickLocked(compensatedTick)
	if !ok {
		return EntityPose{}, false
	}
	lo, hi, alpha := b.bracketLocked(t)
	pa, okA := lo.poses[entityID]
	if !okA {
		return EntityPose{}, false
	}
	pb, okB := hi.poses[entityID]
	if !okB || lo == hi || alpha == 0 {
		return cloneEntityPose(pa), true
	}
	return lerpEntityPose(pa, pb, alpha), true
}

// RewindRaycast rewinds all recorded entity hitboxes to compensatedTick and
// returns the closest capsule hit, if any. Use ExplainRewindRaycast when the
// clamping and frame-selection diagnostics are also needed.
func (b *HitboxRewindBuffer) RewindRaycast(compensatedTick float64, origin, dir [3]float64, maxDist float64, ignoreEntity uint32) (RewindHit, bool) {
	explanation, ok := b.ExplainRewindRaycast(compensatedTick, origin, dir, maxDist, ignoreEntity)
	return explanation.Hit, ok && explanation.Hit.Hit
}

// ExplainRewindRaycast runs a rewind raycast and explains its tick selection
// and outcome. Its bool reports whether a historical query could be evaluated;
// a valid miss has a true bool and Reason == "miss".
func (b *HitboxRewindBuffer) ExplainRewindRaycast(compensatedTick float64, origin, dir [3]float64, maxDist float64, ignoreEntity uint32) (RewindExplanation, bool) {
	explanation := RewindExplanation{RequestedTick: compensatedTick, Reason: "invalid_ray"}
	if b == nil || !finite3(origin) || !finite3(dir) || math.IsNaN(maxDist) || math.IsInf(maxDist, 0) || maxDist <= 0 {
		return explanation, false
	}
	if math.IsNaN(compensatedTick) || math.IsInf(compensatedTick, 0) {
		explanation.Reason = "invalid_tick"
		return explanation, false
	}
	dirLen := math.Sqrt(dir[0]*dir[0] + dir[1]*dir[1] + dir[2]*dir[2])
	if dirLen < 1e-12 {
		return explanation, false
	}
	unitDir := [3]float64{dir[0] / dirLen, dir[1] / dirLen, dir[2] / dirLen}

	// The buffer lock protects reusable ray scratch. Raycasts take the write
	// lock so concurrent queries do not allocate per-call ID slices.
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.size == 0 {
		explanation.Reason = "no_history"
		return explanation, false
	}
	tComp, ok := b.clampTickLocked(compensatedTick)
	if !ok {
		explanation.Reason = "out_of_history"
		return explanation, false
	}
	lo, hi, alpha := b.bracketLocked(tComp)
	explanation.ClampedTick = tComp
	explanation.LowerTick = lo.tick
	explanation.UpperTick = hi.tick
	explanation.Alpha = alpha

	ids := b.rayIDs[:0]
	for id := range lo.poses {
		if id != ignoreEntity {
			ids = append(ids, id)
		}
	}
	for i := 1; i < len(ids); i++ {
		id := ids[i]
		j := i
		for j > 0 && ids[j-1] > id {
			ids[j] = ids[j-1]
			j--
		}
		ids[j] = id
	}
	b.rayIDs = ids

	best := RewindHit{Distance: maxDist + 1}
	for _, id := range ids {
		pa := lo.poses[id]
		pb, hasB := hi.poses[id]
		interpolate := hasB && lo != hi && alpha > 0
		for _, cap := range pa.Capsules {
			if interpolate {
				for _, next := range pb.Capsules {
					if next.PartID == cap.PartID {
						cap.A = lerp3(cap.A, next.A, alpha)
						cap.B = lerp3(cap.B, next.B, alpha)
						cap.Radius += (next.Radius - cap.Radius) * alpha
						break
					}
				}
			}
			if !rayMayHitCapsuleAABB(origin, unitDir, maxDist, cap.A, cap.B, cap.Radius) {
				continue
			}
			dist, pt, nrm, hit := rayIntersectCapsule(origin, unitDir, maxDist, cap.A, cap.B, cap.Radius)
			if hit && (!best.Hit || dist < best.Distance) {
				best = RewindHit{Hit: true, EntityID: id, PartID: cap.PartID, Distance: dist, Point: pt, Normal: nrm, Tick: tComp}
			}
		}
	}
	if best.Hit {
		explanation.Hit = best
		explanation.Reason = "hit"
	} else {
		explanation.Reason = "miss"
	}
	return explanation, true
}

func rayMayHitCapsuleAABB(origin, dir [3]float64, maxDist float64, a, b [3]float64, radius float64) bool {
	lo, hi := [3]float64{}, [3]float64{}
	for axis := 0; axis < 3; axis++ {
		lo[axis] = math.Min(a[axis], b[axis]) - radius
		hi[axis] = math.Max(a[axis], b[axis]) + radius
	}
	tmin, tmax := 0.0, maxDist
	for axis := 0; axis < 3; axis++ {
		if math.Abs(dir[axis]) < 1e-12 {
			if origin[axis] < lo[axis] || origin[axis] > hi[axis] {
				return false
			}
			continue
		}
		t1, t2 := (lo[axis]-origin[axis])/dir[axis], (hi[axis]-origin[axis])/dir[axis]
		if t1 > t2 {
			t1, t2 = t2, t1
		}
		if t1 > tmin {
			tmin = t1
		}
		if t2 < tmax {
			tmax = t2
		}
		if tmin > tmax {
			return false
		}
	}
	return true
}

func cloneEntityPose(p EntityPose) EntityPose {
	out := EntityPose{
		EntityID: p.EntityID,
		Position: p.Position,
	}
	if len(p.Capsules) > 0 {
		out.Capsules = append([]HitboxCapsule(nil), p.Capsules...)
	}
	return out
}

func lerpEntityPose(a, b EntityPose, t float64) EntityPose {
	out := EntityPose{
		EntityID: a.EntityID,
		Position: lerp3(a.Position, b.Position, t),
	}
	if len(a.Capsules) == 0 {
		return out
	}
	var byPart map[uint32]HitboxCapsule
	if len(b.Capsules) > 4 {
		byPart = make(map[uint32]HitboxCapsule, len(b.Capsules))
		for _, cb := range b.Capsules {
			byPart[cb.PartID] = cb
		}
	}
	out.Capsules = make([]HitboxCapsule, len(a.Capsules))
	for i, ca := range a.Capsules {
		var cb HitboxCapsule
		found := false
		if byPart != nil {
			cb, found = byPart[ca.PartID]
		} else {
			for _, cand := range b.Capsules {
				if cand.PartID == ca.PartID {
					cb = cand
					found = true
					break
				}
			}
		}
		if found {
			out.Capsules[i] = HitboxCapsule{
				EntityID: ca.EntityID,
				PartID:   ca.PartID,
				A:        lerp3(ca.A, cb.A, t),
				B:        lerp3(ca.B, cb.B, t),
				Radius:   ca.Radius + (cb.Radius-ca.Radius)*t,
			}
		} else {
			out.Capsules[i] = ca
		}
	}
	return out
}

func lerp3(a, b [3]float64, t float64) [3]float64 {
	return [3]float64{
		a[0] + (b[0]-a[0])*t,
		a[1] + (b[1]-a[1])*t,
		a[2] + (b[2]-a[2])*t,
	}
}

func dot3(a, b [3]float64) float64 {
	return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]
}

func sub3(a, b [3]float64) [3]float64 {
	return [3]float64{a[0] - b[0], a[1] - b[1], a[2] - b[2]}
}

func add3(a, b [3]float64) [3]float64 {
	return [3]float64{a[0] + b[0], a[1] + b[1], a[2] + b[2]}
}

func scale3(v [3]float64, s float64) [3]float64 {
	return [3]float64{v[0] * s, v[1] * s, v[2] * s}
}

func unit3(v [3]float64) [3]float64 {
	l := math.Sqrt(dot3(v, v))
	if l < 1e-12 {
		return [3]float64{0, 1, 0}
	}
	return scale3(v, 1.0/l)
}

func closestPointOnSegment(p, a, b [3]float64) [3]float64 {
	ab := sub3(b, a)
	denom := dot3(ab, ab)
	if denom < 1e-12 {
		return a
	}
	u := dot3(sub3(p, a), ab) / denom
	if u < 0 {
		u = 0
	} else if u > 1 {
		u = 1
	}
	return add3(a, scale3(ab, u))
}

func rayIntersectSphere(origin, dir [3]float64, maxDist float64, center [3]float64, radius float64) (float64, [3]float64, [3]float64, bool) {
	oc := sub3(origin, center)
	b := dot3(oc, dir)
	c := dot3(oc, oc) - radius*radius
	if c <= 0 {
		return 0, origin, unit3(oc), true
	}
	if b > 0 {
		return 0, [3]float64{}, [3]float64{}, false
	}
	disc := b*b - c
	if disc < 0 {
		return 0, [3]float64{}, [3]float64{}, false
	}
	t := -b - math.Sqrt(disc)
	if t < 0 || t > maxDist {
		return 0, [3]float64{}, [3]float64{}, false
	}
	pt := add3(origin, scale3(dir, t))
	nrm := unit3(sub3(pt, center))
	return t, pt, nrm, true
}

// rayIntersectCapsule computes the exact earliest intersection of ray
// origin + t*dir (t in [0, maxDist], |dir| == 1) with capsule(a, b, radius).
func rayIntersectCapsule(origin, dir [3]float64, maxDist float64, a, b [3]float64, radius float64) (float64, [3]float64, [3]float64, bool) {
	ab := sub3(b, a)
	abLenSq := dot3(ab, ab)
	if abLenSq < 1e-12 {
		return rayIntersectSphere(origin, dir, maxDist, a, radius)
	}

	// Check if ray origin starts inside the capsule.
	closestStart := closestPointOnSegment(origin, a, b)
	toStart := sub3(origin, closestStart)
	if dot3(toStart, toStart) <= radius*radius {
		return 0, origin, unit3(toStart), true
	}

	ao := sub3(origin, a)
	abDotD := dot3(ab, dir)
	abDotAO := dot3(ab, ao)

	// Project ray onto plane perpendicular to capsule axis AB to solve infinite cylinder.
	m := sub3(scale3(dir, abLenSq), scale3(ab, abDotD))
	n := sub3(scale3(ao, abLenSq), scale3(ab, abDotAO))

	quadA := dot3(m, m)
	quadB := 2.0 * dot3(m, n)
	quadC := dot3(n, n) - radius*radius*abLenSq*abLenSq

	bestT := maxDist + 1
	var bestPt, bestNrm [3]float64
	hit := false

	if quadA > 1e-12*abLenSq*abLenSq {
		disc := quadB*quadB - 4*quadA*quadC
		if disc >= 0 {
			sqrtDisc := math.Sqrt(disc)
			t := (-quadB - sqrtDisc) / (2 * quadA)
			if t >= 0 && t <= maxDist {
				u := (abDotAO + t*abDotD) / abLenSq
				if u >= 0 && u <= 1 {
					bestT = t
					bestPt = add3(origin, scale3(dir, t))
					axisPt := add3(a, scale3(ab, u))
					bestNrm = unit3(sub3(bestPt, axisPt))
					hit = true
				}
			}
		}
	}

	// Check spherical endcaps at A and B and take the earliest valid hit.
	for _, capCenter := range [2][3]float64{a, b} {
		t, pt, nrm, ok := rayIntersectSphere(origin, dir, maxDist, capCenter, radius)
		if ok && (!hit || t < bestT) {
			bestT, bestPt, bestNrm, hit = t, pt, nrm, true
		}
	}
	return bestT, bestPt, bestNrm, hit
}
