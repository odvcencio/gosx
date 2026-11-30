package physics

import "math"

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
			if target == moving || target.Body == body || target.invalid != nil || !collidersInteract(moving, target) {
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
	case ShapeCapsule, ShapeCylinder, ShapeCone, ShapeConvexHull:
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
	enterNormal := Vec3{}
	axes := [3]Vec3{{X: 1}, {Y: 1}, {Z: 1}}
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
		n1 := axes[i].Neg()
		n2 := axes[i]
		if t1 > t2 {
			t1, t2 = t2, t1
			n1, n2 = n2, n1
		}
		if t1 > tMin {
			tMin = t1
			enterNormal = n1
		}
		if t2 < tMax {
			tMax = t2
		}
		if tMin > tMax {
			return ccdHit{}, false
		}
	}
	if tMin <= 0 || tMin > maxDistance {
		// tMin stays at zero when the swept sphere starts inside the expanded
		// box. Report no hit there: a zero-distance hit clamps the whole step
		// and freezes a body that rests on the box.
		return ccdHit{}, false
	}
	normal := rotation.Rotate(enterNormal).Normalize()
	if normal.Len2() <= epsilon {
		normal = direction.Neg()
	}
	return ccdHit{Collider: target, Normal: normal, Distance: tMin}, true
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
