package physics

import (
	"encoding/binary"
	"errors"
	"fmt"
	"hash/fnv"
	"math"

	"m31labs.dev/gosx/det"
)

// RagdollJointKind selects the constraint type connecting a ragdoll bone to its parent.
type RagdollJointKind uint8

const (
	RagdollJointConeTwist RagdollJointKind = iota
	RagdollJointHinge
	RagdollJointFixed
)

// RagdollBoneSpec configures one bone rigid body and its joint to a parent bone.
type RagdollBoneSpec struct {
	Name        string
	Parent      int // -1 for root bone; otherwise index < current bone index
	Body        BodyConfig
	Collider    ColliderConfig
	HasCollider bool

	JointKind    RagdollJointKind
	AttachParent Vec3
	AttachChild  Vec3
	AxisParent   Vec3
	AxisChild    Vec3

	// Cone-twist limits (radians).
	SwingLimit1 float64
	SwingLimit2 float64
	TwistLimit  float64

	// Hinge limits (radians).
	LimitEnabled bool
	LowerLimit   float64
	UpperLimit   float64

	// PD motor controller gains (Newton-meters per rad, N-m-s/rad, max N-m).
	Stiffness     float64
	Damping       float64
	MaxTorque     float64
	InitialTarget Quat
	InitialWeight float64 // 0 defaults to 1 when Stiffness > 0
}

// RagdollSpec describes an articulated ragdoll skeleton and PD motor setup.
type RagdollSpec struct {
	Bones                    []RagdollBoneSpec
	DisableAdjacentCollision bool
	Strength                 float64 // Global multiplier [0, 1]; <= 0 means 1 unless ExplicitLimp
	ExplicitLimp             bool
}

// RagdollJoint holds one articulated joint and its PD controller state.
type RagdollJoint struct {
	BoneIndex        int
	ParentIndex      int
	Kind             RagdollJointKind
	Constraint       Constraint
	HingeAxisLocal   Vec3
	TargetLocal      Quat
	TargetAngularVel Vec3
	Stiffness        float64
	Damping          float64
	MaxTorque        float64
	Weight           float64
	LastTorque       Vec3
}

// ActiveRagdoll manages an articulated multi-body skeleton with deterministic
// joint limits and a PD-controller motor solver inside a World.
type ActiveRagdoll struct {
	world     *World
	Bones     []*RigidBody
	BoneNames []string
	nameIndex map[string]int
	Parents   []int
	Joints    []RagdollJoint
	Strength  float64
}

