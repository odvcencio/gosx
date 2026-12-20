package physics

import (
	"math"
	"sort"
)

const (
	dbvhNull                    int32   = -1
	dbvhFatMargin               float64 = 0.08
	dbvhStackCap                int     = 256
	dbvhMinRebuildLeaves        int32   = 8
	dbvhRebuildSurfaceAreaRatio float64 = 8
)

type dbvhNode struct {
	aabb      AABB
	tightAABB AABB
	collider  *Collider
	slot      int32
	parent    int32
	left      int32
	right     int32
	next      int32
	height    int32
}

func (n *dbvhNode) isLeaf() bool {
	return n.left == dbvhNull
}

// dbvh is a deterministic AVL-balanced Dynamic AABB Tree (BVH) over colliders.
// Nodes live in a flat slice with a deterministic LIFO free list; no map
// iteration or pointer-address ordering is ever used.
type dbvh struct {
	nodes             []dbvhNode
	root              int32
	freeList          int32
	count             int32
	movesSinceRebuild int32
	rebuildCount      uint64
}

func (t *dbvh) init(capacity int) {
	if capacity < 16 {
		capacity = 16
	}
	if cap(t.nodes) < capacity {
		t.nodes = make([]dbvhNode, capacity)
	} else {
		t.nodes = t.nodes[:cap(t.nodes)]
	}
	t.reset()
}

func (t *dbvh) reset() {
	t.root = dbvhNull
	t.count = 0
	t.movesSinceRebuild = 0
	t.rebuildCount = 0
	if len(t.nodes) == 0 {
		t.freeList = dbvhNull
		return
	}
	for i := 0; i < len(t.nodes)-1; i++ {
		t.nodes[i] = dbvhNode{
			parent: dbvhNull,
			left:   dbvhNull,
			right:  dbvhNull,
			next:   int32(i + 1),
			height: -1,
		}
	}
	last := len(t.nodes) - 1
	t.nodes[last] = dbvhNode{
		parent: dbvhNull,
		left:   dbvhNull,
		right:  dbvhNull,
		next:   dbvhNull,
		height: -1,
	}
	t.freeList = 0
}

func (t *dbvh) allocateNode() int32 {
	if t.freeList == dbvhNull {
		oldCap := len(t.nodes)
		newCap := oldCap * 2
		if newCap < 16 {
			newCap = 16
		}
		grown := make([]dbvhNode, newCap)
		copy(grown, t.nodes)
		t.nodes = grown
		for i := oldCap; i < newCap-1; i++ {
			t.nodes[i] = dbvhNode{
				parent: dbvhNull,
				left:   dbvhNull,
				right:  dbvhNull,
				next:   int32(i + 1),
				height: -1,
			}
		}
		t.nodes[newCap-1] = dbvhNode{
			parent: dbvhNull,
			left:   dbvhNull,
			right:  dbvhNull,
			next:   dbvhNull,
			height: -1,
		}
		t.freeList = int32(oldCap)
	}
	nodeID := t.freeList
	t.freeList = t.nodes[nodeID].next
	t.nodes[nodeID] = dbvhNode{
		parent: dbvhNull,
		left:   dbvhNull,
		right:  dbvhNull,
		next:   dbvhNull,
		height: 0,
	}
	return nodeID
}

func (t *dbvh) freeNode(nodeID int32) {
	t.nodes[nodeID] = dbvhNode{
		parent: dbvhNull,
		left:   dbvhNull,
		right:  dbvhNull,
		next:   t.freeList,
		height: -1,
	}
	t.freeList = nodeID
}

func (t *dbvh) insert(collider *Collider, slot int32, tightAABB AABB, fatMargin float64) int32 {
	if len(t.nodes) == 0 {
		t.init(16)
	}
	leaf := t.allocateNode()
	fat := tightAABB
	if fatMargin > 0 {
		fat = tightAABB.Expand(fatMargin)
	}
	t.nodes[leaf].aabb = fat
	t.nodes[leaf].tightAABB = tightAABB
	t.nodes[leaf].collider = collider
	t.nodes[leaf].slot = slot
	t.nodes[leaf].height = 0
	t.insertLeaf(leaf)
	t.count++
	return leaf
}

func (t *dbvh) remove(leaf int32) {
	if leaf < 0 || int(leaf) >= len(t.nodes) || t.nodes[leaf].height < 0 {
		return
	}
	t.removeLeaf(leaf)
	t.freeNode(leaf)
	t.count--
}

