package physics

import (
	"math"
	"slices"
)

const ccdSlop = 1e-4

// ccdMotionRatio is the share of a body's own radius that one step of motion
// must exceed before the swept pass runs.
//
// A body that moves less than half its own radius cannot pass through anything,
// so the discrete contacts already hold it. Skipping the sweep for such a body
// does two things: it removes the cost of the sweep from every resting body,
// and it stops the sweep from clamping the lateral motion of a body that leans
// on a static box.
const ccdMotionRatio = 0.5

type ccdHit struct {
	Collider *Collider
	Normal   Vec3
	Distance float64
}

// bodyNeedsSweep reports whether one step of the given displacement is long
// enough to justify a swept test.
func bodyNeedsSweep(body *RigidBody, displacement Vec3) bool {
	if body == nil {
		return false
	}
	travel2 := displacement.Len2()
	if travel2 <= epsilon {
		return false
	}
	largest := 0.0
	for _, collider := range body.colliders {
		radius, ok := movingMinSweepRadius(collider)
		if !ok || collider.IsTrigger {
			continue
		}
		if radius > largest {
			largest = radius
		}
	}
	if largest <= 0 {
		return false
	}
	threshold := ccdMotionRatio * largest
	return travel2 > threshold*threshold
}

// sweepBody finds the nearest static or kinematic collider that the body's
// swept volume reaches this step.
//
// Candidates come from the broadphase's static cell map, which holds only
// immovable, non-trigger colliders. That keeps the per-body cost proportional
// to the swept volume instead of to the whole collider list. The caller must
// have rebuilt the broadphase for the current step; ensureBroadphase does that.
func (w *World) sweepBody(body *RigidBody, displacement Vec3) (ccdHit, bool) {
	if w == nil || body == nil || displacement.Len2() <= epsilon {
		return ccdHit{}, false
	}
	distance := displacement.Len()
	direction := displacement.Div(distance)
	best := ccdHit{Distance: math.Inf(1)}
	found := false
	for _, moving := range body.colliders {
		if moving == nil || moving.IsTrigger || moving.invalid != nil {
			continue
		}
		if !isSweptMover(moving) {
			continue
		}
		sweepBox := sweptColliderBounds(moving, displacement)
		w.sweepTargets = w.broadphase.QueryStaticAABB(sweepBox, w.sweepTargets[:0])
		for _, target := range w.sweepTargets {
			if target == moving || target.Body == body || target.invalid != nil || !collidersInteract(moving, target) || pairIgnored(moving, target) {
				continue
			}
			hit, ok := sweepColliderAgainstTarget(moving, displacement, direction, distance, sweepBox, target, &w.queryTris)
			if !ok {
				continue
			}
			if !found || closerSweepHit(hit, best) {
				best = hit
				found = true
			}
		}
	}
	return best, found
}

// closerSweepHit decides which of two swept hits wins. Ties break on the lower
// collider index so the result does not depend on the order the broadphase
// happens to report candidates in. Replay determinism needs that.
func closerSweepHit(candidate, best ccdHit) bool {
	if candidate.Distance < best.Distance-epsilon {
		return true
	}
	if candidate.Distance > best.Distance+epsilon {
		return false
	}
	return colliderIndex(candidate.Collider) < colliderIndex(best.Collider)
}

// sweptSphereBounds returns the world box that encloses a sphere swept from
// origin along direction for the given distance. Every point the sweep can
// touch lies inside this box, so it is safe to reject anything outside it.
func sweptSphereBounds(origin Vec3, radius float64, direction Vec3, distance float64) AABB {
	end := origin.Add(direction.Mul(distance))
	box := AABB{Min: origin.Min(end), Max: origin.Max(end)}
	pad := math.Abs(radius)
	return box.Expand(pad)
}

func staticCollider(c *Collider) bool {
	return c.Body == nil || !c.Body.IsDynamic()
}

func isSweptMover(c *Collider) bool {
	if c == nil || c.invalid != nil {
		return false
	}
	switch c.Shape {
	case ShapeSphere, ShapeCapsule, ShapeBox, ShapeConvexHull:
		return true
	default:
		return false
	}
}

func movingMinSweepRadius(c *Collider) (float64, bool) {
	if c == nil || c.invalid != nil {
		return 0, false
	}
	switch c.Shape {
	case ShapeSphere:
		return math.Abs(c.Radius), true
	case ShapeCapsule:
		return math.Abs(c.Radius) + math.Abs(c.Height)*0.5, true
	case ShapeBox:
		half := c.halfExtents()
		r := minFloat(half.X, minFloat(half.Y, half.Z))
		return r, r > 0
	case ShapeConvexHull:
		half := c.localBounds.Size().Mul(0.5)
		r := minFloat(half.X, minFloat(half.Y, half.Z))
		if r <= 0 {
			r = c.BoundingRadius()
		}
		return r, r > 0
	default:
		return 0, false
	}
}

func sweptColliderBounds(c *Collider, displacement Vec3) AABB {
	start := c.AABB()
	end := AABB{Min: start.Min.Add(displacement), Max: start.Max.Add(displacement)}
	return start.Union(end).Expand(ccdSlop)
}

func movingSweepRadius(c *Collider) (float64, bool) {
	if c == nil {
		return 0, false
	}
	switch c.Shape {
	case ShapeSphere:
		return math.Abs(c.Radius), true
	case ShapeCapsule:
		return math.Abs(c.Radius) + math.Abs(c.Height)*0.5, true
	default:
		return 0, false
	}
}

func sweepColliderAgainstTarget(moving *Collider, displacement, direction Vec3, maxDistance float64, sweepBox AABB, target *Collider, tris *[]int) (ccdHit, bool) {
	if moving == nil || target == nil || direction.Len2() <= epsilon {
		return ccdHit{}, false
	}
	if moving.Shape == ShapeSphere {
		origin := moving.WorldCenter()
		radius := math.Abs(moving.Radius)
		switch target.Shape {
		case ShapePlane:
			return sweepSpherePlane(origin, radius, direction, maxDistance, target)
		case ShapeSphere:
			return sweepSphereSphere(origin, radius, direction, maxDistance, target)
		case ShapeBox:
			return sweepSphereBox(origin, radius, direction, maxDistance, target)
		case ShapeCapsule:
			return sweepSphereCapsule(origin, radius, direction, maxDistance, target)
		}
	}
	if moving.Shape == ShapeCapsule {
		capA, capB := moving.CapsuleAxisEndpoints()
		radius := math.Abs(moving.Radius)
		switch target.Shape {
		case ShapePlane:
			return sweepCapsulePlane(capA, capB, radius, direction, maxDistance, target)
		case ShapeSphere:
			return sweepCapsuleSphere(capA, capB, radius, direction, maxDistance, target)
		}
	}
	switch target.Shape {
	case ShapePlane:
		return sweepCorePlane(moving, direction, maxDistance, target)
	case ShapeSphere, ShapeBox, ShapeCapsule, ShapeCylinder, ShapeCone, ShapeConvexHull:
		return sweepConvexTarget(moving, displacement, direction, maxDistance, target)
	case ShapeTriangleMesh:
		return sweepConvexMesh(moving, displacement, direction, maxDistance, sweepBox, target, tris)
	case ShapeHeightfield:
		return sweepConvexHeightfield(moving, displacement, direction, maxDistance, target)
	default:
		return ccdHit{}, false
	}
}

