package physics

import (
	"math"

	"m31labs.dev/gosx/det"
)

// Constraint is the polymorphic interface every constraint type implements.
// The world invokes Prepare once per step (to compute effective mass etc.),
// SolveVelocity every solver iteration, and SolvePosition once per step for
// drift correction.
//
// Implementations are expected to store accumulated impulses across frames
// for warm starting — the world does not reset them.
type Constraint interface {
	// Prepare runs once per step before the velocity iterations. Implementations
	// should cache world-space quantities (attach points, axis direction,
	// effective mass) and may apply the warm-start impulse here.
	Prepare(dt float64)
	// SolveVelocity runs per solver iteration.
	SolveVelocity()
	// SolvePosition runs once per step after velocity iterations to correct
	// positional drift (Baumgarte stabilization).
	SolvePosition()
}

const (
	// constraintBaumgarte is the share of a constraint's position error that
	// one step feeds back as a velocity bias.
	constraintBaumgarte = 0.2
	// constraintSlop is the position error a constraint leaves alone.
	constraintSlop = 0.005
	// constraintMaxBias caps the bias velocity in metres or radians per second.
	constraintMaxBias = 4.0
	// constraintAngSlop is the angular position error left alone by NGS, in radians.
	constraintAngSlop = 0.005
	// constraintMaxLinearCorr caps one NGS linear projection step, in metres.
	constraintMaxLinearCorr = 0.2
	// constraintMaxAngularCorr caps one NGS angular projection step, in radians.
	constraintMaxAngularCorr = 0.35
)

// jointAnchor holds the per-step world state that every anchored joint needs.
type jointAnchor struct {
	worldA Vec3
	worldB Vec3
	rA     Vec3
	rB     Vec3
	invIA  mat3
	invIB  mat3
	invMA  float64
	invMB  float64
}

// prepareAnchor rebuilds the world attach points and the cached inverse mass
// terms of a two body joint.
func prepareAnchor(bodyA, bodyB *RigidBody, attachA, attachB Vec3) jointAnchor {
	var anchor jointAnchor
	anchor.worldA = attachA
	anchor.worldB = attachB
	if bodyA != nil {
		anchor.worldA = bodyA.Position.Add(bodyA.Rotation.Rotate(attachA))
		anchor.rA = anchor.worldA.Sub(bodyA.Position)
	}
	if bodyB != nil {
		anchor.worldB = bodyB.Position.Add(bodyB.Rotation.Rotate(attachB))
		anchor.rB = anchor.worldB.Sub(bodyB.Position)
	}
	anchor.invMA = inverseMass(bodyA)
	anchor.invMB = inverseMass(bodyB)
	anchor.invIA = inverseInertiaWorld(bodyA)
	anchor.invIB = inverseInertiaWorld(bodyB)
	return anchor
}

// linearEffectiveMassMatrix returns the 3x3 effective mass of a point to point
// constraint. It is (1/mA + 1/mB) * E - skew(rA) * IA * skew(rA) - the same for
// B, written without an explicit skew matrix.
func linearEffectiveMassMatrix(a jointAnchor) mat3 {
	k := mat3Identity().scale(a.invMA + a.invMB)
	k = k.add(skewInertiaTerm(a.invIA, a.rA))
	k = k.add(skewInertiaTerm(a.invIB, a.rB))
	return k
}

// skewInertiaTerm returns -skew(r) * invI * skew(r), the angular share of a
// point constraint's effective mass.
func skewInertiaTerm(invI mat3, r Vec3) mat3 {
	if invI.isZero() {
		return mat3{}
	}
	s := skewMatrix(r)
	// -S * I * S is symmetric positive semi definite for a positive definite I.
	return s.mulMat(invI).mulMat(s).scale(-1)
}

// skewMatrix returns the matrix S with S * v = r x v.
func skewMatrix(r Vec3) mat3 {
	return mat3{
		x: Vec3{Y: r.Z, Z: -r.Y},
		y: Vec3{X: -r.Z, Z: r.X},
		z: Vec3{X: r.Y, Y: -r.X},
	}
}

// constraintActive reports whether at least one body of a constraint is awake
// and dynamic (so sleeping/static-only pairs skip constraint preparation and solving).
func constraintActive(bodyA, bodyB *RigidBody) bool {
	if bodyA == nil || bodyB == nil {
		return false
	}
	if bodyA.IsSleeping() && bodyB.IsSleeping() {
		return false
	}
	return (bodyA.IsDynamic() && !bodyA.IsSleeping()) || (bodyB.IsDynamic() && !bodyB.IsSleeping())
}

// applyJointImpulse pushes a world impulse through a two body joint.
func applyJointImpulse(bodyA, bodyB *RigidBody, impulse, rA, rB Vec3) {
	applyImpulseAtOffset(bodyA, impulse.Neg(), rA)
	applyImpulseAtOffset(bodyB, impulse, rB)
}

// applyJointAngularImpulse pushes an angular impulse through a two body joint.
func applyJointAngularImpulse(bodyA, bodyB *RigidBody, impulse Vec3) {
	if bodyA != nil && bodyA.IsDynamic() && !bodyA.IsSleeping() && !bodyA.invInertiaWorld.isZero() {
		bodyA.AngularVelocity = bodyA.AngularVelocity.Sub(bodyA.invInertiaWorld.mul(impulse))
	}
	if bodyB != nil && bodyB.IsDynamic() && !bodyB.IsSleeping() && !bodyB.invInertiaWorld.isZero() {
		bodyB.AngularVelocity = bodyB.AngularVelocity.Add(bodyB.invInertiaWorld.mul(impulse))
	}
}

// applyJointPositionImpulse applies an NGS linear+angular position impulse
// directly to two bodies' transforms and refreshes their inertia tensors.
func applyJointPositionImpulse(bodyA, bodyB *RigidBody, impulse, rA, rB Vec3) {
	if bodyA != nil && bodyA.IsDynamic() && !bodyA.IsSleeping() {
		impA := impulse.Neg()
		bodyA.Position = bodyA.Position.Add(impA.Mul(bodyA.InvMass))
		if !bodyA.invInertiaWorld.isZero() {
			applyAngularPositionStep(bodyA, bodyA.invInertiaWorld.mul(rA.Cross(impA)))
		}
	}
	if bodyB != nil && bodyB.IsDynamic() && !bodyB.IsSleeping() {
		bodyB.Position = bodyB.Position.Add(impulse.Mul(bodyB.InvMass))
		if !bodyB.invInertiaWorld.isZero() {
			applyAngularPositionStep(bodyB, bodyB.invInertiaWorld.mul(rB.Cross(impulse)))
		}
	}
}

// applyJointAngularPositionImpulse applies an NGS angular position impulse
// directly to two bodies' rotations and refreshes their inertia tensors.
func applyJointAngularPositionImpulse(bodyA, bodyB *RigidBody, impulse Vec3) {
	if bodyA != nil && bodyA.IsDynamic() && !bodyA.IsSleeping() && !bodyA.invInertiaWorld.isZero() {
		applyAngularPositionStep(bodyA, bodyA.invInertiaWorld.mul(impulse.Neg()))
	}
	if bodyB != nil && bodyB.IsDynamic() && !bodyB.IsSleeping() && !bodyB.invInertiaWorld.isZero() {
		applyAngularPositionStep(bodyB, bodyB.invInertiaWorld.mul(impulse))
	}
}

func applyAngularPositionStep(body *RigidBody, angDelta Vec3) {
	angle := angDelta.Len()
	if angle <= epsilon {
		return
	}
	if angle > constraintMaxAngularCorr {
		angDelta = angDelta.Mul(constraintMaxAngularCorr / angle)
		angle = constraintMaxAngularCorr
	}
	delta := QuatFromAxisAngle(angDelta.Div(angle), angle)
	body.Rotation = delta.Mul(body.Rotation).Normalize()
	body.refreshWorldInertia()
}

func solvePointPosition(bodyA, bodyB *RigidBody, attachA, attachB Vec3) {
	anchor := prepareAnchor(bodyA, bodyB, attachA, attachB)
	if (anchor.invMA + anchor.invMB) <= 0 {
		return
	}
	drift := anchor.worldB.Sub(anchor.worldA)
	dist := drift.Len()
	if dist <= constraintSlop {
		return
	}
	corrLen := minFloat(dist-constraintSlop, constraintMaxLinearCorr)
	corr := drift.Mul(corrLen / dist)
	invK, ok := linearEffectiveMassMatrix(anchor).inverse()
	if !ok {
		return
	}
	impulse := invK.mul(corr.Neg())
	applyJointPositionImpulse(bodyA, bodyB, impulse, anchor.rA, anchor.rB)
}

func jointAngularVelocity(body *RigidBody) Vec3 {
	if body == nil || body.IsSleeping() {
		return Vec3{}
	}
	return body.AngularVelocity
}

func biasFromError(err, dt float64) float64 {
	if dt <= 0 {
		return 0
	}
	bias := 0.0
	if err > constraintSlop {
		bias = constraintBaumgarte * (err - constraintSlop) / dt
	} else if err < -constraintSlop {
		bias = constraintBaumgarte * (err + constraintSlop) / dt
	}
	return clampFloat(bias, -constraintMaxBias, constraintMaxBias)
}

// DistanceConstraint keeps two bodies' attach points a fixed distance apart.
// The attach points are given in body-local coordinates; world-space attach
// points are recomputed every step from the current body transforms.
//
// Softness > 0 acts as a spring-like compliance: zero gives a rigid rod,
// larger values allow the constraint to "give" under load.
//
// The effective mass carries the angular term of both bodies, so a rod attached
// away from the centre of mass now spins the body it pulls.
type DistanceConstraint struct {
	BodyA, BodyB   *RigidBody
	AttachA        Vec3    // body-local on A
	AttachB        Vec3    // body-local on B
	TargetDistance float64 // rest length
	Softness       float64 // >= 0; 0 = rigid

	// Cached per-step state.
	anchor   jointAnchor
	axis     Vec3    // unit direction from A to B
	distance float64 // current world-space distance
	effMass  float64 // effective mass along axis
	bias     float64 // Baumgarte-style velocity bias

	// Warm-starting state.
	accumImpulse float64
	xpbdLambda   float64
}

type xpbdConstraint interface {
	resetXPBD()
	solveXPBDPosition(dt float64)
}

func xpbdAlpha(softness, dt float64) float64 {
	if softness <= 0 || dt <= 0 {
		return 0
	}
	return softness / (dt * dt)
}

