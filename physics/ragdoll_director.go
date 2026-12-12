package physics

import (
	"encoding/binary"
	"errors"
	"fmt"
	"hash/fnv"
	"math"

	"m31labs.dev/gosx/det"
)

// RagdollDirector runs one World with a flat ground and any number of
// ActiveRagdoll actors, and decides when each actor goes physical, how firmly
// its motors hold, how far a physical pose is blended over a clip pose, and
// when it has recovered.
//
// An actor moves through three phases:
//
//  1. Tracking (RagdollActorConfig.Tracking): the motors hold the clip pose
//     set with SetClipPose, and the blend weight is 0, so the clip shows.
//  2. Physical (Hit, or an actor added with an impulse): the impulse lands, the
//     motor strength follows RagdollTone, and the blend weight ramps up to
//     RagdollBlend.Max so the physical pose shows.
//  3. Recovering (BeginRecovery): the motors firm up and the blend weight
//     fades back to 0 over RagdollBlend.RiseFade seconds, handing the pose back
//     to the clip. Recovered reports when it is done.
//
// An actor may also hold its pelvis (bone 0) near an anchor point with a
// tether, so the body that the physics solves cannot drift from the place the
// caller's own simulation says it is.
//
// The director is deterministic. Capture and Restore (and the keyed ring Record
// and RestoreKey) rebuild the exact state, including the world's contact cache,
// so a replayed or rolled-back run steps to the same bits.
//
// Units are the World's (metres, seconds, radians). A caller whose own units
// differ converts at the boundary.
type RagdollDirector struct {
	cfg     RagdollDirectorConfig
	world   *World
	ground  *RigidBody
	actors  map[int]*ragdollActor
	order   []int
	elapsed float64
	// remainder is fractional time not yet consumed by a whole fixed step.
	// It rides in WorldState.Accumulator through Capture/Restore.
	remainder float64
	ring      []ragdollRingEntry
}

// RagdollDirectorConfig configures the world and the schedules. Zero fields
// take the defaults noted on each field.
type RagdollDirectorConfig struct {
	Gravity          Vec3    // zero: {0, -9.81, 0}
	FixedTimestep    float64 // zero: 1/60
	SolverIterations int     // zero: 12
	GroundY          float64 // height of the ground's top surface
	GroundHalfSize   float64 // half extent of the square ground; zero: 100
	GroundFriction   float64 // zero: 0.8
	GroundRestitute  float64 // ground bounciness; zero is allowed
	MaxSubsteps      int     // most fixed steps one Step call runs; zero: 4
	RingSize         int     // snapshots Record keeps; zero: 64
	Tone             RagdollTone
	Blend            RagdollBlend
}

// RagdollTone is the motor strength schedule of a physical actor, in [0, 1].
// The strength starts at Brace, falls by YieldDrop between YieldStart and
// YieldEnd seconds after the hit, and climbs back by TuckGain between TuckStart
// and TuckEnd. While recovering, RiseBoost is added over RagdollBlend.RiseFade
// seconds. The result is clamped to [Min, Max], or [RiseMin, RiseMax] while
// recovering. A tracking actor holds Track. A zero RagdollTone takes
// DefaultRagdollTone.
type RagdollTone struct {
	Brace      float64
	YieldDrop  float64
	YieldStart float64
	YieldEnd   float64
	TuckGain   float64
	TuckStart  float64
	TuckEnd    float64
	RiseBoost  float64
	RiseMin    float64
	RiseMax    float64
	Min        float64
	Max        float64
	Track      float64
}

// DefaultRagdollTone is a firm brace, a yield into the ground, then a light
// tuck, with a strong recovery.
func DefaultRagdollTone() RagdollTone {
	return RagdollTone{
		Brace: 0.72, YieldDrop: 0.50, YieldStart: 0.05, YieldEnd: 0.28,
		TuckGain: 0.20, TuckStart: 0.45, TuckEnd: 0.85,
		RiseBoost: 0.35, RiseMin: 0.25, RiseMax: 0.90,
		Min: 0.18, Max: 0.90, Track: 0.90,
	}
}