func sweepSphereLikeCollider(origin Vec3, radius float64, direction Vec3, maxDistance float64, target *Collider) (ccdHit, bool) {
	if target == nil || direction.Len2() <= epsilon {
		return ccdHit{}, false
	}
	switch target.Shape {
	case ShapePlane:
		return sweepSpherePlane(origin, radius, direction, maxDistance, target)
	case ShapeSphere:
		return sweepSphereSphere(origin, radius, direction, maxDistance, target)
	case ShapeBox:
		return sweepSphereBox(origin, radius, direction, maxDistance, target)
	case ShapeCapsule:
		return sweepSphereCapsule(origin, radius, direction, maxDistance, target)
	case ShapeCylinder, ShapeCone, ShapeConvexHull:
		probe := Collider{Shape: ShapeSphere, Offset: origin, Radius: radius, Rotation: IdentityQuat()}
		return sweepConvexTarget(&probe, direction.Mul(maxDistance), direction, maxDistance, target)
	case ShapeTriangleMesh:
		probe := Collider{Shape: ShapeSphere, Offset: origin, Radius: radius, Rotation: IdentityQuat()}
		disp := direction.Mul(maxDistance)
		var tris [meshCandidateBuffer]int
		buf := tris[:0]
		return sweepConvexMesh(&probe, disp, direction, maxDistance, sweptSphereBounds(origin, radius, direction, maxDistance), target, &buf)
	case ShapeHeightfield:
		probe := Collider{Shape: ShapeSphere, Offset: origin, Radius: radius, Rotation: IdentityQuat()}
		return sweepConvexHeightfield(&probe, direction.Mul(maxDistance), direction, maxDistance, target)
	default:
		return ccdHit{}, false
	}
}

func sweepCorePlane(moving *Collider, direction Vec3, maxDistance float64, target *Collider) (ccdHit, bool) {
	core, margin, ok := targetCore(moving)
	if !ok {
		return ccdHit{}, false
	}
	normal, planeDistance := target.Plane()
	deepest := core.support(normal.Neg())
	signed := normal.Dot(deepest) - planeDistance
	if signed <= margin {
		return ccdHit{}, false
	}
	denom := normal.Dot(direction)
	if denom >= -epsilon {
		return ccdHit{}, false
	}
	distance := (margin - signed) / denom
	if distance <= 0 || distance > maxDistance {
		return ccdHit{}, false
	}
	return ccdHit{Collider: target, Normal: normal, Distance: distance}, true
}

func sweepConvexTarget(moving *Collider, displacement, direction Vec3, maxDistance float64, target *Collider) (ccdHit, bool) {
	mCore, mMargin, okM := targetCore(moving)
	tCore, tMargin, okT := targetCore(target)
	if !okM || !okT {
		return ccdHit{}, false
	}
	res, ok := gjkCast(&mCore, &tCore, mMargin+tMargin, displacement, 1.0)
	if !ok || res.lambda <= 0 {
		return ccdHit{}, false
	}
	normal := res.normal.Normalize()
	if normal.Len2() <= epsilon || normal.Dot(direction) >= -epsilon {
		return ccdHit{}, false
	}
	dist := float64(res.lambda * maxDistance)
	if dist <= 0 || dist > maxDistance {
		return ccdHit{}, false
	}
	return ccdHit{Collider: target, Normal: normal, Distance: dist}, true
}

func sweepConvexMesh(moving *Collider, displacement, direction Vec3, maxDistance float64, sweepBox AABB, target *Collider, tris *[]int) (ccdHit, bool) {
	mesh := target.mesh
	if mesh == nil {
		return ccdHit{}, false
	}
	mCore, mMargin, ok := targetCore(moving)
	if !ok {
		return ccdHit{}, false
	}
	center := target.WorldCenter()
	rotation := target.WorldRotation()
	basis := mat3FromQuat(rotation)

	localCore := mCore
	localCore.center = basis.mulT(mCore.center.Sub(center))
	localCore.basis = mat3FromQuat(rotation.Conjugate().Mul(moving.WorldRotation()))
	localDisp := basis.mulT(displacement)
	localDir := basis.mulT(direction)

	*tris = mesh.queryAABB(target.localAABBFromWorld(sweepBox), (*tris)[:0])
	bestLambda := math.Inf(1)
	var bestNormal Vec3
	found := false
	limit := 1.0
	for _, index := range *tris {
		tri := mesh.tris[index]
		shape := triangleShape(tri.a, tri.b, tri.c)
		res, ok := gjkCast(&localCore, &shape, mMargin, localDisp, limit)
		if !ok || res.lambda <= 0 {
			continue
		}
		normal := filterMeshContactNormal(tri, res.pointB, res.normal).Normalize()
		if normal.Len2() <= epsilon || normal.Dot(localDir) >= -epsilon {
			continue
		}
		if !found || res.lambda < bestLambda {
			bestLambda = res.lambda
			bestNormal = normal
			found = true
			limit = res.lambda
		}
	}
	if !found {
		return ccdHit{}, false
	}
	worldNormal := basis.mul(bestNormal).Normalize()
	if worldNormal.Len2() <= epsilon {
		worldNormal = direction.Neg()
	}
	return ccdHit{
		Collider: target,
		Normal:   worldNormal,
		Distance: float64(bestLambda * maxDistance),
	}, true
}

func sweepConvexHeightfield(moving *Collider, displacement, direction Vec3, maxDistance float64, target *Collider) (ccdHit, bool) {
	h := target.heightfield
	if h == nil {
		return ccdHit{}, false
	}
	mCore, mMargin, ok := targetCore(moving)
	if !ok {
		return ccdHit{}, false
	}
	center := target.WorldCenter()
	rotation := target.WorldRotation()
	basis := mat3FromQuat(rotation)

	localCore := mCore
	localCore.center = basis.mulT(mCore.center.Sub(center))
	localCore.basis = mat3FromQuat(rotation.Conjugate().Mul(moving.WorldRotation()))
	localDisp := basis.mulT(displacement)
	localDir := basis.mulT(direction)

	localStartBox := target.localAABBFromWorld(moving.AABB())
	dx := math.Abs(localDisp.X) / h.cellX
	dz := math.Abs(localDisp.Z) / h.cellZ
	steps := int(math.Ceil(maxFloat(dx, dz) / 8))
	if steps < 1 {
		steps = 1
	}
	if steps > 256 {
		steps = 256
	}

	bestLambda := math.Inf(1)
	var bestNormal Vec3
	found := false
	limit := 1.0

	for s := 0; s < steps; s++ {
		t0 := float64(s) / float64(steps)
		t1 := float64(s+1) / float64(steps)
		if found && bestLambda <= t0 {
			break
		}
		d0 := localDisp.Mul(t0)
		d1 := localDisp.Mul(t1)
		subStart := AABB{Min: localStartBox.Min.Add(d0), Max: localStartBox.Max.Add(d0)}
		subEnd := AABB{Min: localStartBox.Min.Add(d1), Max: localStartBox.Max.Add(d1)}
		subBox := subStart.Union(subEnd).Expand(ccdSlop)
		i0, i1, j0, j1, ok := h.cellRange(subBox.Min.X, subBox.Max.X, subBox.Min.Z, subBox.Max.Z)
		if !ok {
			continue
		}
		for j := j0; j <= j1; j++ {
			for i := i0; i <= i1; i++ {
				low := math.Min(math.Min(h.height(i, j), h.height(i+1, j)), math.Min(h.height(i, j+1), h.height(i+1, j+1)))
				high := math.Max(math.Max(h.height(i, j), h.height(i+1, j)), math.Max(h.height(i, j+1), h.height(i+1, j+1)))
				if high < subBox.Min.Y || low > subBox.Max.Y {
					continue
				}
				for part := 0; part < 2; part++ {
					tri := h.triangle(i, j, part)
					if tri.normal.Len2() == 0 || !tri.bounds().Overlaps(subBox) {
						continue
					}
					shape := triangleShape(tri.a, tri.b, tri.c)
					res, hit := gjkCast(&localCore, &shape, mMargin, localDisp, limit)
					if !hit || res.lambda <= 0 {
						continue
					}
					normal := filterMeshContactNormal(tri, res.pointB, res.normal).Normalize()
					if normal.Len2() <= epsilon || normal.Dot(localDir) >= -epsilon {
						continue
					}
					if !found || res.lambda < bestLambda {
						bestLambda = res.lambda
						bestNormal = normal
						found = true
						limit = res.lambda
					}
				}
			}
		}
	}
	if !found {
		return ccdHit{}, false
	}
	worldNormal := basis.mul(bestNormal).Normalize()
	if worldNormal.Len2() <= epsilon {
		worldNormal = direction.Neg()
	}
	return ccdHit{
		Collider: target,
		Normal:   worldNormal,
		Distance: float64(bestLambda * maxDistance),
	}, true
}