func solveXPBDPointPosition(bodyA, bodyB *RigidBody, attachA, attachB Vec3, alpha float64, lambda *Vec3) {
	anchor := prepareAnchor(bodyA, bodyB, attachA, attachB)
	if (anchor.invMA + anchor.invMB) <= 0 {
		return
	}
	drift := anchor.worldB.Sub(anchor.worldA)
	dist := drift.Len()
	if dist <= constraintSlop {
		return
	}
	corrLen := minFloat(dist-constraintSlop, constraintMaxLinearCorr)
	corr := drift.Mul(corrLen / dist)
	k := linearEffectiveMassMatrix(anchor)
	if alpha > 0 {
		k = k.add(mat3Identity().scale(alpha))
	}
	invK, ok := k.inverse()
	if !ok {
		return
	}
	rhs := corr
	if alpha > 0 {
		rhs = rhs.Add(lambda.Mul(alpha))
	}
	deltaLambda := invK.mul(rhs.Neg())
	*lambda = lambda.Add(deltaLambda)
	applyJointPositionImpulse(bodyA, bodyB, deltaLambda, anchor.rA, anchor.rB)
}

func solveXPBDLinearScalar(bodyA, bodyB *RigidBody, anchor jointAnchor, axis Vec3, err, alpha float64, lambda *float64, unilateral bool) {
	k := effectiveMassAlong(axis, anchor.invMA, anchor.invMB, anchor.invIA, anchor.invIB, anchor.rA, anchor.rB)
	denom := k + alpha
	if denom <= epsilon {
		return
	}
	old := *lambda
	deltaLambda := -(err + float64(alpha*old)) / denom
	next := old + deltaLambda
	if unilateral && next < 0 {
		next = 0
		deltaLambda = next - old
	}
	*lambda = next
	if deltaLambda != 0 {
		applyJointPositionImpulse(bodyA, bodyB, axis.Mul(deltaLambda), anchor.rA, anchor.rB)
	}
}

func solveXPBDAngularScalar(bodyA, bodyB *RigidBody, axis Vec3, err, alpha float64, lambda *float64, unilateral bool) {
	invIA := inverseInertiaWorld(bodyA)
	invIB := inverseInertiaWorld(bodyB)
	k := angularEffectiveMass(axis, invIA, invIB)
	denom := k + alpha
	if denom <= epsilon {
		return
	}
	old := *lambda
	deltaLambda := -(err + float64(alpha*old)) / denom
	next := old + deltaLambda
	if unilateral && next < 0 {
		next = 0
		deltaLambda = next - old
	}
	*lambda = next
	if deltaLambda != 0 {
		applyJointAngularPositionImpulse(bodyA, bodyB, axis.Mul(deltaLambda))
	}
}

func solveXPBDAngular3D(bodyA, bodyB *RigidBody, relRot Quat, alpha float64, lambda *Vec3) {
	invIA := inverseInertiaWorld(bodyA)
	invIB := inverseInertiaWorld(bodyB)
	k := invIA.add(invIB)
	if alpha > 0 {
		k = k.add(mat3Identity().scale(alpha))
	}
	angularMass, ok := k.inverse()
	if !ok {
		return
	}
	want := bodyA.Rotation.Mul(relRot)
	errQ := bodyB.Rotation.Mul(want.Inverse()).Normalize()
	if errQ.W < 0 {
		errQ = Quat{X: -errQ.X, Y: -errQ.Y, Z: -errQ.Z, W: -errQ.W}
	}
	axis := Vec3{X: errQ.X, Y: errQ.Y, Z: errQ.Z}.Mul(2)
	errLen := axis.Len()
	if errLen <= constraintAngSlop {
		return
	}
	corrLen := minFloat(errLen-constraintAngSlop, constraintMaxAngularCorr)
	corr := axis.Mul(corrLen / errLen)
	rhs := corr
	if alpha > 0 {
		rhs = rhs.Add(lambda.Mul(alpha))
	}
	deltaLambda := angularMass.mul(rhs.Neg())
	*lambda = lambda.Add(deltaLambda)
	applyJointAngularPositionImpulse(bodyA, bodyB, deltaLambda)
}

func (c *DistanceConstraint) Prepare(dt float64) {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		if c != nil {
			c.effMass = 0
			c.xpbdLambda = 0
		}
		return
	}
	c.xpbdLambda = 0

	c.anchor = prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)

	delta := c.anchor.worldB.Sub(c.anchor.worldA)
	c.distance = delta.Len()
	if c.distance > epsilon {
		c.axis = delta.Div(c.distance)
	} else {
		c.axis = Vec3{Y: 1}
	}

	k := effectiveMassAlong(c.axis, c.anchor.invMA, c.anchor.invMB,
		c.anchor.invIA, c.anchor.invIB, c.anchor.rA, c.anchor.rB) +
		math.Max(0, c.Softness)
	if k > epsilon {
		c.effMass = 1 / k
	} else {
		c.effMass = 0
	}

	// Baumgarte bias: fraction of positional error fed back as velocity.
	// The bias sign matches the position error (drift) so that
	// lambda = -(vRel + bias) * effMass
	// drives bodies together when stretched and apart when compressed. The
	// clamp stops an explosive impulse when the rod is far out of line.
	if c.effMass > 0 {
		c.bias = biasFromError(c.distance-c.TargetDistance, dt)
	} else {
		c.bias = 0
	}

	// Warm-start: apply the cached impulse along the axis.
	if c.accumImpulse != 0 && c.effMass > 0 {
		impulse := c.axis.Mul(c.accumImpulse)
		applyJointImpulse(c.BodyA, c.BodyB, impulse, c.anchor.rA, c.anchor.rB)
	}
}

func (c *DistanceConstraint) SolveVelocity() {
	if c == nil || c.effMass == 0 || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	vRel := relativeVelocityAt(c.BodyA, c.BodyB, c.anchor.rA, c.anchor.rB).Dot(c.axis)
	lambda := float64(-(vRel + c.bias) * c.effMass)

	c.accumImpulse += lambda
	applyJointImpulse(c.BodyA, c.BodyB, c.axis.Mul(lambda), c.anchor.rA, c.anchor.rB)
}

func (c *DistanceConstraint) SolvePosition() {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) || c.Softness > 0 {
		return
	}
	anchor := prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
	if (anchor.invMA + anchor.invMB) <= 0 {
		return
	}
	delta := anchor.worldB.Sub(anchor.worldA)
	dist := delta.Len()
	err := dist - c.TargetDistance
	var corr float64
	if err > constraintSlop {
		corr = minFloat(err-constraintSlop, constraintMaxLinearCorr)
	} else if err < -constraintSlop {
		corr = maxFloat(err+constraintSlop, -constraintMaxLinearCorr)
	} else {
		return
	}
	axis := Vec3{Y: 1}
	if dist > epsilon {
		axis = delta.Div(dist)
	}
	k := effectiveMassAlong(axis, anchor.invMA, anchor.invMB, anchor.invIA, anchor.invIB, anchor.rA, anchor.rB)
	if k <= epsilon {
		return
	}
	lambda := -corr / k
	applyJointPositionImpulse(c.BodyA, c.BodyB, axis.Mul(lambda), anchor.rA, anchor.rB)
}

func (c *DistanceConstraint) resetXPBD() {
	if c == nil {
		return
	}
	c.xpbdLambda = 0
}

func (c *DistanceConstraint) solveXPBDPosition(dt float64) {
	if c == nil || dt <= 0 || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	anchor := prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
	delta := anchor.worldB.Sub(anchor.worldA)
	distance := delta.Len()
	if distance <= epsilon {
		return
	}
	axis := delta.Div(distance)
	constraintError := distance - c.TargetDistance
	if math.Abs(constraintError) <= constraintSlop {
		return
	}
	k := effectiveMassAlong(axis, anchor.invMA, anchor.invMB, anchor.invIA, anchor.invIB, anchor.rA, anchor.rB)
	alpha := xpbdAlpha(c.Softness, dt)
	denom := k + alpha
	if denom <= epsilon {
		return
	}
	deltaLambda := -(constraintError + float64(alpha*c.xpbdLambda)) / denom
	c.xpbdLambda += deltaLambda
	applyJointPositionImpulse(c.BodyA, c.BodyB, axis.Mul(deltaLambda), anchor.rA, anchor.rB)
}

// PointConstraint is a ball and socket joint. It holds one point of body A on
// one point of body B and leaves all three rotation axes free.
//
// Use it for a pendulum, a chain link, or a ragdoll shoulder.
type PointConstraint struct {
	BodyA, BodyB *RigidBody
	AttachA      Vec3 // body-local on A
	AttachB      Vec3 // body-local on B

	anchor   jointAnchor
	effMass  mat3
	solvable bool
	bias     Vec3

	accumImpulse Vec3
}

// BallSocketConstraint is an alias for PointConstraint, providing an explicit
// ball-and-socket joint name alongside HingeConstraint, DistanceConstraint, and
// SpringConstraint.
type BallSocketConstraint = PointConstraint

func (c *PointConstraint) Prepare(dt float64) {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		if c != nil {
			c.solvable = false
		}
		return
	}
	c.anchor = prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
	k := linearEffectiveMassMatrix(c.anchor)
	inverse, ok := k.inverse()
	c.solvable = ok && (c.anchor.invMA+c.anchor.invMB) > 0
	if !c.solvable {
		c.bias = Vec3{}
		return
	}
	c.effMass = inverse

	drift := c.anchor.worldB.Sub(c.anchor.worldA)
	c.bias = Vec3{
		X: biasFromError(drift.X, dt),
		Y: biasFromError(drift.Y, dt),
		Z: biasFromError(drift.Z, dt),
	}

	if c.accumImpulse.Len2() > 0 {
		applyJointImpulse(c.BodyA, c.BodyB, c.accumImpulse, c.anchor.rA, c.anchor.rB)
	}
}

func (c *PointConstraint) SolveVelocity() {
	if c == nil || !c.solvable || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	vRel := relativeVelocityAt(c.BodyA, c.BodyB, c.anchor.rA, c.anchor.rB)
	lambda := c.effMass.mul(vRel.Add(c.bias).Neg())
	c.accumImpulse = c.accumImpulse.Add(lambda)
	applyJointImpulse(c.BodyA, c.BodyB, lambda, c.anchor.rA, c.anchor.rB)
}