// Strength returns the motor strength for an actor age seconds after its hit.
// riseSec is the time since recovery began and is read only if rising is true.
func (t RagdollTone) Strength(age float64, rising bool, riseSec, riseFade float64) float64 {
	s := t.Brace - float64(t.YieldDrop*ragdollSmooth(t.YieldStart, t.YieldEnd, age)) +
		float64(t.TuckGain*ragdollSmooth(t.TuckStart, t.TuckEnd, age))
	if rising {
		s = clampFloat(s+float64(t.RiseBoost*ragdollSmooth(0, riseFade, riseSec)), t.RiseMin, t.RiseMax)
	}
	return clampFloat(s, t.Min, t.Max)
}

// RagdollBlend is the weight schedule of the physical pose over the clip pose.
// After a hit the weight ramps from Floor to Max over RampIn seconds. While
// recovering it is scaled down to 0 over RiseFade seconds. A zero RagdollBlend
// takes DefaultRagdollBlend.
type RagdollBlend struct {
	Floor    float64
	Max      float64
	RampIn   float64
	RiseFade float64
}

// DefaultRagdollBlend ramps in over 0.09 s and fades out over 0.25 s.
func DefaultRagdollBlend() RagdollBlend {
	return RagdollBlend{Floor: 0.18, Max: 0.92, RampIn: 0.09, RiseFade: 0.25}
}

// Weight returns the blend weight for an actor age seconds after its hit.
func (b RagdollBlend) Weight(age float64, rising bool, riseSec float64) float64 {
	in := ragdollSmooth(0, b.RampIn, age)
	w := b.Floor + float64((b.Max-b.Floor)*in)
	if rising {
		w = float64(w * (1 - ragdollSmooth(0, b.RiseFade, riseSec)))
	}
	return clampFloat(w, 0, b.Max)
}

// ragdollSmooth is a smoothstep of x between a and b, clamped to [0, 1].
func ragdollSmooth(a, b, x float64) float64 {
	if b <= a {
		if x >= b {
			return 1
		}
		return 0
	}
	t := clampFloat((x-a)/(b-a), 0, 1)
	sq := float64(t * t)
	return float64(sq * (3 - float64(2*t)))
}

// RagdollHit is an impulse that sends an actor physical.
type RagdollHit struct {
	Impulse Vec3 // N*s; a zero impulse is no hit
	Bone    int  // bone that takes the impulse; out of range clamps into range
	// Point is the world point where the impulse lands. If HasPoint is false
	// the bone's own position is used.
	Point    Vec3
	HasPoint bool
	// Spin scales the angular impulse (lever arm from the root to Point,
	// crossed with Impulse). Zero adds none.
	Spin float64
}

// RagdollActorConfig describes one actor. ID is the caller's own key and must
// be unique within a director. Spec and TargetPose are kept by reference and
// must not be modified afterwards.
type RagdollActorConfig struct {
	ID   int
	Spec RagdollSpec
	// Anchor is the world point (X and Z are used) the root is tethered to.
	// AnchorCap is the farthest the root may stray from it, in metres; zero
	// turns the tether off.
	Anchor    Vec3
	AnchorCap float64
	// Hit lands when the actor is added, unless Tracking is true.
	Hit RagdollHit
	// Tracking starts the actor holding its clip pose. Call Hit to send it
	// physical. If false the actor starts physical, with age 0.
	Tracking bool
	// TargetPose seeds the motor targets (local rotations by bone index; a zero
	// quaternion keeps the spec's target).
	TargetPose []Quat
}

type ragdollActor struct {
	cfg      RagdollActorConfig
	rig      *ActiveRagdoll
	anchor   Vec3
	age      float64
	riseSec  float64
	rising   bool
	physical bool
	weight   float64
}

