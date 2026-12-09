//gosx:deterministic

package animgraph

import (
	"errors"
	"fmt"
	"math"

	"m31labs.dev/gosx/det"
)

const defaultSpringTailLen = 0.1

type springColliderState struct {
	bone   int
	offset [3]float64
	radius float64
}

type springJointState struct {
	bone        int
	tailAxis    [3]float64
	boneLen     float64
	currTail    [3]float64
	prevTail    [3]float64
	lastRoot    [3]float64
	initialized bool
}

type springChainState struct {
	name         string
	stiffness    float64
	drag         float64
	gravityPower float64
	gravityDir   [3]float64
	hitRadius    float64
	colliders    []int
	joints       []springJointState
}

// SpringSolver simulates deterministic secondary-motion spring bone chains
// (hair, cape, tail, accessories) against sphere colliders on a WorldPose.
type SpringSolver struct {
	skel      *Skeleton
	colliders []springColliderState
	chains    []springChainState
}

// NewSpringSolver validates and builds a deterministic spring solver for skel.
func NewSpringSolver(skel *Skeleton, chains []SpringChain, colliders []SpringCollider) (*SpringSolver, error) {
	if skel == nil {
		return nil, errors.New("animgraph: SpringSolver requires a non-nil Skeleton")
	}
	s := &SpringSolver{
		skel:      skel,
		colliders: make([]springColliderState, len(colliders)),
		chains:    make([]springChainState, len(chains)),
	}
	colIndex := make(map[string]int, len(colliders))
	for i, c := range colliders {
		if c.Name == "" {
			return nil, fmt.Errorf("animgraph: spring collider %d has empty name", i)
		}
		if _, dup := colIndex[c.Name]; dup {
			return nil, fmt.Errorf("animgraph: duplicate spring collider %q", c.Name)
		}
		bone := skel.BoneIndex(c.Bone)
		if bone < 0 {
			return nil, fmt.Errorf("animgraph: spring collider %q references unknown bone %q", c.Name, c.Bone)
		}
		if !finite(c.Radius) || c.Radius < 0 || !finite3(c.Offset) {
			return nil, fmt.Errorf("animgraph: spring collider %q has invalid radius or offset", c.Name)
		}
		colIndex[c.Name] = i
		s.colliders[i] = springColliderState{
			bone:   bone,
			offset: c.Offset,
			radius: c.Radius,
		}
	}
	chainSeen := make(map[string]bool, len(chains))
	for ci, ch := range chains {
		if ch.Name == "" || chainSeen[ch.Name] || len(ch.Bones) == 0 {
			return nil, fmt.Errorf("animgraph: spring chain %q needs a unique name and at least 1 bone", ch.Name)
		}
		if !finite(ch.Stiffness) || ch.Stiffness < 0 || !finite(ch.Drag) || ch.Drag < 0 || ch.Drag > 1 || !finite(ch.GravityPower) || !finite3(ch.GravityDir) || !finite(ch.HitRadius) || ch.HitRadius < 0 {
			return nil, fmt.Errorf("animgraph: spring chain %q has invalid parameters", ch.Name)
		}
		chainSeen[ch.Name] = true
		gdir := ch.GravityDir
		if gdir == [3]float64{} {
			gdir = [3]float64{0, -1, 0}
		} else {
			gdir = vecUnit(gdir)
			if gdir == [3]float64{} {
				gdir = [3]float64{0, -1, 0}
			}
		}
		cs := springChainState{
			name:         ch.Name,
			stiffness:    ch.Stiffness,
			drag:         ch.Drag,
			gravityPower: ch.GravityPower,
			gravityDir:   gdir,
			hitRadius:    ch.HitRadius,
			colliders:    make([]int, len(ch.Colliders)),
			joints:       make([]springJointState, len(ch.Bones)),
		}
		for k, cname := range ch.Colliders {
			idx, ok := colIndex[cname]
			if !ok {
				return nil, fmt.Errorf("animgraph: spring chain %q references unknown collider %q", ch.Name, cname)
			}
			cs.colliders[k] = idx
		}
		prevAxis := [3]float64{0, -1, 0}
		for bi, bname := range ch.Bones {
			bone := skel.BoneIndex(bname)
			if bone < 0 {
				return nil, fmt.Errorf("animgraph: spring chain %q references unknown bone %q", ch.Name, bname)
			}
			var tailVec [3]float64
			hasTail := false
			if bi+1 < len(ch.Bones) {
				nextBone := skel.BoneIndex(ch.Bones[bi+1])
				if nextBone >= 0 && skel.parent[nextBone] == bone {
					tailVec = skel.restT[nextBone]
					hasTail = true
				}
			}
			if !hasTail && len(skel.children[bone]) > 0 {
				tailVec = skel.restT[skel.children[bone][0]]
				hasTail = true
			}
			tailLen := math.Sqrt(float64(tailVec[0]*tailVec[0]) + float64(tailVec[1]*tailVec[1]) + float64(tailVec[2]*tailVec[2]))
			var tailAxis [3]float64
			if hasTail && tailLen >= 1e-6 {
				tailAxis = [3]float64{tailVec[0] / tailLen, tailVec[1] / tailLen, tailVec[2] / tailLen}
			} else {
				tailAxis = prevAxis
				tailLen = defaultSpringTailLen
			}
			prevAxis = tailAxis
			cs.joints[bi] = springJointState{
				bone:     bone,
				tailAxis: tailAxis,
				boneLen:  tailLen,
			}
		}
		s.chains[ci] = cs
	}
	return s, nil
}