func sweepSpherePlane(origin Vec3, radius float64, direction Vec3, maxDistance float64, target *Collider) (ccdHit, bool) {
	normal, planeDistance := target.Plane()
	signed := normal.Dot(origin) - planeDistance
	if signed <= radius {
		// The sphere already touches the plane. Report no swept hit and leave
		// the case to the discrete contact solver. A zero-distance hit here
		// would clamp the whole step, which freezes a resting body sideways.
		return ccdHit{}, false
	}
	denom := normal.Dot(direction)
	if denom >= -epsilon {
		return ccdHit{}, false
	}
	distance := (radius - signed) / denom
	if distance < 0 || distance > maxDistance {
		return ccdHit{}, false
	}
	return ccdHit{Collider: target, Normal: normal, Distance: distance}, true
}

func sweepSphereSphere(origin Vec3, radius float64, direction Vec3, maxDistance float64, target *Collider) (ccdHit, bool) {
	center := target.WorldCenter()
	combined := radius + math.Abs(target.Radius)
	m := origin.Sub(center)
	b := m.Dot(direction)
	c := m.Dot(m) - float64(combined*combined)
	if c <= 0 {
		// Already overlapping. The discrete solver owns this case.
		return ccdHit{}, false
	}
	if b > 0 {
		return ccdHit{}, false
	}
	discriminant := float64(b*b) - c
	if discriminant < 0 {
		return ccdHit{}, false
	}
	distance := -b - math.Sqrt(discriminant)
	if distance < 0 || distance > maxDistance {
		return ccdHit{}, false
	}
	point := origin.Add(direction.Mul(distance))
	normal := point.Sub(center).Normalize()
	if normal.Len2() <= epsilon {
		normal = direction.Neg()
	}
	return ccdHit{Collider: target, Normal: normal, Distance: distance}, true
}

func sweepSphereBox(origin Vec3, radius float64, direction Vec3, maxDistance float64, target *Collider) (ccdHit, bool) {
	half := target.halfExtents()
	if half.X <= 0 || half.Y <= 0 || half.Z <= 0 {
		return ccdHit{}, false
	}
	half = half.Add(Vec3{X: radius, Y: radius, Z: radius})
	rotation := target.WorldRotation()
	inv := rotation.Inverse()
	localOrigin := inv.Rotate(origin.Sub(target.WorldCenter()))
	localDirection := inv.Rotate(direction)

	tMin := 0.0
	tMax := maxDistance
	mins := [3]float64{-half.X, -half.Y, -half.Z}
	maxs := [3]float64{half.X, half.Y, half.Z}
	origins := [3]float64{localOrigin.X, localOrigin.Y, localOrigin.Z}
	dirs := [3]float64{localDirection.X, localDirection.Y, localDirection.Z}

	for i := 0; i < 3; i++ {
		if math.Abs(dirs[i]) <= epsilon {
			if origins[i] < mins[i] || origins[i] > maxs[i] {
				return ccdHit{}, false
			}
			continue
		}
		invD := 1 / dirs[i]
		t1 := float64((mins[i] - origins[i]) * invD)
		t2 := float64((maxs[i] - origins[i]) * invD)
		if t1 > t2 {
			t1, t2 = t2, t1
		}
		if t1 > tMin {
			tMin = t1
		}
		if t2 < tMax {
			tMax = t2
		}
		if tMin > tMax {
			return ccdHit{}, false
		}
	}
	if tMin > maxDistance {
		return ccdHit{}, false
	}
	// The slab test against the radius-expanded box is only a candidate
	// check: near edges and corners the swept boundary is rounded, so a
	// path through the expanded corner can miss the box entirely (and a
	// path starting in the corner void can still hit the corner later).
	// Confirm with the exact convex cast, which also reports no hit for a
	// sphere already touching or overlapping the box (lambda <= 0), so a
	// resting body is never clamped to a zero-distance impact.
	probe := Collider{Shape: ShapeSphere, Offset: origin, Radius: radius, Rotation: IdentityQuat()}
	return sweepConvexTarget(&probe, direction.Mul(maxDistance), direction, maxDistance, target)
}

func raySphereEntryDistance(origin, dir Vec3, maxDistance float64, center Vec3, radius float64) (float64, Vec3, bool) {
	m := origin.Sub(center)
	b := m.Dot(dir)
	c := m.Dot(m) - float64(radius*radius)
	if c <= 0 {
		return 0, Vec3{}, false
	}
	if b > 0 {
		return 0, Vec3{}, false
	}
	disc := float64(b*b) - c
	if disc < 0 {
		return 0, Vec3{}, false
	}
	t := -b - math.Sqrt(disc)
	if t <= 0 || t > maxDistance {
		return 0, Vec3{}, false
	}
	hitPt := origin.Add(dir.Mul(t))
	normal := hitPt.Sub(center).Normalize()
	if normal.Len2() <= epsilon {
		normal = dir.Neg()
	}
	return t, normal, true
}

// rayVsCapsule finds the earliest entry distance in (0, maxDistance] and outward
// unit normal for a ray hitting a capsule defined by segment (capA, capB) and radius.
// Returns false when origin already touches or lies inside the capsule.
func rayVsCapsule(origin, dir Vec3, maxDistance float64, capA, capB Vec3, radius float64) (float64, Vec3, bool) {
	if radius <= 0 || maxDistance <= 0 {
		return 0, Vec3{}, false
	}
	// If already overlapping or touching at t=0, defer to discrete contact solver.
	closest, _ := closestPointOnSegment(origin, capA, capB)
	if origin.Sub(closest).Len2() <= float64(radius*radius) {
		return 0, Vec3{}, false
	}

	d := capB.Sub(capA)
	dd := d.Len2()
	if dd <= epsilon {
		return raySphereEntryDistance(origin, dir, maxDistance, capA.Add(capB).Mul(0.5), radius)
	}

	bestT := math.Inf(1)
	var bestNormal Vec3
	found := false

	// Check finite cylinder body.
	m := origin.Sub(capA)
	md := m.Dot(d)
	nd := dir.Dot(d)
	a := float64(dd*dir.Len2()) - float64(nd*nd)
	b := float64(dd*m.Dot(dir)) - float64(nd*md)
	r2 := float64(radius * radius)
	c := float64(dd*m.Len2()) - float64(md*md) - float64(r2*dd)
	if a > epsilon {
		disc := float64(b*b) - float64(a*c)
		if disc >= 0 {
			t := (-b - math.Sqrt(disc)) / a
			if t > 0 && t <= maxDistance {
				s := md + float64(t*nd)
				if s >= 0 && s <= dd {
					hitPt := origin.Add(dir.Mul(t))
					axisPt := capA.Add(d.Mul(s / dd))
					n := hitPt.Sub(axisPt).Normalize()
					if n.Len2() <= epsilon {
						n = dir.Neg()
					}
					bestT = t
					bestNormal = n
					found = true
				}
			}
		}
	}

	// Check both hemispherical end caps.
	for _, end := range [2]Vec3{capA, capB} {
		if t, n, ok := raySphereEntryDistance(origin, dir, maxDistance, end, radius); ok {
			if !found || t < bestT {
				bestT = t
				bestNormal = n
				found = true
			}
		}
	}

	return bestT, bestNormal, found
}