// NewActiveRagdoll constructs the bodies, colliders, constraints, and PD joints
// for spec inside world w. Bones must be ordered parent-before-child.
func NewActiveRagdoll(w *World, spec RagdollSpec) (*ActiveRagdoll, error) {
	if w == nil {
		return nil, errors.New("physics: NewActiveRagdoll requires non-nil World")
	}
	if len(spec.Bones) == 0 {
		return nil, errors.New("physics: ragdoll spec has no bones")
	}

	strength := spec.Strength
	if spec.ExplicitLimp {
		strength = clampFloat(strength, 0, 1)
	} else if strength <= 0 {
		strength = 1
	} else {
		strength = clampFloat(strength, 0, 1)
	}

	// Validate every bone before adding the first body: a late error must
	// not leave earlier bodies registered in the live world.
	seenNames := make(map[string]bool, len(spec.Bones))
	for i, bs := range spec.Bones {
		if bs.Name != "" {
			if seenNames[bs.Name] {
				return nil, fmt.Errorf("physics: duplicate ragdoll bone %q", bs.Name)
			}
			seenNames[bs.Name] = true
		}
		if bs.Parent >= i || bs.Parent < -1 {
			return nil, fmt.Errorf("physics: ragdoll bone %d (%q) has invalid parent %d (must be < index)", i, bs.Name, bs.Parent)
		}
	}

	n := len(spec.Bones)
	r := &ActiveRagdoll{
		world:     w,
		Bones:     make([]*RigidBody, n),
		BoneNames: make([]string, n),
		nameIndex: make(map[string]int, n),
		Parents:   make([]int, n),
		Strength:  strength,
	}

	for i, bs := range spec.Bones {
		if bs.Name != "" {
			if _, dup := r.nameIndex[bs.Name]; dup {
				return nil, fmt.Errorf("physics: duplicate ragdoll bone %q", bs.Name)
			}
			r.nameIndex[bs.Name] = i
		}
		if bs.Parent >= i || bs.Parent < -1 {
			return nil, fmt.Errorf("physics: ragdoll bone %d (%q) has invalid parent %d (must be < index)", i, bs.Name, bs.Parent)
		}
		r.BoneNames[i] = bs.Name
		r.Parents[i] = bs.Parent

		bodyCfg := bs.Body
		if bodyCfg.ID == "" && bs.Name != "" {
			bodyCfg.ID = bs.Name
		}
		if bodyCfg.Mass <= 0 && bs.Parent >= 0 {
			bodyCfg.Mass = 1
		}
		body := w.AddBody(bodyCfg)
		r.Bones[i] = body

		hasCol := bs.HasCollider || bs.Collider.Shape != 0
		if hasCol {
			body.AddCollider(bs.Collider)
		}
	}

	for i, bs := range spec.Bones {
		if bs.Parent < 0 {
			continue
		}
		parentBody := r.Bones[bs.Parent]
		childBody := r.Bones[i]
		if spec.DisableAdjacentCollision {
			w.IgnorePair(parentBody, childBody)
		}

		axisA := bs.AxisParent
		if axisA.Len2() <= epsilon {
			axisA = Vec3{Y: 1}
		} else {
			axisA = axisA.Normalize()
		}
		axisB := bs.AxisChild
		if axisB.Len2() <= epsilon {
			axisB = axisA
		} else {
			axisB = axisB.Normalize()
		}

		var c Constraint
		switch bs.JointKind {
		case RagdollJointHinge:
			c = &HingeConstraint{
				BodyA:        parentBody,
				BodyB:        childBody,
				AttachA:      bs.AttachParent,
				AttachB:      bs.AttachChild,
				AxisA:        axisA,
				AxisB:        axisB,
				LimitEnabled: bs.LimitEnabled || bs.LowerLimit != 0 || bs.UpperLimit != 0,
				LowerLimit:   bs.LowerLimit,
				UpperLimit:   bs.UpperLimit,
			}
		case RagdollJointFixed:
			rel := parentBody.Rotation.Conjugate().Mul(childBody.Rotation).Normalize()
			c = &FixedConstraint{
				BodyA:            parentBody,
				BodyB:            childBody,
				AttachA:          bs.AttachParent,
				AttachB:          bs.AttachChild,
				RelativeRotation: rel,
				poseReady:        true,
			}
		default:
			c = &ConeTwistConstraint{
				BodyA:             parentBody,
				BodyB:             childBody,
				AttachA:           bs.AttachParent,
				AttachB:           bs.AttachChild,
				AxisA:             axisA,
				AxisB:             axisB,
				SwingLimitEnabled: bs.SwingLimit1 > 0 || bs.SwingLimit2 > 0,
				SwingLimit1:       bs.SwingLimit1,
				SwingLimit2:       bs.SwingLimit2,
				TwistLimitEnabled: bs.TwistLimit > 0,
				TwistLimit:        bs.TwistLimit,
			}
		}
		w.AddConstraint(c)

		target := bs.InitialTarget
		if target == (Quat{}) {
			target = parentBody.Rotation.Conjugate().Mul(childBody.Rotation).Normalize()
		} else {
			target = target.Normalize()
		}
		weight := bs.InitialWeight
		if weight <= 0 && (bs.Stiffness > 0 || bs.Damping > 0) {
			weight = 1
		}
		r.Joints = append(r.Joints, RagdollJoint{
			BoneIndex:      i,
			ParentIndex:    bs.Parent,
			Kind:           bs.JointKind,
			Constraint:     c,
			HingeAxisLocal: axisA,
			TargetLocal:    target,
			Stiffness:      maxFloat(0, bs.Stiffness),
			Damping:        maxFloat(0, bs.Damping),
			MaxTorque:      maxFloat(0, bs.MaxTorque),
			Weight:         clampFloat(weight, 0, 1),
		})
	}

	return r, nil
}

