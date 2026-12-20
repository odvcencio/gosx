package physics

import (
	"encoding/json"
	"sort"
)

// BodyState is the serializable state for one rigid body in a physics world.
type BodyState struct {
	ID              string  `json:"id,omitempty"`
	Index           int     `json:"index"`
	Position        Vec3    `json:"position"`
	Rotation        Quat    `json:"rotation"`
	Velocity        Vec3    `json:"velocity,omitempty"`
	AngularVelocity Vec3    `json:"angularVelocity,omitempty"`
	Force           Vec3    `json:"force,omitempty"`
	Torque          Vec3    `json:"torque,omitempty"`
	Sleeping        bool    `json:"sleeping,omitempty"`
	SleepTimer      float64 `json:"sleepTimer,omitempty"`
}

// ContactPointState holds warm-start impulses for one contact point.
type ContactPointState struct {
	LocalA         Vec3       `json:"localA"`
	LocalB         Vec3       `json:"localB"`
	NormalImpulse  float64    `json:"normalImpulse"`
	TangentImpulse [2]float64 `json:"tangentImpulse"`
}

// ContactCacheState captures the warm-start contact cache for one collider pair.
type ContactCacheState struct {
	A      int                 `json:"a"`
	B      int                 `json:"b"`
	Points []ContactPointState `json:"points,omitempty"`
}

// ConstraintState captures persistent warm-start and lazily initialized pose data for a joint.
type ConstraintState struct {
	Kind             string     `json:"kind,omitempty"`
	Scalar           float64    `json:"scalar,omitempty"`
	VecA             Vec3       `json:"vecA,omitempty"`
	VecB             Vec3       `json:"vecB,omitempty"`
	Angular2         [2]float64 `json:"angular2,omitempty"`
	Motor            float64    `json:"motor,omitempty"`
	Limit            float64    `json:"limit,omitempty"`
	RefReady         bool       `json:"refReady,omitempty"`
	RefA             Vec3       `json:"refA,omitempty"`
	RefB             Vec3       `json:"refB,omitempty"`
	PoseReady        bool       `json:"poseReady,omitempty"`
	RelativeRotation Quat       `json:"relativeRotation,omitempty"`
}

// BodyPairState identifies a pair of rigid bodies by deterministic body index.
type BodyPairState struct {
	A int `json:"a"`
	B int `json:"b"`
}

// WorldState is the compact authoritative state a transport layer broadcasts.
//
// Characters holds every character controller's state. Triggers lists the
// trigger pairs that touched in the last step, which is what decides whether
// the next step reports a pair as entering or staying.
type WorldState struct {
	Bodies       []BodyState         `json:"bodies,omitempty"`
	Characters   []CharacterState    `json:"characters,omitempty"`
	Triggers     []TriggerPairState  `json:"triggers,omitempty"`
	Steps        uint64              `json:"steps,omitempty"`
	Accumulator  float64             `json:"accumulator,omitempty"`
	Contacts     []ContactCacheState `json:"contacts,omitempty"`
	Constraints  []ConstraintState   `json:"constraints,omitempty"`
	IgnoredPairs []BodyPairState     `json:"ignoredPairs,omitempty"`
	DynamicCCD   bool                `json:"dynamicCCD,omitempty"`
}

// Snapshot returns a restorable physics checkpoint for rollback or replay.
func (w *World) Snapshot() []byte {
	return w.State()
}

// Restore applies a previously captured Snapshot or State payload (either GSXP
// binary or JSON).
func (w *World) Restore(snapshot []byte) {
	if w == nil || len(snapshot) == 0 {
		return
	}
	if len(snapshot) >= len(binarySnapshotMagic) && string(snapshot[:len(binarySnapshotMagic)]) == binarySnapshotMagic {
		_ = w.UnmarshalBinary(snapshot)
		return
	}
	var state WorldState
	if err := json.Unmarshal(snapshot, &state); err != nil {
		return
	}
	w.ApplyState(state)
}

// State returns the current authoritative state as JSON for broadcast.
func (w *World) State() []byte {
	if w == nil {
		return nil
	}
	data, err := json.Marshal(w.StateSnapshot())
	if err != nil {
		return nil
	}
	return data
}