// Reset clears Verlet history so the next Step initializes tails from the
// current animated pose without velocity spikes.
func (s *SpringSolver) Reset() {
	if s == nil {
		return
	}
	for ci := range s.chains {
		for ji := range s.chains[ci].joints {
			s.chains[ci].joints[ji].initialized = false
		}
	}
}

func (s *SpringSolver) resolveSpringColliders(pose *WorldPose, ch *springChainState, worldPos, restDir [3]float64, boneLen float64, nextTail [3]float64) [3]float64 {
	for iter := 0; iter < 3 && len(ch.colliders) > 0; iter++ {
		hit := false
		for _, colIdx := range ch.colliders {
			col := &s.colliders[colIdx]
			cm := pose.world[col.bone]
			cx := float64(cm[0]*col.offset[0]) + float64(cm[4]*col.offset[1]) + float64(cm[8]*col.offset[2]) + cm[12]
			cy := float64(cm[1]*col.offset[0]) + float64(cm[5]*col.offset[1]) + float64(cm[9]*col.offset[2]) + cm[13]
			cz := float64(cm[2]*col.offset[0]) + float64(cm[6]*col.offset[1]) + float64(cm[10]*col.offset[2]) + cm[14]
			dx, dy, dz := nextTail[0]-cx, nextTail[1]-cy, nextTail[2]-cz
			minDist := ch.hitRadius + col.radius
			distSq := float64(dx*dx) + float64(dy*dy) + float64(dz*dz)
			if distSq < float64(minDist*minDist) {
				hit = true
				dist := math.Sqrt(distSq)
				if dist > 1e-9 {
					inv := minDist / dist
					nextTail = [3]float64{cx + float64(dx*inv), cy + float64(dy*inv), cz + float64(dz*inv)}
				} else {
					nextTail = [3]float64{cx, cy + minDist, cz}
				}
				nextTail = constrainSpringLength(worldPos, nextTail, boneLen, restDir)
			}
		}
		if !hit {
			break
		}
	}
	return nextTail
}