func sweepSphereCapsule(origin Vec3, radius float64, direction Vec3, maxDistance float64, target *Collider) (ccdHit, bool) {
	capA, capB := target.CapsuleAxisEndpoints()
	combined := math.Abs(radius) + math.Abs(target.Radius)
	dist, normal, ok := rayVsCapsule(origin, direction, maxDistance, capA, capB, combined)
	if !ok {
		return ccdHit{}, false
	}
	return ccdHit{Collider: target, Normal: normal, Distance: dist}, true
}

func sweepCapsulePlane(capA, capB Vec3, radius float64, direction Vec3, maxDistance float64, target *Collider) (ccdHit, bool) {
	normal, planeDistance := target.Plane()
	sA := normal.Dot(capA) - planeDistance
	sB := normal.Dot(capB) - planeDistance
	deepest := minFloat(sA, sB)
	if deepest <= radius {
		return ccdHit{}, false
	}
	denom := normal.Dot(direction)
	if denom >= -epsilon {
		return ccdHit{}, false
	}
	dist := (radius - deepest) / denom
	if dist <= 0 || dist > maxDistance {
		return ccdHit{}, false
	}
	return ccdHit{Collider: target, Normal: normal, Distance: dist}, true
}

func sweepCapsuleSphere(capA, capB Vec3, radius float64, direction Vec3, maxDistance float64, target *Collider) (ccdHit, bool) {
	sphereCenter := target.WorldCenter()
	combined := math.Abs(radius) + math.Abs(target.Radius)
	// Relative to the moving capsule, the stationary sphere center travels by -direction.
	dist, normalOnCapsule, ok := rayVsCapsule(sphereCenter, direction.Neg(), maxDistance, capA, capB, combined)
	if !ok {
		return ccdHit{}, false
	}
	// Normal must point from target (sphere) toward moving capsule.
	return ccdHit{Collider: target, Normal: normalOnCapsule.Neg(), Distance: dist}, true
}

func resolveCCDVelocity(body *RigidBody, hit ccdHit) {
	if body == nil {
		return
	}
	normal := hit.Normal.Normalize()
	if normal.Len2() <= epsilon {
		return
	}
	vn := body.Velocity.Dot(normal)
	if vn >= 0 {
		return
	}
	restitution := body.Restitution
	if hit.Collider != nil && hit.Collider.Body != nil && hit.Collider.Body.Restitution > restitution {
		restitution = hit.Collider.Body.Restitution
	}
	body.Velocity = body.Velocity.Sub(normal.Mul(float64((1 + restitution) * vn)))
}

// ---------------------------------------------------------------------------
// Deterministic Dynamic-vs-Dynamic Continuous Collision Detection
// ---------------------------------------------------------------------------

const (
	dynamicCCDMaxIterations = 96
	dynamicCCDMaxStep       = 0.125
	dynamicCCDBinarySteps   = 24
	dynamicCCDTolerance     = 1e-4
)

// TOIResult describes the first time of impact between two moving colliders or
// rigid bodies over a normalized step interval [0, 1].
//
// Normal is unit length and points from ColliderB toward ColliderA at the time
// of impact, so an impulse along +Normal separates A from B.
type TOIResult struct {
	Hit          bool
	StartOverlap bool
	TOI          float64
	PointA       Vec3
	PointB       Vec3
	Normal       Vec3
	ColliderA    *Collider
	ColliderB    *Collider
	BodyA        *RigidBody
	BodyB        *RigidBody
}

// SweptTransform describes the constant linear and angular velocity of a rigid
// body over a timestep DT.
type SweptTransform struct {
	Position   Vec3
	Rotation   Quat
	LinearVel  Vec3
	AngularVel Vec3
}

// PoseAt returns the body world position and orientation at normalized fraction
// t in [0, 1] of timestep dt.
func (s SweptTransform) PoseAt(t, dt float64) (Vec3, Quat) {
	step := float64(t * dt)
	pos := s.Position.Add(s.LinearVel.Mul(step))
	rot := s.Rotation
	if rot == (Quat{}) {
		rot = IdentityQuat()
	} else {
		rot = rot.Normalize()
	}
	angSpeed := s.AngularVel.Len()
	if angSpeed > epsilon && step != 0 {
		delta := QuatFromAxisAngle(s.AngularVel.Div(angSpeed), float64(angSpeed*step))
		rot = delta.Mul(rot).Normalize()
	}
	return pos, rot
}

// ColliderPoseAt returns a collider's world center and world rotation when its
// owning body is at (bodyPos, bodyRot).
func colliderPoseAt(c *Collider, bodyPos Vec3, bodyRot Quat) (Vec3, Quat) {
	center := bodyPos.Add(bodyRot.Rotate(c.Offset))
	rot := bodyRot.Mul(c.Rotation).Normalize()
	return center, rot
}

// sweptShapeAt builds a convex core + margin at normalized time t in [0, 1].
func sweptShapeAt(c *Collider, motion SweptTransform, t, dt float64) (convexShape, float64, bool) {
	core, margin, ok := targetCore(c)
	if !ok {
		return convexShape{}, 0, false
	}
	bodyPos, bodyRot := motion.PoseAt(t, dt)
	center, rot := colliderPoseAt(c, bodyPos, bodyRot)
	core.center = center
	core.basis = mat3FromQuat(rot)
	return core, margin, true
}

// gjkClosestPoints computes the minimum separating distance and witness points
// between two convex cores with rounding margins. Normal points from B toward A.
func gjkClosestPoints(a, b convexShape, marginA, marginB float64) (dist float64, pointA, pointB, normal Vec3, overlap bool) {
	var s castSimplex
	seed := b.center.Sub(a.center).Normalize()
	if seed.Len2() <= epsilon {
		seed = Vec3{X: 1}
	}
	pa := a.support(seed)
	pb := b.support(seed.Neg())
	v := pb.Sub(pa)
	if v.Len2() <= castTiny {
		n := seed.Neg()
		return -(marginA + marginB), pa, pb, n, true
	}
	s.v[0] = castVertex{p: v, a: pa, b: pb}
	s.w[0] = 1
	s.n = 1

	for iter := 0; iter < castMaxIterations; iter++ {
		vLen := v.Len()
		if vLen <= castTiny {
			pa, pb = s.witnesses()
			return -(marginA + marginB), pa, pb, Vec3{Y: 1}, true
		}
		dir := v.Div(-vLen)
		supB := b.support(dir)
		supA := a.support(dir.Neg())
		p := supB.Sub(supA)
		if dir.Dot(p.Sub(v)) <= castTolerance {
			break
		}
		if s.holds(p) {
			break
		}
		s.v[s.n] = castVertex{p: p, a: supA, b: supB}
		s.n++
		closest, inside := s.reduce(Vec3{})
		if inside {
			pa, pb = s.witnesses()
			return -(marginA + marginB), pa, pb, Vec3{Y: 1}, true
		}
		v = closest
	}

	pa, pb = s.witnesses()
	coreDist := v.Len()
	totalMargin := marginA + marginB
	dist = coreDist - totalMargin
	if coreDist > castNormalFloor {
		normal = v.Div(-coreDist)
	} else {
		normal = b.center.Sub(a.center).Normalize()
		if normal.Len2() <= epsilon {
			normal = Vec3{Y: 1}
		} else {
			normal = normal.Neg()
		}
	}
	pointA = pa.Sub(normal.Mul(marginA))
	pointB = pb.Add(normal.Mul(marginB))
	return dist, pointA, pointB, normal, dist <= 0
}

