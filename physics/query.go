package physics

import (
	"math"
	"slices"
)

// Query candidates.
//
// Queries (RaycastFiltered, ShapeCast, Overlap) traverse two deterministic
// dynamic AABB trees (DBVHs): one for body-less colliders (static world
// geometry and static triggers) and one for body-attached colliders (dynamic
// and kinematic bodies). Non-finite colliders (such as infinite planes) live
// in a tiny unbounded list.
//
// Body-attached colliders sync their poses lazily before each query via
// fattened AABBs, so a body moved by game code between steps is always seen at
// its current pose without a linear query scan over all movable colliders.

type staticQueryEntry struct {
	collider *Collider
	aabb     AABB
	leaf     int32
}

type movableQueryEntry struct {
	collider *Collider
	position Vec3
	rotation Quat
	height   float64
	leaf     int32
}

// prepareQueries brings the query DBVHs up to date with the collider set and
// current body poses.
func (w *World) prepareQueries() {
	if w.queryVersion != w.colliderVersion || !w.queryTreesReady {
		w.rebuildQueryTrees()
		w.queryVersion = w.colliderVersion
		w.queryBuilt = w.broadphase.Built()
		w.queryTreesReady = true
		return
	}
	if w.queryBuilt != w.broadphase.Built() {
		for i := range w.staticTracked {
			e := &w.staticTracked[i]
			aabb := e.collider.AABB()
			if aabb != e.aabb {
				e.aabb = aabb
				w.staticQueryTree.move(e.leaf, aabb, 0)
			}
		}
		w.queryBuilt = w.broadphase.Built()
	}
	for i := range w.movableTracked {
		e := &w.movableTracked[i]
		body := e.collider.Body
		if body.Position == e.position && body.Rotation == e.rotation && e.collider.Height == e.height {
			continue
		}
		e.position = body.Position
		e.rotation = body.Rotation
		e.height = e.collider.Height
		w.movableQueryTree.move(e.leaf, e.collider.AABB(), dbvhFatMargin)
	}
}

func (w *World) rebuildQueryTrees() {
	w.staticQueryTree.reset()
	w.movableQueryTree.reset()
	clear(w.staticTracked)
	w.staticTracked = w.staticTracked[:0]
	clear(w.movableTracked)
	w.movableTracked = w.movableTracked[:0]
	clear(w.unboundedQuery)
	w.unboundedQuery = w.unboundedQuery[:0]

	for _, collider := range w.colliders {
		if collider == nil {
			continue
		}
		aabb := collider.AABB()
		if !aabb.IsFinite() {
			w.unboundedQuery = append(w.unboundedQuery, collider)
			continue
		}
		if collider.Body == nil {
			leaf := w.staticQueryTree.insert(collider, int32(len(w.staticTracked)), aabb, 0)
			w.staticTracked = append(w.staticTracked, staticQueryEntry{
				collider: collider,
				aabb:     aabb,
				leaf:     leaf,
			})
			continue
		}
		leaf := w.movableQueryTree.insert(collider, int32(len(w.movableTracked)), aabb, dbvhFatMargin)
		w.movableTracked = append(w.movableTracked, movableQueryEntry{
			collider: collider,
			position: collider.Body.Position,
			rotation: collider.Body.Rotation,
			height:   collider.Height,
			leaf:     leaf,
		})
	}
}

func compareColliderIndex(a, b *Collider) int {
	return a.index - b.index
}

// RaycastFiltered returns the closest hit among the colliders the filter
// accepts. maxDistance <= 0 means unbounded. Distances within 1e-9 of each
// other count as a tie, which the lower collider index wins.
func (w *World) RaycastFiltered(ray Ray, maxDistance float64, filter QueryFilter) (RaycastHit, bool) {
	if w == nil {
		return RaycastHit{}, false
	}
	direction := ray.Direction.Normalize()
	if direction.Len2() <= epsilon {
		return RaycastHit{}, false
	}
	w.prepareQueries()
	limit := raycastMaxDistance(maxDistance)
	rq := makeRayQueryParams(ray.Origin, direction)

	best := RaycastHit{Distance: math.Inf(1)}
	minDist := math.Inf(1)
	found := false
	var tieBuf [8]RaycastHit
	ties := tieBuf[:0]

	searchLimit := func() float64 {
		if !found {
			return limit
		}
		tight := minDist + epsilon
		if math.IsInf(limit, 1) || tight < limit {
			return tight
		}
		return limit
	}

	record := func(hit RaycastHit) {
		if !found {
			minDist = hit.Distance
			best = hit
			found = true
			return
		}
		if hit.Distance < minDist-epsilon {
			minDist = hit.Distance
			best = hit
			ties = ties[:0]
			return
		}
		if hit.Distance <= minDist+epsilon {
			if len(ties) == 0 {
				ties = append(ties, best)
			}
			ties = append(ties, hit)
			if hit.Distance < minDist {
				minDist = hit.Distance
			}
		}
	}

	for _, c := range w.unboundedQuery {
		if !filter.accepts(c) {
			continue
		}
		if hit, ok := c.Raycast(ray, searchLimit()); ok {
			record(hit)
		}
	}

	visit := func(node *dbvhNode, curLimit float64) float64 {
		if !filter.accepts(node.collider) {
			return curLimit
		}
		if hit, ok := node.collider.Raycast(ray, curLimit); ok {
			record(hit)
			return searchLimit()
		}
		return curLimit
	}
	w.staticQueryTree.queryRay(rq, searchLimit(), visit)
	w.movableQueryTree.queryRay(rq, searchLimit(), visit)

	if len(ties) > 0 {
		bestIdx := 0
		picked := false
		for i := range ties {
			h := ties[i]
			if h.Distance > minDist+epsilon {
				continue
			}
			idx := colliderIndex(h.Collider)
			if !picked || idx < bestIdx {
				best = h
				bestIdx = idx
				picked = true
			}
		}
	}
	return best, found
}