// HumanoidRagdollSpec returns an 11-bone articulated humanoid ragdoll spec
// rooted at rootPos with anatomical cone-twist/hinge limits and PD gains.
func HumanoidRagdollSpec(rootPos Vec3) RagdollSpec {
	p := rootPos
	return RagdollSpec{
		DisableAdjacentCollision: true,
		Strength:                 1.0,
		Bones: []RagdollBoneSpec{
			{ // 0: pelvis
				Name:        "pelvis",
				Parent:      -1,
				Body:        BodyConfig{Mass: 14, Position: p, LinearDamping: 0.05, AngularDamping: 0.2},
				Collider:    ColliderConfig{Shape: ShapeBox, Width: 0.28, Height: 0.2, Depth: 0.2},
				HasCollider: true,
			},
			{ // 1: torso
				Name:         "torso",
				Parent:       0,
				Body:         BodyConfig{Mass: 18, Position: p.Add(Vec3{Y: 0.34}), LinearDamping: 0.05, AngularDamping: 0.2},
				Collider:     ColliderConfig{Shape: ShapeCapsule, Radius: 0.14, Height: 0.24},
				HasCollider:  true,
				JointKind:    RagdollJointConeTwist,
				AttachParent: Vec3{Y: 0.12},
				AttachChild:  Vec3{Y: -0.22},
				AxisParent:   Vec3{Y: 1},
				AxisChild:    Vec3{Y: 1},
				SwingLimit1:  0.45, SwingLimit2: 0.35, TwistLimit: 0.4,
				Stiffness: 180, Damping: 18, MaxTorque: 220,
			},
			{ // 2: head
				Name:         "head",
				Parent:       1,
				Body:         BodyConfig{Mass: 4.5, Position: p.Add(Vec3{Y: 0.72}), LinearDamping: 0.05, AngularDamping: 0.2},
				Collider:     ColliderConfig{Shape: ShapeSphere, Radius: 0.12},
				HasCollider:  true,
				JointKind:    RagdollJointConeTwist,
				AttachParent: Vec3{Y: 0.24},
				AttachChild:  Vec3{Y: -0.14},
				AxisParent:   Vec3{Y: 1},
				AxisChild:    Vec3{Y: 1},
				SwingLimit1:  0.6, SwingLimit2: 0.5, TwistLimit: 0.7,
				Stiffness: 70, Damping: 7, MaxTorque: 90,
			},
			{ // 3: leftUpperArm
				Name:         "leftUpperArm",
				Parent:       1,
				Body:         BodyConfig{Mass: 2.5, Position: p.Add(Vec3{X: -0.32, Y: 0.48}), Rotation: QuatFromAxisAngle(Vec3{Z: 1}, det.Pi*0.5), AngularDamping: 0.2},
				Collider:     ColliderConfig{Shape: ShapeCapsule, Radius: 0.06, Height: 0.22},
				HasCollider:  true,
				JointKind:    RagdollJointConeTwist,
				AttachParent: Vec3{X: -0.18, Y: 0.14},
				AttachChild:  Vec3{Y: 0.14},
				AxisParent:   Vec3{X: -1},
				AxisChild:    Vec3{Y: -1},
				SwingLimit1:  1.2, SwingLimit2: 1.0, TwistLimit: 0.8,
				Stiffness: 65, Damping: 6.5, MaxTorque: 85,
			},
			{ // 4: leftLowerArm
				Name:         "leftLowerArm",
				Parent:       3,
				Body:         BodyConfig{Mass: 1.8, Position: p.Add(Vec3{X: -0.60, Y: 0.48}), Rotation: QuatFromAxisAngle(Vec3{Z: 1}, det.Pi*0.5), AngularDamping: 0.2},
				Collider:     ColliderConfig{Shape: ShapeCapsule, Radius: 0.05, Height: 0.20},
				HasCollider:  true,
				JointKind:    RagdollJointHinge,
				AttachParent: Vec3{Y: -0.14},
				AttachChild:  Vec3{Y: 0.14},
				AxisParent:   Vec3{Z: 1},
				AxisChild:    Vec3{Z: 1},
				LimitEnabled: true, LowerLimit: 0.0, UpperLimit: 2.2,
				Stiffness: 45, Damping: 4.5, MaxTorque: 60,
			},
			{ // 5: rightUpperArm
				Name:         "rightUpperArm",
				Parent:       1,
				Body:         BodyConfig{Mass: 2.5, Position: p.Add(Vec3{X: 0.32, Y: 0.48}), Rotation: QuatFromAxisAngle(Vec3{Z: 1}, -det.Pi*0.5), AngularDamping: 0.2},
				Collider:     ColliderConfig{Shape: ShapeCapsule, Radius: 0.06, Height: 0.22},
				HasCollider:  true,
				JointKind:    RagdollJointConeTwist,
				AttachParent: Vec3{X: 0.18, Y: 0.14},
				AttachChild:  Vec3{Y: 0.14},
				AxisParent:   Vec3{X: 1},
				AxisChild:    Vec3{Y: -1},
				SwingLimit1:  1.2, SwingLimit2: 1.0, TwistLimit: 0.8,
				Stiffness: 65, Damping: 6.5, MaxTorque: 85,
			},
			{ // 6: rightLowerArm
				Name:         "rightLowerArm",
				Parent:       5,
				Body:         BodyConfig{Mass: 1.8, Position: p.Add(Vec3{X: 0.60, Y: 0.48}), Rotation: QuatFromAxisAngle(Vec3{Z: 1}, -det.Pi*0.5), AngularDamping: 0.2},
				Collider:     ColliderConfig{Shape: ShapeCapsule, Radius: 0.05, Height: 0.20},
				HasCollider:  true,
				JointKind:    RagdollJointHinge,
				AttachParent: Vec3{Y: -0.14},
				AttachChild:  Vec3{Y: 0.14},
				AxisParent:   Vec3{Z: 1},
				AxisChild:    Vec3{Z: 1},
				LimitEnabled: true, LowerLimit: -2.2, UpperLimit: 0.0,
				Stiffness: 45, Damping: 4.5, MaxTorque: 60,
			},
			{ // 7: leftUpperLeg
				Name:         "leftUpperLeg",
				Parent:       0,
				Body:         BodyConfig{Mass: 6.0, Position: p.Add(Vec3{X: -0.10, Y: -0.28}), AngularDamping: 0.2},
				Collider:     ColliderConfig{Shape: ShapeCapsule, Radius: 0.075, Height: 0.26},
				HasCollider:  true,
				JointKind:    RagdollJointConeTwist,
				AttachParent: Vec3{X: -0.10, Y: -0.08},
				AttachChild:  Vec3{Y: 0.20},
				AxisParent:   Vec3{Y: -1},
				AxisChild:    Vec3{Y: -1},
				SwingLimit1:  1.1, SwingLimit2: 0.7, TwistLimit: 0.5,
				Stiffness: 120, Damping: 12, MaxTorque: 160,
			},
			{ // 8: leftLowerLeg
				Name:         "leftLowerLeg",
				Parent:       7,
				Body:         BodyConfig{Mass: 4.0, Position: p.Add(Vec3{X: -0.10, Y: -0.68}), AngularDamping: 0.2},
				Collider:     ColliderConfig{Shape: ShapeCapsule, Radius: 0.06, Height: 0.26},
				HasCollider:  true,
				JointKind:    RagdollJointHinge,
				AttachParent: Vec3{Y: -0.20},
				AttachChild:  Vec3{Y: 0.20},
				AxisParent:   Vec3{X: 1},
				AxisChild:    Vec3{X: 1},
				LimitEnabled: true, LowerLimit: -2.2, UpperLimit: 0.05,
				Stiffness: 90, Damping: 9, MaxTorque: 120,
			},
			{ // 9: rightUpperLeg
				Name:         "rightUpperLeg",
				Parent:       0,
				Body:         BodyConfig{Mass: 6.0, Position: p.Add(Vec3{X: 0.10, Y: -0.28}), AngularDamping: 0.2},
				Collider:     ColliderConfig{Shape: ShapeCapsule, Radius: 0.075, Height: 0.26},
				HasCollider:  true,
				JointKind:    RagdollJointConeTwist,
				AttachParent: Vec3{X: 0.10, Y: -0.08},
				AttachChild:  Vec3{Y: 0.20},
				AxisParent:   Vec3{Y: -1},
				AxisChild:    Vec3{Y: -1},
				SwingLimit1:  1.1, SwingLimit2: 0.7, TwistLimit: 0.5,
				Stiffness: 120, Damping: 12, MaxTorque: 160,
			},
			{ // 10: rightLowerLeg
				Name:         "rightLowerLeg",
				Parent:       9,
				Body:         BodyConfig{Mass: 4.0, Position: p.Add(Vec3{X: 0.10, Y: -0.68}), AngularDamping: 0.2},
				Collider:     ColliderConfig{Shape: ShapeCapsule, Radius: 0.06, Height: 0.26},
				HasCollider:  true,
				JointKind:    RagdollJointHinge,
				AttachParent: Vec3{Y: -0.20},
				AttachChild:  Vec3{Y: 0.20},
				AxisParent:   Vec3{X: 1},
				AxisChild:    Vec3{X: 1},
				LimitEnabled: true, LowerLimit: -2.2, UpperLimit: 0.05,
				Stiffness: 90, Damping: 9, MaxTorque: 120,
			},
		},
	}
}

