//gosx:deterministic

package animgraph

import (
	"errors"
	"fmt"
	"math"

	"m31labs.dev/gosx/det"
)

// TwoBoneIKSpec configures an analytical two-bone IK reach on pose.
type TwoBoneIKSpec struct {
	RootBone     string
	MidBone      string
	EndBone      string
	Target       [3]float64
	Pole         [3]float64
	HasPole      bool
	Weight       float64
	Soften       float64 // [0, 1]; softly tapers extension near max reach
	TargetRot    [4]float64
	HasTargetRot bool
}

// SolveTwoBoneIK performs deterministic analytical law-of-cosines two-bone IK
// on pose for the chain (RootBone -> MidBone -> EndBone) and recomputes the
// affected world transforms.
func SolveTwoBoneIK(pose *WorldPose, spec TwoBoneIKSpec) error {
	if pose == nil || pose.skel == nil {
		return errors.New("animgraph: SolveTwoBoneIK requires non-nil pose and skeleton")
	}
	w := clamp01(spec.Weight)
	if w <= 0 {
		return nil
	}
	rootIdx := pose.skel.BoneIndex(spec.RootBone)
	midIdx := pose.skel.BoneIndex(spec.MidBone)
	endIdx := pose.skel.BoneIndex(spec.EndBone)
	if rootIdx < 0 || midIdx < 0 || endIdx < 0 {
		return fmt.Errorf("animgraph: unknown two-bone IK bones (%q, %q, %q)", spec.RootBone, spec.MidBone, spec.EndBone)
	}

	pA := worldPosFromMat(pose.world[rootIdx])
	pB := worldPosFromMat(pose.world[midIdx])
	pC := worldPosFromMat(pose.world[endIdx])

	ab := vecSub3(pB, pA)
	bc := vecSub3(pC, pB)
	len1 := vecLen3(ab)
	len2 := vecLen3(bc)
	if len1 < 1e-6 || len2 < 1e-6 {
		return nil
	}

	toTarget := vecSub3(spec.Target, pA)
	rawDist := vecLen3(toTarget)
	if rawDist < 1e-6 {
		return nil
	}
	minDist := math.Abs(len1-len2) + 1e-4
	maxDist := (len1 + len2) - 1e-4
	if maxDist <= minDist {
		return nil
	}

	dist := rawDist
	if spec.Soften > 0 {
		soft := clamp01(spec.Soften)
		softStart := float64(maxDist * (1 - float64(0.15*soft)))
		if dist > softStart {
			over := dist - softStart
			span := maxDist - softStart
			if span > 1e-6 {
				dist = softStart + float64(span*(1-det.Exp(-over/span)))
			}
		}
	}
	if dist < minDist {
		dist = minDist
	}
	if dist > maxDist {
		dist = maxDist
	}

	targetDir := vecScale3(toTarget, 1/rawDist)

	// Determine bend plane normal from Pole (or current elbow/knee bend).
	var poleVec [3]float64
	if spec.HasPole {
		poleVec = vecSub3(spec.Pole, pA)
	} else {
		poleVec = ab
	}
	poleProj := vecSub3(poleVec, vecScale3(targetDir, vecDot3(poleVec, targetDir)))
	if vecLen3(poleProj) < 1e-6 {
		// Pick deterministic orthogonal fallback.
		poleProj = vecCross3(targetDir, [3]float64{0, 1, 0})
		if vecLen3(poleProj) < 1e-6 {
			poleProj = vecCross3(targetDir, [3]float64{1, 0, 0})
		}
	}
	bendInPlane := vecUnit(poleProj)

	// Law of cosines for interior angle at A and solved B position.
	cosA := (float64(len1*len1) + float64(dist*dist) - float64(len2*len2)) / float64(2*float64(len1*dist))
	cosA = math.Max(-1, math.Min(1, cosA))
	angA := det.Acos(cosA)
	sA, cA := det.Sincos(angA)

	dirABNew := vecAdd3(vecScale3(targetDir, cA), vecScale3(bendInPlane, sA))
	pBNew := vecAdd3(pA, vecScale3(dirABNew, len1))
	pCNew := vecAdd3(pA, vecScale3(targetDir, dist))
	dirBCNew := vecUnit(vecSub3(pCNew, pBNew))

	origRootLocal := pose.localR[rootIdx]
	origMidLocal := pose.localR[midIdx]

	// Rotate root bone world orientation so ab aligns with dirABNew.
	parentRootRot := quatIdentity
	if p := pose.skel.parent[rootIdx]; p >= 0 {
		parentRootRot = pose.worldRot[p]
	} else if pose.hasRoot {
		parentRootRot = pose.rootQuat
	}
	deltaRootW := quatFromTo(vecUnit(ab), vecUnit(dirABNew), 1)
	newRootW := quatNormalize(quatMul(deltaRootW, pose.worldRot[rootIdx]))
	solvedRootLocal := quatNormalize(quatMul(quatConj(parentRootRot), newRootW))
	pose.localR[rootIdx] = quatSlerpKeys(origRootLocal, solvedRootLocal, w)
	pose.RecomputeWorldFrom(rootIdx)

	// Re-read mid world orientation after root rotation update, then align bc -> dirBCNew.
	pBUpdated := worldPosFromMat(pose.world[midIdx])
	pCUpdated := worldPosFromMat(pose.world[endIdx])
	bcUpdated := vecSub3(pCUpdated, pBUpdated)
	if vecLen3(bcUpdated) >= 1e-6 {
		deltaMidW := quatFromTo(vecUnit(bcUpdated), dirBCNew, 1)
		newMidW := quatNormalize(quatMul(deltaMidW, pose.worldRot[midIdx]))
		parentMidRot := pose.worldRot[rootIdx]
		if pm := pose.skel.parent[midIdx]; pm >= 0 {
			parentMidRot = pose.worldRot[pm]
		}
		solvedMidLocal := quatNormalize(quatMul(quatConj(parentMidRot), newMidW))
		pose.localR[midIdx] = quatSlerpKeys(origMidLocal, solvedMidLocal, w)
		pose.RecomputeWorldFrom(midIdx)
	}

	if spec.HasTargetRot {
		parentEndRot := pose.worldRot[midIdx]
		if pe := pose.skel.parent[endIdx]; pe >= 0 {
			parentEndRot = pose.worldRot[pe]
		}
		solvedEndLocal := quatNormalize(quatMul(quatConj(parentEndRot), quatNormalize(spec.TargetRot)))
		pose.localR[endIdx] = quatSlerpKeys(pose.localR[endIdx], solvedEndLocal, w)
		pose.RecomputeWorldFrom(endIdx)
	}
	return nil
}

