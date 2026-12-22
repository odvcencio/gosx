package animgraph

import (
	"encoding/binary"
	"errors"
	"math"
	"unicode/utf8"
	"unsafe"
)

// FrameMagic opens every animation graph frame.
const FrameMagic = "GSA2"

// FrameEncoder writes animation graph frames. It reuses its buffers, so
// steady-state encoding does not allocate. It is not safe for concurrent use,
// and the bytes Encode returns are valid only until the next call.
//
// Wire format, little-endian:
//
//	"GSA2"
//	u16 clip name count, then each name as u16 length + UTF-8 bytes
//	u16 model count, then per model:
//	    u16 length + UTF-8 model ID
//	    u32 rig hash (Program.RigHash; 0 means no rig)
//	    f32 seconds since this model's previous frame (drives smoothing)
//	    u8  flags: bits 0-1 joint detail level (LODLevel.Detail),
//	        bit 2 root placement follows, bit 3 placement only,
//	        bit 5 morph weights follow (omitted when the program has none)
//	    [f32 x3 root position, f32 root yaw]  (flags bit 2)
//	    With flags bit 3 the model's entry ends here: the renderer keeps
//	    the model's last pose and only moves it.
//	    u8  layer count, then per layer:
//	        f32 layer weight
//	        u8  sample count, then per sample (11 bytes):
//	            u16 clip name index, f32 time, f32 weight, u8 flags (bit 0 loop)
//	    u8  IK count, then per chain:
//	        u8 chain index, u8 flags (bit 0 target, 1 pole, 2 ground,
//	        3 bone of another model, 4 palm aim, 5 solve after bone overrides, 6 capsule fraction/radius), f32 weight
//	        [f32 x3 target] [f32 x3 pole] [f32 height, f32 x3 normal]
//	        [u16 model index in this frame, u8 HumanoidBones index, f32 x3 offset]
//	        [f32 x3 palm normal, f32 palm weight]  (flags bit 4; the weight
//	        is EndWeight x the chain weight); [u8 capsule from, u8 capsule to, f32 capsule fraction, f32 capsule radius]
//	    u8  look-at count, then per chain:
//	        u8 chain index, f32 weight, f32 x3 target
//	    [u16 morph node count, then per morph node:
//	        u16 node name index (0xffff = default/all morphed nodes),
//	        u16 weight count, weight count x f32 weight]  (flags bit 5)
type FrameEncoder struct {
	out    []byte
	names  []string
	seen   map[string]struct{}
	locked []*Instance
}

// EncodeFrame encodes one frame with a fresh encoder.
func EncodeFrame(models ...*Instance) ([]byte, error) {
	return new(FrameEncoder).Encode(models...)
}