// NewRagdollDirector builds the world and its ground.
func NewRagdollDirector(cfg RagdollDirectorConfig) *RagdollDirector {
	if cfg.Gravity == (Vec3{}) {
		cfg.Gravity = Vec3{Y: -9.81}
	}
	if cfg.FixedTimestep <= 0 {
		cfg.FixedTimestep = 1.0 / 60.0
	}
	if cfg.SolverIterations <= 0 {
		cfg.SolverIterations = 12
	}
	if cfg.GroundHalfSize <= 0 {
		cfg.GroundHalfSize = 100
	}
	if cfg.GroundFriction <= 0 {
		cfg.GroundFriction = 0.8
	}
	if cfg.MaxSubsteps <= 0 {
		cfg.MaxSubsteps = 4
	}
	if cfg.RingSize <= 0 {
		cfg.RingSize = 64
	}
	if cfg.Tone == (RagdollTone{}) {
		cfg.Tone = DefaultRagdollTone()
	}
	if cfg.Blend == (RagdollBlend{}) {
		cfg.Blend = DefaultRagdollBlend()
	}
	d := &RagdollDirector{cfg: cfg}
	d.Reset()
	return d
}

// Reset removes every actor, forgets the snapshot ring and rebuilds the world.
func (d *RagdollDirector) Reset() {
	if d == nil {
		return
	}
	d.resetWorld()
	d.ring = d.ring[:0]
}

// ClearActors removes every actor and rebuilds the world but keeps the ring.
func (d *RagdollDirector) ClearActors() {
	if d != nil {
		d.resetWorld()
	}
}

func (d *RagdollDirector) resetWorld() {
	d.remainder = 0
	w := NewWorld(WorldConfig{
		Gravity:          d.cfg.Gravity,
		FixedTimestep:    d.cfg.FixedTimestep,
		SolverIterations: d.cfg.SolverIterations,
	})
	ground := w.AddBody(BodyConfig{
		ID:          "ragdoll-ground",
		Mass:        0,
		Position:    Vec3{Y: d.cfg.GroundY - 0.5},
		Friction:    d.cfg.GroundFriction,
		Restitution: d.cfg.GroundRestitute,
	})
	ground.AddCollider(ColliderConfig{
		Shape:  ShapeBox,
		Width:  float64(2 * d.cfg.GroundHalfSize),
		Height: 1.0,
		Depth:  float64(2 * d.cfg.GroundHalfSize),
	})
	d.world = w
	d.ground = ground
	d.actors = make(map[int]*ragdollActor, 6)
	d.order = d.order[:0]
	d.elapsed = 0
}

// World returns the director's world for read-only queries.
func (d *RagdollDirector) World() *World {
	if d == nil {
		return nil
	}
	return d.world
}

// Elapsed returns the simulated seconds since the world was last rebuilt.
func (d *RagdollDirector) Elapsed() float64 {
	if d == nil {
		return 0
	}
	return d.elapsed
}

// IDs returns the actor IDs in the order they were added.
func (d *RagdollDirector) IDs() []int {
	if d == nil {
		return nil
	}
	out := make([]int, len(d.order))
	copy(out, d.order)
	return out
}

// Rig returns the ActiveRagdoll of actor id, or nil.
func (d *RagdollDirector) Rig(id int) *ActiveRagdoll {
	if a := d.actor(id); a != nil {
		return a.rig
	}
	return nil
}

func (d *RagdollDirector) actor(id int) *ragdollActor {
	if d == nil {
		return nil
	}
	return d.actors[id]
}

// AddActor builds the actor in the shared world. Adding an ID that already
// exists is a no-op that returns nil.
func (d *RagdollDirector) AddActor(cfg RagdollActorConfig) error {
	if d == nil {
		return errors.New("physics: nil RagdollDirector")
	}
	if _, ok := d.actors[cfg.ID]; ok {
		return nil
	}
	rig, err := NewActiveRagdoll(d.world, cfg.Spec)
	if err != nil {
		return err
	}
	if len(cfg.TargetPose) > 0 {
		rig.SetTargetPose(cfg.TargetPose)
	}
	a := &ragdollActor{cfg: cfg, rig: rig, anchor: cfg.Anchor}
	d.actors[cfg.ID] = a
	d.order = append(d.order, cfg.ID)
	if cfg.Tracking {
		rig.SetStrength(d.cfg.Tone.Track)
		return nil
	}
	d.sendPhysical(a, cfg.Hit)
	return nil
}

