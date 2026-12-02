//gosx:deterministic

package animgraph

import (
	"errors"
	"fmt"
	"math"
	"strings"

	"m31labs.dev/gosx/det"
)

// TrackProperty selects which local transform component a BoneChannel drives.
type TrackProperty uint8

const (
	TrackTranslation TrackProperty = iota
	TrackRotation
	TrackScale
)

// BoneDef describes one bone in a Skeleton's rest hierarchy.
type BoneDef struct {
	Name        string
	Parent      int
	Translation [3]float64
	Rotation    [4]float64
	Scale       [3]float64
}

// BoneChannel holds keyframe animation data for a single bone property in Go
// FK evaluation.
type BoneChannel struct {
	Bone          string
	Property      TrackProperty
	Interpolation string
	Times         []float64
	Values        []float64
}

// SkeletonClip holds bone animation channels for Go-side FK evaluation.
type SkeletonClip struct {
	Name     string
	Duration float64
	Channels []BoneChannel
}

// Skeleton is an immutable, topologically ordered bone hierarchy for
// deterministic Go-side FK and spring-bone simulation.
type Skeleton struct {
	names     []string
	nameIndex map[string]int
	parent    []int
	children  [][]int
	order     []int
	pos       []int
	end       []int
	isRoot    []bool
	restT     [][3]float64
	restR     [][4]float64
	restS     [][3]float64
	restWorld [][16]float64
}

// NewSkeleton validates bones and builds a deterministic topological hierarchy.
func NewSkeleton(bones []BoneDef) (*Skeleton, error) {
	n := len(bones)
	if n == 0 {
		return nil, errors.New("animgraph: skeleton has no bones")
	}
	s := &Skeleton{
		names:     make([]string, n),
		nameIndex: make(map[string]int, n),
		parent:    make([]int, n),
		children:  make([][]int, n),
		pos:       make([]int, n),
		end:       make([]int, n),
		isRoot:    make([]bool, n),
		restT:     make([][3]float64, n),
		restR:     make([][4]float64, n),
		restS:     make([][3]float64, n),
		restWorld: make([][16]float64, n),
	}
	for i, b := range bones {
		if b.Name != "" {
			if _, dup := s.nameIndex[b.Name]; dup {
				return nil, fmt.Errorf("animgraph: duplicate bone %q", b.Name)
			}
			s.nameIndex[b.Name] = i
		}
		if b.Parent < -1 || b.Parent >= n || b.Parent == i {
			return nil, fmt.Errorf("animgraph: bone %d (%q) has invalid parent %d", i, b.Name, b.Parent)
		}
		if !finite3(b.Translation) || !finite4(b.Rotation) || !finite3(b.Scale) {
			return nil, fmt.Errorf("animgraph: bone %d (%q) has non-finite rest TRS", i, b.Name)
		}
		s.names[i] = b.Name
		s.parent[i] = b.Parent
		s.restT[i] = b.Translation
		r := b.Rotation
		if r == [4]float64{} {
			r = [4]float64{0, 0, 0, 1}
		} else {
			r = quatNormalize(r)
		}
		s.restR[i] = r
		sc := b.Scale
		if sc == [3]float64{} {
			sc = [3]float64{1, 1, 1}
		}
		s.restS[i] = sc
		if b.Parent >= 0 {
			s.children[b.Parent] = append(s.children[b.Parent], i)
		} else {
			s.isRoot[i] = true
		}
		s.pos[i] = -1
	}

	// Build deterministic DFS preorder in declaration order and detect cycles.
	state := make([]uint8, n) // 0=unvisited, 1=visiting, 2=done
	s.order = make([]int, 0, n)
	var visit func(idx int) error
	visit = func(idx int) error {
		if state[idx] == 1 {
			return fmt.Errorf("animgraph: cycle in skeleton at bone %d (%q)", idx, s.names[idx])
		}
		if state[idx] == 2 {
			return nil
		}
		state[idx] = 1
		at := len(s.order)
		s.pos[idx] = at
		s.order = append(s.order, idx)
		for _, ch := range s.children[idx] {
			if err := visit(ch); err != nil {
				return err
			}
		}
		s.end[idx] = len(s.order)
		state[idx] = 2
		return nil
	}
	for i := 0; i < n; i++ {
		if s.parent[i] < 0 {
			if err := visit(i); err != nil {
				return nil, err
			}
		}
	}
	if len(s.order) != n {
		// Unreached nodes indicate a disconnected cycle.
		for i := 0; i < n; i++ {
			if state[i] == 0 {
				return nil, fmt.Errorf("animgraph: cycle in skeleton at bone %d (%q)", i, s.names[i])
			}
		}
	}
	for _, b := range s.order {
		local := trsToMat4(s.restT[b], s.restR[b], s.restS[b])
		if p := s.parent[b]; p >= 0 {
			s.restWorld[b] = mat4Mul(s.restWorld[p], local)
		} else {
			s.restWorld[b] = local
		}
	}
	return s, nil
}