// Step advances spring-bone secondary motion by dt seconds and writes solved
// bone rotations and world transforms into pose.
func (s *SpringSolver) Step(pose *WorldPose, dt float64) {
	if s == nil || pose == nil || pose.skel != s.skel {
		return
	}
	if !finite(dt) || dt < 0 {
		dt = 0
	}
	for ci := range s.chains {
		ch := &s.chains[ci]
		damping := 0.0
		if ch.drag < 1 && dt > 0 {
			damping = det.Pow(1-ch.drag, float64(dt*60))
		}
		for ji := range ch.joints {
			j := &ch.joints[ji]
			wm := pose.world[j.bone]
			worldPos := [3]float64{wm[12], wm[13], wm[14]}
			parentWorldRot := quatIdentity
			if p := s.skel.parent[j.bone]; p >= 0 {
				parentWorldRot = pose.worldRot[p]
			} else if pose.hasRoot {
				parentWorldRot = pose.rootQuat
			}
			animWorldRot := quatNormalize(quatMul(parentWorldRot, pose.localR[j.bone]))
			restDir := vecUnit(quatRotate(animWorldRot, j.tailAxis))
			if restDir == [3]float64{} {
				restDir = [3]float64{0, -1, 0}
			}
			rootJump := det.Hypot(det.Hypot(worldPos[0]-j.lastRoot[0], worldPos[1]-j.lastRoot[1]), worldPos[2]-j.lastRoot[2])
			jumpLimit := math.Max(0.5, float64(j.boneLen*2.5))
			if !j.initialized || rootJump > jumpLimit || (dt == 0 && rootJump > 1e-4) {
				nextTail := [3]float64{
					worldPos[0] + float64(restDir[0]*j.boneLen),
					worldPos[1] + float64(restDir[1]*j.boneLen),
					worldPos[2] + float64(restDir[2]*j.boneLen),
				}
				if ch.gravityPower != 0 && ch.stiffness > 0 {
					gx := nextTail[0] + float64(ch.gravityDir[0]*(ch.gravityPower/(float64(ch.stiffness*60.0)+1.0)))
					gy := nextTail[1] + float64(ch.gravityDir[1]*(ch.gravityPower/(float64(ch.stiffness*60.0)+1.0)))
					gz := nextTail[2] + float64(ch.gravityDir[2]*(ch.gravityPower/(float64(ch.stiffness*60.0)+1.0)))
					nextTail = constrainSpringLength(worldPos, [3]float64{gx, gy, gz}, j.boneLen, restDir)
				}
				nextTail = s.resolveSpringColliders(pose, ch, worldPos, restDir, j.boneLen, nextTail)
				j.currTail = nextTail
				j.prevTail = nextTail
				j.lastRoot = worldPos
				j.initialized = true
			} else if dt > 0 {
				stiffStep := float64(float64(ch.stiffness*j.boneLen) * dt)
				gravStep := float64(ch.gravityPower * dt)
				nextTail := [3]float64{
					j.currTail[0] + float64((j.currTail[0]-j.prevTail[0])*damping) + float64(restDir[0]*stiffStep) + float64(ch.gravityDir[0]*gravStep),
					j.currTail[1] + float64((j.currTail[1]-j.prevTail[1])*damping) + float64(restDir[1]*stiffStep) + float64(ch.gravityDir[1]*gravStep),
					j.currTail[2] + float64((j.currTail[2]-j.prevTail[2])*damping) + float64(restDir[2]*stiffStep) + float64(ch.gravityDir[2]*gravStep),
				}
				nextTail = constrainSpringLength(worldPos, nextTail, j.boneLen, restDir)
				nextTail = s.resolveSpringColliders(pose, ch, worldPos, restDir, j.boneLen, nextTail)
				j.prevTail = j.currTail
				j.currTail = nextTail
				j.lastRoot = worldPos
			} else {
				j.lastRoot = worldPos
			}
			solvedDir := vecUnit([3]float64{
				j.currTail[0] - worldPos[0],
				j.currTail[1] - worldPos[1],
				j.currTail[2] - worldPos[2],
			})
			if solvedDir == [3]float64{} {
				solvedDir = restDir
			}
			delta := quatFromTo(restDir, solvedDir, 1)
			solvedWorldRot := quatNormalize(quatMul(delta, animWorldRot))
			pose.localR[j.bone] = quatNormalize(quatMul(quatConj(parentWorldRot), solvedWorldRot))
			pose.flags[j.bone] |= 2
			pose.RecomputeWorldFrom(j.bone)
		}
	}
}

func constrainSpringLength(root, tail [3]float64, length float64, fallbackDir [3]float64) [3]float64 {
	dx, dy, dz := tail[0]-root[0], tail[1]-root[1], tail[2]-root[2]
	dist := math.Sqrt(float64(dx*dx) + float64(dy*dy) + float64(dz*dz))
	if dist < 1e-9 {
		return [3]float64{
			root[0] + float64(fallbackDir[0]*length),
			root[1] + float64(fallbackDir[1]*length),
			root[2] + float64(fallbackDir[2]*length),
		}
	}
	inv := length / dist
	return [3]float64{
		root[0] + float64(dx*inv),
		root[1] + float64(dy*inv),
		root[2] + float64(dz*inv),
	}
}