func (d *RagdollDirector) sendPhysical(a *ragdollActor, hit RagdollHit) {
	a.physical = true
	a.age = 0
	a.riseSec = 0
	a.rising = false
	a.weight = d.cfg.Blend.Weight(0, false, 0)
	if hit.Impulse.Len2() <= 1e-6 {
		return
	}
	bone := int(clampFloat(float64(hit.Bone), 0, float64(len(a.rig.Bones)-1)))
	b := a.rig.Bones[bone]
	pt := b.Position
	if hit.HasPoint {
		pt = hit.Point
	}
	b.ApplyImpulse(hit.Impulse, pt)
	if hit.Spin != 0 {
		arm := pt.Sub(a.rig.Bones[0].Position)
		b.ApplyAngularImpulse(arm.Cross(hit.Impulse).Mul(hit.Spin))
	}
}

// Hit sends actor id physical with the given impulse. An actor already
// physical keeps going: the impulse lands, and age and recovery restart.
func (d *RagdollDirector) Hit(id int, hit RagdollHit) bool {
	a := d.actor(id)
	if a == nil {
		return false
	}
	d.sendPhysical(a, hit)
	return true
}

// BeginRecovery starts the hand-back to the clip pose. It does nothing for an
// actor that is not physical. It reports whether the actor exists.
func (d *RagdollDirector) BeginRecovery(id int) bool {
	a := d.actor(id)
	if a == nil {
		return false
	}
	if a.physical {
		a.rising = true
	}
	return true
}

// SetAnchor moves the tether point of actor id.
func (d *RagdollDirector) SetAnchor(id int, anchor Vec3) {
	if a := d.actor(id); a != nil {
		a.anchor = anchor
	}
}

// SetClipPose sets the motor targets of actor id from a clip pose: local
// rotations by bone index. A zero quaternion keeps that bone's target.
func (d *RagdollDirector) SetClipPose(id int, local []Quat) {
	if a := d.actor(id); a != nil {
		a.rig.SetTargetPose(local)
	}
}

// SetBoneWeight sets how strongly bone i's motor acts, in [0, 1], on top of the
// actor strength. It lets a caller keep one limb stiff and let another go limp.
func (d *RagdollDirector) SetBoneWeight(id, bone int, weight float64) {
	a := d.actor(id)
	if a == nil {
		return
	}
	for i := range a.rig.Joints {
		if a.rig.Joints[i].BoneIndex == bone {
			a.rig.Joints[i].Weight = clampFloat(weight, 0, 1)
			return
		}
	}
}

// Physical reports whether actor id has been sent physical.
func (d *RagdollDirector) Physical(id int) bool {
	a := d.actor(id)
	return a != nil && a.physical
}

// Recovering reports whether actor id is handing back to its clip.
func (d *RagdollDirector) Recovering(id int) bool {
	a := d.actor(id)
	return a != nil && a.rising
}

// Recovered reports whether actor id began recovery and its blend weight has
// faded to 0, so the clip pose fully shows.
func (d *RagdollDirector) Recovered(id int) bool {
	a := d.actor(id)
	return a != nil && a.rising && a.weight <= 1e-4
}

// Weight returns the blend weight of the physical pose over the clip, in
// [0, 1]. A tracking actor has weight 0.
func (d *RagdollDirector) Weight(id int) float64 {
	if a := d.actor(id); a != nil {
		return a.weight
	}
	return 0
}

// Age returns seconds since actor id's hit.
func (d *RagdollDirector) Age(id int) float64 {
	if a := d.actor(id); a != nil {
		return a.age
	}
	return 0
}