// Encode writes one frame naming every instance, in order. Instance IDs must
// be unique and nonempty.
func (e *FrameEncoder) Encode(models ...*Instance) ([]byte, error) {
	if len(models) > math.MaxUint16 {
		return nil, errors.New("animgraph: frame has too many models")
	}
	e.locked = e.locked[:0]
	for _, in := range models {
		if in == nil {
			return nil, errors.New("animgraph: nil instance")
		}
		e.locked = append(e.locked, in)
	}
	// Lock distinct instances in deterministic pointer order to prevent deadlocks
	// when concurrent encoders share overlapping model sets.
	for i := 1; i < len(e.locked); i++ {
		cur := e.locked[i]
		cp := uintptr(unsafe.Pointer(cur))
		j := i - 1
		for j >= 0 && uintptr(unsafe.Pointer(e.locked[j])) > cp {
			e.locked[j+1] = e.locked[j]
			j--
		}
		e.locked[j+1] = cur
	}
	unique := 0
	for i := 0; i < len(e.locked); i++ {
		if unique == 0 || e.locked[i] != e.locked[unique-1] {
			e.locked[unique] = e.locked[i]
			e.locked[unique].mu.Lock()
			unique++
		}
	}
	defer func() {
		for i := unique - 1; i >= 0; i-- {
			e.locked[i].mu.Unlock()
		}
	}()
	if e.seen == nil {
		e.seen = make(map[string]struct{}, len(models))
	} else {
		clear(e.seen)
	}
	e.names = e.names[:0]
	size := 8
	for _, in := range models {
		if in.id == "" || len(in.id) > math.MaxUint16 || !utf8.ValidString(in.id) {
			return nil, errors.New("animgraph: instance needs a bounded nonempty UTF-8 model ID")
		}
		if _, dup := e.seen[in.id]; dup {
			return nil, errors.New("animgraph: duplicate model ID in frame")
		}
		e.seen[in.id] = struct{}{}
		size += 2 + len(in.id) + 4 + 4 + 4
		if in.hasRoot {
			size += 16
		}
		if in.springEpoch != 0 {
			size += 4
		}
		if in.placementOnly() {
			continue
		}
		for li := range in.layers {
			ls := &in.layers[li]
			size += 5 + ls.sampleCount*11
			for i := 0; i < ls.sampleCount; i++ {
				name := in.prog.clips[ls.samples[i].Clip].name
				if e.nameIndex(name) < 0 {
					if len(name) > math.MaxUint16 {
						return nil, errors.New("animgraph: clip name exceeds frame length field")
					}
					if len(e.names) >= 0x8000 {
						return nil, errors.New("animgraph: frame has too many clip names")
					}
					e.names = append(e.names, name)
					size += 2 + len(name)
				}
			}
		}
		size += len(in.ik)*(6+12+12+16+15+16+10) + len(in.look)*17
		if len(in.morphs) > 0 {
			if len(in.morphs) > math.MaxUint16 {
				return nil, errors.New("animgraph: frame has too many morph nodes")
			}
			size += 2
			for mi := range in.morphs {
				nodeName := in.prog.morphNodes[mi].node
				if nodeName != "" && e.nameIndex(nodeName) < 0 {
					if len(nodeName) > math.MaxUint16 {
						return nil, errors.New("animgraph: morph node name exceeds frame length field")
					}
					if len(e.names) >= 0x8000 {
						return nil, errors.New("animgraph: frame has too many names")
					}
					e.names = append(e.names, nodeName)
					size += 2 + len(nodeName)
				}
				if len(in.morphs[mi].weights) > math.MaxUint16 {
					return nil, errors.New("animgraph: morph weight count exceeds frame length field")
				}
				size += 4 + len(in.morphs[mi].weights)*4
			}
		}
		if len(in.poseOverrides) > 0 {
			size += 1
			for oi := range in.poseOverrides {
				boneName := in.poseOverrides[oi].Bone
				if e.nameIndex(boneName) < 0 {
					if len(boneName) > math.MaxUint16 {
						return nil, errors.New("animgraph: bone override name exceeds frame length field")
					}
					if len(e.names) >= 0x8000 {
						return nil, errors.New("animgraph: frame has too many bone override names")
					}
					e.names = append(e.names, boneName)
					size += 2 + len(boneName)
				}
				size += 7 + 12 + 16
			}
		}
	}
	if cap(e.out) < size {
		e.out = make([]byte, 0, size)
	}
	out := append(e.out[:0], FrameMagic...)
	out = binary.LittleEndian.AppendUint16(out, uint16(len(e.names)))
	for _, name := range e.names {
		out = binary.LittleEndian.AppendUint16(out, uint16(len(name)))
		out = append(out, name...)
	}
	out = binary.LittleEndian.AppendUint16(out, uint16(len(models)))
	for _, in := range models {
		out = e.appendModel(out, in, models)
	}
	e.out = out
	return out, nil
}

// modelIndex finds an instance in the frame. The variadic slice is passed
// down rather than stored, so it stays on the caller's stack.
func modelIndex(models []*Instance, in *Instance) int {
	for i, m := range models {
		if m == in {
			return i
		}
	}
	return -1
}