func (c *PointConstraint) SolvePosition() {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	solvePointPosition(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
}

// HingeConstraint is a revolute joint. It holds one point of body A on one
// point of body B and allows rotation about one axis only.
//
// The axis is given in each body's local frame, so the joint knows the pose the
// two bodies must keep. Set MotorEnabled to drive the joint at MotorSpeed with
// at most MaxMotorTorque. Set LimitEnabled to stop the joint between LowerLimit
// and UpperLimit, both in radians measured from the reference frame.
type HingeConstraint struct {
	BodyA, BodyB *RigidBody
	AttachA      Vec3 // body-local on A
	AttachB      Vec3 // body-local on B
	AxisA        Vec3 // body-local hinge axis on A
	AxisB        Vec3 // body-local hinge axis on B

	// RefA and RefB are body-local reference directions perpendicular to the
	// axis. They define the zero angle. Leave them zero to let the joint pick a
	// perpendicular pair, which makes the zero angle the pose at first use.
	RefA Vec3
	RefB Vec3

	MotorEnabled   bool
	MotorSpeed     float64 // radians per second about the hinge axis
	MaxMotorTorque float64 // newton metres; zero means unlimited

	LimitEnabled bool
	LowerLimit   float64 // radians
	UpperLimit   float64 // radians
	Softness     float64 // >= 0; XPBD position compliance when ConstraintSubsteps > 1 (0 = rigid)

	anchor      jointAnchor
	pointMass   mat3
	pointBias   Vec3
	worldAxis   Vec3
	perp        [2]Vec3
	angularMass [2]float64
	angularBias [2]float64
	motorMass   float64
	limitMass   float64
	limitBias   float64
	limitSign   float64
	dt          float64
	solvable    bool
	refReady    bool

	accumPoint      Vec3
	accumAngular    [2]float64
	accumMotor      float64
	accumLimit      float64
	xpbdPointLambda Vec3
	xpbdAlignLambda Vec3
	xpbdLimitLow    float64
	xpbdLimitHigh   float64
}

// Angle returns the current hinge angle in radians, measured from the reference
// frame. It returns zero when the joint is not usable.
func (c *HingeConstraint) Angle() float64 {
	if c == nil || c.BodyA == nil || c.BodyB == nil {
		return 0
	}
	c.ensureReference()
	axis := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	refA := c.BodyA.Rotation.Rotate(c.RefA)
	refB := c.BodyB.Rotation.Rotate(c.RefB)
	refA = refA.Sub(axis.Mul(axis.Dot(refA)))
	refB = refB.Sub(axis.Mul(axis.Dot(refB)))
	if refA.Len2() <= epsilon || refB.Len2() <= epsilon {
		return 0
	}
	refA = refA.Normalize()
	refB = refB.Normalize()
	cross := axis.Cross(refA)
	return det.Atan2(cross.Dot(refB), refA.Dot(refB))
}

// ensureReference fills in the reference directions the first time the joint
// runs. The pose at that moment becomes the zero angle.
func (c *HingeConstraint) ensureReference() {
	if c.refReady {
		return
	}
	if c.AxisA.Len2() <= epsilon {
		c.AxisA = Vec3{Y: 1}
	}
	if c.AxisB.Len2() <= epsilon {
		c.AxisB = c.AxisA
	}
	c.AxisA = c.AxisA.Normalize()
	c.AxisB = c.AxisB.Normalize()
	if c.RefA.Len2() <= epsilon || c.RefB.Len2() <= epsilon {
		refA, _ := orthonormalBasis(c.AxisA)
		c.RefA = refA
		// Express the same world direction in B's frame, so the joint starts at
		// angle zero whatever pose the bodies hold now.
		world := refA
		if c.BodyA != nil {
			world = c.BodyA.Rotation.Rotate(refA)
		}
		if c.BodyB != nil {
			c.RefB = c.BodyB.Rotation.Inverse().Rotate(world)
		} else {
			c.RefB = world
		}
	}
	c.RefA = c.RefA.Normalize()
	c.RefB = c.RefB.Normalize()
	c.refReady = true
}

func (c *HingeConstraint) Prepare(dt float64) {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		if c != nil {
			c.solvable = false
			c.resetXPBD()
		}
		return
	}
	c.resetXPBD()
	c.dt = dt
	c.ensureReference()
	c.anchor = prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
	c.solvable = (c.anchor.invMA + c.anchor.invMB) > 0
	if !c.solvable {
		return
	}

	pointMass, ok := linearEffectiveMassMatrix(c.anchor).inverse()
	if !ok {
		c.solvable = false
		return
	}
	c.pointMass = pointMass
	drift := c.anchor.worldB.Sub(c.anchor.worldA)
	c.pointBias = Vec3{
		X: biasFromError(drift.X, dt),
		Y: biasFromError(drift.Y, dt),
		Z: biasFromError(drift.Z, dt),
	}

	// Angular rows: lock the two axes perpendicular to the hinge. The error is
	// the cross product of the two world axes, which is zero when they align.
	axisA := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	axisB := c.BodyB.Rotation.Rotate(c.AxisB).Normalize()
	c.worldAxis = axisA
	p0, p1 := orthonormalBasis(axisA)
	c.perp = [2]Vec3{p0, p1}
	alignment := axisA.Cross(axisB)
	for i := 0; i < 2; i++ {
		k := angularEffectiveMass(c.perp[i], c.anchor.invIA, c.anchor.invIB)
		if k > epsilon {
			c.angularMass[i] = 1 / k
		} else {
			c.angularMass[i] = 0
		}
		c.angularBias[i] = biasFromError(alignment.Dot(c.perp[i]), dt)
	}

	axialMass := angularEffectiveMass(axisA, c.anchor.invIA, c.anchor.invIB)
	if axialMass > epsilon {
		c.motorMass = 1 / axialMass
		c.limitMass = c.motorMass
	} else {
		c.motorMass = 0
		c.limitMass = 0
	}

	c.limitSign = 0
	c.limitBias = 0
	if c.LimitEnabled && c.limitMass > 0 {
		angle := c.Angle()
		switch {
		case angle < c.LowerLimit:
			c.limitSign = 1
			c.limitBias = biasFromError(c.LowerLimit-angle, dt)
		case angle > c.UpperLimit:
			c.limitSign = -1
			c.limitBias = biasFromError(angle-c.UpperLimit, dt)
		}
	}
	if c.limitSign == 0 {
		c.accumLimit = 0
	}
	if !c.MotorEnabled {
		c.accumMotor = 0
	}

	// Warm start every row.
	if c.accumPoint.Len2() > 0 {
		applyJointImpulse(c.BodyA, c.BodyB, c.accumPoint, c.anchor.rA, c.anchor.rB)
	}
	angular := c.perp[0].Mul(c.accumAngular[0]).Add(c.perp[1].Mul(c.accumAngular[1]))
	angular = angular.Add(axisA.Mul(c.accumMotor + c.accumLimit))
	if angular.Len2() > 0 {
		applyJointAngularImpulse(c.BodyA, c.BodyB, angular)
	}
}

func (c *HingeConstraint) SolveVelocity() {
	if c == nil || !c.solvable || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	relativeAngular := jointAngularVelocity(c.BodyB).Sub(jointAngularVelocity(c.BodyA))

	// Motor row first: it is bounded, so later rows correct any overshoot.
	if c.MotorEnabled && c.motorMass > 0 {
		error := relativeAngular.Dot(c.worldAxis) - c.MotorSpeed
		lambda := float64(-error * c.motorMass)
		old := c.accumMotor
		next := old + lambda
		if c.MaxMotorTorque > 0 {
			limit := float64(c.MaxMotorTorque * c.dt)
			if c.dt <= 0 {
				limit = 0
			}
			next = clampFloat(next, -limit, limit)
		}
		delta := next - old
		c.accumMotor = next
		if delta != 0 {
			applyJointAngularImpulse(c.BodyA, c.BodyB, c.worldAxis.Mul(delta))
		}
		relativeAngular = jointAngularVelocity(c.BodyB).Sub(jointAngularVelocity(c.BodyA))
	}

	if c.limitSign != 0 && c.limitMass > 0 {
		speed := float64(relativeAngular.Dot(c.worldAxis) * c.limitSign)
		lambda := float64(-(speed - c.limitBias) * c.limitMass)
		old := float64(c.accumLimit * c.limitSign)
		next := old + lambda
		if next < 0 {
			next = 0
		}
		delta := next - old
		c.accumLimit = float64(next * c.limitSign)
		if delta != 0 {
			applyJointAngularImpulse(c.BodyA, c.BodyB, c.worldAxis.Mul(float64(delta*c.limitSign)))
		}
		relativeAngular = jointAngularVelocity(c.BodyB).Sub(jointAngularVelocity(c.BodyA))
	}

	for i := 0; i < 2; i++ {
		if c.angularMass[i] <= 0 {
			continue
		}
		speed := relativeAngular.Dot(c.perp[i])
		lambda := float64(-(speed + c.angularBias[i]) * c.angularMass[i])
		c.accumAngular[i] += lambda
		applyJointAngularImpulse(c.BodyA, c.BodyB, c.perp[i].Mul(lambda))
		relativeAngular = jointAngularVelocity(c.BodyB).Sub(jointAngularVelocity(c.BodyA))
	}

	vRel := relativeVelocityAt(c.BodyA, c.BodyB, c.anchor.rA, c.anchor.rB)
	lambda := c.pointMass.mul(vRel.Add(c.pointBias).Neg())
	c.accumPoint = c.accumPoint.Add(lambda)
	applyJointImpulse(c.BodyA, c.BodyB, lambda, c.anchor.rA, c.anchor.rB)
}