// ConservativeAdvancementTOI computes the first time of impact in [0, 1] for
// two moving and rotating convex colliders over timestep dt using Mirtich's
// conservative advancement algorithm.
func ConservativeAdvancementTOI(a, b *Collider, motionA, motionB SweptTransform, dt float64) (TOIResult, bool) {
	if a == nil || b == nil || dt <= 0 || a.invalid != nil || b.invalid != nil {
		return TOIResult{}, false
	}
	if a.Shape == ShapePlane || b.Shape == ShapePlane ||
		a.Shape == ShapeTriangleMesh || b.Shape == ShapeTriangleMesh ||
		a.Shape == ShapeHeightfield || b.Shape == ShapeHeightfield {
		return TOIResult{}, false
	}

	rMaxA := colliderArmRadius(a)
	rMaxB := colliderArmRadius(b)
	angSpeedA := motionA.AngularVel.Len()
	angSpeedB := motionB.AngularVel.Len()
	angBound := float64(angSpeedA*rMaxA) + float64(angSpeedB*rMaxB)
	relLin := motionB.LinearVel.Sub(motionA.LinearVel)

	t := 0.0
	for iter := 0; iter < dynamicCCDMaxIterations; iter++ {
		coreA, marginA, okA := sweptShapeAt(a, motionA, t, dt)
		coreB, marginB, okB := sweptShapeAt(b, motionB, t, dt)
		if !okA || !okB {
			return TOIResult{}, false
		}
		dist, pA, pB, normal, overlap := gjkClosestPoints(coreA, coreB, marginA, marginB)
		if overlap || dist <= dynamicCCDTolerance {
			if iter == 0 {
				// Already touching at t=0: only report if the relative velocity
				// is closing, or let discrete solver handle resting contact.
				closing0 := relLin.Dot(normal) + angBound
				if closing0 <= epsilon {
					return TOIResult{}, false
				}
				if !overlap && angBound > 0 {
					rA := pA.Sub(motionA.Position)
					rB := pB.Sub(motionB.Position)
					velA0 := motionA.LinearVel.Add(motionA.AngularVel.Cross(rA))
					velB0 := motionB.LinearVel.Add(motionB.AngularVel.Cross(rB))
					if velB0.Sub(velA0).Dot(normal) <= epsilon {
						return TOIResult{}, false
					}
				}
				return TOIResult{
					Hit:          true,
					StartOverlap: true,
					TOI:          0,
					PointA:       pA,
					PointB:       pB,
					Normal:       normal,
					ColliderA:    a,
					ColliderB:    b,
					BodyA:        a.Body,
					BodyB:        b.Body,
				}, true
			}
			return TOIResult{
				Hit:       true,
				TOI:       t,
				PointA:    pA,
				PointB:    pB,
				Normal:    normal,
				ColliderA: a,
				ColliderB: b,
				BodyA:     a.Body,
				BodyB:     b.Body,
			}, true
		}

		// Upper bound on closing speed along the separating normal.
		closing := relLin.Dot(normal) + angBound
		if closing <= epsilon {
			return TOIResult{}, false
		}
		stepT := dist / float64(closing*dt)
		if stepT <= 0 || math.IsNaN(stepT) || math.IsInf(stepT, 0) {
			return TOIResult{}, false
		}
		if stepT > dynamicCCDMaxStep {
			stepT = dynamicCCDMaxStep
		}
		nextT := t + stepT
		if nextT > 1 {
			nextT = 1
		}
		if nextT <= t {
			return TOIResult{}, false
		}
		t = nextT
	}

	// Final check at clamped t <= 1 if iteration budget exhausted.
	if t <= 1 {
		coreA, marginA, okA := sweptShapeAt(a, motionA, t, dt)
		coreB, marginB, okB := sweptShapeAt(b, motionB, t, dt)
		if okA && okB {
			dist, pA, pB, normal, overlap := gjkClosestPoints(coreA, coreB, marginA, marginB)
			if overlap || dist <= ccdSlop*10 {
				return TOIResult{
					Hit:       true,
					TOI:       t,
					PointA:    pA,
					PointB:    pB,
					Normal:    normal,
					ColliderA: a,
					ColliderB: b,
					BodyA:     a.Body,
					BodyB:     b.Body,
				}, true
			}
		}
	}
	return TOIResult{}, false
}

// BinarySearchTOI refines the time of impact over [tMin, tMax] using a fixed
// deterministic bisection loop. It returns true when an overlap exists by tMax
// and converges to the earliest contact fraction in [tMin, tMax].
func BinarySearchTOI(a, b *Collider, motionA, motionB SweptTransform, dt, tMin, tMax float64, steps int) (TOIResult, bool) {
	if a == nil || b == nil || dt <= 0 || tMax < tMin {
		return TOIResult{}, false
	}
	if steps <= 0 {
		steps = dynamicCCDBinarySteps
	}
	lo := clampFloat(tMin, 0, 1)
	hi := clampFloat(tMax, 0, 1)

	coreA0, marginA, okA := sweptShapeAt(a, motionA, lo, dt)
	coreB0, marginB, okB := sweptShapeAt(b, motionB, lo, dt)
	if !okA || !okB {
		return TOIResult{}, false
	}
	dist0, pA0, pB0, n0, ov0 := gjkClosestPoints(coreA0, coreB0, marginA, marginB)
	if ov0 || dist0 <= dynamicCCDTolerance {
		return TOIResult{
			Hit:          true,
			StartOverlap: true,
			TOI:          lo,
			PointA:       pA0,
			PointB:       pB0,
			Normal:       n0,
			ColliderA:    a,
			ColliderB:    b,
			BodyA:        a.Body,
			BodyB:        b.Body,
		}, true
	}

	coreA1, _, _ := sweptShapeAt(a, motionA, hi, dt)
	coreB1, _, _ := sweptShapeAt(b, motionB, hi, dt)
	dist1, pA1, pB1, n1, ov1 := gjkClosestPoints(coreA1, coreB1, marginA, marginB)
	if !ov1 && dist1 > dynamicCCDTolerance {
		return TOIResult{}, false
	}

	bestDist, bestPA, bestPB, bestN := dist1, pA1, pB1, n1
	for i := 0; i < steps; i++ {
		mid := float64((lo + hi) * 0.5)
		cA, _, _ := sweptShapeAt(a, motionA, mid, dt)
		cB, _, _ := sweptShapeAt(b, motionB, mid, dt)
		d, pA, pB, n, ov := gjkClosestPoints(cA, cB, marginA, marginB)
		if ov || d <= dynamicCCDTolerance {
			hi = mid
			bestDist, bestPA, bestPB, bestN = d, pA, pB, n
		} else {
			lo = mid
		}
	}
	_ = bestDist
	return TOIResult{
		Hit:       true,
		TOI:       hi,
		PointA:    bestPA,
		PointB:    bestPB,
		Normal:    bestN,
		ColliderA: a,
		ColliderB: b,
		BodyA:     a.Body,
		BodyB:     b.Body,
	}, true
}