func (e *FrameEncoder) appendModel(out []byte, in *Instance, models []*Instance) []byte {
	out = binary.LittleEndian.AppendUint16(out, uint16(len(in.id)))
	out = append(out, in.id...)
	out = binary.LittleEndian.AppendUint32(out, in.prog.rigHash)
	flags := in.lod.detail & 3
	if in.hasRoot {
		flags |= frameFlagRoot
	}
	if in.springEpoch != 0 {
		flags |= frameFlagSpringEpoch
	}
	if in.placementOnly() {
		// The pose is not due this frame. Keep the time since the last pose
		// for the frame that does carry one.
		out = appendF32(out, 0)
		out = append(out, flags|frameFlagPlacementOnly)
		if in.hasRoot {
			out = appendRoot(out, in.root)
		}
		if in.springEpoch != 0 {
			out = binary.LittleEndian.AppendUint32(out, in.springEpoch)
			in.sentSpringEpoch = in.springEpoch
		}
		return out
	}
	out = appendF32(out, in.sinceEncode)
	in.sinceEncode = 0
	if len(in.morphs) > 0 {
		flags |= frameFlagMorphWeights
	}
	if len(in.poseOverrides) > 0 {
		flags |= frameFlagBoneOverrides
	}
	out = append(out, flags)
	if in.hasRoot {
		out = appendRoot(out, in.root)
	}
	if in.springEpoch != 0 {
		out = binary.LittleEndian.AppendUint32(out, in.springEpoch)
		in.sentSpringEpoch = in.springEpoch
	}
	out = append(out, byte(len(in.layers)))
	for li := range in.layers {
		ls := &in.layers[li]
		out = appendF32(out, float64(ls.weight*in.lod.layerScale[li]))
		out = append(out, byte(ls.sampleCount))
		for i := 0; i < ls.sampleCount; i++ {
			s := &ls.samples[i]
			out = binary.LittleEndian.AppendUint16(out, uint16(e.nameIndex(in.prog.clips[s.Clip].name)))
			out = appendF32(out, s.Time)
			out = appendF32(out, s.Weight)
			if s.Loop {
				out = append(out, 1)
			} else {
				out = append(out, 0)
			}
		}
	}
	countAt := len(out)
	out = append(out, 0)
	count := 0
	for chain := range in.ik {
		ik := &in.ik[chain]
		w := in.ikWeightLocked(chain)
		other := -1
		if ik.BoneTarget != nil {
			other = modelIndex(models, ik.BoneTarget)
		}
		capsule := other >= 0 && !ik.HasTarget && !ik.HasGround && ik.CapsuleRadius > 0
		if (w <= 0 && !(capsule && ik.Weight == 0 && in.lod.ik > 0)) || !(ik.HasTarget || ik.HasGround || other >= 0) {
			continue
		}
		var flags byte
		if other >= 0 {
			flags |= 8
		}
		if ik.HasTarget {
			flags |= 1
		}
		if ik.HasPole {
			flags |= 2
		}
		if ik.HasGround {
			flags |= 4
		}
		if ik.HasEnd && in.prog.ik[chain].palm {
			flags |= 16
		}
		if ik.AfterOverrides && len(in.poseOverrides) > 0 && !ik.HasGround && ((other >= 0 && !ik.HasTarget) || (ik.HasTarget && ik.BoneTarget == nil)) {
			flags |= 32
		}
		if capsule {
			flags |= 64
		}
		out = append(out, byte(chain), flags)
		out = appendF32(out, w)
		if ik.HasTarget {
			out = appendVec3(out, ik.Target)
		}
		if ik.HasPole {
			out = appendVec3(out, ik.Pole)
		}
		if ik.HasGround {
			out = appendF32(out, ik.GroundHeight)
			out = appendVec3(out, ik.GroundNormal)
		}
		if other >= 0 {
			out = binary.LittleEndian.AppendUint16(out, uint16(other))
			out = append(out, byte(ik.TargetBone))
			out = appendVec3(out, ik.TargetOffset)
		}
		if flags&16 != 0 {
			out = appendVec3(out, ik.EndNormal)
			out = appendF32(out, float64(ik.EndWeight*w))
		}
		if flags&64 != 0 {
			out = append(out, byte(ik.CapsuleFrom), byte(ik.CapsuleTo))
			out = appendF32(out, ik.CapsuleFraction)
			out = appendF32(out, ik.CapsuleRadius)
		}
		count++
	}
	out[countAt] = byte(count)
	countAt = len(out)
	out = append(out, 0)
	count = 0
	for chain := range in.look {
		look := &in.look[chain]
		if look.Weight <= 0 {
			continue
		}
		out = append(out, byte(chain))
		out = appendF32(out, look.Weight)
		out = appendVec3(out, look.Target)
		count++
	}
	out[countAt] = byte(count)
	if len(in.morphs) > 0 {
		out = binary.LittleEndian.AppendUint16(out, uint16(len(in.morphs)))
		for mi := range in.morphs {
			ref := uint16(0xffff)
			if name := in.prog.morphNodes[mi].node; name != "" {
				ref = uint16(e.nameIndex(name))
			}
			out = binary.LittleEndian.AppendUint16(out, ref)
			w := in.morphs[mi].weights
			out = binary.LittleEndian.AppendUint16(out, uint16(len(w)))
			for _, val := range w {
				out = appendF32(out, val)
			}
		}
	}
	if len(in.poseOverrides) > 0 {
		n := len(in.poseOverrides)
		if n > MaxBonePoseOverrides {
			n = MaxBonePoseOverrides
		}
		out = append(out, byte(n))
		for oi := 0; oi < n; oi++ {
			o := &in.poseOverrides[oi]
			out = binary.LittleEndian.AppendUint16(out, uint16(e.nameIndex(o.Bone)))
			var opFlags byte
			if o.HasTranslation {
				opFlags |= 1
			}
			if o.HasRotation {
				opFlags |= 2
			}
			if o.WorldSpace {
				opFlags |= 4
			}
			out = append(out, opFlags)
			out = appendF32(out, o.Weight)
			if o.HasTranslation {
				out = appendVec3(out, o.Translation)
			}
			if o.HasRotation {
				out = appendF32(out, o.Rotation[0])
				out = appendF32(out, o.Rotation[1])
				out = appendF32(out, o.Rotation[2])
				out = appendF32(out, o.Rotation[3])
			}
		}
	}
	return out
}