// BoneConstraint limits how far a bone's world direction may deviate from its
// animated pose during FABRIK solving.
type BoneConstraint struct {
	Bone      string
	MaxSwing  float64 // Cone half-angle in radians around animated direction; <= 0 means unlimited
	HingeAxis [3]float64
	HasHinge  bool
	Stiffness float64 // [0, 1] pull toward animated pose direction
}

// EffectorTarget specifies a world-space goal for one skeleton bone.
type EffectorTarget struct {
	Bone        string
	Position    [3]float64
	Rotation    [4]float64
	HasRotation bool
	Weight      float64 // [0, 1]; <= 0 defaults to 1 unless ExplicitlyZero
	ChainRoot   string  // Optional ancestor limiting how far up the chain the effector pulls
}

// FullBodyIKConfig configures multi-effector FABRIK solving.
type FullBodyIKConfig struct {
	MaxIterations int
	Tolerance     float64
	MaxRootOffset float64 // Max root translation in meters; 0 pins root
	Constraints   []BoneConstraint
}

// FullBodyIKResult summarizes solver convergence.
type FullBodyIKResult struct {
	Iterations int
	MaxError   float64
	Converged  bool
}

// FullBodyIKSolver owns scratch memory reused across solves. Do not call a
// solver concurrently; use one solver per goroutine or character.
type FullBodyIKSolver struct {
	workspace fullBodyIKWorkspace
}

type fullBodyIKWorkspace struct {
	active, hasTarget  []bool
	targetIdx          []int
	activeTargets      []EffectorTarget
	constraints        []BoneConstraint
	hasConstraint      []bool
	origPos, solvedPos [][3]float64
	boneLen            []float64
	animDir            [][3]float64
	activeChildren     [][]int
	activeRoots        []int
	propSum            [][3]float64
	propCount          []float64
	curPos             [][3]float64
}