// Len returns the number of bones in the skeleton.
func (s *Skeleton) Len() int { return len(s.names) }

// BoneIndex returns the index of a named bone, or -1 if not found.
func (s *Skeleton) BoneIndex(name string) int {
	if s == nil {
		return -1
	}
	if idx, ok := s.nameIndex[name]; ok {
		return idx
	}
	return -1
}

// BoneName returns the name of bone index, or "" if out of range.
func (s *Skeleton) BoneName(index int) string {
	if s == nil || index < 0 || index >= len(s.names) {
		return ""
	}
	return s.names[index]
}

// Parent returns the parent bone index, or -1 for root bones.
func (s *Skeleton) Parent(index int) int {
	if s == nil || index < 0 || index >= len(s.parent) {
		return -1
	}
	return s.parent[index]
}

// Children returns a copy of the child bone indices in declaration order.
func (s *Skeleton) Children(index int) []int {
	if s == nil || index < 0 || index >= len(s.children) {
		return nil
	}
	return append([]int(nil), s.children[index]...)
}

// RestLocal returns the bone's rest local translation, rotation, and scale.
func (s *Skeleton) RestLocal(index int) (t [3]float64, r [4]float64, sc [3]float64) {
	if s == nil || index < 0 || index >= len(s.restT) {
		return t, [4]float64{0, 0, 0, 1}, [3]float64{1, 1, 1}
	}
	return s.restT[index], s.restR[index], s.restS[index]
}

// RestWorldMatrix returns the bone's rest world-space 4x4 matrix (column-major).
func (s *Skeleton) RestWorldMatrix(index int) [16]float64 {
	if s == nil || index < 0 || index >= len(s.restWorld) {
		return mat4Identity()
	}
	return s.restWorld[index]
}

// WorldPose holds evaluated local and world-space bone transforms for a
// Skeleton. Create once with NewWorldPose and reuse with EvalWorldPoseInto for
// zero-allocation evaluation.
type WorldPose struct {
	skel     *Skeleton
	localT   [][3]float64
	localR   [][4]float64
	localS   [][3]float64
	flags    []uint8
	world    [][16]float64
	worldRot [][4]float64
	hasRoot  bool
	rootMat  [16]float64
	rootQuat [4]float64

	// Preallocated scratch buffers for layer blending.
	lt     [][3]float64
	lr     [][4]float64
	ls     [][3]float64
	lw     [][3]float64
	lflags []uint8
	maskW  []float64
	refT   [][3]float64
	refR   [][4]float64
	refS   [][3]float64
}