// move updates a leaf's bounds. It returns true if the tree topology changed.
func (t *dbvh) move(leaf int32, newTightAABB AABB, fatMargin float64) bool {
	if leaf < 0 || int(leaf) >= len(t.nodes) || t.nodes[leaf].height < 0 {
		return false
	}
	t.nodes[leaf].tightAABB = newTightAABB
	if aabbContains(t.nodes[leaf].aabb, newTightAABB) {
		return false
	}
	t.removeLeaf(leaf)
	fat := newTightAABB
	if fatMargin > 0 {
		fat = newTightAABB.Expand(fatMargin)
	}
	t.nodes[leaf].aabb = fat
	t.insertLeaf(leaf)
	t.movesSinceRebuild++
	t.maybeRebuild()
	return true
}

// height returns the tree height, with an empty tree having height zero.
func (t *dbvh) height() int32 {
	if t == nil || t.root == dbvhNull {
		return 0
	}
	return t.nodes[t.root].height
}

// surfaceAreaRatio reports the total live-node surface area relative to the
// root. It is a deterministic diagnostic for broadphase quality.
func (t *dbvh) surfaceAreaRatio() float64 {
	if t == nil || t.root == dbvhNull {
		return 0
	}
	rootArea := aabbSurfaceArea(t.nodes[t.root].aabb)
	if rootArea <= epsilon || math.IsNaN(rootArea) || math.IsInf(rootArea, 0) {
		return 0
	}
	total := 0.0
	for i := range t.nodes {
		if t.nodes[i].height < 0 {
			continue
		}
		total += aabbSurfaceArea(t.nodes[i].aabb)
	}
	return total / rootArea
}

func (t *dbvh) maybeRebuild() {
	if t.count < dbvhMinRebuildLeaves || t.movesSinceRebuild < t.count {
		return
	}
	t.movesSinceRebuild = 0
	if t.surfaceAreaRatio() <= dbvhRebuildSurfaceAreaRatio {
		return
	}
	t.rebuild()
}

// rebuild reconstructs the internal tree with a deterministic SAH split while
// preserving leaf node IDs held by query-tree clients.
func (t *dbvh) rebuild() {
	if t == nil || t.count <= 1 {
		t.movesSinceRebuild = 0
		return
	}
	leaves := make([]int32, 0, t.count)
	for i := range t.nodes {
		node := &t.nodes[i]
		if node.height >= 0 && node.isLeaf() {
			leaves = append(leaves, int32(i))
		}
	}
	if int32(len(leaves)) != t.count {
		return
	}
	freeList := dbvhNull
	for i := len(t.nodes) - 1; i >= 0; i-- {
		if t.nodes[i].height >= 0 && t.nodes[i].isLeaf() {
			continue
		}
		t.nodes[i] = dbvhNode{
			parent: dbvhNull,
			left:   dbvhNull,
			right:  dbvhNull,
			next:   freeList,
			height: -1,
		}
		freeList = int32(i)
	}
	t.freeList = freeList
	t.root = t.buildSAH(leaves, dbvhNull)
	t.movesSinceRebuild = 0
	t.rebuildCount++
}