func resizeIKScratch[T any](buf []T, n int) []T {
	if cap(buf) < n {
		return make([]T, n)
	}
	return buf[:n]
}

// endBone toward target.
func SolveFABRIKChain(pose *WorldPose, rootBone, endBone string, target [3]float64, weight float64, maxIter int, tol float64) (FullBodyIKResult, error) {
	return SolveFullBodyIK(pose, []EffectorTarget{{
		Bone:      endBone,
		Position:  target,
		Weight:    weight,
		ChainRoot: rootBone,
	}}, FullBodyIKConfig{
		MaxIterations: maxIter,
		Tolerance:     tol,
	})
}

// SolveFullBodyIK solves multi-effector tree-structured FABRIK across pose in
// deterministic topological order, supporting fork/sub-base aggregation (e.g.,
// hips/chest shared by limbs & spine), bone swing/hinge limits, and bounded root
// translation.
func SolveFullBodyIK(pose *WorldPose, targets []EffectorTarget, cfg FullBodyIKConfig) (FullBodyIKResult, error) {
	return (&FullBodyIKSolver{}).Solve(pose, targets, cfg)
}

// Solve performs full-body FABRIK using reusable per-solver scratch memory.
func (solver *FullBodyIKSolver) Solve(pose *WorldPose, targets []EffectorTarget, cfg FullBodyIKConfig) (FullBodyIKResult, error) {
	if pose == nil || pose.skel == nil {
		return FullBodyIKResult{}, errors.New("animgraph: SolveFullBodyIK requires non-nil pose and skeleton")
	}
	if len(targets) == 0 {
		return FullBodyIKResult{Converged: true}, nil
	}
	maxIter := cfg.MaxIterations
	if maxIter <= 0 {
		maxIter = 16
	}
	tol := cfg.Tolerance
	if tol <= 0 {
		tol = 1e-4
	}
	skel := pose.skel
	n := skel.Len()

	w := &solver.workspace
	w.active = resizeIKScratch(w.active, n)
	w.hasTarget = resizeIKScratch(w.hasTarget, n)
	w.targetIdx = resizeIKScratch(w.targetIdx, n)
	w.constraints = resizeIKScratch(w.constraints, n)
	w.hasConstraint = resizeIKScratch(w.hasConstraint, n)
	w.origPos = resizeIKScratch(w.origPos, n)
	w.solvedPos = resizeIKScratch(w.solvedPos, n)
	w.boneLen = resizeIKScratch(w.boneLen, n)
	w.animDir = resizeIKScratch(w.animDir, n)
	w.activeChildren = resizeIKScratch(w.activeChildren, n)
	w.propSum = resizeIKScratch(w.propSum, n)
	w.propCount = resizeIKScratch(w.propCount, n)
	w.curPos = resizeIKScratch(w.curPos, n)
	w.activeTargets = resizeIKScratch(w.activeTargets, len(targets))[:0]
	clear(w.active)
	clear(w.hasTarget)
	clear(w.constraints)
	clear(w.hasConstraint)
	clear(w.origPos)
	clear(w.solvedPos)
	clear(w.boneLen)
	clear(w.animDir)
	clear(w.propSum)
	clear(w.propCount)
	for i := range w.activeChildren {
		w.activeChildren[i] = w.activeChildren[i][:0]
	}
	w.activeRoots = w.activeRoots[:0]
	active, hasTarget, targetIdx := w.active, w.hasTarget, w.targetIdx
	activeTargets := w.activeTargets
	constraints, hasConstraint := w.constraints, w.hasConstraint
	origPos, solvedPos, boneLen, animDir := w.origPos, w.solvedPos, w.boneLen, w.animDir
	activeChildren, activeRoots := w.activeChildren, w.activeRoots
	propSum, propCount := w.propSum, w.propCount
	for i := range targetIdx {
		targetIdx[i] = -1
	}

	for _, tgt := range targets {
		endIdx := skel.BoneIndex(tgt.Bone)
		if endIdx < 0 {
			return FullBodyIKResult{}, fmt.Errorf("animgraph: unknown effector bone %q", tgt.Bone)
		}
		stopRoot := -1
		if tgt.ChainRoot != "" {
			stopRoot = skel.BoneIndex(tgt.ChainRoot)
			if stopRoot < 0 {
				return FullBodyIKResult{}, fmt.Errorf("animgraph: unknown chain root bone %q", tgt.ChainRoot)
			}
		}
		w := tgt.Weight
		if w <= 0 {
			w = 1
		}
		w = clamp01(w)
		tCopy := tgt
		tCopy.Weight = w

		ti := len(activeTargets)
		activeTargets = append(activeTargets, tCopy)
		hasTarget[endIdx] = true
		targetIdx[endIdx] = ti

		cur := endIdx
		for cur >= 0 {
			active[cur] = true
			if cur == stopRoot {
				break
			}
			cur = skel.parent[cur]
		}
	}

	for _, c := range cfg.Constraints {
		idx := skel.BoneIndex(c.Bone)
		if idx >= 0 {
			constraints[idx] = c
			hasConstraint[idx] = true
		}
	}

	// Capture initial animated positions, segment lengths, and directions.
	for _, b := range skel.order {
		origPos[b] = worldPosFromMat(pose.world[b])
		solvedPos[b] = origPos[b]
		if p := skel.parent[b]; p >= 0 && active[b] && active[p] {
			d := vecSub3(origPos[b], origPos[p])
			l := vecLen3(d)
			boneLen[b] = l
			if l > 1e-9 {
				animDir[b] = vecScale3(d, 1/l)
			} else {
				animDir[b] = [3]float64{0, 1, 0}
			}
		}
	}

	// Build active children lists in deterministic order.
	for _, b := range skel.order {
		if !active[b] {
			continue
		}
		for _, ch := range skel.children[b] {
			if active[ch] {
				activeChildren[b] = append(activeChildren[b], ch)
			}
		}
	}

	// Identify active roots (active bones whose parent is < 0 or inactive).
	for _, b := range skel.order {
		if !active[b] {
			continue
		}
		p := skel.parent[b]
		if p < 0 || !active[p] {
			activeRoots = append(activeRoots, b)
		}
	}

	res := FullBodyIKResult{}
	for iter := 0; iter < maxIter; iter++ {
		// 1. Backward pass (reverse topological order: leaves -> roots).
		for i := range propSum {
			propSum[i] = [3]float64{}
			propCount[i] = 0
		}
		for k := len(skel.order) - 1; k >= 0; k-- {
			b := skel.order[k]
			if !active[b] {
				continue
			}
			if hasTarget[b] {
				tgt := activeTargets[targetIdx[b]]
				pos := vecLerp3(solvedPos[b], tgt.Position, tgt.Weight)
				if propCount[b] > 0 {
					// Intermediate bone that is also an effector: blend child centroid with effector target.
					centroid := vecScale3(propSum[b], 1/propCount[b])
					solvedPos[b] = vecLerp3(centroid, pos, tgt.Weight)
				} else {
					solvedPos[b] = pos
				}
			} else if propCount[b] > 0 {
				solvedPos[b] = vecScale3(propSum[b], 1/propCount[b])
			}

			p := skel.parent[b]
			if p >= 0 && active[p] {
				l := boneLen[b]
				if l > 1e-9 {
					dir := vecSub3(solvedPos[p], solvedPos[b])
					dLen := vecLen3(dir)
					var prop [3]float64
					if dLen > 1e-9 {
						prop = vecAdd3(solvedPos[b], vecScale3(dir, l/dLen))
					} else {
						prop = vecSub3(solvedPos[b], vecScale3(animDir[b], l))
					}
					propSum[p] = vecAdd3(propSum[p], prop)
					propCount[p] += 1
				}
			}
		}

		// 2. Forward pass (topological order: roots -> leaves).
		for _, r := range activeRoots {
			if cfg.MaxRootOffset <= 0 {
				solvedPos[r] = origPos[r]
			} else {
				off := vecSub3(solvedPos[r], origPos[r])
				oLen := vecLen3(off)
				if oLen > cfg.MaxRootOffset && oLen > 1e-9 {
					solvedPos[r] = vecAdd3(origPos[r], vecScale3(off, cfg.MaxRootOffset/oLen))
				}
			}
		}
		for _, b := range skel.order {
			if !active[b] {
				continue
			}
			children := activeChildren[b]
			if len(children) > 1 {
				// Fork bone (e.g., hips or chest): children are rigidly attached in
				// b's local frame, so fit one rigid rotation for b and place every
				// active child rigidly to keep bone offsets physically realizable.
				qFork := fitForkRotation(b, children, origPos, solvedPos, boneLen, hasConstraint[b], constraints[b])
				for _, ch := range children {
					origOff := vecSub3(origPos[ch], origPos[b])
					solvedPos[ch] = vecAdd3(solvedPos[b], quatRotate(qFork, origOff))
				}
				continue
			}
			if len(children) == 1 {
				ch := children[0]
				l := boneLen[ch]
				if l <= 1e-9 {
					solvedPos[ch] = solvedPos[b]
					continue
				}
				dir := vecSub3(solvedPos[ch], solvedPos[b])
				dLen := vecLen3(dir)
				var uDir [3]float64
				if dLen > 1e-9 {
					uDir = vecScale3(dir, 1/dLen)
				} else {
					uDir = animDir[ch]
				}
				if hasConstraint[ch] {
					uDir = applyFABRIKDirectionConstraint(uDir, animDir[ch], constraints[ch])
				}
				solvedPos[ch] = vecAdd3(solvedPos[b], vecScale3(uDir, l))
			}
		}

		// Measure max effector error.
		maxErr := 0.0
		for _, tgt := range activeTargets {
			idx := skel.BoneIndex(tgt.Bone)
			err := float64(vecLen3(vecSub3(tgt.Position, solvedPos[idx])) * tgt.Weight)
			if err > maxErr {
				maxErr = err
			}
		}
		res.Iterations = iter + 1
		res.MaxError = maxErr
		if maxErr <= tol {
			res.Converged = true
			break
		}
	}

	// Reconstruct local rotations (and root translation if MaxRootOffset > 0)
	// in topological order.
	for _, b := range skel.order {
		if !active[b] {
			continue
		}
		p := skel.parent[b]
		if (p < 0 || !active[p]) && cfg.MaxRootOffset > 0 {
			deltaRoot := vecSub3(solvedPos[b], origPos[b])
			pose.localT[b] = vecAdd3(pose.localT[b], deltaRoot)
			pose.RecomputeWorldFrom(b)
		}

		children := activeChildren[b]
		if len(children) > 1 {
			curPos := w.curPos
			curPos[b] = worldPosFromMat(pose.world[b])
			for _, ch := range children {
				curPos[ch] = worldPosFromMat(pose.world[ch])
			}
			deltaW := fitForkRotation(b, children, curPos, solvedPos, boneLen, false, BoneConstraint{})
			newW := quatNormalize(quatMul(deltaW, pose.worldRot[b]))
			parentRot := quatIdentity
			if p >= 0 {
				parentRot = pose.worldRot[p]
			} else if pose.hasRoot {
				parentRot = pose.rootQuat
			}
			pose.localR[b] = quatNormalize(quatMul(quatConj(parentRot), newW))
			pose.RecomputeWorldFrom(b)
		} else if len(children) == 1 {
			ch := children[0]
			if boneLen[ch] > 1e-9 {
				curP := worldPosFromMat(pose.world[b])
				curCh := worldPosFromMat(pose.world[ch])
				oldD := vecUnit(vecSub3(curCh, curP))
				newD := vecUnit(vecSub3(solvedPos[ch], curP))
				if vecLen3(oldD) > 1e-6 && vecLen3(newD) > 1e-6 {
					deltaW := quatFromTo(oldD, newD, 1)
					newW := quatNormalize(quatMul(deltaW, pose.worldRot[b]))
					parentRot := quatIdentity
					if p >= 0 {
						parentRot = pose.worldRot[p]
					} else if pose.hasRoot {
						parentRot = pose.rootQuat
					}
					pose.localR[b] = quatNormalize(quatMul(quatConj(parentRot), newW))
					pose.RecomputeWorldFrom(b)
				}
			}
		}

		if hasTarget[b] {
			tgt := activeTargets[targetIdx[b]]
			if tgt.HasRotation {
				parentRot := quatIdentity
				if p >= 0 {
					parentRot = pose.worldRot[p]
				} else if pose.hasRoot {
					parentRot = pose.rootQuat
				}
				solvedLocal := quatNormalize(quatMul(quatConj(parentRot), quatNormalize(tgt.Rotation)))
				pose.localR[b] = quatSlerpKeys(pose.localR[b], solvedLocal, tgt.Weight)
				pose.RecomputeWorldFrom(b)
			}
		}
	}
	return res, nil
}