// StateSnapshot returns a typed copy of the world's dynamic body state, its
// character states and its trigger overlaps.
func (w *World) StateSnapshot() WorldState {
	if w == nil {
		return WorldState{}
	}
	if len(w.bodies) == 0 {
		return WorldState{Steps: w.steps, Accumulator: w.accumulator, DynamicCCD: w.dynamicCCD}
	}
	state := WorldState{
		Bodies:      make([]BodyState, 0, len(w.bodies)),
		Steps:       w.steps,
		Accumulator: w.accumulator,
		DynamicCCD:  w.dynamicCCD,
	}
	if len(w.characters) > 0 {
		state.Characters = make([]CharacterState, 0, len(w.characters))
		for _, c := range w.characters {
			state.Characters = append(state.Characters, c.State())
		}
	}
	if len(w.triggerPairs) > 0 {
		state.Triggers = w.TriggerOverlaps(make([]TriggerPairState, 0, len(w.triggerPairs)))
	}
	if len(w.contactCache) > 0 {
		keys := make([]contactCacheKey, 0, len(w.contactCache))
		//gosx:allow map-range snapshot serializes live contact pairs deterministically
		for k, cm := range w.contactCache {
			if cm != nil && cm.Count > 0 {
				keys = append(keys, k)
			}
		}
		sort.Slice(keys, func(i, j int) bool {
			if keys[i].a != keys[j].a {
				return keys[i].a < keys[j].a
			}
			return keys[i].b < keys[j].b
		})
		if len(keys) > 0 {
			state.Contacts = make([]ContactCacheState, 0, len(keys))
			for _, k := range keys {
				cm := w.contactCache[k]
				pts := make([]ContactPointState, cm.Count)
				for i := 0; i < cm.Count; i++ {
					p := cm.Points[i]
					pts[i] = ContactPointState{
						LocalA:         p.LocalA,
						LocalB:         p.LocalB,
						NormalImpulse:  p.NormalImpulse,
						TangentImpulse: p.TangentImpulse,
					}
				}
				state.Contacts = append(state.Contacts, ContactCacheState{A: k.a, B: k.b, Points: pts})
			}
		}
	}
	if len(w.constraints) > 0 {
		state.Constraints = make([]ConstraintState, len(w.constraints))
		for i, c := range w.constraints {
			if codec, ok := c.(constraintStateCodec); ok {
				state.Constraints[i] = codec.captureState()
			}
		}
	}
	if len(w.ignoredPairs) > 0 {
		keys := make([]bodyPairKey, 0, len(w.ignoredPairs))
		//gosx:allow map-range snapshot serializes ignored body pairs deterministically
		for k := range w.ignoredPairs {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool {
			if keys[i].a != keys[j].a {
				return keys[i].a < keys[j].a
			}
			return keys[i].b < keys[j].b
		})
		state.IgnoredPairs = make([]BodyPairState, len(keys))
		for i, k := range keys {
			state.IgnoredPairs[i] = BodyPairState{A: k.a, B: k.b}
		}
	}
	for _, body := range w.bodies {
		if body == nil {
			continue
		}
		state.Bodies = append(state.Bodies, BodyState{
			ID:              body.ID,
			Index:           body.index,
			Position:        body.Position,
			Rotation:        body.Rotation,
			Velocity:        body.Velocity,
			AngularVelocity: body.AngularVelocity,
			Force:           body.force,
			Torque:          body.torque,
			Sleeping:        body.sleeping,
			SleepTimer:      body.sleepTimer,
		})
	}
	return state
}

// ApplyState restores matching body transforms and velocities from a
// snapshot, then matching character states, and replaces the trigger overlaps
// with the snapshot's list. Bodies and characters match by index, then by ID;
// ones the snapshot does not name keep their state. DynamicCCD is a world
// setting and is restored even when the world has no bodies.
func (w *World) ApplyState(state WorldState) {
	if w == nil {
		return
	}
	w.dynamicCCD = state.DynamicCCD
	w.steps = state.Steps
	w.accumulator = state.Accumulator
	if len(state.Bodies) == 0 {
		return
	}
	defer w.applyCharactersAndTriggers(state)
	w.broadphaseStep = 0
	w.queryBuilt = 0
	w.restoreContactCache(state.Contacts)
	w.restoreConstraints(state.Constraints)
	w.restoreIgnoredPairs(state.IgnoredPairs)
	byIndex := make(map[int]*RigidBody, len(w.bodies))
	byID := make(map[string]*RigidBody, len(w.bodies))
	for _, body := range w.bodies {
		if body == nil {
			continue
		}
		byIndex[body.index] = body
		if body.ID != "" {
			byID[body.ID] = body
		}
	}
	for _, item := range state.Bodies {
		body := byIndex[item.Index]
		if body == nil && item.ID != "" {
			body = byID[item.ID]
		}
		if body == nil {
			continue
		}
		body.Position = item.Position
		body.Rotation = restoredRotation(item.Rotation)
		body.Velocity = item.Velocity
		body.AngularVelocity = item.AngularVelocity
		body.force = item.Force
		body.torque = item.Torque
		if body.CanSleep {
			body.sleeping = item.Sleeping
			body.sleepTimer = item.SleepTimer
		} else {
			body.sleeping = false
			body.sleepTimer = 0
		}
		body.refreshWorldInertia()
	}
}