// NewWorldPose allocates a WorldPose sized for skel, initialized to rest pose.
func NewWorldPose(skel *Skeleton) *WorldPose {
	if skel == nil {
		return &WorldPose{}
	}
	n := len(skel.names)
	p := &WorldPose{
		skel:     skel,
		localT:   make([][3]float64, n),
		localR:   make([][4]float64, n),
		localS:   make([][3]float64, n),
		flags:    make([]uint8, n),
		world:    make([][16]float64, n),
		worldRot: make([][4]float64, n),
		rootMat:  mat4Identity(),
		rootQuat: [4]float64{0, 0, 0, 1},
		lt:       make([][3]float64, n),
		lr:       make([][4]float64, n),
		ls:       make([][3]float64, n),
		lw:       make([][3]float64, n),
		lflags:   make([]uint8, n),
		maskW:    make([]float64, n),
		refT:     make([][3]float64, n),
		refR:     make([][4]float64, n),
		refS:     make([][3]float64, n),
	}
	p.resetToRest()
	p.RecomputeWorld()
	return p
}

func (p *WorldPose) resetToRest() {
	copy(p.localT, p.skel.restT)
	copy(p.localR, p.skel.restR)
	copy(p.localS, p.skel.restS)
	clear(p.flags)
}

// EvalWorldPose evaluates authoritative world bone transforms for skel from the
// current state of in and clips. If in is nil, the rest pose is evaluated.
func EvalWorldPose(skel *Skeleton, in *Instance, clips []SkeletonClip) *WorldPose {
	p := NewWorldPose(skel)
	_ = EvalWorldPoseInto(p, skel, in, clips)
	return p
}

// EvalWorldPoseInto evaluates authoritative world bone transforms into dst,
// reusing its buffers without heap allocations.
func EvalWorldPoseInto(dst *WorldPose, skel *Skeleton, in *Instance, clips []SkeletonClip) error {
	if dst == nil || skel == nil {
		return errors.New("animgraph: EvalWorldPoseInto requires non-nil pose and skeleton")
	}
	if dst.skel != skel {
		*dst = *NewWorldPose(skel)
	}
	dst.resetToRest()
	dst.hasRoot = false
	dst.rootMat = mat4Identity()
	dst.rootQuat = [4]float64{0, 0, 0, 1}

	if in != nil {
		func() {
			in.mu.RLock()
			defer in.mu.RUnlock()
			n := len(skel.names)
			for li := range in.layers {
				ls := &in.layers[li]
				lw := clamp01(float64(ls.weight * in.lod.layerScale[li]))
				if lw <= 0 || ls.sampleCount == 0 {
					continue
				}
				ld := &in.prog.layers[li]
				hasMask := ld.mask >= 0
				if hasMask {
					fkResolveMask(skel, &in.prog.masks[ld.mask], dst.maskW)
				}
				hasRefPose := false
				if ld.additive && ld.refClip >= 0 {
					refClip := findSkeletonClip(clips, in.prog.clips[ld.refClip].name)
					if refClip != nil {
						fkEvalRefPose(skel, refClip, ld.refTime, dst.refT, dst.refR, dst.refS)
						hasRefPose = true
					}
				}
				clear(dst.lflags)
				for si := 0; si < ls.sampleCount; si++ {
					s := &ls.samples[si]
					if !(s.Weight > 0) {
						continue
					}
					clipName := in.prog.clips[s.Clip].name
					sc := findSkeletonClip(clips, clipName)
					if sc == nil {
						continue
					}
					t := fkSampleTime(s.Time, sc.Duration, s.Loop)
					for ci := range sc.Channels {
						ch := &sc.Channels[ci]
						bone := skel.BoneIndex(ch.Bone)
						if bone < 0 {
							continue
						}
						if in.prog.keepProportions && ch.Property == TrackTranslation && !skel.isRoot[bone] {
							continue
						}
						var val [4]float64
						if !fkEvalChannel(ch, t, &val) {
							continue
						}
						if ld.additive {
							var ref [4]float64
							if hasRefPose {
								switch ch.Property {
								case TrackTranslation:
									ref = [4]float64{dst.refT[bone][0], dst.refT[bone][1], dst.refT[bone][2], 0}
								case TrackRotation:
									ref = dst.refR[bone]
								case TrackScale:
									ref = [4]float64{dst.refS[bone][0], dst.refS[bone][1], dst.refS[bone][2], 0}
								}
							} else {
								fkEvalChannel(ch, 0, &ref)
							}
							switch ch.Property {
							case TrackTranslation:
								val[0] -= ref[0]
								val[1] -= ref[1]
								val[2] -= ref[2]
							case TrackRotation:
								val = quatNormalize(quatMul(quatConj(quatNormalize(ref)), quatNormalize(val)))
							case TrackScale:
								for k := 0; k < 3; k++ {
									if ref[k] != 0 {
										val[k] /= ref[k]
									} else {
										val[k] = 1
									}
								}
							}
						}
						fkAccumulateLayer(dst, bone, ch.Property, val, s.Weight)
					}
				}
				fkApplyLayer(dst, n, lw, hasMask, ld.additive)
			}
			for i, name := range in.prog.boneScaleKeys {
				bone := skel.BoneIndex(name)
				if bone < 0 {
					continue
				}
				f := in.prog.boneScaleVals[i]
				dst.localS[bone][0] = float64(dst.localS[bone][0] * f)
				dst.localS[bone][1] = float64(dst.localS[bone][1] * f)
				dst.localS[bone][2] = float64(dst.localS[bone][2] * f)
				dst.flags[bone] |= 4
			}
			if in.hasRoot {
				dst.hasRoot = true
				dst.rootMat = poseToMat4(in.root)
				dst.rootQuat = quatAxisAngle([3]float64{0, 1, 0}, in.root.Yaw)
			}
		}()
	}
	dst.RecomputeWorld()
	return nil
}