func (c *HingeConstraint) SolvePosition() {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	c.ensureReference()
	invIA := inverseInertiaWorld(c.BodyA)
	invIB := inverseInertiaWorld(c.BodyB)

	if c.LimitEnabled {
		axisA := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
		axialK := angularEffectiveMass(axisA, invIA, invIB)
		if axialK > epsilon {
			angle := c.Angle()
			var corr float64
			if angle < c.LowerLimit-constraintAngSlop {
				corr = minFloat((c.LowerLimit-angle)-constraintAngSlop, constraintMaxAngularCorr)
			} else if angle > c.UpperLimit+constraintAngSlop {
				corr = maxFloat((c.UpperLimit-angle)+constraintAngSlop, -constraintMaxAngularCorr)
			}
			if corr != 0 {
				applyJointAngularPositionImpulse(c.BodyA, c.BodyB, axisA.Mul(corr/axialK))
				invIA = inverseInertiaWorld(c.BodyA)
				invIB = inverseInertiaWorld(c.BodyB)
			}
		}
	}

	axisA := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	axisB := c.BodyB.Rotation.Rotate(c.AxisB).Normalize()
	alignment := axisA.Cross(axisB)
	if errLen := alignment.Len(); errLen > constraintAngSlop {
		errAxis := alignment.Div(errLen)
		k := angularEffectiveMass(errAxis, invIA, invIB)
		if k > epsilon {
			corr := minFloat(errLen-constraintAngSlop, constraintMaxAngularCorr)
			applyJointAngularPositionImpulse(c.BodyA, c.BodyB, errAxis.Mul(-corr/k))
		}
	}

	solvePointPosition(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
}

func (c *HingeConstraint) resetXPBD() {
	if c == nil {
		return
	}
	c.xpbdPointLambda = Vec3{}
	c.xpbdAlignLambda = Vec3{}
	c.xpbdLimitLow = 0
	c.xpbdLimitHigh = 0
}

func (c *HingeConstraint) solveXPBDPosition(dt float64) {
	if c == nil || dt <= 0 || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	c.ensureReference()
	alpha := xpbdAlpha(c.Softness, dt)
	invIA := inverseInertiaWorld(c.BodyA)
	invIB := inverseInertiaWorld(c.BodyB)

	if c.LimitEnabled {
		axisA := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
		angle := c.Angle()
		switch {
		case angle < c.LowerLimit-constraintAngSlop:
			corr := minFloat((c.LowerLimit-angle)-constraintAngSlop, constraintMaxAngularCorr)
			solveXPBDAngularScalar(c.BodyA, c.BodyB, axisA, -corr, alpha, &c.xpbdLimitLow, true)
			c.xpbdLimitHigh = 0
		case angle > c.UpperLimit+constraintAngSlop:
			corr := minFloat((angle-c.UpperLimit)-constraintAngSlop, constraintMaxAngularCorr)
			solveXPBDAngularScalar(c.BodyA, c.BodyB, axisA.Neg(), -corr, alpha, &c.xpbdLimitHigh, true)
			c.xpbdLimitLow = 0
		default:
			c.xpbdLimitLow = 0
			c.xpbdLimitHigh = 0
		}
		invIA = inverseInertiaWorld(c.BodyA)
		invIB = inverseInertiaWorld(c.BodyB)
	} else {
		c.xpbdLimitLow = 0
		c.xpbdLimitHigh = 0
	}

	axisA := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	axisB := c.BodyB.Rotation.Rotate(c.AxisB).Normalize()
	alignment := axisA.Cross(axisB)
	if errLen := alignment.Len(); errLen > constraintAngSlop {
		errAxis := alignment.Div(errLen)
		k := angularEffectiveMass(errAxis, invIA, invIB)
		denom := k + alpha
		if denom > epsilon {
			corr := minFloat(errLen-constraintAngSlop, constraintMaxAngularCorr)
			old := c.xpbdAlignLambda.Dot(errAxis)
			deltaLambda := -(corr + float64(alpha*old)) / denom
			c.xpbdAlignLambda = c.xpbdAlignLambda.Add(errAxis.Mul(deltaLambda))
			applyJointAngularPositionImpulse(c.BodyA, c.BodyB, errAxis.Mul(deltaLambda))
		}
	}

	solveXPBDPointPosition(c.BodyA, c.BodyB, c.AttachA, c.AttachB, alpha, &c.xpbdPointLambda)
}

// FixedConstraint locks two bodies together. It holds one point of each body on
// the other and keeps their relative rotation at the value the joint recorded
// when it first ran.
//
// Use it to weld two parts into one rigid assembly that a large enough impulse
// can still bend, or to attach a prop to a moving platform.
type FixedConstraint struct {
	BodyA, BodyB *RigidBody
	AttachA      Vec3 // body-local on A
	AttachB      Vec3 // body-local on B

	// RelativeRotation is the rotation of B in A's frame that the joint holds.
	// Leave it zero to record the pose at first use.
	RelativeRotation Quat
	Softness         float64 // >= 0; XPBD position compliance when ConstraintSubsteps > 1 (0 = rigid)

	anchor      jointAnchor
	pointMass   mat3
	pointBias   Vec3
	angularMass mat3
	angularBias Vec3
	solvable    bool
	poseReady   bool

	accumPoint        Vec3
	accumAngular      Vec3
	xpbdPointLambda   Vec3
	xpbdAngularLambda Vec3
}

func (c *FixedConstraint) ensurePose() {
	if c.poseReady {
		return
	}
	zero := c.RelativeRotation
	if zero.X == 0 && zero.Y == 0 && zero.Z == 0 && zero.W == 0 {
		if c.BodyA != nil && c.BodyB != nil {
			c.RelativeRotation = c.BodyA.Rotation.Inverse().Mul(c.BodyB.Rotation).Normalize()
		} else {
			c.RelativeRotation = IdentityQuat()
		}
	} else {
		c.RelativeRotation = zero.Normalize()
	}
	c.poseReady = true
}

func (c *FixedConstraint) Prepare(dt float64) {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		if c != nil {
			c.solvable = false
			c.resetXPBD()
		}
		return
	}
	c.resetXPBD()
	c.ensurePose()
	c.anchor = prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
	c.solvable = (c.anchor.invMA + c.anchor.invMB) > 0
	if !c.solvable {
		return
	}

	pointMass, ok := linearEffectiveMassMatrix(c.anchor).inverse()
	if !ok {
		c.solvable = false
		return
	}
	c.pointMass = pointMass
	drift := c.anchor.worldB.Sub(c.anchor.worldA)
	c.pointBias = Vec3{
		X: biasFromError(drift.X, dt),
		Y: biasFromError(drift.Y, dt),
		Z: biasFromError(drift.Z, dt),
	}

	angularMass, ok := c.anchor.invIA.add(c.anchor.invIB).inverse()
	if !ok {
		// Neither body can rotate. Keep the point rows and drop the angular
		// rows instead of failing the whole joint.
		c.angularMass = mat3{}
		c.angularBias = Vec3{}
		return
	}
	c.angularMass = angularMass

	// Rotation error as a small rotation vector. q maps the pose the joint wants
	// onto the pose it has; the vector part of q is half the error axis angle.
	want := c.BodyA.Rotation.Mul(c.RelativeRotation)
	error := c.BodyB.Rotation.Mul(want.Inverse()).Normalize()
	if error.W < 0 {
		error = Quat{X: -error.X, Y: -error.Y, Z: -error.Z, W: -error.W}
	}
	axis := Vec3{X: error.X, Y: error.Y, Z: error.Z}.Mul(2)
	c.angularBias = Vec3{
		X: biasFromError(axis.X, dt),
		Y: biasFromError(axis.Y, dt),
		Z: biasFromError(axis.Z, dt),
	}

	if c.accumPoint.Len2() > 0 {
		applyJointImpulse(c.BodyA, c.BodyB, c.accumPoint, c.anchor.rA, c.anchor.rB)
	}
	if c.accumAngular.Len2() > 0 {
		applyJointAngularImpulse(c.BodyA, c.BodyB, c.accumAngular)
	}
}

func (c *FixedConstraint) SolveVelocity() {
	if c == nil || !c.solvable || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	if !c.angularMass.isZero() {
		relative := jointAngularVelocity(c.BodyB).Sub(jointAngularVelocity(c.BodyA))
		lambda := c.angularMass.mul(relative.Add(c.angularBias).Neg())
		c.accumAngular = c.accumAngular.Add(lambda)
		applyJointAngularImpulse(c.BodyA, c.BodyB, lambda)
	}

	vRel := relativeVelocityAt(c.BodyA, c.BodyB, c.anchor.rA, c.anchor.rB)
	lambda := c.pointMass.mul(vRel.Add(c.pointBias).Neg())
	c.accumPoint = c.accumPoint.Add(lambda)
	applyJointImpulse(c.BodyA, c.BodyB, lambda, c.anchor.rA, c.anchor.rB)
}