// Model flag bits above the joint detail level.
const (
	frameFlagRoot          = 1 << 2
	frameFlagPlacementOnly = 1 << 3
	frameFlagBoneOverrides = 1 << 4
	frameFlagMorphWeights  = 1 << 5
	frameFlagSpringEpoch   = 1 << 6
)

// placementOnly reports whether this frame sends the instance's root alone:
// a level-of-detail schedule held its pose this frame and it has a root to
// keep moving.
func (in *Instance) placementOnly() bool {
	return in.lod.hold && in.hasRoot && len(in.poseOverrides) == 0 && in.springEpoch == in.sentSpringEpoch
}

func appendRoot(out []byte, p Pose) []byte {
	return appendF32(appendF32(appendF32(appendF32(out, p.X), p.Y), p.Z), p.Yaw)
}

func (e *FrameEncoder) nameIndex(name string) int {
	for i, candidate := range e.names {
		if candidate == name {
			return i
		}
	}
	return -1
}

func appendF32(out []byte, v float64) []byte {
	return binary.LittleEndian.AppendUint32(out, math.Float32bits(float32(v)))
}

func appendVec3(out []byte, v [3]float64) []byte {
	return appendF32(appendF32(appendF32(out, v[0]), v[1]), v[2])
}

// Feedback is what the renderer measured on the pose it drew for an instance
// during the last Dispatch. Positions are in world space.
type Feedback struct {
	// Valid is true after the renderer posed the model at least once.
	Valid bool
	// RigHash is the rig the renderer applied; 0 means it did not know it.
	RigHash uint32
	// Chains and Looks count the entries below.
	Chains, Looks int
	// Animated is each IK chain's end-bone position before IK: the point to
	// raycast below for SetGround. Solved is the position after IK. Target
	// is the position the chain reached for (a bone target resolved from the
	// other model's pose), or Animated when it had none.
	Animated, Solved, Target [MaxIK][3]float64
	// LookPivot and LookForward are each look-at pivot's position and forward
	// direction after solving.
	LookPivot, LookForward [MaxLookAt][3]float64
	// Root is the world position of the model's root bone.
	Root [3]float64
	// EvalMicros is the renderer's CPU time to evaluate this model, in
	// microseconds.
	EvalMicros float64

	// mid holds world-space mid-joint positions for pose-overridden models.
	mid     [MaxIK][3]float64
	midMask uint32
}