// RecomputeWorld updates all bone world matrices and world rotations in
// topological order from localT, localR, localS.
func (p *WorldPose) RecomputeWorld() {
	if p == nil || p.skel == nil {
		return
	}
	for _, b := range p.skel.order {
		p.updateBoneWorld(b)
	}
}

// RecomputeWorldFrom updates world matrices and world rotations for the subtree
// rooted at bone (inclusive).
func (p *WorldPose) RecomputeWorldFrom(bone int) {
	if p == nil || p.skel == nil || bone < 0 || bone >= len(p.skel.names) {
		return
	}
	from := p.skel.pos[bone]
	to := p.skel.end[bone]
	if from < 0 {
		return
	}
	for k := from; k < to; k++ {
		p.updateBoneWorld(p.skel.order[k])
	}
}

func (p *WorldPose) updateBoneWorld(b int) {
	local := trsToMat4(p.localT[b], p.localR[b], p.localS[b])
	parent := p.skel.parent[b]
	if parent >= 0 {
		p.world[b] = mat4Mul(p.world[parent], local)
		p.worldRot[b] = quatNormalize(quatMul(p.worldRot[parent], p.localR[b]))
	} else if p.hasRoot {
		p.world[b] = mat4Mul(p.rootMat, local)
		p.worldRot[b] = quatNormalize(quatMul(p.rootQuat, p.localR[b]))
	} else {
		p.world[b] = local
		p.worldRot[b] = p.localR[b]
	}
}

// BoneWorldMatrix returns the world-space 4x4 transform matrix (column-major)
// of the named bone.
func (p *WorldPose) BoneWorldMatrix(bone string) ([16]float64, bool) {
	if p == nil || p.skel == nil {
		return mat4Identity(), false
	}
	idx := p.skel.BoneIndex(bone)
	return p.BoneWorldMatrixByIndex(idx)
}

// BoneWorldMatrix returns the world-space 4x4 transform matrix (column-major)
// of the named bone from pose.
func BoneWorldMatrix(pose *WorldPose, bone string) ([16]float64, bool) {
	return pose.BoneWorldMatrix(bone)
}

// BoneWorldMatrixByIndex returns the world-space 4x4 matrix of bone index.
func (p *WorldPose) BoneWorldMatrixByIndex(index int) ([16]float64, bool) {
	if p == nil || index < 0 || index >= len(p.world) {
		return mat4Identity(), false
	}
	return p.world[index], true
}

// BoneWorldPosition returns the world-space position of the named bone.
func (p *WorldPose) BoneWorldPosition(bone string) ([3]float64, bool) {
	m, ok := p.BoneWorldMatrix(bone)
	if !ok {
		return [3]float64{}, false
	}
	return [3]float64{m[12], m[13], m[14]}, true
}