// SweepCollidersLinear computes the deterministic linear-motion TOI in [0, 1]
// between two convex colliders moving by dispA and dispB respectively.
func SweepCollidersLinear(a, b *Collider, dispA, dispB Vec3) (TOIResult, bool) {
	if a == nil || b == nil || a.invalid != nil || b.invalid != nil {
		return TOIResult{}, false
	}
	relDisp := dispA.Sub(dispB)
	if relDisp.Len2() <= epsilon {
		return TOIResult{}, false
	}

	// Fast exact analytical path for two spheres.
	if a.Shape == ShapeSphere && b.Shape == ShapeSphere {
		posA := a.WorldCenter()
		posB := b.WorldCenter()
		rSum := math.Abs(a.Radius) + math.Abs(b.Radius)
		m := posA.Sub(posB)
		c := m.Dot(m) - float64(rSum*rSum)
		if c <= 0 {
			return TOIResult{}, false
		}
		dist := relDisp.Len()
		dir := relDisp.Div(dist)
		bDot := m.Dot(dir)
		if bDot >= 0 {
			return TOIResult{}, false
		}
		disc := float64(bDot*bDot) - c
		if disc < 0 {
			return TOIResult{}, false
		}
		hitDist := -bDot - math.Sqrt(disc)
		if hitDist < 0 || hitDist > dist {
			return TOIResult{}, false
		}
		toi := hitDist / dist
		atA := posA.Add(dispA.Mul(toi))
		atB := posB.Add(dispB.Mul(toi))
		normal := atA.Sub(atB).Normalize()
		if normal.Len2() <= epsilon {
			normal = dir.Neg()
		}
		return TOIResult{
			Hit:       true,
			TOI:       toi,
			PointA:    atA.Sub(normal.Mul(math.Abs(a.Radius))),
			PointB:    atB.Add(normal.Mul(math.Abs(b.Radius))),
			Normal:    normal,
			ColliderA: a,
			ColliderB: b,
			BodyA:     a.Body,
			BodyB:     b.Body,
		}, true
	}

	coreA, marginA, okA := targetCore(a)
	coreB, marginB, okB := targetCore(b)
	if !okA || !okB {
		return TOIResult{}, false
	}
	res, ok := gjkCast(&coreA, &coreB, marginA+marginB, relDisp, 1.0)
	if !ok || res.lambda <= 0 || res.lambda > 1 {
		return TOIResult{}, false
	}
	normal := res.normal.Normalize()
	if normal.Len2() <= epsilon || normal.Dot(relDisp) >= -epsilon {
		return TOIResult{}, false
	}
	toi := res.lambda
	pA := res.pointA.Add(dispA.Mul(toi)).Sub(normal.Mul(marginA))
	pB := res.pointB.Add(dispB.Mul(toi)).Add(normal.Mul(marginB))
	return TOIResult{
		Hit:       true,
		TOI:       toi,
		PointA:    pA,
		PointB:    pB,
		Normal:    normal,
		ColliderA: a,
		ColliderB: b,
		BodyA:     a.Body,
		BodyB:     b.Body,
	}, true
}

func bodyMotion(b *RigidBody) SweptTransform {
	return SweptTransform{
		Position:   b.Position,
		Rotation:   b.Rotation,
		LinearVel:  b.Velocity,
		AngularVel: b.AngularVelocity,
	}
}

// SweepDynamicBodies finds the earliest time of impact in [0, 1] between two
// moving rigid bodies over timestep dt, checking every interacting collider
// pair deterministically in index order.
func SweepDynamicBodies(bodyA, bodyB *RigidBody, dt float64) (TOIResult, bool) {
	if bodyA == nil || bodyB == nil || bodyA == bodyB || dt <= 0 {
		return TOIResult{}, false
	}
	if bodyA.world != nil && bodyA.world == bodyB.world && bodyA.world.IsPairIgnored(bodyA, bodyB) {
		return TOIResult{}, false
	}
	motA := bodyMotion(bodyA)
	motB := bodyMotion(bodyB)
	dispA := bodyA.Velocity.Mul(dt)
	dispB := bodyB.Velocity.Mul(dt)
	angSpeedA := bodyA.AngularVelocity.Len()
	angSpeedB := bodyB.AngularVelocity.Len()
	if bodyA.IsSleeping() {
		dispA = Vec3{}
		angSpeedA = 0
		motA.LinearVel = Vec3{}
		motA.AngularVel = Vec3{}
	}
	if bodyB.IsSleeping() {
		dispB = Vec3{}
		angSpeedB = 0
		motB.LinearVel = Vec3{}
		motB.AngularVel = Vec3{}
	}
	hasRotation := motA.AngularVel.Len2() > epsilon || motB.AngularVel.Len2() > epsilon

	var best TOIResult
	found := false
	for _, ca := range bodyA.colliders {
		if ca == nil || ca.IsTrigger || ca.invalid != nil {
			continue
		}
		boxA := sweptColliderBoundsWithRotation(ca, dispA, angSpeedA, dt)
		for _, cb := range bodyB.colliders {
			if cb == nil || cb.IsTrigger || cb.invalid != nil || !collidersInteract(ca, cb) || pairIgnored(ca, cb) {
				continue
			}
			boxB := sweptColliderBoundsWithRotation(cb, dispB, angSpeedB, dt)
			if !boxA.Overlaps(boxB) {
				continue
			}
			var hit TOIResult
			var ok bool
			if !hasRotation {
				hit, ok = SweepCollidersLinear(ca, cb, dispA, dispB)
			} else {
				hit, ok = ConservativeAdvancementTOI(ca, cb, motA, motB, dt)
			}
			if !ok {
				continue
			}
			if !found || closerDynamicTOI(hit, best) {
				best = hit
				found = true
			}
		}
	}
	return best, found
}

func colliderArmRadius(c *Collider) float64 {
	if c == nil {
		return 0
	}
	return c.Offset.Len() + c.BoundingRadius()
}

func sweptColliderBoundsWithRotation(c *Collider, disp Vec3, angSpeed, dt float64) AABB {
	box := sweptColliderBounds(c, disp)
	if angSpeed > 0 && dt > 0 {
		if margin := float64(angSpeed * dt * colliderArmRadius(c)); margin > 0 {
			box = box.Expand(margin)
		}
	}
	return box
}

func bodyAngularSweepMargin(body *RigidBody, dt float64) float64 {
	if body == nil || dt <= 0 {
		return 0
	}
	angSpeed := body.AngularVelocity.Len()
	if angSpeed <= 0 {
		return 0
	}
	maxArm := 0.0
	for _, c := range body.colliders {
		if c == nil || c.IsTrigger || c.invalid != nil {
			continue
		}
		if arm := colliderArmRadius(c); arm > maxArm {
			maxArm = arm
		}
	}
	return float64(angSpeed * dt * maxArm)
}

func bodySweptBounds(body *RigidBody, dt float64) (AABB, bool) {
	if body == nil {
		return AABB{}, false
	}
	disp := body.Velocity.Mul(dt)
	angSpeed := body.AngularVelocity.Len()
	if body.IsSleeping() {
		disp = Vec3{}
		angSpeed = 0
	}
	var box AABB
	hasBox := false
	for _, c := range body.colliders {
		if c == nil || c.IsTrigger || c.invalid != nil {
			continue
		}
		cb := sweptColliderBoundsWithRotation(c, disp, angSpeed, dt)
		if !hasBox {
			box = cb
			hasBox = true
		} else {
			box = box.Union(cb)
		}
	}
	return box, hasBox
}

func bodyNeedsSweepOverDT(body *RigidBody, disp Vec3, dt float64) bool {
	if bodyNeedsSweep(body, disp) {
		return true
	}
	if body == nil || dt <= 0 {
		return false
	}
	angMargin := bodyAngularSweepMargin(body, dt)
	if angMargin <= ccdSlop {
		return false
	}
	largest := 0.0
	for _, c := range body.colliders {
		if c == nil || c.IsTrigger || c.invalid != nil {
			continue
		}
		if r, ok := movingMinSweepRadius(c); ok && r > largest {
			largest = r
		}
	}
	if largest <= 0 {
		return false
	}
	totalMotion := disp.Len() + angMargin
	return totalMotion > ccdMotionRatio*largest
}

func closerDynamicTOI(a, b TOIResult) bool {
	if a.TOI < b.TOI-epsilon {
		return true
	}
	if a.TOI > b.TOI+epsilon {
		return false
	}
	ai, bi := colliderIndex(a.ColliderA), colliderIndex(b.ColliderA)
	if ai != bi {
		return ai < bi
	}
	return colliderIndex(a.ColliderB) < colliderIndex(b.ColliderB)
}

// SweepDynamicPairs returns all dynamic-vs-dynamic swept TOI hits in the world
// over timestep dt, queried via a swept-AABB broadphase (DBVH) with angular
// sweep margins, sorted deterministically by (TOI, BodyA, BodyB, Collider).
func (w *World) SweepDynamicPairs(dt float64) []TOIResult {
	hits := w.sweepDynamicPairsScratch(dt)
	if len(hits) == 0 {
		return nil
	}
	return slices.Clone(hits)
}