func (t *dbvh) buildSAH(leaves []int32, parent int32) int32 {
	if len(leaves) == 1 {
		leaf := leaves[0]
		t.nodes[leaf].parent = parent
		return leaf
	}

	bestCost := math.Inf(1)
	bestSplit := len(leaves) / 2
	var bestOrder []int32
	for axis := 0; axis < 3; axis++ {
		ordered := append([]int32(nil), leaves...)
		sort.Slice(ordered, func(i, j int) bool {
			a, b := t.nodes[ordered[i]], t.nodes[ordered[j]]
			ac, bc := aabbCenterAxis(a.aabb, axis), aabbCenterAxis(b.aabb, axis)
			if ac != bc {
				return ac < bc
			}
			if a.slot != b.slot {
				return a.slot < b.slot
			}
			ai, bi := colliderIndex(a.collider), colliderIndex(b.collider)
			if ai != bi {
				return ai < bi
			}
			return ordered[i] < ordered[j]
		})
		prefix := make([]AABB, len(ordered))
		suffix := make([]AABB, len(ordered))
		prefix[0] = t.nodes[ordered[0]].aabb
		for i := 1; i < len(ordered); i++ {
			prefix[i] = prefix[i-1].Union(t.nodes[ordered[i]].aabb)
		}
		suffix[len(ordered)-1] = t.nodes[ordered[len(ordered)-1]].aabb
		for i := len(ordered) - 2; i >= 0; i-- {
			suffix[i] = suffix[i+1].Union(t.nodes[ordered[i]].aabb)
		}
		for split := 1; split < len(ordered); split++ {
			cost := float64(aabbSurfaceArea(prefix[split-1])*float64(split)) + float64(aabbSurfaceArea(suffix[split])*float64(len(ordered)-split))
			balance := len(ordered) - 2*split
			if balance < 0 {
				balance = -balance
			}
			bestBalance := len(ordered) - 2*bestSplit
			if bestBalance < 0 {
				bestBalance = -bestBalance
			}
			if cost < bestCost || (cost == bestCost && balance < bestBalance) {
				bestCost = cost
				bestSplit = split
				bestOrder = ordered
			}
		}
	}
	if bestOrder == nil {
		bestOrder = leaves
	}
	parentNode := t.allocateNode()
	left := t.buildSAH(bestOrder[:bestSplit], parentNode)
	right := t.buildSAH(bestOrder[bestSplit:], parentNode)
	t.nodes[parentNode].parent = parent
	t.nodes[parentNode].left = left
	t.nodes[parentNode].right = right
	t.nodes[parentNode].height = 1 + maxInt32(t.nodes[left].height, t.nodes[right].height)
	t.nodes[parentNode].aabb = t.nodes[left].aabb.Union(t.nodes[right].aabb)
	return parentNode
}

func aabbCenterAxis(a AABB, axis int) float64 {
	switch axis {
	case 0:
		return a.Min.X*0.5 + a.Max.X*0.5
	case 1:
		return a.Min.Y*0.5 + a.Max.Y*0.5
	default:
		return a.Min.Z*0.5 + a.Max.Z*0.5
	}
}

func (t *dbvh) insertLeaf(leaf int32) {
	if t.root == dbvhNull {
		t.root = leaf
		t.nodes[leaf].parent = dbvhNull
		return
	}

	leafAABB := t.nodes[leaf].aabb
	index := t.root
	for !t.nodes[index].isLeaf() {
		left := t.nodes[index].left
		right := t.nodes[index].right

		area := aabbSurfaceArea(t.nodes[index].aabb)
		combinedAABB := t.nodes[index].aabb.Union(leafAABB)
		combinedArea := aabbSurfaceArea(combinedAABB)

		cost := 2 * combinedArea
		inheritanceCost := 2 * (combinedArea - area)

		costLeft := leafChildCost(t.nodes[left], leafAABB, inheritanceCost)
		costRight := leafChildCost(t.nodes[right], leafAABB, inheritanceCost)

		if cost < costLeft && cost < costRight {
			break
		}
		if costLeft <= costRight {
			index = left
		} else {
			index = right
		}
	}

	sibling := index
	oldParent := t.nodes[sibling].parent
	newParent := t.allocateNode()
	t.nodes[newParent].parent = oldParent
	t.nodes[newParent].aabb = leafAABB.Union(t.nodes[sibling].aabb)
	t.nodes[newParent].height = t.nodes[sibling].height + 1

	if oldParent != dbvhNull {
		if t.nodes[oldParent].left == sibling {
			t.nodes[oldParent].left = newParent
		} else {
			t.nodes[oldParent].right = newParent
		}
	} else {
		t.root = newParent
	}
	t.nodes[newParent].left = sibling
	t.nodes[newParent].right = leaf
	t.nodes[sibling].parent = newParent
	t.nodes[leaf].parent = newParent

	t.refitUpwards(newParent)
}

func leafChildCost(child dbvhNode, leafAABB AABB, inheritanceCost float64) float64 {
	combined := leafAABB.Union(child.aabb)
	area := aabbSurfaceArea(combined)
	if child.isLeaf() {
		return area + inheritanceCost
	}
	oldArea := aabbSurfaceArea(child.aabb)
	return (area - oldArea) + inheritanceCost
}

func (t *dbvh) removeLeaf(leaf int32) {
	if leaf == t.root {
		t.root = dbvhNull
		return
	}
	parent := t.nodes[leaf].parent
	grandParent := t.nodes[parent].parent
	sibling := t.nodes[parent].left
	if sibling == leaf {
		sibling = t.nodes[parent].right
	}
	if grandParent != dbvhNull {
		if t.nodes[grandParent].left == parent {
			t.nodes[grandParent].left = sibling
		} else {
			t.nodes[grandParent].right = sibling
		}
		t.nodes[sibling].parent = grandParent
		t.freeNode(parent)
		t.refitUpwards(grandParent)
	} else {
		t.root = sibling
		t.nodes[sibling].parent = dbvhNull
		t.freeNode(parent)
	}
	t.nodes[leaf].parent = dbvhNull
}