// BoneWorldRotation returns the world-space unit quaternion [x, y, z, w] of
// the named bone.
func (p *WorldPose) BoneWorldRotation(bone string) ([4]float64, bool) {
	if p == nil || p.skel == nil {
		return [4]float64{0, 0, 0, 1}, false
	}
	idx := p.skel.BoneIndex(bone)
	if idx < 0 || idx >= len(p.worldRot) {
		return [4]float64{0, 0, 0, 1}, false
	}
	return p.worldRot[idx], true
}

// SetLocalRotation sets a bone's local rotation quaternion and normalizes it.
func (p *WorldPose) SetLocalRotation(index int, q [4]float64) {
	if p == nil || index < 0 || index >= len(p.localR) {
		return
	}
	p.localR[index] = quatNormalize(q)
	p.flags[index] |= 2
}

func findSkeletonClip(clips []SkeletonClip, name string) *SkeletonClip {
	for i := range clips {
		if clips[i].Name == name {
			return &clips[i]
		}
	}
	for i := range clips {
		cn := clips[i].Name
		if bar := strings.LastIndexByte(cn, '|'); bar >= 0 && cn[bar+1:] == name {
			return &clips[i]
		}
	}
	return nil
}

func fkSampleTime(time, duration float64, loop bool) float64 {
	if !(time > 0) || !(duration > 0) {
		return 0
	}
	if loop {
		return math.Mod(time, duration)
	}
	if time > duration {
		return duration
	}
	return time
}

func fkResolveMask(skel *Skeleton, m *maskDef, out []float64) {
	clear(out)
	for _, name := range m.include {
		idx := skel.BoneIndex(name)
		if idx < 0 || skel.pos[idx] < 0 {
			continue
		}
		for k := skel.pos[idx]; k < skel.end[idx]; k++ {
			out[skel.order[k]] = 1
		}
	}
	for _, name := range m.exclude {
		idx := skel.BoneIndex(name)
		if idx < 0 || skel.pos[idx] < 0 {
			continue
		}
		for k := skel.pos[idx]; k < skel.end[idx]; k++ {
			out[skel.order[k]] = 0
		}
	}
	for i, name := range m.weightKeys {
		if idx := skel.BoneIndex(name); idx >= 0 {
			out[idx] = m.weightVals[i]
		}
	}
}

func fkEvalRefPose(skel *Skeleton, clip *SkeletonClip, refTime float64, tOut [][3]float64, rOut [][4]float64, sOut [][3]float64) {
	copy(tOut, skel.restT)
	copy(rOut, skel.restR)
	copy(sOut, skel.restS)
	t := fkSampleTime(refTime, clip.Duration, false)
	for ci := range clip.Channels {
		ch := &clip.Channels[ci]
		bone := skel.BoneIndex(ch.Bone)
		if bone < 0 {
			continue
		}
		var val [4]float64
		if !fkEvalChannel(ch, t, &val) {
			continue
		}
		switch ch.Property {
		case TrackTranslation:
			tOut[bone] = [3]float64{val[0], val[1], val[2]}
		case TrackRotation:
			rOut[bone] = val
		case TrackScale:
			sOut[bone] = [3]float64{val[0], val[1], val[2]}
		}
	}
}