// Feedback returns a snapshot of the renderer's last report for this instance.
func (in *Instance) Feedback() *Feedback {
	in.mu.RLock()
	cp := in.feedback
	in.mu.RUnlock()
	return &cp
}

// AnimatedEnd returns a chain's pre-IK end-bone position, if reported.
func (f *Feedback) AnimatedEnd(chain int) ([3]float64, bool) {
	if !f.Valid || chain < 0 || chain >= f.Chains {
		return [3]float64{}, false
	}
	return f.Animated[chain], true
}

// SolvedMid returns a chain's world-space mid-joint position, if reported.
func (f *Feedback) SolvedMid(chain int) ([3]float64, bool) {
	if f == nil || !f.Valid || chain < 0 || chain >= f.Chains || chain >= MaxIK || f.midMask&(uint32(1)<<uint(chain)) == 0 {
		return [3]float64{}, false
	}
	return f.mid[chain], true
}

// DecodeFeedback fills f from the renderer's feedback layout:
//
//	[rig hash, chain count N, look count M,
//	 N x (animated xyz, solved xyz, target xyz), M x (pivot xyz, forward xyz),
//	 root xyz, eval microseconds]
//
// Pose-overridden models may append an optional tail after eval microseconds:
//
//	[validity mask, N x (world-space mid-joint xyz)]
//
// The tail is read only when complete; ordinary and legacy frames are unchanged.
//
// It reports false and leaves f invalid when vals is too short.
func (f *Feedback) DecodeFeedback(vals []float64) bool {
	*f = Feedback{}
	if len(vals) < 3 {
		return false
	}
	n, m := int(vals[1]), int(vals[2])
	if n < 0 || n > MaxIK || m < 0 || m > MaxLookAt || len(vals) < 3+9*n+6*m+4 {
		return false
	}
	f.RigHash = uint32(vals[0])
	f.Chains, f.Looks = n, m
	at := 3
	for i := 0; i < n; i++ {
		copy(f.Animated[i][:], vals[at:at+3])
		copy(f.Solved[i][:], vals[at+3:at+6])
		copy(f.Target[i][:], vals[at+6:at+9])
		at += 9
	}
	for i := 0; i < m; i++ {
		copy(f.LookPivot[i][:], vals[at:at+3])
		copy(f.LookForward[i][:], vals[at+3:at+6])
		at += 6
	}
	copy(f.Root[:], vals[at:at+3])
	f.EvalMicros = vals[at+3]
	if n > 0 && len(vals) == at+4+1+3*n {
		maskValue := vals[at+4]
		maxMask := (uint64(1) << uint(n)) - 1
		if maskValue >= 1 && maskValue <= float64(maxMask) && maskValue == math.Trunc(maskValue) {
			mask := uint32(maskValue)
			midAt := at + 5
			for i := 0; i < n; i++ {
				bit := uint32(1) << uint(i)
				if mask&bit != 0 {
					mid := [3]float64{vals[midAt], vals[midAt+1], vals[midAt+2]}
					if finite3(mid) {
						f.mid[i] = mid
						f.midMask |= bit
					}
				}
				midAt += 3
			}
		}
	}
	f.Valid = true
	return true
}