func (t *dbvh) refitUpwards(index int32) {
	for index != dbvhNull {
		index = t.balance(index)
		left := t.nodes[index].left
		right := t.nodes[index].right
		t.nodes[index].height = 1 + maxInt32(t.nodes[left].height, t.nodes[right].height)
		t.nodes[index].aabb = t.nodes[left].aabb.Union(t.nodes[right].aabb)
		index = t.nodes[index].parent
	}
}

func (t *dbvh) balance(iA int32) int32 {
	if t.nodes[iA].isLeaf() || t.nodes[iA].height < 2 {
		return iA
	}
	iB := t.nodes[iA].left
	iC := t.nodes[iA].right
	bal := t.nodes[iC].height - t.nodes[iB].height

	if bal > 1 {
		iF := t.nodes[iC].left
		iG := t.nodes[iC].right

		t.nodes[iC].left = iA
		t.nodes[iC].parent = t.nodes[iA].parent
		t.nodes[iA].parent = iC
		if t.nodes[iC].parent != dbvhNull {
			if t.nodes[t.nodes[iC].parent].left == iA {
				t.nodes[t.nodes[iC].parent].left = iC
			} else {
				t.nodes[t.nodes[iC].parent].right = iC
			}
		} else {
			t.root = iC
		}

		if t.nodes[iF].height > t.nodes[iG].height {
			t.nodes[iC].right = iF
			t.nodes[iA].right = iG
			t.nodes[iG].parent = iA
			t.nodes[iA].aabb = t.nodes[iB].aabb.Union(t.nodes[iG].aabb)
			t.nodes[iC].aabb = t.nodes[iA].aabb.Union(t.nodes[iF].aabb)
			t.nodes[iA].height = 1 + maxInt32(t.nodes[iB].height, t.nodes[iG].height)
			t.nodes[iC].height = 1 + maxInt32(t.nodes[iA].height, t.nodes[iF].height)
		} else {
			t.nodes[iC].right = iG
			t.nodes[iA].right = iF
			t.nodes[iF].parent = iA
			t.nodes[iA].aabb = t.nodes[iB].aabb.Union(t.nodes[iF].aabb)
			t.nodes[iC].aabb = t.nodes[iA].aabb.Union(t.nodes[iG].aabb)
			t.nodes[iA].height = 1 + maxInt32(t.nodes[iB].height, t.nodes[iF].height)
			t.nodes[iC].height = 1 + maxInt32(t.nodes[iA].height, t.nodes[iG].height)
		}
		return iC
	}

	if bal < -1 {
		iD := t.nodes[iB].left
		iE := t.nodes[iB].right

		t.nodes[iB].left = iA
		t.nodes[iB].parent = t.nodes[iA].parent
		t.nodes[iA].parent = iB
		if t.nodes[iB].parent != dbvhNull {
			if t.nodes[t.nodes[iB].parent].left == iA {
				t.nodes[t.nodes[iB].parent].left = iB
			} else {
				t.nodes[t.nodes[iB].parent].right = iB
			}
		} else {
			t.root = iB
		}

		if t.nodes[iD].height > t.nodes[iE].height {
			t.nodes[iB].right = iD
			t.nodes[iA].left = iE
			t.nodes[iE].parent = iA
			t.nodes[iA].aabb = t.nodes[iC].aabb.Union(t.nodes[iE].aabb)
			t.nodes[iB].aabb = t.nodes[iA].aabb.Union(t.nodes[iD].aabb)
			t.nodes[iA].height = 1 + maxInt32(t.nodes[iC].height, t.nodes[iE].height)
			t.nodes[iB].height = 1 + maxInt32(t.nodes[iA].height, t.nodes[iD].height)
		} else {
			t.nodes[iB].right = iE
			t.nodes[iA].left = iD
			t.nodes[iD].parent = iA
			t.nodes[iA].aabb = t.nodes[iC].aabb.Union(t.nodes[iD].aabb)
			t.nodes[iB].aabb = t.nodes[iA].aabb.Union(t.nodes[iE].aabb)
			t.nodes[iA].height = 1 + maxInt32(t.nodes[iC].height, t.nodes[iD].height)
			t.nodes[iB].height = 1 + maxInt32(t.nodes[iA].height, t.nodes[iE].height)
		}
		return iB
	}

	return iA
}