// sweepDynamicPairsScratch returns the world's reusable, deterministically
// sorted dynamic CCD hits. The slice is valid only until the next sweep call.
func (w *World) sweepDynamicPairsScratch(dt float64) []TOIResult {
	if w == nil || dt <= 0 {
		return nil
	}
	w.ccdBodies = w.ccdBodies[:0]
	w.ccdBoxes = w.ccdBoxes[:0]
	for _, b := range w.bodies {
		// Sleeping bodies stay in the sweep as stationary targets: a fast
		// awake body can tunnel through one that discrete contacts never see.
		if b == nil || !b.IsDynamic() || len(b.colliders) == 0 {
			continue
		}
		box, ok := bodySweptBounds(b, dt)
		if !ok {
			continue
		}
		w.ccdBodies = append(w.ccdBodies, b)
		w.ccdBoxes = append(w.ccdBoxes, box)
	}
	n := len(w.ccdBodies)
	if n < 2 {
		return nil
	}

	w.ccdTree.init(n * 2)
	for i := 0; i < n; i++ {
		w.ccdTree.insert(nil, int32(i), w.ccdBoxes[i], 0)
	}

	w.ccdHits = w.ccdHits[:0]
	for i := 0; i < n; i++ {
		a := w.ccdBodies[i]
		dispA := a.Velocity.Mul(dt)
		needA := bodyNeedsSweepOverDT(a, dispA, dt) && !a.IsSleeping()
		angA := bodyAngularSweepMargin(a, dt)
		boxA := w.ccdBoxes[i]
		w.ccdTree.queryAABB(boxA, func(node *dbvhNode) bool {
			j := int(node.slot)
			if j <= i {
				return true
			}
			b := w.ccdBodies[j]
			if w.IsPairIgnored(a, b) {
				return true
			}
			if a.IsSleeping() && b.IsSleeping() {
				return true
			}
			dispB := b.Velocity.Mul(dt)
			if b.IsSleeping() {
				dispB = Vec3{}
			}
			if a.IsSleeping() {
				dispA = Vec3{}
			}
			relDisp := dispA.Sub(dispB)
			if !needA && !bodyNeedsSweepOverDT(b, dispB, dt) && !bodyNeedsSweep(a, relDisp) && angA+bodyAngularSweepMargin(b, dt) <= ccdSlop {
				return true
			}
			if hit, ok := SweepDynamicBodies(a, b, dt); ok {
				w.ccdHits = append(w.ccdHits, hit)
			}
			return true
		})
	}
	if len(w.ccdHits) == 0 {
		return nil
	}
	slices.SortFunc(w.ccdHits, func(x, y TOIResult) int {
		if x.TOI < y.TOI {
			return -1
		}
		if x.TOI > y.TOI {
			return 1
		}
		if x.BodyA != nil && y.BodyA != nil && x.BodyA.index != y.BodyA.index {
			return x.BodyA.index - y.BodyA.index
		}
		if x.BodyB != nil && y.BodyB != nil && x.BodyB.index != y.BodyB.index {
			return x.BodyB.index - y.BodyB.index
		}
		if x.ColliderA != y.ColliderA {
			return colliderIndex(x.ColliderA) - colliderIndex(y.ColliderA)
		}
		return colliderIndex(x.ColliderB) - colliderIndex(y.ColliderB)
	})
	return w.ccdHits
}

// pickEarliestDynamicTOI selects the earliest valid impact in hits, skipping
// TOI == 0 pairs whose contact points are already separating so resting or
// separating contacts cannot stall later impacts in the same timestep.
func pickEarliestDynamicTOI(hits []TOIResult, dt float64) (TOIResult, bool) {
	for _, hit := range hits {
		a, b := hit.BodyA, hit.BodyB
		if a == nil || b == nil {
			continue
		}
		normal := hit.Normal.Normalize()
		if normal.Len2() <= epsilon {
			continue
		}
		if hit.TOI > epsilon {
			return hit, true
		}
		posA, _ := bodyMotion(a).PoseAt(hit.TOI, dt)
		posB, _ := bodyMotion(b).PoseAt(hit.TOI, dt)
		contactPt := hit.PointA.Add(hit.PointB).Mul(0.5)
		velA := a.Velocity.Add(a.AngularVelocity.Cross(contactPt.Sub(posA)))
		velB := b.Velocity.Add(b.AngularVelocity.Cross(contactPt.Sub(posB)))
		// Normal points from B toward A, so closing occurs when (velA - velB).Dot(normal) < 0.
		if velA.Sub(velB).Dot(normal) < 0 {
			return hit, true
		}
	}
	return TOIResult{}, false
}

// applyDynamicCCDImpulse exchanges a restitution impulse between hit.BodyA and
// hit.BodyB when their contact points have closing relative velocity.
func applyDynamicCCDImpulse(hit TOIResult) bool {
	a, b := hit.BodyA, hit.BodyB
	if a == nil || b == nil {
		return false
	}
	normal := hit.Normal.Normalize()
	if normal.Len2() <= epsilon {
		return false
	}
	contactPt := hit.PointA.Add(hit.PointB).Mul(0.5)
	rA := contactPt.Sub(a.Position)
	rB := contactPt.Sub(b.Position)
	velA := a.Velocity.Add(a.AngularVelocity.Cross(rA))
	velB := b.Velocity.Add(b.AngularVelocity.Cross(rB))
	// Normal points from B toward A, so closing occurs when (velA - velB).Dot(normal) < 0.
	vn := velA.Sub(velB).Dot(normal)
	if vn >= 0 {
		return false
	}
	effMass := effectiveMassAlong(normal, a.InvMass, b.InvMass, a.invInertiaWorld, b.invInertiaWorld, rA, rB)
	if effMass <= epsilon {
		return false
	}
	restitution := maxFloat(a.Restitution, b.Restitution)
	jMag := float64(-(1+restitution)*vn) / effMass
	if jMag <= 0 {
		return false
	}
	impulse := normal.Mul(jMag)
	a.Wake()
	b.Wake()
	a.ApplyImpulse(impulse, contactPt)
	b.ApplyImpulse(impulse.Neg(), contactPt)
	return true
}

// ResolveDynamicCCD detects and resolves dynamic-vs-dynamic swept collisions
// over timestep dt deterministically across multi-body impacts: it advances
// iteratively to each earliest TOI, exchanges the normal impulse with
// restitution, and advances involved bodies through the remaining fraction of
// dt. Returns the number of resolved impacts.
type ccdSavedPose struct {
	pos Vec3
	rot Quat
}