// BoneIndex returns the index of a named bone, or -1 if unknown.
func (r *ActiveRagdoll) BoneIndex(name string) int {
	if r == nil {
		return -1
	}
	if idx, ok := r.nameIndex[name]; ok {
		return idx
	}
	return -1
}

// SetStrength sets the global PD motor strength in [0, 1].
// 0 gives a completely limp ragdoll; 1 applies full configured stiffness and max torque.
func (r *ActiveRagdoll) SetStrength(strength float64) {
	if r == nil {
		return
	}
	r.Strength = clampFloat(strength, 0, 1)
}

// SetTargetRotation updates the target local rotation for the joint driving boneIdx.
func (r *ActiveRagdoll) SetTargetRotation(boneIdx int, targetLocal Quat) {
	if r == nil {
		return
	}
	q := targetLocal.Normalize()
	for i := range r.Joints {
		if r.Joints[i].BoneIndex == boneIdx {
			r.Joints[i].TargetLocal = q
			return
		}
	}
}

// SetTargetRotationByName updates the target local rotation for a named bone.
func (r *ActiveRagdoll) SetTargetRotationByName(boneName string, targetLocal Quat) error {
	idx := r.BoneIndex(boneName)
	if idx < 0 {
		return fmt.Errorf("physics: unknown ragdoll bone %q", boneName)
	}
	r.SetTargetRotation(idx, targetLocal)
	return nil
}