func fitForkRotation(b int, children []int, origPos, solvedPos [][3]float64, boneLen []float64, hasCons bool, cons BoneConstraint) [4]float64 {
	// Iterative Wahba/Kabsch step over active child directions.
	q := quatIdentity
	for pass := 0; pass < 8; pass++ {
		var rotAxis [3]float64
		count := 0
		for _, ch := range children {
			if boneLen[ch] <= 1e-9 {
				continue
			}
			a := vecUnit(quatRotate(q, vecSub3(origPos[ch], origPos[b])))
			t := vecUnit(vecSub3(solvedPos[ch], solvedPos[b]))
			rotAxis = vecAdd3(rotAxis, vecCross3(a, t))
			count++
		}
		if count == 0 {
			break
		}
		rotAxis = vecScale3(rotAxis, 1/float64(count))
		ang := vecLen3(rotAxis)
		if ang < 1e-7 {
			break
		}
		dq := quatAxisAngle(vecScale3(rotAxis, 1/ang), math.Min(ang, 0.5))
		q = quatNormalize(quatMul(dq, q))
	}
	if hasCons {
		if cons.Stiffness > 0 {
			q = quatSlerpKeys(q, quatIdentity, clamp01(cons.Stiffness))
		}
		if cons.MaxSwing > 0 {
			ang := quatAngle(q)
			if ang > cons.MaxSwing {
				q = quatScaleAngle(q, cons.MaxSwing)
			}
		}
	}
	return q
}