// Step advances the world by dt seconds in whole fixed steps. Each step sets
// every actor's motor strength from the tone, runs the motors, holds the
// tether, steps the world and advances the blend.
func (d *RagdollDirector) Step(dt float64) {
	if d == nil || d.world == nil || len(d.order) == 0 || dt <= 0 {
		return
	}
	fixed := d.cfg.FixedTimestep
	// Accumulate fractional time and consume whole steps, so rendering
	// faster than the physics rate does not run the world fast.
	d.remainder += dt
	n := int(math.Floor(d.remainder/fixed + 1e-9))
	if n > d.cfg.MaxSubsteps {
		n = d.cfg.MaxSubsteps
		d.remainder = 0 // drop excess debt rather than spiralling
	} else {
		d.remainder -= float64(float64(n) * fixed)
		if d.remainder < 0 {
			d.remainder = 0
		}
	}
	for s := 0; s < n; s++ {
		for _, id := range d.order {
			a := d.actors[id]
			if a.physical {
				a.rig.SetStrength(d.cfg.Tone.Strength(a.age, a.rising, a.riseSec, d.cfg.Blend.RiseFade))
			} else {
				a.rig.SetStrength(d.cfg.Tone.Track)
			}
			a.rig.StepPD(fixed)
			d.tether(a)
		}
		d.world.StepFixed()
		d.elapsed += fixed
		for _, id := range d.order {
			a := d.actors[id]
			if a.physical {
				a.age += fixed
				if a.rising {
					a.riseSec += fixed
				}
				a.weight = d.cfg.Blend.Weight(a.age, a.rising, a.riseSec)
			}
			d.tether(a)
		}
	}
}

// tether pulls the root back toward the anchor once it strays past 60% of the
// cap, and clamps it at the cap, removing the outward velocity.
func (d *RagdollDirector) tether(a *ragdollActor) {
	capM := a.cfg.AnchorCap
	if capM <= 0 {
		return
	}
	root := a.rig.Bones[0]
	dx := root.Position.X - a.anchor.X
	dz := root.Position.Z - a.anchor.Z
	dist := math.Sqrt(float64(dx*dx) + float64(dz*dz))
	if dist <= 1e-6 {
		return
	}
	soft := float64(capM * 0.60)
	if dist > soft {
		pull := clampFloat(float64((dist-soft)*260.0), 0, 520.0)
		root.ApplyForce(Vec3{X: -float64(dx / dist * pull), Z: -float64(dz / dist * pull)})
	}
	if dist > capM {
		root.Position.X = a.anchor.X + float64(dx/dist*capM)
		root.Position.Z = a.anchor.Z + float64(dz/dist*capM)
		vr := (float64(root.Velocity.X*dx) + float64(root.Velocity.Z*dz)) / dist
		if vr > 0 {
			root.Velocity.X -= float64(vr * dx / dist)
			root.Velocity.Z -= float64(vr * dz / dist)
		}
	}
}

// LocalRotations writes actor id's parent-local bone rotations (the root's is
// its world rotation) into dst and returns how many it wrote.
func (d *RagdollDirector) LocalRotations(id int, dst []Quat) int {
	a := d.actor(id)
	if a == nil {
		return 0
	}
	return ragdollLocalRotations(a.rig, dst)
}

func ragdollLocalRotations(r *ActiveRagdoll, dst []Quat) int {
	n := len(r.Bones)
	if n > len(dst) {
		n = len(dst)
	}
	for i := 0; i < n; i++ {
		q := r.Bones[i].Rotation
		if p := r.Parents[i]; p >= 0 {
			q = r.Bones[p].Rotation.Conjugate().Mul(q).Normalize()
		}
		dst[i] = q
	}
	return n
}

// BlendedRotations writes the local bone rotations to show: the clip pose
// slerped toward the physical pose by the actor's blend weight. clip holds local
// rotations by bone index; a bone with a zero clip quaternion takes the
// physical rotation. It returns the weight used and the number of bones
// written. Bone 0 is blended the same way, in the frame the caller keeps its
// clip root in.
func (d *RagdollDirector) BlendedRotations(id int, clip, dst []Quat) (weight float64, n int) {
	a := d.actor(id)
	if a == nil {
		return 0, 0
	}
	n = ragdollLocalRotations(a.rig, dst)
	for i := 0; i < n; i++ {
		if i < len(clip) && clip[i] != (Quat{}) {
			dst[i] = clip[i].Slerp(dst[i], a.weight)
		}
	}
	return a.weight, n
}