// SetTargetPose sets target local rotations indexed by bone index (root bone entry ignored).
func (r *ActiveRagdoll) SetTargetPose(localRotations []Quat) {
	if r == nil {
		return
	}
	for i := range r.Joints {
		b := r.Joints[i].BoneIndex
		if b >= 0 && b < len(localRotations) {
			q := localRotations[b]
			if q != (Quat{}) {
				r.Joints[i].TargetLocal = q.Normalize()
			}
		}
	}
}

// SetJointGains configures PD gains and torque limit for the joint driving boneIdx.
func (r *ActiveRagdoll) SetJointGains(boneIdx int, stiffness, damping, maxTorque, weight float64) {
	if r == nil {
		return
	}
	for i := range r.Joints {
		if r.Joints[i].BoneIndex == boneIdx {
			r.Joints[i].Stiffness = maxFloat(0, stiffness)
			r.Joints[i].Damping = maxFloat(0, damping)
			r.Joints[i].MaxTorque = maxFloat(0, maxTorque)
			r.Joints[i].Weight = clampFloat(weight, 0, 1)
			return
		}
	}
}

// StepPD evaluates the deterministic PD-controller for every active joint in
// declaration order and applies equal-and-opposite torques to child and parent
// rigid bodies. Call StepPD(dt) before World.StepFixed().
func (r *ActiveRagdoll) StepPD(dt float64) {
	if r == nil || dt <= 0 || r.Strength <= 0 {
		if r != nil {
			for i := range r.Joints {
				r.Joints[i].LastTorque = Vec3{}
			}
		}
		return
	}

	for i := range r.Joints {
		j := &r.Joints[i]
		j.LastTorque = Vec3{}
		effW := float64(r.Strength * j.Weight)
		if effW <= 0 || (j.Stiffness <= 0 && j.Damping <= 0) {
			continue
		}
		parent := r.Bones[j.ParentIndex]
		child := r.Bones[j.BoneIndex]
		if parent == nil || child == nil || !child.IsDynamic() {
			continue
		}

		qDesired := parent.Rotation.Mul(j.TargetLocal).Normalize()
		qErr := qDesired.Mul(child.Rotation.Conjugate()).Normalize()
		if qErr.W < 0 {
			qErr = Quat{X: -qErr.X, Y: -qErr.Y, Z: -qErr.Z, W: -qErr.W}
		}

		sinHalf := math.Sqrt(float64(qErr.X*qErr.X) + float64(qErr.Y*qErr.Y) + float64(qErr.Z*qErr.Z))
		var rotVec Vec3
		if sinHalf > epsilon {
			angle := 2 * det.Atan2(sinHalf, qErr.W)
			axis := Vec3{X: qErr.X, Y: qErr.Y, Z: qErr.Z}.Div(sinHalf)
			rotVec = axis.Mul(angle)
		}

		targetW := parent.Rotation.Rotate(j.TargetAngularVel)
		relW := child.AngularVelocity.Sub(parent.AngularVelocity)
		velErr := targetW.Sub(relW)

		kp := float64(j.Stiffness * effW)
		kd := float64(j.Damping * effW)
		// Stable PD (Tan et al. 2011): predict velocity decay over dt using
		// effective rotational inertia along the torque direction so high gains
		// remain unconditionally stable at finite timesteps.
		rawTorque := rotVec.Sub(relW.Mul(dt)).Mul(kp).Add(velErr.Mul(kd))
		if rawTorque.Len2() > epsilon {
			tDir := rawTorque.Normalize()
			effInvI := angularEffectiveMass(tDir, parent.invInertiaWorld, child.invInertiaWorld)
			if effInvI > 0 {
				denom := 1 + float64(float64(float64(dt*kd)+float64(float64(dt*dt)*kp))*effInvI)
				rawTorque = rawTorque.Div(denom)
			}
		}
		torque := rawTorque

		if j.Kind == RagdollJointHinge && j.HingeAxisLocal.Len2() > epsilon {
			axisW := parent.Rotation.Rotate(j.HingeAxisLocal).Normalize()
			torque = axisW.Mul(torque.Dot(axisW))
		}

		if j.MaxTorque > 0 {
			maxT := float64(j.MaxTorque * effW)
			tLen := torque.Len()
			if tLen > maxT && tLen > epsilon {
				torque = torque.Mul(maxT / tLen)
			}
		}

		// Stability clamp: prevent a single PD step from reversing more than
		// reasonable angular momentum over dt based on effective angular inertia.
		j.LastTorque = torque
		child.ApplyTorque(torque)
		if parent.IsDynamic() {
			parent.ApplyTorque(torque.Neg())
		}
	}
}