// overlapQuery is one overlap test in flight.
type overlapQuery struct {
	shape    QueryShape
	full     convexShape
	core     convexShape
	margin   float64
	center   Vec3
	rotation Quat
	bounds   AABB

	tris     *[]int
	contacts *[]ContactManifold
	probe    *Collider
}

func prepareOverlap(q *overlapQuery, shape QueryShape, center Vec3, rotation Quat) bool {
	if !shape.valid() {
		return false
	}
	if rotation == (Quat{}) {
		rotation = IdentityQuat()
	}
	rotation = rotation.Normalize()
	q.shape = shape
	q.core, q.margin = shape.core(center, rotation)
	q.full = q.core
	q.full.margin = q.margin
	q.center = center
	q.rotation = rotation
	q.bounds = shape.bounds(center, rotation)
	return true
}

// Overlap appends to out every collider the filter accepts that the shape at
// center overlaps, in ascending collider index order, and returns the result.
// rotation orients the shape; the zero Quat means identity. Pass a reused
// slice to keep the query allocation-free.
func (w *World) Overlap(shape QueryShape, center Vec3, rotation Quat, filter QueryFilter, out []*Collider) []*Collider {
	if w == nil {
		return out
	}
	q := &w.overlapScratch
	if !prepareOverlap(q, shape, center, rotation) {
		return out
	}
	w.prepareQueries()
	q.tris, q.contacts, q.probe = &w.queryTris, &w.queryContacts, &w.queryProbe
	startLen := len(out)
	for _, collider := range w.unboundedQuery {
		if filter.accepts(collider) && overlapCollider(collider, q) {
			out = append(out, collider)
		}
	}
	visit := func(node *dbvhNode) bool {
		if filter.accepts(node.collider) && overlapCollider(node.collider, q) {
			out = append(out, node.collider)
		}
		return true
	}
	w.staticQueryTree.queryAABB(q.bounds, visit)
	w.movableQueryTree.queryAABB(q.bounds, visit)
	if len(out)-startLen > 1 {
		slices.SortFunc(out[startLen:], compareColliderIndex)
	}
	return out
}

// OverlapSphere is Overlap with a sphere.
func (w *World) OverlapSphere(center Vec3, radius float64, filter QueryFilter, out []*Collider) []*Collider {
	return w.Overlap(SphereShape(radius), center, IdentityQuat(), filter, out)
}

// OverlapCapsule is Overlap with a capsule whose axis is rotation applied to
// +Y; height is the distance between the cap centres.
func (w *World) OverlapCapsule(center Vec3, rotation Quat, radius, height float64, filter QueryFilter, out []*Collider) []*Collider {
	return w.Overlap(CapsuleShape(radius, height), center, rotation, filter, out)
}

// OverlapBox is Overlap with a box of full edge lengths size.
func (w *World) OverlapBox(center Vec3, rotation Quat, size Vec3, filter QueryFilter, out []*Collider) []*Collider {
	return w.Overlap(BoxShape(size.X, size.Y, size.Z), center, rotation, filter, out)
}

// Overlaps reports whether shape at center overlaps this collider. It ignores
// layers and trigger status.
func (c *Collider) Overlaps(shape QueryShape, center Vec3, rotation Quat) bool {
	if c == nil || c.invalid != nil {
		return false
	}
	var q overlapQuery
	if !prepareOverlap(&q, shape, center, rotation) {
		return false
	}
	var trisStorage [meshCandidateBuffer]int
	var contactStorage [meshMaxManifolds]ContactManifold
	tris := trisStorage[:0]
	contacts := contactStorage[:0]
	var probe Collider
	q.tris, q.contacts, q.probe = &tris, &contacts, &probe
	return overlapCollider(c, &q)
}