func fkEvalChannel(ch *BoneChannel, t float64, out *[4]float64) bool {
	times := ch.Times
	values := ch.Values
	if len(times) == 0 {
		return false
	}
	width := 3
	if ch.Property == TrackRotation {
		width = 4
	}
	cubic := ch.Interpolation == "CUBICSPLINE"
	stride, off := width, 0
	if cubic {
		stride, off = width*3, width
	}
	if len(values) < len(times)*stride {
		return false
	}
	last := len(times) - 1
	if last < 1 || t <= times[0] {
		for k := 0; k < width; k++ {
			out[k] = values[off+k]
		}
		if width == 4 {
			*out = quatNormalize(*out)
		}
		return true
	}
	if t >= times[last] {
		start := last*stride + off
		for k := 0; k < width; k++ {
			out[k] = values[start+k]
		}
		if width == 4 {
			*out = quatNormalize(*out)
		}
		return true
	}
	lo, hi := 0, last
	for hi-lo > 1 {
		mid := (lo + hi) / 2
		if times[mid] <= t {
			lo = mid
		} else {
			hi = mid
		}
	}
	s0 := lo*stride + off
	if ch.Interpolation == "STEP" {
		for k := 0; k < width; k++ {
			out[k] = values[s0+k]
		}
		if width == 4 {
			*out = quatNormalize(*out)
		}
		return true
	}
	dt := times[hi] - times[lo]
	u := 0.0
	if dt > 0 {
		u = (t - times[lo]) / dt
	}
	s1 := hi*stride + off
	if cubic {
		u2 := float64(u * u)
		u3 := float64(u2 * u)
		h00 := float64(2*u3) - float64(3*u2) + 1
		h10 := u3 - float64(2*u2) + u
		h01 := float64(-2*u3) + float64(3*u2)
		h11 := u3 - u2
		m0 := lo*stride + 2*width
		m1 := hi * stride
		for k := 0; k < width; k++ {
			t0 := float64(values[m0+k] * dt)
			t1 := float64(values[m1+k] * dt)
			out[k] = float64(h00*values[s0+k]) + float64(h10*t0) + float64(h01*values[s1+k]) + float64(h11*t1)
		}
		if width == 4 {
			*out = quatNormalize(*out)
		}
		return true
	}
	if width == 4 {
		a := [4]float64{values[s0], values[s0+1], values[s0+2], values[s0+3]}
		b := [4]float64{values[s1], values[s1+1], values[s1+2], values[s1+3]}
		*out = quatSlerpKeys(a, b, u)
		return true
	}
	for k := 0; k < width; k++ {
		out[k] = values[s0+k] + float64((values[s1+k]-values[s0+k])*u)
	}
	return true
}

func fkAccumulateLayer(dst *WorldPose, bone int, prop TrackProperty, v [4]float64, w float64) {
	bit := uint8(1) << prop
	if dst.lflags[bone]&bit == 0 {
		dst.lflags[bone] |= bit
		dst.lw[bone][prop] = w
		switch prop {
		case TrackTranslation:
			dst.lt[bone] = [3]float64{v[0], v[1], v[2]}
		case TrackRotation:
			dst.lr[bone] = quatNormalize(v)
		case TrackScale:
			dst.ls[bone] = [3]float64{v[0], v[1], v[2]}
		}
		return
	}
	total := dst.lw[bone][prop] + w
	tw := w / total
	dst.lw[bone][prop] = total
	switch prop {
	case TrackTranslation:
		for k := 0; k < 3; k++ {
			dst.lt[bone][k] += float64((v[k] - dst.lt[bone][k]) * tw)
		}
	case TrackRotation:
		dst.lr[bone] = quatNlerp(dst.lr[bone], v, tw)
	case TrackScale:
		for k := 0; k < 3; k++ {
			dst.ls[bone][k] += float64((v[k] - dst.ls[bone][k]) * tw)
		}
	}
}