// Step advances the ragdoll PD controller and steps the owning world once.
func (r *ActiveRagdoll) Step() {
	if r == nil || r.world == nil {
		return
	}
	r.StepPD(r.world.fixedTimestep)
	r.world.StepFixed()
}

// JointAngles returns the current joint angles (swing, twist, hinge) in radians
// for the joint driving boneIdx.
func (r *ActiveRagdoll) JointAngles(boneIdx int) (swing, twist, hinge float64) {
	if r == nil {
		return 0, 0, 0
	}
	for i := range r.Joints {
		if r.Joints[i].BoneIndex != boneIdx {
			continue
		}
		switch c := r.Joints[i].Constraint.(type) {
		case *ConeTwistConstraint:
			return c.SwingAngle(), c.TwistAngle(), 0
		case *HingeConstraint:
			return 0, 0, c.Angle()
		}
		return 0, 0, 0
	}
	return 0, 0, 0
}

// Digest returns a deterministic 64-bit FNV-1a fingerprint over all ragdoll
// bone poses, velocities, and joint torques.
func (r *ActiveRagdoll) Digest() uint64 {
	h := fnv.New64a()
	var buf [8]byte
	writeF := func(v float64) {
		binary.LittleEndian.PutUint64(buf[:], math.Float64bits(v))
		_, _ = h.Write(buf[:])
	}
	writeVec := func(v Vec3) {
		writeF(v.X)
		writeF(v.Y)
		writeF(v.Z)
	}
	writeQuat := func(q Quat) {
		writeF(q.X)
		writeF(q.Y)
		writeF(q.Z)
		writeF(q.W)
	}
	if r == nil {
		return h.Sum64()
	}
	writeF(r.Strength)
	for _, b := range r.Bones {
		if b == nil {
			continue
		}
		writeVec(b.Position)
		writeQuat(b.Rotation)
		writeVec(b.Velocity)
		writeVec(b.AngularVelocity)
	}
	for _, j := range r.Joints {
		writeQuat(j.TargetLocal)
		writeF(j.Weight)
		writeVec(j.LastTorque)
	}
	return h.Sum64()
}

// RagdollBodyState snapshots one ragdoll body's kinematic and sleep state.
type RagdollBodyState struct {
	Position        Vec3
	Rotation        Quat
	Velocity        Vec3
	AngularVelocity Vec3
	Force           Vec3
	Torque          Vec3
	SleepTimer      float64
	Sleeping        bool
}

// RagdollJointState snapshots one ragdoll joint's PD controller state.
type RagdollJointState struct {
	TargetLocal      Quat
	TargetAngularVel Vec3
	Stiffness        float64
	Damping          float64
	MaxTorque        float64
	Weight           float64
	LastTorque       Vec3
}

// RagdollState captures the full deterministic state of an ActiveRagdoll for
// rollback and bit-identical replay.
type RagdollState struct {
	Strength float64
	Bodies   []RagdollBodyState
	Joints   []RagdollJointState
}

// CaptureState returns an independent snapshot of the ragdoll. Its slices are
// newly allocated and remain unchanged by later captures or ragdoll updates.
func (r *ActiveRagdoll) CaptureState() RagdollState {
	var st RagdollState
	r.CaptureStateInto(&st)
	return st
}