func overlapCollider(target *Collider, q *overlapQuery) bool {
	switch {
	case target.Shape == ShapePlane:
		normal, offset := target.Plane()
		deepest := q.core.support(normal.Neg())
		return normal.Dot(deepest)-offset-q.margin <= 0
	case target.Shape == ShapeTriangleMesh:
		return overlapMesh(target, q)
	case isSupportShape(target):
		core, margin, ok := targetCore(target)
		if !ok {
			return false
		}
		return coresTouch(&q.core, &core, q.margin+margin)
	default:
		q.shape.configureProbe(q.probe, q.center, q.rotation)
		*q.contacts = CollideAll(q.probe, target, (*q.contacts)[:0])
		return len(*q.contacts) > 0
	}
}

// coresTouch reports whether two cores come within margin of each other. It
// is a swept GJK that does not move: the loop reports a miss as soon as a
// supporting plane separates the cores by more than margin, and a touch once
// the gap closes to margin. Unlike the boolean GJK of the narrowphase, it
// probes support functions with unit directions, so it does not miss a
// shallow overlap with a cylinder or cone rim.
func coresTouch(moving, target *convexShape, margin float64) bool {
	_, ok := gjkCast(moving, target, margin, Vec3{}, 0)
	return ok
}

func overlapMesh(target *Collider, q *overlapQuery) bool {
	mesh := target.mesh
	if mesh == nil {
		return false
	}
	center := target.WorldCenter()
	rotation := target.WorldRotation()
	basis := mat3FromQuat(rotation)
	local := q.core
	local.center = basis.mulT(q.center.Sub(center))
	local.basis = mat3FromQuat(rotation.Conjugate().Mul(q.rotation))
	*q.tris = mesh.queryAABB(target.localAABBFromWorld(q.bounds), (*q.tris)[:0])
	for _, index := range *q.tris {
		tri := mesh.tris[index]
		shape := triangleShape(tri.a, tri.b, tri.c)
		if coresTouch(&local, &shape, q.margin) {
			return true
		}
	}
	return false
}

// penetration is the deepest overlap of a query shape with one collider.
type penetration struct {
	// normal is a unit vector from the query shape toward the collider.
	normal Vec3
	depth  float64
}

// penetrateCollider measures how deep the query shape sits in a collider and
// in which direction it should move to leave. It reports false when the two
// do not overlap.
func penetrateCollider(target *Collider, q *overlapQuery) (penetration, bool) {
	switch {
	case target.Shape == ShapePlane:
		normal, offset := target.Plane()
		deepest := q.core.support(normal.Neg())
		gap := normal.Dot(deepest) - offset - q.margin
		if gap >= 0 {
			return penetration{}, false
		}
		return penetration{normal: normal.Neg(), depth: -gap}, true
	case target.Shape == ShapeTriangleMesh:
		return penetrateMesh(target, q)
	case isSupportShape(target):
		shape, ok := newConvexShape(target)
		if !ok {
			return penetration{}, false
		}
		simplex, overlap := gjkOverlap(q.full, shape)
		if !overlap {
			return penetration{}, false
		}
		result, ok := epaPenetration(q.full, shape, simplex)
		if !ok || result.Normal.Len2() <= epsilon {
			return penetration{}, false
		}
		return penetration{normal: result.Normal, depth: result.Depth}, true
	default:
		q.shape.configureProbe(q.probe, q.center, q.rotation)
		*q.contacts = CollideAll(q.probe, target, (*q.contacts)[:0])
		best := penetration{}
		found := false
		for i := range *q.contacts {
			m := &(*q.contacts)[i]
			if depth := deepestPoint(m); m.PointCount > 0 && (!found || depth > best.depth) {
				best, found = penetration{normal: m.Normal, depth: depth}, true
			}
		}
		return best, found && best.depth > 0
	}
}

func penetrateMesh(target *Collider, q *overlapQuery) (penetration, bool) {
	mesh := target.mesh
	if mesh == nil {
		return penetration{}, false
	}
	center := target.WorldCenter()
	rotation := target.WorldRotation()
	basis := mat3FromQuat(rotation)
	local := q.full
	local.center = basis.mulT(q.center.Sub(center))
	local.basis = mat3FromQuat(rotation.Conjugate().Mul(q.rotation))
	*q.tris = mesh.queryAABB(target.localAABBFromWorld(q.bounds), (*q.tris)[:0])
	best := penetration{}
	found := false
	for _, index := range *q.tris {
		tri := mesh.tris[index]
		shape := triangleShape(tri.a, tri.b, tri.c)
		simplex, overlap := gjkOverlap(shape, local)
		if !overlap {
			continue
		}
		result, ok := epaPenetration(shape, local, simplex)
		if !ok || result.Normal.Len2() <= epsilon {
			continue
		}
		if found && result.Depth <= best.depth {
			continue
		}
		// EPA's normal runs from the triangle toward the shape. Filter
		// internal edges, then turn it to run from the shape toward the mesh.
		normal := filterMeshContactNormal(tri, result.PointA, result.Normal)
		best = penetration{normal: basis.mul(normal).Normalize().Neg(), depth: result.Depth}
		found = true
	}
	return best, found
}