// PoseError returns the mean and largest angle in radians between actor id's
// physical local rotations and the clip pose, over every bone except the root.
// A bone with a zero clip quaternion is skipped.
func (d *RagdollDirector) PoseError(id int, clip []Quat) (mean, max float64) {
	a := d.actor(id)
	if a == nil {
		return 0, 0
	}
	var buf [32]Quat
	var local []Quat
	if len(a.rig.Bones) <= len(buf) {
		local = buf[:len(a.rig.Bones)]
	} else {
		local = make([]Quat, len(a.rig.Bones))
	}
	n := ragdollLocalRotations(a.rig, local)
	count := 0
	sum := 0.0
	for i := 1; i < n && i < len(clip); i++ {
		if clip[i] == (Quat{}) {
			continue
		}
		ang := ragdollQuatAngle(local[i], clip[i])
		sum += ang
		if ang > max {
			max = ang
		}
		count++
	}
	if count > 0 {
		mean = sum / float64(count)
	}
	return mean, max
}

func ragdollQuatAngle(a, b Quat) float64 {
	a, b = a.Normalize(), b.Normalize()
	dot := math.Abs(float64(a.X*b.X) + float64(a.Y*b.Y) + float64(a.Z*b.Z) + float64(a.W*b.W))
	return float64(2 * det.Acos(clampFloat(dot, 0, 1)))
}

// RagdollContactReport measures how well actor id agrees with the ground and its
// anchor at one instant.
type RagdollContactReport struct {
	// GroundContacts counts the actor's contact manifolds against the ground.
	GroundContacts int
	// MaxPenetration is the deepest contact point against the ground, in
	// metres, from the last world step.
	MaxPenetration float64
	// LowestBone is the lowest bone-collider bound above the ground surface, in
	// metres. Negative means a bone's bound is below the ground.
	LowestBone float64
	// AnchorDrift is the horizontal distance from the root to the anchor, in
	// metres.
	AnchorDrift float64
}

// MeasureContact reports the ground contact and anchor error of actor id.
func (d *RagdollDirector) MeasureContact(id int) RagdollContactReport {
	a := d.actor(id)
	if a == nil {
		return RagdollContactReport{}
	}
	var rep RagdollContactReport
	own := func(b *RigidBody) bool {
		for _, x := range a.rig.Bones {
			if x == b {
				return true
			}
		}
		return false
	}
	for _, m := range d.world.Contacts() {
		if m.IsTrigger() {
			continue
		}
		var other *RigidBody
		switch {
		case own(m.BodyA):
			other = m.BodyB
		case own(m.BodyB):
			other = m.BodyA
		default:
			continue
		}
		if other != d.ground {
			continue
		}
		rep.GroundContacts++
		for i := 0; i < m.PointCount; i++ {
			if p := m.Points[i].Penetration; p > rep.MaxPenetration {
				rep.MaxPenetration = p
			}
		}
	}
	rep.LowestBone = math.Inf(1)
	for _, b := range a.rig.Bones {
		for _, c := range b.Colliders() {
			if y := c.AABB().Min.Y - d.cfg.GroundY; y < rep.LowestBone {
				rep.LowestBone = y
			}
		}
	}
	if math.IsInf(rep.LowestBone, 1) {
		rep.LowestBone = 0
	}
	dx := a.rig.Bones[0].Position.X - a.anchor.X
	dz := a.rig.Bones[0].Position.Z - a.anchor.Z
	rep.AnchorDrift = math.Sqrt(float64(dx*dx) + float64(dz*dz))
	return rep
}

// Digest returns a deterministic 64-bit fingerprint over every actor's bodies
// and schedule state.
func (d *RagdollDirector) Digest() uint64 {
	h := fnv.New64a()
	if d == nil {
		return h.Sum64()
	}
	var buf [8]byte
	put := func(v uint64) {
		binary.LittleEndian.PutUint64(buf[:], v)
		_, _ = h.Write(buf[:])
	}
	putF := func(v float64) { put(math.Float64bits(v)) }
	putF(d.elapsed)
	for _, id := range d.order {
		a := d.actors[id]
		put(uint64(int64(id)))
		put(a.rig.Digest())
		putF(a.age)
		putF(a.riseSec)
		putF(a.weight)
		var flags uint64
		if a.rising {
			flags |= 1
		}
		if a.physical {
			flags |= 2
		}
		put(flags)
	}
	return h.Sum64()
}