// CaptureStateInto writes a snapshot into dst, reusing its slice storage when
// capacity permits. The caller owns dst and must not share it with concurrent
// captures; subsequent calls may overwrite its contents. A nil destination is
// ignored, and a nil ragdoll clears the destination.
func (r *ActiveRagdoll) CaptureStateInto(dst *RagdollState) {
	if dst == nil {
		return
	}
	if r == nil {
		dst.Strength = 0
		clear(dst.Bodies)
		clear(dst.Joints)
		dst.Bodies = dst.Bodies[:0]
		dst.Joints = dst.Joints[:0]
		return
	}

	dst.Strength = r.Strength
	if cap(dst.Bodies) < len(r.Bones) {
		dst.Bodies = make([]RagdollBodyState, len(r.Bones))
	} else {
		dst.Bodies = dst.Bodies[:len(r.Bones)]
	}
	if cap(dst.Joints) < len(r.Joints) {
		dst.Joints = make([]RagdollJointState, len(r.Joints))
	} else {
		dst.Joints = dst.Joints[:len(r.Joints)]
	}

	for i, b := range r.Bones {
		if b == nil {
			dst.Bodies[i] = RagdollBodyState{}
			continue
		}
		dst.Bodies[i] = RagdollBodyState{
			Position:        b.Position,
			Rotation:        b.Rotation,
			Velocity:        b.Velocity,
			AngularVelocity: b.AngularVelocity,
			Force:           b.force,
			Torque:          b.torque,
			SleepTimer:      b.sleepTimer,
			Sleeping:        b.sleeping,
		}
	}
	for i, j := range r.Joints {
		dst.Joints[i] = RagdollJointState{
			TargetLocal:      j.TargetLocal,
			TargetAngularVel: j.TargetAngularVel,
			Stiffness:        j.Stiffness,
			Damping:          j.Damping,
			MaxTorque:        j.MaxTorque,
			Weight:           j.Weight,
			LastTorque:       j.LastTorque,
		}
	}
}

// RestoreState restores the ragdoll to a previously captured RagdollState.
func (r *ActiveRagdoll) RestoreState(st RagdollState) error {
	if r == nil {
		return errors.New("physics: nil ActiveRagdoll")
	}
	if len(st.Bodies) != len(r.Bones) || len(st.Joints) != len(r.Joints) {
		return fmt.Errorf("physics: ragdoll state size mismatch (bodies %d/%d, joints %d/%d)",
			len(st.Bodies), len(r.Bones), len(st.Joints), len(r.Joints))
	}
	r.Strength = clampFloat(st.Strength, 0, 1)
	for i, bs := range st.Bodies {
		b := r.Bones[i]
		if b == nil {
			continue
		}
		b.Position = bs.Position
		b.Rotation = restoredRotation(bs.Rotation)
		b.Velocity = bs.Velocity
		b.AngularVelocity = bs.AngularVelocity
		b.force = bs.Force
		b.torque = bs.Torque
		b.sleepTimer = bs.SleepTimer
		b.sleeping = bs.Sleeping
		b.refreshWorldInertia()
	}
	for i, js := range st.Joints {
		r.Joints[i].TargetLocal = restoredRotation(js.TargetLocal)
		r.Joints[i].TargetAngularVel = js.TargetAngularVel
		r.Joints[i].Stiffness = js.Stiffness
		r.Joints[i].Damping = js.Damping
		r.Joints[i].MaxTorque = js.MaxTorque
		r.Joints[i].Weight = js.Weight
		r.Joints[i].LastTorque = js.LastTorque
	}
	return nil
}

const (
	ragdollBinaryMagic        = "GSRD"
	ragdollBinaryVersion      = uint32(2)
	ragdollBinaryVersionForce = uint32(1)
)