func (t *dbvh) queryAABB(box AABB, visit func(node *dbvhNode) bool) {
	if t == nil || t.root == dbvhNull || visit == nil {
		return
	}
	var stack [dbvhStackCap]int32
	top := 0
	stack[top] = t.root
	top++
	var overflow []int32
	for top > 0 || len(overflow) > 0 {
		var index int32
		if len(overflow) > 0 {
			index = overflow[len(overflow)-1]
			overflow = overflow[:len(overflow)-1]
		} else {
			top--
			index = stack[top]
		}
		node := &t.nodes[index]
		if !node.aabb.Overlaps(box) {
			continue
		}
		if node.isLeaf() {
			if !node.tightAABB.Overlaps(box) {
				continue
			}
			if !visit(node) {
				return
			}
			continue
		}
		// Push right then left so left is visited first.
		if top+2 <= len(stack) {
			stack[top] = node.right
			top++
			stack[top] = node.left
			top++
		} else {
			overflow = append(overflow, node.right, node.left)
		}
	}
}

type rayQueryParams struct {
	origin    Vec3
	direction Vec3
	invDir    Vec3
	axisSmall [3]bool
}

func makeRayQueryParams(origin, direction Vec3) rayQueryParams {
	p := rayQueryParams{origin: origin, direction: direction}
	dirs := [3]float64{direction.X, direction.Y, direction.Z}
	var inv [3]float64
	for i := 0; i < 3; i++ {
		if math.Abs(dirs[i]) <= epsilon {
			p.axisSmall[i] = true
		} else {
			inv[i] = 1 / dirs[i]
		}
	}
	p.invDir = Vec3{X: inv[0], Y: inv[1], Z: inv[2]}
	return p
}

type dbvhRayEntry struct {
	node   int32
	tEnter float64
}

// queryRay traverses the tree front-to-back along ray, tightening limit as
// visit returns smaller distances.
func (t *dbvh) queryRay(ray rayQueryParams, maxDist float64, visit func(node *dbvhNode, limit float64) float64) float64 {
	if t == nil || t.root == dbvhNull || visit == nil {
		return maxDist
	}
	limit := maxDist
	tRoot, ok := rayHitsAABBDist(t.nodes[t.root].aabb, ray, limit)
	if !ok {
		return limit
	}
	var stack [dbvhStackCap]dbvhRayEntry
	top := 0
	stack[top] = dbvhRayEntry{node: t.root, tEnter: tRoot}
	top++
	var overflow []dbvhRayEntry

	for top > 0 || len(overflow) > 0 {
		var entry dbvhRayEntry
		if len(overflow) > 0 {
			entry = overflow[len(overflow)-1]
			overflow = overflow[:len(overflow)-1]
		} else {
			top--
			entry = stack[top]
		}
		if entry.tEnter > limit {
			continue
		}
		node := &t.nodes[entry.node]
		if node.isLeaf() {
			if _, ok := rayHitsAABBDist(node.tightAABB, ray, limit); !ok {
				continue
			}
			limit = visit(node, limit)
			continue
		}
		left := node.left
		right := node.right
		tL, okL := rayHitsAABBDist(t.nodes[left].aabb, ray, limit)
		tR, okR := rayHitsAABBDist(t.nodes[right].aabb, ray, limit)
		switch {
		case okL && okR:
			// Push farther child first so closer child pops first.
			first, second := dbvhRayEntry{node: right, tEnter: tR}, dbvhRayEntry{node: left, tEnter: tL}
			if tR < tL {
				first, second = second, first
			}
			if top+2 <= len(stack) {
				stack[top] = first
				top++
				stack[top] = second
				top++
			} else {
				overflow = append(overflow, first, second)
			}
		case okL:
			if top < len(stack) {
				stack[top] = dbvhRayEntry{node: left, tEnter: tL}
				top++
			} else {
				overflow = append(overflow, dbvhRayEntry{node: left, tEnter: tL})
			}
		case okR:
			if top < len(stack) {
				stack[top] = dbvhRayEntry{node: right, tEnter: tR}
				top++
			} else {
				overflow = append(overflow, dbvhRayEntry{node: right, tEnter: tR})
			}
		}
	}
	return limit
}