func (w *World) restoreContactCache(contacts []ContactCacheState) {
	if len(w.contactCache) > 0 {
		//gosx:allow map-range return pooled entries to cachePool on rollback
		for k, cm := range w.contactCache {
			delete(w.contactCache, k)
			if cm != nil {
				w.cachePool = append(w.cachePool, cm)
			}
		}
	}
	if len(contacts) == 0 {
		return
	}
	if w.contactCache == nil {
		w.contactCache = make(map[contactCacheKey]*cachedManifold, len(contacts))
	}
	for _, entry := range contacts {
		a, b := entry.A, entry.B
		if b < a {
			a, b = b, a
		}
		cm := w.takeCacheEntry()
		n := len(entry.Points)
		if n > len(cm.Points) {
			n = len(cm.Points)
		}
		cm.Count = n
		for i := 0; i < n; i++ {
			p := entry.Points[i]
			cm.Points[i] = cachedContactPoint{
				LocalA:         p.LocalA,
				LocalB:         p.LocalB,
				NormalImpulse:  p.NormalImpulse,
				TangentImpulse: p.TangentImpulse,
			}
		}
		cm.touchedStep = w.steps
		w.contactCache[contactCacheKey{a: a, b: b}] = cm
	}
}

func (w *World) restoreIgnoredPairs(pairs []BodyPairState) {
	clear(w.ignoredPairs)
	if len(pairs) == 0 {
		return
	}
	if w.ignoredPairs == nil {
		w.ignoredPairs = make(map[bodyPairKey]struct{}, len(pairs))
	}
	for _, pair := range pairs {
		w.ignoredPairs[orderedBodyPairKey(pair.A, pair.B)] = struct{}{}
	}
}

func (w *World) restoreConstraints(states []ConstraintState) {
	for i, c := range w.constraints {
		codec, ok := c.(constraintStateCodec)
		if !ok {
			continue
		}
		if i < len(states) {
			codec.restoreState(states[i])
		} else {
			codec.resetWarmStart()
		}
	}
}

// applyCharactersAndTriggers restores the character and trigger parts of a
// snapshot. It runs after the body states, so a character's position wins
// over its body's.
func (w *World) applyCharactersAndTriggers(state WorldState) {
	byIndex := make(map[int]*Collider, len(w.colliders))
	for _, collider := range w.colliders {
		if collider != nil && collider.index != 0 {
			byIndex[collider.index] = collider
		}
	}
	for _, item := range state.Characters {
		if c := w.characterFor(item); c != nil {
			c.applyState(item, byIndex[item.GroundCollider])
		}
	}
	w.restoreTriggers(state.Triggers, byIndex)
}

// characterFor finds the character a state belongs to, by index and then by
// ID.
func (w *World) characterFor(item CharacterState) *Character {
	for _, c := range w.characters {
		if c.index == item.Index {
			return c
		}
	}
	if item.ID == "" {
		return nil
	}
	for _, c := range w.characters {
		if c.ID == item.ID {
			return c
		}
	}
	return nil
}

// restoredRotation keeps a snapshot rotation bit for bit. Normalizing a
// quaternion that is already unit length changes its last bit about one time
// in thirty, which would make a restored world drift from the one that wrote
// the snapshot. Only a rotation visibly off unit length, such as one typed by
// hand, is normalized.
func restoredRotation(q Quat) Quat {
	length2 := float64(q.X*q.X) + float64(q.Y*q.Y) + float64(q.Z*q.Z) + float64(q.W*q.W)
	if length2 > 1-1e-9 && length2 < 1+1e-9 {
		return q
	}
	return q.Normalize()
}