// RagdollActorSnapshot is one actor's saved state.
type RagdollActorSnapshot struct {
	Config   RagdollActorConfig
	Rig      RagdollState
	Anchor   Vec3
	Age      float64
	RiseSec  float64
	Rising   bool
	Physical bool
	Weight   float64
}

// RagdollDirectorState is a full saved director: the world, including its
// contact cache, and every actor.
type RagdollDirectorState struct {
	World   WorldState
	Elapsed float64
	Actors  []RagdollActorSnapshot
}

// Capture returns a copy of the director's whole state.
func (d *RagdollDirector) Capture() RagdollDirectorState {
	if d == nil {
		return RagdollDirectorState{}
	}
	st := RagdollDirectorState{
		World:   d.world.StateSnapshot(),
		Elapsed: d.elapsed,
		Actors:  make([]RagdollActorSnapshot, 0, len(d.order)),
	}
	st.World.Accumulator = d.remainder
	for _, id := range d.order {
		a := d.actors[id]
		st.Actors = append(st.Actors, RagdollActorSnapshot{
			Config:   a.cfg,
			Rig:      a.rig.CaptureState(),
			Anchor:   a.anchor,
			Age:      a.age,
			RiseSec:  a.riseSec,
			Rising:   a.rising,
			Physical: a.physical,
			Weight:   a.weight,
		})
	}
	return st
}

// Restore returns the director to a state from Capture. If the actor set
// differs from the saved one, the world is rebuilt first.
func (d *RagdollDirector) Restore(st RagdollDirectorState) error {
	if d == nil {
		return errors.New("physics: nil RagdollDirector")
	}
	same := len(st.Actors) == len(d.order)
	if same {
		for i, as := range st.Actors {
			if d.order[i] != as.Config.ID {
				same = false
				break
			}
		}
	}
	if !same {
		d.resetWorld()
		for _, as := range st.Actors {
			cfg := as.Config
			cfg.Tracking = true // the saved state decides the phase; skip the hit
			if err := d.AddActor(cfg); err != nil {
				return err
			}
		}
	}
	for _, as := range st.Actors {
		a := d.actors[as.Config.ID]
		if a == nil {
			return fmt.Errorf("physics: restore: actor %d missing", as.Config.ID)
		}
		if err := a.rig.RestoreState(as.Rig); err != nil {
			return err
		}
		a.cfg = as.Config
		a.anchor = as.Anchor
		a.age = as.Age
		a.riseSec = as.RiseSec
		a.rising = as.Rising
		a.physical = as.Physical
		a.weight = as.Weight
	}
	// The world state goes last so the force captured in the world snapshot
	// is the pending force left after the rig restore.
	d.world.ApplyState(st.World)
	d.remainder = st.World.Accumulator
	if d.remainder < 0 {
		d.remainder = 0
	}
	d.elapsed = st.Elapsed
	return nil
}

type ragdollRingEntry struct {
	key   uint64
	state RagdollDirectorState
}

// Record saves the current state in the ring under key, replacing an entry with
// the same key, and dropping the oldest entry when the ring is full. Replay
// and rollback use it with a tick number as the key.
func (d *RagdollDirector) Record(key uint64) {
	if d == nil {
		return
	}
	e := ragdollRingEntry{key: key, state: d.Capture()}
	for i := range d.ring {
		if d.ring[i].key == key {
			d.ring[i] = e
			return
		}
	}
	if len(d.ring) >= d.cfg.RingSize {
		copy(d.ring, d.ring[1:])
		d.ring[len(d.ring)-1] = e
		return
	}
	d.ring = append(d.ring, e)
}

// HasKey reports whether the ring holds a state for key.
func (d *RagdollDirector) HasKey(key uint64) bool {
	if d == nil {
		return false
	}
	for i := range d.ring {
		if d.ring[i].key == key {
			return true
		}
	}
	return false
}

// RestoreKey restores the state recorded under key. It returns false if there
// is none or the restore fails.
func (d *RagdollDirector) RestoreKey(key uint64) bool {
	if d == nil {
		return false
	}
	for i := len(d.ring) - 1; i >= 0; i-- {
		if d.ring[i].key == key {
			return d.Restore(d.ring[i].state) == nil
		}
	}
	return false
}