func (c *FixedConstraint) SolvePosition() {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	c.ensurePose()
	invIA := inverseInertiaWorld(c.BodyA)
	invIB := inverseInertiaWorld(c.BodyB)
	if angularMass, ok := invIA.add(invIB).inverse(); ok {
		want := c.BodyA.Rotation.Mul(c.RelativeRotation)
		errQ := c.BodyB.Rotation.Mul(want.Inverse()).Normalize()
		if errQ.W < 0 {
			errQ = Quat{X: -errQ.X, Y: -errQ.Y, Z: -errQ.Z, W: -errQ.W}
		}
		axis := Vec3{X: errQ.X, Y: errQ.Y, Z: errQ.Z}.Mul(2)
		if errLen := axis.Len(); errLen > constraintAngSlop {
			corrLen := minFloat(errLen-constraintAngSlop, constraintMaxAngularCorr)
			corr := axis.Mul(corrLen / errLen)
			angImpulse := angularMass.mul(corr.Neg())
			applyJointAngularPositionImpulse(c.BodyA, c.BodyB, angImpulse)
		}
	}
	solvePointPosition(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
}

func (c *FixedConstraint) resetXPBD() {
	if c == nil {
		return
	}
	c.xpbdPointLambda = Vec3{}
	c.xpbdAngularLambda = Vec3{}
}

func (c *FixedConstraint) solveXPBDPosition(dt float64) {
	if c == nil || dt <= 0 || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	c.ensurePose()
	alpha := xpbdAlpha(c.Softness, dt)
	solveXPBDAngular3D(c.BodyA, c.BodyB, c.RelativeRotation, alpha, &c.xpbdAngularLambda)
	solveXPBDPointPosition(c.BodyA, c.BodyB, c.AttachA, c.AttachB, alpha, &c.xpbdPointLambda)
}

// PrismaticConstraint is a 1D slider joint. It locks relative rotation and
// allows translation only along AxisA (in A's frame), with optional limits
// and a linear motor.
type PrismaticConstraint struct {
	BodyA, BodyB *RigidBody
	AttachA      Vec3 // body-local on A
	AttachB      Vec3 // body-local on B
	AxisA        Vec3 // body-local slider axis on A

	// RelativeRotation is the rotation of B in A's frame that the joint holds.
	// Leave it zero to record the pose at first use.
	RelativeRotation Quat

	MotorEnabled  bool
	MotorSpeed    float64 // metres per second along AxisA
	MaxMotorForce float64 // newtons; zero means unlimited

	LimitEnabled bool
	LowerLimit   float64 // metres along AxisA from AttachA
	UpperLimit   float64 // metres along AxisA from AttachA
	Softness     float64 // >= 0; XPBD position compliance when ConstraintSubsteps > 1 (0 = rigid)

	anchor      jointAnchor
	worldAxis   Vec3
	perp        [2]Vec3
	perpMass    [2]float64
	perpBias    [2]float64
	angularMass mat3
	angularBias Vec3
	axialMass   float64
	limitBias   float64
	limitSign   float64
	dt          float64
	solvable    bool
	poseReady   bool

	accumPerp         [2]float64
	accumAngular      Vec3
	accumMotor        float64
	accumLimit        float64
	xpbdAngularLambda Vec3
	xpbdPerpLambda    Vec3
	xpbdLimitLow      float64
	xpbdLimitHigh     float64
}

// Translation returns the current signed displacement along the slider axis, in
// metres.
func (c *PrismaticConstraint) Translation() float64 {
	if c == nil || c.BodyA == nil || c.BodyB == nil {
		return 0
	}
	c.ensurePose()
	axis := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	worldA := c.BodyA.Position.Add(c.BodyA.Rotation.Rotate(c.AttachA))
	worldB := c.BodyB.Position.Add(c.BodyB.Rotation.Rotate(c.AttachB))
	return worldB.Sub(worldA).Dot(axis)
}

func (c *PrismaticConstraint) ensurePose() {
	if c.poseReady {
		return
	}
	if c.AxisA.Len2() <= epsilon {
		c.AxisA = Vec3{Y: 1}
	}
	c.AxisA = c.AxisA.Normalize()
	zero := c.RelativeRotation
	if zero.X == 0 && zero.Y == 0 && zero.Z == 0 && zero.W == 0 {
		if c.BodyA != nil && c.BodyB != nil {
			c.RelativeRotation = c.BodyA.Rotation.Inverse().Mul(c.BodyB.Rotation).Normalize()
		} else {
			c.RelativeRotation = IdentityQuat()
		}
	} else {
		c.RelativeRotation = zero.Normalize()
	}
	c.poseReady = true
}

func (c *PrismaticConstraint) Prepare(dt float64) {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		if c != nil {
			c.solvable = false
			c.resetXPBD()
		}
		return
	}
	c.resetXPBD()
	c.ensurePose()
	c.dt = dt
	c.anchor = prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
	c.solvable = (c.anchor.invMA + c.anchor.invMB) > 0
	if !c.solvable {
		return
	}

	worldAxis := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	if worldAxis.Len2() <= epsilon {
		worldAxis = Vec3{Y: 1}
	}
	c.worldAxis = worldAxis
	p0, p1 := orthonormalBasis(worldAxis)
	c.perp = [2]Vec3{p0, p1}
	drift := c.anchor.worldB.Sub(c.anchor.worldA)

	for i := 0; i < 2; i++ {
		k := effectiveMassAlong(c.perp[i], c.anchor.invMA, c.anchor.invMB,
			c.anchor.invIA, c.anchor.invIB, c.anchor.rA, c.anchor.rB)
		if k > epsilon {
			c.perpMass[i] = 1 / k
		} else {
			c.perpMass[i] = 0
		}
		c.perpBias[i] = biasFromError(drift.Dot(c.perp[i]), dt)
	}

	axialK := effectiveMassAlong(worldAxis, c.anchor.invMA, c.anchor.invMB,
		c.anchor.invIA, c.anchor.invIB, c.anchor.rA, c.anchor.rB)
	if axialK > epsilon {
		c.axialMass = 1 / axialK
	} else {
		c.axialMass = 0
	}

	if angularMass, ok := c.anchor.invIA.add(c.anchor.invIB).inverse(); ok {
		c.angularMass = angularMass
		want := c.BodyA.Rotation.Mul(c.RelativeRotation)
		errQ := c.BodyB.Rotation.Mul(want.Inverse()).Normalize()
		if errQ.W < 0 {
			errQ = Quat{X: -errQ.X, Y: -errQ.Y, Z: -errQ.Z, W: -errQ.W}
		}
		axis := Vec3{X: errQ.X, Y: errQ.Y, Z: errQ.Z}.Mul(2)
		c.angularBias = Vec3{
			X: biasFromError(axis.X, dt),
			Y: biasFromError(axis.Y, dt),
			Z: biasFromError(axis.Z, dt),
		}
	} else {
		c.angularMass = mat3{}
		c.angularBias = Vec3{}
	}

	c.limitSign = 0
	c.limitBias = 0
	if c.LimitEnabled && c.axialMass > 0 {
		pos := drift.Dot(worldAxis)
		switch {
		case pos < c.LowerLimit:
			c.limitSign = 1
			c.limitBias = biasFromError(c.LowerLimit-pos, dt)
		case pos > c.UpperLimit:
			c.limitSign = -1
			c.limitBias = biasFromError(pos-c.UpperLimit, dt)
		}
	}
	if c.limitSign == 0 {
		c.accumLimit = 0
	}
	if !c.MotorEnabled {
		c.accumMotor = 0
	}

	// Warm start linear and angular rows.
	linear := c.perp[0].Mul(c.accumPerp[0]).Add(c.perp[1].Mul(c.accumPerp[1]))
	linear = linear.Add(worldAxis.Mul(c.accumMotor + c.accumLimit))
	if linear.Len2() > 0 {
		applyJointImpulse(c.BodyA, c.BodyB, linear, c.anchor.rA, c.anchor.rB)
	}
	if c.accumAngular.Len2() > 0 && !c.angularMass.isZero() {
		applyJointAngularImpulse(c.BodyA, c.BodyB, c.accumAngular)
	}
}

func (c *PrismaticConstraint) SolveVelocity() {
	if c == nil || !c.solvable || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	if !c.angularMass.isZero() {
		relative := jointAngularVelocity(c.BodyB).Sub(jointAngularVelocity(c.BodyA))
		lambda := c.angularMass.mul(relative.Add(c.angularBias).Neg())
		c.accumAngular = c.accumAngular.Add(lambda)
		applyJointAngularImpulse(c.BodyA, c.BodyB, lambda)
	}

	if c.MotorEnabled && c.axialMass > 0 {
		vRel := relativeVelocityAt(c.BodyA, c.BodyB, c.anchor.rA, c.anchor.rB).Dot(c.worldAxis)
		err := vRel - c.MotorSpeed
		lambda := float64(-err * c.axialMass)
		old := c.accumMotor
		next := old + lambda
		if c.MaxMotorForce > 0 && c.dt > 0 {
			limit := float64(c.MaxMotorForce * c.dt)
			next = clampFloat(next, -limit, limit)
		}
		if delta := next - old; delta != 0 {
			applyJointImpulse(c.BodyA, c.BodyB, c.worldAxis.Mul(delta), c.anchor.rA, c.anchor.rB)
		}
		c.accumMotor = next
	}

	if c.limitSign != 0 && c.axialMass > 0 {
		speed := float64(relativeVelocityAt(c.BodyA, c.BodyB, c.anchor.rA, c.anchor.rB).Dot(c.worldAxis) * c.limitSign)
		lambda := float64(-(speed - c.limitBias) * c.axialMass)
		old := float64(c.accumLimit * c.limitSign)
		next := old + lambda
		if next < 0 {
			next = 0
		}
		if delta := next - old; delta != 0 {
			applyJointImpulse(c.BodyA, c.BodyB, c.worldAxis.Mul(float64(delta*c.limitSign)), c.anchor.rA, c.anchor.rB)
		}
		c.accumLimit = float64(next * c.limitSign)
	}

	for i := 0; i < 2; i++ {
		if c.perpMass[i] <= 0 {
			continue
		}
		vRel := relativeVelocityAt(c.BodyA, c.BodyB, c.anchor.rA, c.anchor.rB).Dot(c.perp[i])
		lambda := float64(-(vRel + c.perpBias[i]) * c.perpMass[i])
		c.accumPerp[i] += lambda
		applyJointImpulse(c.BodyA, c.BodyB, c.perp[i].Mul(lambda), c.anchor.rA, c.anchor.rB)
	}
}

func (c *PrismaticConstraint) SolvePosition() {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	c.ensurePose()

	invIA := inverseInertiaWorld(c.BodyA)
	invIB := inverseInertiaWorld(c.BodyB)
	if angularMass, ok := invIA.add(invIB).inverse(); ok {
		want := c.BodyA.Rotation.Mul(c.RelativeRotation)
		errQ := c.BodyB.Rotation.Mul(want.Inverse()).Normalize()
		if errQ.W < 0 {
			errQ = Quat{X: -errQ.X, Y: -errQ.Y, Z: -errQ.Z, W: -errQ.W}
		}
		axis := Vec3{X: errQ.X, Y: errQ.Y, Z: errQ.Z}.Mul(2)
		if errLen := axis.Len(); errLen > constraintAngSlop {
			corrLen := minFloat(errLen-constraintAngSlop, constraintMaxAngularCorr)
			corr := axis.Mul(corrLen / errLen)
			angImpulse := angularMass.mul(corr.Neg())
			applyJointAngularPositionImpulse(c.BodyA, c.BodyB, angImpulse)
		}
	}

	anchor := prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
	if (anchor.invMA + anchor.invMB) <= 0 {
		return
	}
	worldAxis := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	if worldAxis.Len2() <= epsilon {
		worldAxis = Vec3{Y: 1}
	}
	drift := anchor.worldB.Sub(anchor.worldA)
	perpDrift := drift.Sub(worldAxis.Mul(drift.Dot(worldAxis)))
	if perpLen := perpDrift.Len(); perpLen > constraintSlop {
		corrLen := minFloat(perpLen-constraintSlop, constraintMaxLinearCorr)
		dir := perpDrift.Div(perpLen)
		k := effectiveMassAlong(dir, anchor.invMA, anchor.invMB, anchor.invIA, anchor.invIB, anchor.rA, anchor.rB)
		if k > epsilon {
			applyJointPositionImpulse(c.BodyA, c.BodyB, dir.Mul(-corrLen/k), anchor.rA, anchor.rB)
			anchor = prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
			drift = anchor.worldB.Sub(anchor.worldA)
		}
	}

	if c.LimitEnabled {
		pos := drift.Dot(worldAxis)
		var corr float64
		if pos < c.LowerLimit-constraintSlop {
			corr = minFloat((c.LowerLimit-pos)-constraintSlop, constraintMaxLinearCorr)
		} else if pos > c.UpperLimit+constraintSlop {
			corr = maxFloat((c.UpperLimit-pos)+constraintSlop, -constraintMaxLinearCorr)
		}
		if corr != 0 {
			k := effectiveMassAlong(worldAxis, anchor.invMA, anchor.invMB, anchor.invIA, anchor.invIB, anchor.rA, anchor.rB)
			if k > epsilon {
				applyJointPositionImpulse(c.BodyA, c.BodyB, worldAxis.Mul(corr/k), anchor.rA, anchor.rB)
			}
		}
	}
}