func applyFABRIKDirectionConstraint(dir, refDir [3]float64, c BoneConstraint) [3]float64 {
	if c.Stiffness > 0 {
		s := clamp01(c.Stiffness)
		dir = vecUnit(vecLerp3(dir, refDir, s))
	}
	if c.HasHinge && vecLen3(c.HingeAxis) > 1e-6 {
		ax := vecUnit(c.HingeAxis)
		proj := vecSub3(dir, vecScale3(ax, vecDot3(dir, ax)))
		if vecLen3(proj) > 1e-6 {
			dir = vecUnit(proj)
		} else {
			dir = refDir
		}
	}
	if c.MaxSwing > 0 {
		dot := math.Max(-1, math.Min(1, vecDot3(dir, refDir)))
		ang := det.Acos(dot)
		if ang > c.MaxSwing && ang > 1e-6 {
			q := quatFromTo(refDir, dir, c.MaxSwing/ang)
			dir = vecUnit(quatRotate(q, refDir))
		}
	}
	return dir
}

func worldPosFromMat(m [16]float64) [3]float64 {
	return [3]float64{m[12], m[13], m[14]}
}

func vecAdd3(a, b [3]float64) [3]float64 {
	return [3]float64{a[0] + b[0], a[1] + b[1], a[2] + b[2]}
}

func vecSub3(a, b [3]float64) [3]float64 {
	return [3]float64{a[0] - b[0], a[1] - b[1], a[2] - b[2]}
}

func vecScale3(a [3]float64, s float64) [3]float64 {
	return [3]float64{float64(a[0] * s), float64(a[1] * s), float64(a[2] * s)}
}

func vecDot3(a, b [3]float64) float64 {
	return float64(a[0]*b[0]) + float64(a[1]*b[1]) + float64(a[2]*b[2])
}

func vecCross3(a, b [3]float64) [3]float64 {
	return [3]float64{
		float64(a[1]*b[2]) - float64(a[2]*b[1]),
		float64(a[2]*b[0]) - float64(a[0]*b[2]),
		float64(a[0]*b[1]) - float64(a[1]*b[0]),
	}
}

func vecLen3(a [3]float64) float64 {
	return math.Sqrt(vecDot3(a, a))
}

func vecLerp3(a, b [3]float64, t float64) [3]float64 {
	return [3]float64{
		a[0] + float64((b[0]-a[0])*t),
		a[1] + float64((b[1]-a[1])*t),
		a[2] + float64((b[2]-a[2])*t),
	}
}