func (w *World) ResolveDynamicCCD(dt float64) int {
	if w == nil || dt <= 0 {
		return 0
	}
	n := len(w.bodies)
	if n == 0 {
		return 0
	}
	if cap(w.ccdInitial) < n {
		w.ccdInitial = make([]ccdSavedPose, n)
	} else {
		w.ccdInitial = w.ccdInitial[:n]
	}
	if cap(w.ccdInvolved) < n {
		w.ccdInvolved = make([]bool, n)
	} else {
		w.ccdInvolved = w.ccdInvolved[:n]
		clear(w.ccdInvolved)
	}
	initial := w.ccdInitial
	involved := w.ccdInvolved
	for i, b := range w.bodies {
		if b != nil {
			b.islandPos = i
			initial[i] = ccdSavedPose{pos: b.Position, rot: b.Rotation}
		}
	}

	const maxDynamicTOIPasses = 16
	resolved := 0
	rem := 1.0
	passes := 0
	terminatedEarly := false
	stalledAtTOI := false
	for pass := 0; pass < maxDynamicTOIPasses && rem > 1e-6; pass++ {
		passes = pass + 1
		remDT := float64(dt * rem)
		hits := w.sweepDynamicPairsScratch(remDT)
		if len(hits) == 0 {
			terminatedEarly = true
			break
		}

		earliest, ok := pickEarliestDynamicTOI(hits, remDT)
		if !ok {
			terminatedEarly = true
			break
		}

		sub := clampFloat(earliest.TOI, 0, 1)
		if sub > 0 {
			for _, b := range w.bodies {
				if b == nil || !b.IsDynamic() || b.IsSleeping() {
					continue
				}
				b.Position, b.Rotation = bodyMotion(b).PoseAt(sub, remDT)
				b.refreshWorldInertia()
			}
		}

		a, b := earliest.BodyA, earliest.BodyB
		involved[a.islandPos] = true
		involved[b.islandPos] = true

		applied := applyDynamicCCDImpulse(earliest)
		if applied {
			resolved++
		}

		rem = float64(rem * (1 - sub))
		if sub <= epsilon && !applied {
			stalledAtTOI = true
			terminatedEarly = true
			break
		}
	}

	if resolved == 0 {
		for i, b := range w.bodies {
			if b != nil && !involved[i] {
				b.Position = initial[i].pos
				b.Rotation = initial[i].rot
				b.refreshWorldInertia()
			}
		}
		return 0
	}

	// If the deterministic impact budget is exhausted, leave involved bodies at
	// the last safe TOI rather than advancing them through unchecked collisions.
	if rem > 1e-6 && !stalledAtTOI && !(passes == maxDynamicTOIPasses && !terminatedEarly) {
		remDT := float64(dt * rem)
		for i, b := range w.bodies {
			if b == nil || !b.IsDynamic() || b.IsSleeping() || !involved[i] {
				continue
			}
			b.Position, b.Rotation = bodyMotion(b).PoseAt(1.0, remDT)
			b.refreshWorldInertia()
		}
	}
	for i, b := range w.bodies {
		if b != nil && !involved[i] {
			b.Position = initial[i].pos
			b.Rotation = initial[i].rot
			b.refreshWorldInertia()
		}
	}
	return resolved
}

// StepDynamicCCD advances the world by one fixed timestep with full
// deterministic dynamic-vs-dynamic AND dynamic-vs-static continuous collision
// detection.
func (w *World) StepDynamicCCD() {
	if w == nil || w.fixedTimestep <= 0 {
		return
	}
	dt := w.fixedTimestep
	w.steps++
	w.refreshInertia()
	w.integrateForces(dt)
	w.generateContacts()
	w.wakeTouchedBodies()
	w.prepareContacts()
	if w.warmStart {
		w.warmStartContacts()
	}
	w.prepareConstraints(dt)
	w.solveContactsAndConstraints(dt)
	if w.warmStart {
		w.cacheContactImpulses()
	}
	w.integrateVelocitiesWithDynamicCCD(dt)
	w.updateSleep(dt)
	w.updateTriggers()
}

func (w *World) integrateVelocitiesWithDynamicCCD(dt float64) {
	const maxDynamicTOIPasses = 8
	rem := 1.0
	for pass := 0; pass < maxDynamicTOIPasses && rem > 1e-6; pass++ {
		remDT := float64(dt * rem)
		hits := w.sweepDynamicPairsScratch(remDT)
		if len(hits) == 0 {
			break
		}
		earliest, ok := pickEarliestDynamicTOI(hits, remDT)
		if !ok {
			break
		}
		sub := clampFloat(earliest.TOI, 0, 1)
		subDT := float64(remDT * sub)
		if subDT > 0 {
			w.integrateVelocities(subDT)
		}
		applied := applyDynamicCCDImpulse(earliest)
		rem = float64(rem * (1 - sub))
		if sub <= epsilon && !applied {
			break
		}
	}
	if rem > 1e-6 {
		w.integrateVelocities(float64(dt * rem))
	}
}

// SweepSphereTOI computes the exact time of impact in [0, 1] for a sphere at
// origin with radius sweeping by disp against target.
func SweepSphereTOI(origin Vec3, radius float64, disp Vec3, target *Collider) (TOIResult, bool) {
	if target == nil || target.invalid != nil || disp.Len2() <= epsilon {
		return TOIResult{}, false
	}
	dist := disp.Len()
	dir := disp.Div(dist)
	hit, ok := sweepSphereLikeCollider(origin, math.Abs(radius), dir, dist, target)
	if !ok || hit.Distance < 0 || hit.Distance > dist {
		return TOIResult{}, false
	}
	toi := hit.Distance / dist
	normal := hit.Normal.Normalize()
	if normal.Len2() <= epsilon {
		normal = dir.Neg()
	}
	centerAtHit := origin.Add(disp.Mul(toi))
	pt := centerAtHit.Sub(normal.Mul(math.Abs(radius)))
	return TOIResult{
		Hit:       true,
		TOI:       toi,
		PointA:    pt,
		PointB:    pt,
		Normal:    normal,
		ColliderB: target,
		BodyB:     target.Body,
	}, true
}

// SweepCapsuleTOI computes the time of impact in [0, 1] for a capsule defined
// by hemisphere-center endpoints (capA, capB) and radius sweeping by disp
// against target.
func SweepCapsuleTOI(capA, capB Vec3, radius float64, disp Vec3, target *Collider) (TOIResult, bool) {
	if target == nil || target.invalid != nil || disp.Len2() <= epsilon {
		return TOIResult{}, false
	}
	axis := capB.Sub(capA)
	height := axis.Len()
	center := capA.Add(capB).Mul(0.5)
	rot := IdentityQuat()
	if height > epsilon {
		rot = quatFromTo(Vec3{Y: 1}, axis.Div(height))
	}
	probe := Collider{
		Shape:    ShapeCapsule,
		Offset:   center,
		Rotation: rot,
		Radius:   math.Abs(radius),
		Height:   height,
	}
	dist := disp.Len()
	dir := disp.Div(dist)
	sweepBox := sweptColliderBounds(&probe, disp)
	var tris [meshCandidateBuffer]int
	buf := tris[:0]
	hit, ok := sweepColliderAgainstTarget(&probe, disp, dir, dist, sweepBox, target, &buf)
	if !ok || hit.Distance < 0 || hit.Distance > dist {
		return TOIResult{}, false
	}
	toi := hit.Distance / dist
	normal := hit.Normal.Normalize()
	if normal.Len2() <= epsilon {
		normal = dir.Neg()
	}
	aHit := capA.Add(disp.Mul(toi))
	bHit := capB.Add(disp.Mul(toi))
	supportDir := normal.Neg()
	corePt := aHit
	if bHit.Dot(supportDir) > aHit.Dot(supportDir) {
		corePt = bHit
	}
	pt := corePt.Sub(normal.Mul(math.Abs(radius)))
	return TOIResult{
		Hit:       true,
		TOI:       toi,
		PointA:    pt,
		PointB:    pt,
		Normal:    normal,
		ColliderB: target,
		BodyB:     target.Body,
	}, true
}

// SweepColliderTOI sweeps moving by disp against all other interacting
// colliders in the world (static, kinematic, and dynamic) and returns the
// earliest deterministic time of impact in [0, 1].
func (w *World) SweepColliderTOI(moving *Collider, disp Vec3) (TOIResult, bool) {
	if w == nil || moving == nil || moving.invalid != nil || disp.Len2() <= epsilon {
		return TOIResult{}, false
	}
	var best TOIResult
	found := false
	sweepBox := sweptColliderBounds(moving, disp)
	for _, target := range w.colliders {
		if target == nil || target == moving || target.invalid != nil || target.IsTrigger {
			continue
		}
		if moving.Body != nil && target.Body == moving.Body {
			continue
		}
		if !collidersInteract(moving, target) || pairIgnored(moving, target) {
			continue
		}
		if !sweepBox.Overlaps(target.AABB()) {
			continue
		}
		hit, ok := SweepCollidersLinear(moving, target, disp, Vec3{})
		if !ok {
			continue
		}
		if !found || closerDynamicTOI(hit, best) {
			best = hit
			found = true
		}
	}
	return best, found
}