func (c *PrismaticConstraint) resetXPBD() {
	if c == nil {
		return
	}
	c.xpbdAngularLambda = Vec3{}
	c.xpbdPerpLambda = Vec3{}
	c.xpbdLimitLow = 0
	c.xpbdLimitHigh = 0
}

func (c *PrismaticConstraint) solveXPBDPosition(dt float64) {
	if c == nil || dt <= 0 || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	c.ensurePose()
	alpha := xpbdAlpha(c.Softness, dt)
	solveXPBDAngular3D(c.BodyA, c.BodyB, c.RelativeRotation, alpha, &c.xpbdAngularLambda)

	anchor := prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
	if (anchor.invMA + anchor.invMB) <= 0 {
		return
	}
	worldAxis := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	if worldAxis.Len2() <= epsilon {
		worldAxis = Vec3{Y: 1}
	}
	drift := anchor.worldB.Sub(anchor.worldA)
	perpDrift := drift.Sub(worldAxis.Mul(drift.Dot(worldAxis)))
	if perpLen := perpDrift.Len(); perpLen > constraintSlop {
		corrLen := minFloat(perpLen-constraintSlop, constraintMaxLinearCorr)
		dir := perpDrift.Div(perpLen)
		k := effectiveMassAlong(dir, anchor.invMA, anchor.invMB, anchor.invIA, anchor.invIB, anchor.rA, anchor.rB)
		denom := k + alpha
		if denom > epsilon {
			old := c.xpbdPerpLambda.Dot(dir)
			deltaLambda := -(corrLen + float64(alpha*old)) / denom
			c.xpbdPerpLambda = c.xpbdPerpLambda.Add(dir.Mul(deltaLambda))
			applyJointPositionImpulse(c.BodyA, c.BodyB, dir.Mul(deltaLambda), anchor.rA, anchor.rB)
			anchor = prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
			drift = anchor.worldB.Sub(anchor.worldA)
		}
	}

	if c.LimitEnabled {
		pos := drift.Dot(worldAxis)
		switch {
		case pos < c.LowerLimit-constraintSlop:
			corr := minFloat((c.LowerLimit-pos)-constraintSlop, constraintMaxLinearCorr)
			solveXPBDLinearScalar(c.BodyA, c.BodyB, anchor, worldAxis, -corr, alpha, &c.xpbdLimitLow, true)
			c.xpbdLimitHigh = 0
		case pos > c.UpperLimit+constraintSlop:
			corr := minFloat((pos-c.UpperLimit)-constraintSlop, constraintMaxLinearCorr)
			solveXPBDLinearScalar(c.BodyA, c.BodyB, anchor, worldAxis.Neg(), -corr, alpha, &c.xpbdLimitHigh, true)
			c.xpbdLimitLow = 0
		default:
			c.xpbdLimitLow = 0
			c.xpbdLimitHigh = 0
		}
	} else {
		c.xpbdLimitLow = 0
		c.xpbdLimitHigh = 0
	}
}

// ConeTwistConstraint is a ball-and-socket joint with an elliptical swing cone
// limit and a symmetric twist limit, suited for ragdoll limbs and shoulders.
type ConeTwistConstraint struct {
	BodyA, BodyB *RigidBody
	AttachA      Vec3 // body-local on A
	AttachB      Vec3 // body-local on B
	AxisA        Vec3 // body-local cone/twist axis on A (default +Y)
	AxisB        Vec3 // body-local twist axis on B (default AxisA)
	RefA         Vec3 // body-local perpendicular reference on A (optional)
	RefB         Vec3 // body-local perpendicular reference on B (optional)

	SwingLimitEnabled bool
	SwingLimit1       float64 // half-cone angle in radians along RefA
	SwingLimit2       float64 // half-cone angle along AxisA x RefA (0 uses SwingLimit1)

	TwistLimitEnabled bool
	TwistLimit        float64 // symmetric half-twist limit in radians
	Softness          float64 // >= 0; XPBD position compliance when ConstraintSubsteps > 1 (0 = rigid)

	anchor          jointAnchor
	pointMass       mat3
	pointBias       Vec3
	swingDir        Vec3
	swingMass       float64
	swingBias       float64
	swingOn         bool
	twistAxis       Vec3
	twistMass       float64
	twistBias       float64
	twistSign       float64
	solvable        bool
	refReady        bool
	accumPoint      Vec3
	accumSwing      float64
	accumTwist      float64
	xpbdPointLambda Vec3
	xpbdSwingLambda float64
	xpbdTwistLow    float64
	xpbdTwistHigh   float64
}

func (c *ConeTwistConstraint) ensureReference() {
	if c.refReady {
		return
	}
	if c.AxisA.Len2() <= epsilon {
		c.AxisA = Vec3{Y: 1}
	}
	if c.AxisB.Len2() <= epsilon {
		c.AxisB = c.AxisA
	}
	c.AxisA = c.AxisA.Normalize()
	c.AxisB = c.AxisB.Normalize()
	if c.RefA.Len2() <= epsilon || c.RefB.Len2() <= epsilon {
		refA, _ := orthonormalBasis(c.AxisA)
		c.RefA = refA
		world := refA
		if c.BodyA != nil {
			world = c.BodyA.Rotation.Rotate(refA)
		}
		if c.BodyB != nil {
			c.RefB = c.BodyB.Rotation.Inverse().Rotate(world)
		} else {
			c.RefB = world
		}
	}
	c.RefA = c.RefA.Normalize()
	c.RefB = c.RefB.Normalize()
	c.refReady = true
}

// SwingAngle returns the current swing angle between AxisA and AxisB, in
// radians [0, pi].
func (c *ConeTwistConstraint) SwingAngle() float64 {
	if c == nil || c.BodyA == nil || c.BodyB == nil {
		return 0
	}
	c.ensureReference()
	axisA := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	axisB := c.BodyB.Rotation.Rotate(c.AxisB).Normalize()
	return det.Atan2(axisA.Cross(axisB).Len(), axisA.Dot(axisB))
}

// TwistAngle returns the current signed twist angle about the cone axis, in
// radians [-pi, pi].
func (c *ConeTwistConstraint) TwistAngle() float64 {
	if c == nil || c.BodyA == nil || c.BodyB == nil {
		return 0
	}
	c.ensureReference()
	axisA := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	axisB := c.BodyB.Rotation.Rotate(c.AxisB).Normalize()
	return c.twistAngleForAxes(axisA, axisB)
}

func (c *ConeTwistConstraint) twistAngleForAxes(axisA, axisB Vec3) float64 {
	qSwing := quatFromTo(axisA, axisB)
	qNoSwing := qSwing.Conjugate().Mul(c.BodyB.Rotation).Normalize()
	refA := c.BodyA.Rotation.Rotate(c.RefA)
	refA = refA.Sub(axisA.Mul(axisA.Dot(refA)))
	refB := qNoSwing.Rotate(c.RefB)
	refB = refB.Sub(axisA.Mul(axisA.Dot(refB)))
	if refA.Len2() <= epsilon || refB.Len2() <= epsilon {
		return 0
	}
	refA = refA.Normalize()
	refB = refB.Normalize()
	return det.Atan2(axisA.Cross(refA).Dot(refB), refA.Dot(refB))
}

func (c *ConeTwistConstraint) swingActive() (float64, float64, bool) {
	if c.SwingLimit1 < 0 || c.SwingLimit2 < 0 {
		return 0, 0, false
	}
	if !c.SwingLimitEnabled && c.SwingLimit1 <= 0 && c.SwingLimit2 <= 0 {
		return 0, 0, false
	}
	l1 := c.SwingLimit1
	l2 := c.SwingLimit2
	if l2 <= 0 {
		l2 = l1
	}
	if l1 <= 0 && l2 > 0 {
		l1 = l2
	}
	return l1, l2, true
}

func (c *ConeTwistConstraint) twistActive() (float64, bool) {
	if c.TwistLimit < 0 {
		return 0, false
	}
	if !c.TwistLimitEnabled && c.TwistLimit <= 0 {
		return 0, false
	}
	return c.TwistLimit, true
}

func (c *ConeTwistConstraint) swingError(axisA, axisB Vec3) (Vec3, float64, bool) {
	lim1, lim2, ok := c.swingActive()
	if !ok {
		return Vec3{}, 0, false
	}
	cross := axisA.Cross(axisB)
	sinTheta := cross.Len()
	cosTheta := axisA.Dot(axisB)
	theta := det.Atan2(sinTheta, cosTheta)
	if theta <= epsilon {
		return Vec3{}, 0, false
	}
	var swingAxis Vec3
	if sinTheta > epsilon {
		swingAxis = cross.Div(sinTheta)
	} else {
		swingAxis = c.BodyA.Rotation.Rotate(c.RefA).Normalize()
	}
	if lim1 <= 1e-6 && lim2 <= 1e-6 {
		return swingAxis.Neg(), theta, true
	}
	uA := c.BodyA.Rotation.Rotate(c.RefA).Normalize()
	vA := axisA.Cross(uA).Normalize()
	swingVec := swingAxis.Mul(theta)
	thetaU := swingVec.Dot(uA)
	thetaV := swingVec.Dot(vA)
	l1 := maxFloat(lim1, 1e-6)
	l2 := maxFloat(lim2, 1e-6)
	eu := thetaU / l1
	ev := thetaV / l2
	ellipse2 := float64(eu*eu) + float64(ev*ev)
	if ellipse2 <= 1 {
		return Vec3{}, 0, false
	}
	e := math.Sqrt(ellipse2)
	grad := uA.Mul(thetaU / float64(l1*l1)).Add(vA.Mul(thetaV / float64(l2*l2)))
	gradNorm := grad.Normalize()
	if gradNorm.Len2() <= epsilon {
		gradNorm = swingAxis
	}
	err := swingVec.Mul(1 - 1/e).Dot(gradNorm)
	if err <= 0 {
		return Vec3{}, 0, false
	}
	return gradNorm.Neg(), err, true
}