func fkApplyLayer(dst *WorldPose, n int, lw float64, hasMask, additive bool) {
	for b := 0; b < n; b++ {
		f := dst.lflags[b]
		if f == 0 {
			continue
		}
		w := lw
		if hasMask {
			w = float64(lw * dst.maskW[b])
		}
		if !(w > 0) {
			continue
		}
		if additive {
			if f&1 != 0 {
				for k := 0; k < 3; k++ {
					dst.localT[b][k] += float64(dst.lt[b][k] * w)
				}
			}
			if f&2 != 0 {
				q := quatNormalize(dst.lr[b])
				if w < 1 {
					q = quatNlerp(quatIdentity, q, w)
				}
				dst.localR[b] = quatNormalize(quatMul(dst.localR[b], q))
			}
			if f&4 != 0 {
				for k := 0; k < 3; k++ {
					dst.localS[b][k] = float64(dst.localS[b][k] * (1 + float64((dst.ls[b][k]-1)*w)))
				}
			}
		} else if w >= 1 {
			if f&1 != 0 {
				dst.localT[b] = dst.lt[b]
			}
			if f&2 != 0 {
				dst.localR[b] = quatNormalize(dst.lr[b])
			}
			if f&4 != 0 {
				dst.localS[b] = dst.ls[b]
			}
		} else {
			if f&1 != 0 {
				for k := 0; k < 3; k++ {
					dst.localT[b][k] += float64((dst.lt[b][k] - dst.localT[b][k]) * w)
				}
			}
			if f&2 != 0 {
				dst.localR[b] = quatNlerp(dst.localR[b], dst.lr[b], w)
			}
			if f&4 != 0 {
				for k := 0; k < 3; k++ {
					dst.localS[b][k] += float64((dst.ls[b][k] - dst.localS[b][k]) * w)
				}
			}
		}
		dst.flags[b] |= f
	}
}

func quatNlerp(a, b [4]float64, t float64) [4]float64 {
	a = quatNormalize(a)
	b = quatNormalize(b)
	dot := float64(a[0]*b[0]) + float64(a[1]*b[1]) + float64(a[2]*b[2]) + float64(a[3]*b[3])
	if dot < 0 {
		b = [4]float64{-b[0], -b[1], -b[2], -b[3]}
	}
	return quatNormalize([4]float64{
		a[0] + float64((b[0]-a[0])*t),
		a[1] + float64((b[1]-a[1])*t),
		a[2] + float64((b[2]-a[2])*t),
		a[3] + float64((b[3]-a[3])*t),
	})
}

func mat4Identity() [16]float64 {
	return [16]float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}
}

func poseToMat4(p Pose) [16]float64 {
	s, c := det.Sincos(p.Yaw)
	return [16]float64{
		c, 0, -s, 0,
		0, 1, 0, 0,
		s, 0, c, 0,
		p.X, p.Y, p.Z, 1,
	}
}

func trsToMat4(t [3]float64, r [4]float64, s [3]float64) [16]float64 {
	x, y, z, w := r[0], r[1], r[2], r[3]
	x2, y2, z2 := x+x, y+y, z+z
	xx, xy, xz := float64(x*x2), float64(x*y2), float64(x*z2)
	yy, yz, zz := float64(y*y2), float64(y*z2), float64(z*z2)
	wx, wy, wz := float64(w*x2), float64(w*y2), float64(w*z2)
	sx, sy, sz := s[0], s[1], s[2]
	return [16]float64{
		float64((1 - (yy + zz)) * sx), float64((xy + wz) * sx), float64((xz - wy) * sx), 0,
		float64((xy - wz) * sy), float64((1 - (xx + zz)) * sy), float64((yz + wx) * sy), 0,
		float64((xz + wy) * sz), float64((yz - wx) * sz), float64((1 - (xx + yy)) * sz), 0,
		t[0], t[1], t[2], 1,
	}
}

func mat4Mul(a, b [16]float64) [16]float64 {
	var out [16]float64
	for c := 0; c < 4; c++ {
		b0, b1, b2, b3 := b[c*4], b[c*4+1], b[c*4+2], b[c*4+3]
		out[c*4] = float64(a[0]*b0) + float64(a[4]*b1) + float64(a[8]*b2) + float64(a[12]*b3)
		out[c*4+1] = float64(a[1]*b0) + float64(a[5]*b1) + float64(a[9]*b2) + float64(a[13]*b3)
		out[c*4+2] = float64(a[2]*b0) + float64(a[6]*b1) + float64(a[10]*b2) + float64(a[14]*b3)
		out[c*4+3] = float64(a[3]*b0) + float64(a[7]*b1) + float64(a[11]*b2) + float64(a[15]*b3)
	}
	return out
}

func finite4(v [4]float64) bool { return finite(v[0]) && finite(v[1]) && finite(v[2]) && finite(v[3]) }