// MarshalBinary encodes the ragdoll's full state to deterministic little-endian bytes.
func (r *ActiveRagdoll) MarshalBinary() ([]byte, error) {
	if r == nil {
		return nil, errors.New("physics: nil ActiveRagdoll")
	}
	st := r.CaptureState()
	size := 4 + 4 + 8 + 4 + 4 + len(st.Bodies)*(19*8+8+1) + len(st.Joints)*(14*8)
	buf := make([]byte, 0, size)
	buf = append(buf, ragdollBinaryMagic...)
	buf = binary.LittleEndian.AppendUint32(buf, ragdollBinaryVersion)
	buf = appendFloat64LE(buf, st.Strength)
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(st.Bodies)))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(st.Joints)))
	for _, b := range st.Bodies {
		buf = appendVec3LE(buf, b.Position)
		buf = appendQuatLE(buf, b.Rotation)
		buf = appendVec3LE(buf, b.Velocity)
		buf = appendVec3LE(buf, b.AngularVelocity)
		buf = appendVec3LE(buf, b.Force)
		buf = appendVec3LE(buf, b.Torque)
		buf = appendFloat64LE(buf, b.SleepTimer)
		if b.Sleeping {
			buf = append(buf, 1)
		} else {
			buf = append(buf, 0)
		}
	}
	for _, j := range st.Joints {
		buf = appendQuatLE(buf, j.TargetLocal)
		buf = appendVec3LE(buf, j.TargetAngularVel)
		buf = appendFloat64LE(buf, j.Stiffness)
		buf = appendFloat64LE(buf, j.Damping)
		buf = appendFloat64LE(buf, j.MaxTorque)
		buf = appendFloat64LE(buf, j.Weight)
		buf = appendVec3LE(buf, j.LastTorque)
	}
	return buf, nil
}

// UnmarshalBinary restores ragdoll state from bytes produced by MarshalBinary.
func (r *ActiveRagdoll) UnmarshalBinary(data []byte) error {
	if r == nil {
		return errors.New("physics: nil ActiveRagdoll")
	}
	const hdr = 24
	if len(data) < hdr || string(data[:4]) != ragdollBinaryMagic {
		return errors.New("physics: invalid ragdoll binary header")
	}
	version := binary.LittleEndian.Uint32(data[4:8])
	if version != ragdollBinaryVersion && version != ragdollBinaryVersionForce {
		return errors.New("physics: unsupported ragdoll binary version")
	}
	off := 8
	readF := func() float64 {
		v := math.Float64frombits(binary.LittleEndian.Uint64(data[off : off+8]))
		off += 8
		return v
	}
	readVec := func() Vec3 {
		return Vec3{X: readF(), Y: readF(), Z: readF()}
	}
	readQuat := func() Quat {
		return Quat{X: readF(), Y: readF(), Z: readF(), W: readF()}
	}

	strength := readF()
	nBodies := int(binary.LittleEndian.Uint32(data[off : off+4]))
	off += 4
	nJoints := int(binary.LittleEndian.Uint32(data[off : off+4]))
	off += 4
	// Version 2 adds per-body Force and Torque (6 float64s) after
	// AngularVelocity; version 1 payloads decode with zero force/torque.
	bodyFloats := 14
	if version == ragdollBinaryVersion {
		bodyFloats = 20
	}
	expected := hdr + nBodies*(bodyFloats*8+1) + nJoints*(14*8)
	if len(data) != expected {
		return fmt.Errorf("physics: ragdoll binary length %d != expected %d", len(data), expected)
	}
	st := RagdollState{
		Strength: strength,
		Bodies:   make([]RagdollBodyState, nBodies),
		Joints:   make([]RagdollJointState, nJoints),
	}
	for i := 0; i < nBodies; i++ {
		body := RagdollBodyState{
			Position:        readVec(),
			Rotation:        readQuat(),
			Velocity:        readVec(),
			AngularVelocity: readVec(),
		}
		if version == ragdollBinaryVersion {
			body.Force = readVec()
			body.Torque = readVec()
		}
		body.SleepTimer = readF()
		body.Sleeping = data[off] != 0
		st.Bodies[i] = body
		off++
	}
	for i := 0; i < nJoints; i++ {
		st.Joints[i] = RagdollJointState{
			TargetLocal:      readQuat(),
			TargetAngularVel: readVec(),
			Stiffness:        readF(),
			Damping:          readF(),
			MaxTorque:        readF(),
			Weight:           readF(),
			LastTorque:       readVec(),
		}
	}
	return r.RestoreState(st)
}

func appendFloat64LE(dst []byte, v float64) []byte {
	return binary.LittleEndian.AppendUint64(dst, math.Float64bits(v))
}

func appendVec3LE(dst []byte, v Vec3) []byte {
	dst = appendFloat64LE(dst, v.X)
	dst = appendFloat64LE(dst, v.Y)
	return appendFloat64LE(dst, v.Z)
}

func appendQuatLE(dst []byte, q Quat) []byte {
	dst = appendFloat64LE(dst, q.X)
	dst = appendFloat64LE(dst, q.Y)
	dst = appendFloat64LE(dst, q.Z)
	return appendFloat64LE(dst, q.W)
}