func (c *ConeTwistConstraint) Prepare(dt float64) {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		if c != nil {
			c.solvable = false
			c.resetXPBD()
		}
		return
	}
	c.resetXPBD()
	c.ensureReference()
	c.anchor = prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
	c.solvable = (c.anchor.invMA + c.anchor.invMB) > 0
	if !c.solvable {
		return
	}
	pointMass, ok := linearEffectiveMassMatrix(c.anchor).inverse()
	if !ok {
		c.solvable = false
		return
	}
	c.pointMass = pointMass
	drift := c.anchor.worldB.Sub(c.anchor.worldA)
	c.pointBias = Vec3{
		X: biasFromError(drift.X, dt),
		Y: biasFromError(drift.Y, dt),
		Z: biasFromError(drift.Z, dt),
	}

	axisA := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	axisB := c.BodyB.Rotation.Rotate(c.AxisB).Normalize()

	c.swingOn = false
	c.swingMass = 0
	c.swingBias = 0
	if dir, err, active := c.swingError(axisA, axisB); active {
		k := angularEffectiveMass(dir, c.anchor.invIA, c.anchor.invIB)
		if k > epsilon {
			c.swingDir = dir
			c.swingMass = 1 / k
			c.swingBias = biasFromError(err, dt)
			c.swingOn = true
		}
	}
	if !c.swingOn {
		c.accumSwing = 0
	}

	c.twistSign = 0
	c.twistMass = 0
	c.twistBias = 0
	if lim, active := c.twistActive(); active {
		c.twistAxis = axisA
		k := angularEffectiveMass(axisA, c.anchor.invIA, c.anchor.invIB)
		if k > epsilon {
			c.twistMass = 1 / k
			twist := c.twistAngleForAxes(axisA, axisB)
			switch {
			case twist < -lim:
				c.twistSign = 1
				c.twistBias = biasFromError(-lim-twist, dt)
			case twist > lim:
				c.twistSign = -1
				c.twistBias = biasFromError(twist-lim, dt)
			}
		}
	}
	if c.twistSign == 0 {
		c.accumTwist = 0
	}

	if c.accumPoint.Len2() > 0 {
		applyJointImpulse(c.BodyA, c.BodyB, c.accumPoint, c.anchor.rA, c.anchor.rB)
	}
	var angular Vec3
	if c.swingOn && c.accumSwing != 0 {
		angular = angular.Add(c.swingDir.Mul(c.accumSwing))
	}
	if c.twistSign != 0 && c.accumTwist != 0 {
		angular = angular.Add(c.twistAxis.Mul(c.accumTwist))
	}
	if angular.Len2() > 0 {
		applyJointAngularImpulse(c.BodyA, c.BodyB, angular)
	}
}

func (c *ConeTwistConstraint) SolveVelocity() {
	if c == nil || !c.solvable || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	if c.swingOn && c.swingMass > 0 {
		relativeAngular := jointAngularVelocity(c.BodyB).Sub(jointAngularVelocity(c.BodyA))
		speed := relativeAngular.Dot(c.swingDir)
		lambda := float64(-(speed - c.swingBias) * c.swingMass)
		old := c.accumSwing
		next := old + lambda
		if next < 0 {
			next = 0
		}
		if delta := next - old; delta != 0 {
			applyJointAngularImpulse(c.BodyA, c.BodyB, c.swingDir.Mul(delta))
		}
		c.accumSwing = next
	}

	if c.twistSign != 0 && c.twistMass > 0 {
		relativeAngular := jointAngularVelocity(c.BodyB).Sub(jointAngularVelocity(c.BodyA))
		speed := float64(relativeAngular.Dot(c.twistAxis) * c.twistSign)
		lambda := float64(-(speed - c.twistBias) * c.twistMass)
		old := float64(c.accumTwist * c.twistSign)
		next := old + lambda
		if next < 0 {
			next = 0
		}
		if delta := next - old; delta != 0 {
			applyJointAngularImpulse(c.BodyA, c.BodyB, c.twistAxis.Mul(float64(delta*c.twistSign)))
		}
		c.accumTwist = float64(next * c.twistSign)
	}

	vRel := relativeVelocityAt(c.BodyA, c.BodyB, c.anchor.rA, c.anchor.rB)
	lambda := c.pointMass.mul(vRel.Add(c.pointBias).Neg())
	c.accumPoint = c.accumPoint.Add(lambda)
	applyJointImpulse(c.BodyA, c.BodyB, lambda, c.anchor.rA, c.anchor.rB)
}