// querySweptAABB traverses the tree front-to-back for a box of halfExtents
// swept along ray up to maxDist, tightening limit as visit returns smaller
// distances.
func (t *dbvh) querySweptAABB(ray rayQueryParams, halfExtents Vec3, maxDist float64, visit func(node *dbvhNode, limit float64) float64) float64 {
	if t == nil || t.root == dbvhNull || visit == nil {
		return maxDist
	}
	limit := maxDist
	tRoot, ok := rayHitsExpandedAABBDist(t.nodes[t.root].aabb, halfExtents, ray, limit)
	if !ok {
		return limit
	}
	var stack [dbvhStackCap]dbvhRayEntry
	top := 0
	stack[top] = dbvhRayEntry{node: t.root, tEnter: tRoot}
	top++
	var overflow []dbvhRayEntry

	for top > 0 || len(overflow) > 0 {
		var entry dbvhRayEntry
		if len(overflow) > 0 {
			entry = overflow[len(overflow)-1]
			overflow = overflow[:len(overflow)-1]
		} else {
			top--
			entry = stack[top]
		}
		if entry.tEnter > limit {
			continue
		}
		node := &t.nodes[entry.node]
		if node.isLeaf() {
			if _, ok := rayHitsExpandedAABBDist(node.tightAABB, halfExtents, ray, limit); !ok {
				continue
			}
			limit = visit(node, limit)
			continue
		}
		left := node.left
		right := node.right
		tL, okL := rayHitsExpandedAABBDist(t.nodes[left].aabb, halfExtents, ray, limit)
		tR, okR := rayHitsExpandedAABBDist(t.nodes[right].aabb, halfExtents, ray, limit)
		switch {
		case okL && okR:
			first, second := dbvhRayEntry{node: right, tEnter: tR}, dbvhRayEntry{node: left, tEnter: tL}
			if tR < tL {
				first, second = second, first
			}
			if top+2 <= len(stack) {
				stack[top] = first
				top++
				stack[top] = second
				top++
			} else {
				overflow = append(overflow, first, second)
			}
		case okL:
			if top < len(stack) {
				stack[top] = dbvhRayEntry{node: left, tEnter: tL}
				top++
			} else {
				overflow = append(overflow, dbvhRayEntry{node: left, tEnter: tL})
			}
		case okR:
			if top < len(stack) {
				stack[top] = dbvhRayEntry{node: right, tEnter: tR}
				top++
			} else {
				overflow = append(overflow, dbvhRayEntry{node: right, tEnter: tR})
			}
		}
	}
	return limit
}

func rayHitsAABBDist(box AABB, ray rayQueryParams, maxDist float64) (float64, bool) {
	return rayHitsExpandedAABBDist(box, Vec3{}, ray, maxDist)
}

func rayHitsExpandedAABBDist(box AABB, pad Vec3, ray rayQueryParams, maxDist float64) (float64, bool) {
	tMin := 0.0
	tMax := maxDist
	mins := [3]float64{box.Min.X - pad.X, box.Min.Y - pad.Y, box.Min.Z - pad.Z}
	maxs := [3]float64{box.Max.X + pad.X, box.Max.Y + pad.Y, box.Max.Z + pad.Z}
	origins := [3]float64{ray.origin.X, ray.origin.Y, ray.origin.Z}
	invs := [3]float64{ray.invDir.X, ray.invDir.Y, ray.invDir.Z}
	for i := 0; i < 3; i++ {
		if ray.axisSmall[i] {
			if origins[i] < mins[i] || origins[i] > maxs[i] {
				return 0, false
			}
			continue
		}
		t1 := float64((mins[i] - origins[i]) * invs[i])
		t2 := float64((maxs[i] - origins[i]) * invs[i])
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
			return 0, false
		}
	}
	return tMin, true
}

func aabbContains(outer, inner AABB) bool {
	return outer.Min.X <= inner.Min.X &&
		outer.Min.Y <= inner.Min.Y &&
		outer.Min.Z <= inner.Min.Z &&
		outer.Max.X >= inner.Max.X &&
		outer.Max.Y >= inner.Max.Y &&
		outer.Max.Z >= inner.Max.Z
}

func aabbSurfaceArea(a AABB) float64 {
	d := a.Size()
	return 2 * (float64(d.X*d.Y) + float64(d.Y*d.Z) + float64(d.Z*d.X))
}

func maxInt32(a, b int32) int32 {
	if a > b {
		return a
	}
	return b
}