func (c *ConeTwistConstraint) SolvePosition() {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	c.ensureReference()
	invIA := inverseInertiaWorld(c.BodyA)
	invIB := inverseInertiaWorld(c.BodyB)

	axisA := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	axisB := c.BodyB.Rotation.Rotate(c.AxisB).Normalize()
	if dir, err, active := c.swingError(axisA, axisB); active && err > constraintAngSlop {
		k := angularEffectiveMass(dir, invIA, invIB)
		if k > epsilon {
			corr := minFloat(err-constraintAngSlop, constraintMaxAngularCorr)
			applyJointAngularPositionImpulse(c.BodyA, c.BodyB, dir.Mul(corr/k))
			invIA = inverseInertiaWorld(c.BodyA)
			invIB = inverseInertiaWorld(c.BodyB)
			axisA = c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
			axisB = c.BodyB.Rotation.Rotate(c.AxisB).Normalize()
		}
	}

	if lim, active := c.twistActive(); active {
		k := angularEffectiveMass(axisA, invIA, invIB)
		if k > epsilon {
			twist := c.twistAngleForAxes(axisA, axisB)
			var corr float64
			if twist < -lim-constraintAngSlop {
				corr = minFloat((-lim-twist)-constraintAngSlop, constraintMaxAngularCorr)
			} else if twist > lim+constraintAngSlop {
				corr = maxFloat((lim-twist)+constraintAngSlop, -constraintMaxAngularCorr)
			}
			if corr != 0 {
				applyJointAngularPositionImpulse(c.BodyA, c.BodyB, axisA.Mul(corr/k))
			}
		}
	}

	solvePointPosition(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
}

func (c *ConeTwistConstraint) resetXPBD() {
	if c == nil {
		return
	}
	c.xpbdPointLambda = Vec3{}
	c.xpbdSwingLambda = 0
	c.xpbdTwistLow = 0
	c.xpbdTwistHigh = 0
}

func (c *ConeTwistConstraint) solveXPBDPosition(dt float64) {
	if c == nil || dt <= 0 || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	c.ensureReference()
	alpha := xpbdAlpha(c.Softness, dt)

	axisA := c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
	axisB := c.BodyB.Rotation.Rotate(c.AxisB).Normalize()
	if dir, err, active := c.swingError(axisA, axisB); active && err > constraintAngSlop {
		corr := minFloat(err-constraintAngSlop, constraintMaxAngularCorr)
		solveXPBDAngularScalar(c.BodyA, c.BodyB, dir, -corr, alpha, &c.xpbdSwingLambda, true)
		axisA = c.BodyA.Rotation.Rotate(c.AxisA).Normalize()
		axisB = c.BodyB.Rotation.Rotate(c.AxisB).Normalize()
	} else {
		c.xpbdSwingLambda = 0
	}

	if lim, active := c.twistActive(); active {
		twist := c.twistAngleForAxes(axisA, axisB)
		switch {
		case twist < -lim-constraintAngSlop:
			corr := minFloat((-lim-twist)-constraintAngSlop, constraintMaxAngularCorr)
			solveXPBDAngularScalar(c.BodyA, c.BodyB, axisA, -corr, alpha, &c.xpbdTwistLow, true)
			c.xpbdTwistHigh = 0
		case twist > lim+constraintAngSlop:
			corr := minFloat((twist-lim)-constraintAngSlop, constraintMaxAngularCorr)
			solveXPBDAngularScalar(c.BodyA, c.BodyB, axisA.Neg(), -corr, alpha, &c.xpbdTwistHigh, true)
			c.xpbdTwistLow = 0
		default:
			c.xpbdTwistLow = 0
			c.xpbdTwistHigh = 0
		}
	} else {
		c.xpbdTwistLow = 0
		c.xpbdTwistHigh = 0
	}

	solveXPBDPointPosition(c.BodyA, c.BodyB, c.AttachA, c.AttachB, alpha, &c.xpbdPointLambda)
}

// angularEffectiveMass returns the inverse effective mass of an angular
// constraint row about a unit axis.
func angularEffectiveMass(axis Vec3, invIA, invIB mat3) float64 {
	k := 0.0
	if !invIA.isZero() {
		k += invIA.mul(axis).Dot(axis)
	}
	if !invIB.isZero() {
		k += invIB.mul(axis).Dot(axis)
	}
	return k
}

type constraintStateCodec interface {
	captureState() ConstraintState
	restoreState(ConstraintState)
	resetWarmStart()
}

func (c *DistanceConstraint) captureState() ConstraintState {
	return ConstraintState{Kind: "distance", Scalar: c.accumImpulse}
}

func (c *DistanceConstraint) restoreState(s ConstraintState) {
	c.accumImpulse = s.Scalar
}

func (c *DistanceConstraint) resetWarmStart() { c.accumImpulse = 0 }

func (c *PointConstraint) captureState() ConstraintState {
	return ConstraintState{Kind: "point", VecA: c.accumImpulse}
}

func (c *PointConstraint) restoreState(s ConstraintState) {
	c.accumImpulse = s.VecA
}

func (c *PointConstraint) resetWarmStart() { c.accumImpulse = Vec3{} }

func (c *HingeConstraint) captureState() ConstraintState {
	return ConstraintState{
		Kind:     "hinge",
		VecA:     c.accumPoint,
		Angular2: c.accumAngular,
		Motor:    c.accumMotor,
		Limit:    c.accumLimit,
		RefReady: c.refReady,
		RefA:     c.RefA,
		RefB:     c.RefB,
	}
}

func (c *HingeConstraint) restoreState(s ConstraintState) {
	c.accumPoint = s.VecA
	c.accumAngular = s.Angular2
	c.accumMotor = s.Motor
	c.accumLimit = s.Limit
	c.refReady = s.RefReady
	c.RefA = s.RefA
	c.RefB = s.RefB
}

func (c *HingeConstraint) resetWarmStart() {
	c.accumPoint = Vec3{}
	c.accumAngular = [2]float64{}
	c.accumMotor = 0
	c.accumLimit = 0
	c.refReady = false
}

func (c *FixedConstraint) captureState() ConstraintState {
	return ConstraintState{
		Kind:             "fixed",
		VecA:             c.accumPoint,
		VecB:             c.accumAngular,
		PoseReady:        c.poseReady,
		RelativeRotation: c.RelativeRotation,
	}
}

func (c *FixedConstraint) restoreState(s ConstraintState) {
	c.accumPoint = s.VecA
	c.accumAngular = s.VecB
	c.poseReady = s.PoseReady
	if s.PoseReady {
		c.RelativeRotation = restoredRotation(s.RelativeRotation)
	}
}

func (c *FixedConstraint) resetWarmStart() {
	c.accumPoint = Vec3{}
	c.accumAngular = Vec3{}
	c.poseReady = false
}

func (c *PrismaticConstraint) captureState() ConstraintState {
	return ConstraintState{
		Kind:             "prismatic",
		VecA:             c.accumAngular,
		Angular2:         c.accumPerp,
		Motor:            c.accumMotor,
		Limit:            c.accumLimit,
		PoseReady:        c.poseReady,
		RelativeRotation: c.RelativeRotation,
	}
}

func (c *PrismaticConstraint) restoreState(s ConstraintState) {
	c.accumAngular = s.VecA
	c.accumPerp = s.Angular2
	c.accumMotor = s.Motor
	c.accumLimit = s.Limit
	c.poseReady = s.PoseReady
	if s.PoseReady {
		c.RelativeRotation = restoredRotation(s.RelativeRotation)
	}
}

func (c *PrismaticConstraint) resetWarmStart() {
	c.accumAngular = Vec3{}
	c.accumPerp = [2]float64{}
	c.accumMotor = 0
	c.accumLimit = 0
	c.poseReady = false
}

func (c *ConeTwistConstraint) captureState() ConstraintState {
	return ConstraintState{
		Kind:     "conetwist",
		VecA:     c.accumPoint,
		Scalar:   c.accumSwing,
		Limit:    c.accumTwist,
		RefReady: c.refReady,
		RefA:     c.RefA,
		RefB:     c.RefB,
	}
}

func (c *ConeTwistConstraint) restoreState(s ConstraintState) {
	c.accumPoint = s.VecA
	c.accumSwing = s.Scalar
	c.accumTwist = s.Limit
	c.refReady = s.RefReady
	c.RefA = s.RefA
	c.RefB = s.RefB
}

func (c *ConeTwistConstraint) resetWarmStart() {
	c.accumPoint = Vec3{}
	c.accumSwing = 0
	c.accumTwist = 0
	c.refReady = false
}

// SpringConstraint is an implicit damped spring-damper joint connecting two
// body-local attach points, suited for suspensions, soft tethers, and elastic
// chains.
//
// Configure either (Stiffness, Damping) in N/m and N*s/m, or harmonic
// parameters (FrequencyHz > 0, DampingRatio) computed from the joint's
// effective mass. Leave RestLength < 0 to capture the initial distance on first
// Prepare. Set StretchOnly to model an elastic rope/bungee that pulls without
// pushing, and LimitEnabled with [MinLength, MaxLength] for hard travel stops.
type SpringConstraint struct {
	BodyA, BodyB *RigidBody
	AttachA      Vec3
	AttachB      Vec3

	RestLength   float64 // < 0 captures initial distance on first Prepare
	Stiffness    float64 // N/m (used when FrequencyHz <= 0)
	Damping      float64 // N*s/m (used when FrequencyHz <= 0)
	FrequencyHz  float64 // > 0 overrides Stiffness/Damping via effective mass
	DampingRatio float64 // dimensionless damping ratio when FrequencyHz > 0
	MaxForce     float64 // newtons; <= 0 means unlimited
	StretchOnly  bool    // true: pulls only when distance > RestLength

	LimitEnabled bool
	MinLength    float64
	MaxLength    float64

	anchor      jointAnchor
	axis        Vec3
	distance    float64
	restReady   bool
	dt          float64
	springMass  float64
	gamma       float64
	springBias  float64
	springOn    bool
	limitMass   float64
	limitBias   float64
	limitSign   float64
	accumSpring float64
	accumLimit  float64
}

func (c *SpringConstraint) ensureRest(dist float64) {
	if c.restReady {
		return
	}
	if c.RestLength < 0 {
		c.RestLength = dist
	}
	c.restReady = true
}

func (c *SpringConstraint) Prepare(dt float64) {
	if c == nil || dt <= 0 || !constraintActive(c.BodyA, c.BodyB) {
		if c != nil {
			c.springOn = false
			c.limitSign = 0
		}
		return
	}
	c.anchor = prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
	c.dt = dt
	if (c.anchor.invMA + c.anchor.invMB) <= 0 {
		c.springOn = false
		c.limitSign = 0
		return
	}

	delta := c.anchor.worldB.Sub(c.anchor.worldA)
	c.distance = delta.Len()
	if c.distance > epsilon {
		c.axis = delta.Div(c.distance)
	} else {
		c.axis = Vec3{Y: 1}
	}
	c.ensureRest(c.distance)

	kInv := effectiveMassAlong(c.axis, c.anchor.invMA, c.anchor.invMB,
		c.anchor.invIA, c.anchor.invIB, c.anchor.rA, c.anchor.rB)
	if kInv <= epsilon {
		c.springOn = false
		c.limitSign = 0
		return
	}

	mEff := 1.0 / kInv
	kVal := maxFloat(0, c.Stiffness)
	dVal := maxFloat(0, c.Damping)
	if c.FrequencyHz > 0 {
		omega := float64(2.0 * math.Pi * c.FrequencyHz)
		zeta := maxFloat(0, c.DampingRatio)
		twoM := float64(2.0 * mEff)
		dVal = float64(float64(twoM*zeta) * omega)
		kVal = float64(mEff * float64(omega*omega))
	}

	c.springOn = false
	c.accumSpring = 0
	c.gamma = 0
	c.springMass = 0
	c.springBias = 0
	if kVal > 0 || dVal > 0 {
		err := c.distance - c.RestLength
		if !c.StretchOnly || err > 0 {
			denom := dVal + float64(dt*kVal)
			if denom > epsilon {
				c.gamma = 1.0 / float64(dt*denom)
				c.springMass = 1.0 / (kInv + c.gamma)
				c.springBias = float64((kVal / denom) * err)
				c.springOn = true
			}
		}
	}

	c.limitSign = 0
	c.limitBias = 0
	c.limitMass = mEff
	if c.LimitEnabled && c.MaxLength >= c.MinLength {
		switch {
		case c.distance < c.MinLength:
			c.limitSign = 1
			c.limitBias = biasFromError(c.MinLength-c.distance, dt)
		case c.distance > c.MaxLength:
			c.limitSign = -1
			c.limitBias = biasFromError(c.distance-c.MaxLength, dt)
		}
	}
	if c.limitSign == 0 {
		c.accumLimit = 0
	} else if c.accumLimit != 0 {
		applyJointImpulse(c.BodyA, c.BodyB, c.axis.Mul(c.accumLimit), c.anchor.rA, c.anchor.rB)
	}
}

func (c *SpringConstraint) SolveVelocity() {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) {
		return
	}
	if c.springOn && c.springMass > 0 {
		vRel := relativeVelocityAt(c.BodyA, c.BodyB, c.anchor.rA, c.anchor.rB).Dot(c.axis)
		lambda := float64(-(vRel + c.springBias + float64(c.gamma*c.accumSpring)) * c.springMass)
		old := c.accumSpring
		next := old + lambda
		if c.StretchOnly && next > 0 {
			next = 0
		}
		if c.MaxForce > 0 && c.dt > 0 {
			maxImp := float64(c.MaxForce * c.dt)
			next = clampFloat(next, -maxImp, maxImp)
		}
		delta := next - old
		c.accumSpring = next
		if delta != 0 {
			applyJointImpulse(c.BodyA, c.BodyB, c.axis.Mul(delta), c.anchor.rA, c.anchor.rB)
		}
	}

	if c.limitSign != 0 && c.limitMass > 0 {
		vRel := float64(relativeVelocityAt(c.BodyA, c.BodyB, c.anchor.rA, c.anchor.rB).Dot(c.axis) * c.limitSign)
		lambda := float64(-(vRel - c.limitBias) * c.limitMass)
		old := float64(c.accumLimit * c.limitSign)
		next := old + lambda
		if next < 0 {
			next = 0
		}
		if delta := next - old; delta != 0 {
			applyJointImpulse(c.BodyA, c.BodyB, c.axis.Mul(float64(delta*c.limitSign)), c.anchor.rA, c.anchor.rB)
		}
		c.accumLimit = float64(next * c.limitSign)
	}
}

func (c *SpringConstraint) SolvePosition() {
	if c == nil || !constraintActive(c.BodyA, c.BodyB) || !c.LimitEnabled || c.MaxLength < c.MinLength {
		return
	}
	anchor := prepareAnchor(c.BodyA, c.BodyB, c.AttachA, c.AttachB)
	if (anchor.invMA + anchor.invMB) <= 0 {
		return
	}
	delta := anchor.worldB.Sub(anchor.worldA)
	dist := delta.Len()
	var corr float64
	if dist < c.MinLength-constraintSlop {
		corr = maxFloat(dist-c.MinLength+constraintSlop, -constraintMaxLinearCorr)
	} else if dist > c.MaxLength+constraintSlop {
		corr = minFloat(dist-c.MaxLength-constraintSlop, constraintMaxLinearCorr)
	} else {
		return
	}
	axis := Vec3{Y: 1}
	if dist > epsilon {
		axis = delta.Div(dist)
	}
	k := effectiveMassAlong(axis, anchor.invMA, anchor.invMB, anchor.invIA, anchor.invIB, anchor.rA, anchor.rB)
	if k <= epsilon {
		return
	}
	applyJointPositionImpulse(c.BodyA, c.BodyB, axis.Mul(-corr/k), anchor.rA, anchor.rB)
}

func (c *SpringConstraint) captureState() ConstraintState {
	return ConstraintState{
		Kind:      "spring",
		Scalar:    c.accumSpring,
		Limit:     c.accumLimit,
		PoseReady: c.restReady,
		Motor:     c.RestLength,
	}
}

func (c *SpringConstraint) restoreState(s ConstraintState) {
	c.accumSpring = s.Scalar
	c.accumLimit = s.Limit
	c.restReady = s.PoseReady
	if s.PoseReady {
		c.RestLength = s.Motor
	}
}

func (c *SpringConstraint) resetWarmStart() {
	c.accumSpring = 0
	c.accumLimit = 0
	c.restReady = false
}

// AddConstraint registers a constraint with the world. The constraint will
// be solved alongside contacts every fixed step.
func (w *World) AddConstraint(c Constraint) {
	if w == nil || c == nil {
		return
	}
	w.constraints = append(w.constraints, c)
}

// RemoveConstraint unregisters a previously added constraint. No-op if the
// constraint is not registered.
func (w *World) RemoveConstraint(c Constraint) {
	if w == nil || c == nil {
		return
	}
	for i, existing := range w.constraints {
		if existing == c {
			w.constraints = append(w.constraints[:i], w.constraints[i+1:]...)
			return
		}
	}
}

// Constraints returns a defensive copy of the world's constraints.
func (w *World) Constraints() []Constraint {
	if w == nil || len(w.constraints) == 0 {
		return nil
	}
	out := make([]Constraint, len(w.constraints))
	copy(out, w.constraints)
	return out
}
