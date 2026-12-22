package animgraph

import (
	"math"
	"sync"
)

// EventKind tells a FiredEvent apart: a clip notify, or a state change.
type EventKind uint8

const (
	// Notify is a clip Event crossed during Step.
	Notify EventKind = iota
	// Enter fires when a transition starts toward a state.
	Enter
	// Exit fires when a state stops contributing to its layer.
	Exit
)

// FiredEvent is one event raised by Step.
type FiredEvent struct {
	Kind EventKind
	// Name is the clip event name for Notify, and the state name for Enter
	// and Exit.
	Name  string
	Layer int
	State string
	// Clip is the clip that crossed the event time (Notify only).
	Clip string
	// Weight is the clip's blend weight in its layer when the event fired, so
	// game code can scale a footstep's volume during a crossfade.
	Weight float64
}

// Sample is one clip the renderer samples for a layer: Clip indexes the
// program's clips in declaration order, Time is in seconds.
type Sample struct {
	Clip   int
	Time   float64
	Weight float64
	Loop   bool
}

// StateInfo reports the current (newest) state of a layer.
type StateInfo struct {
	Name string
	// Normalized is the total normalized time: 2.5 means halfway through the
	// third loop.
	Normalized float64
	// InTransition is true while a crossfade into this state runs.
	InTransition bool
	// Progress is the crossfade progress in [0, 1]; 1 when not fading.
	Progress float64
}

// IKInput is the per-frame input for one two-bone chain. Positions and
// normals are in world space.
type IKInput struct {
	Weight    float64
	Target    [3]float64
	HasTarget bool
	// AfterOverrides solves a point target or a bone target on another
	// character after per-bone pose overrides, rather than before them. This
	// applies only when the frame has overrides and the chain has no ground target.
	AfterOverrides bool
	// BoneTarget, when set, makes the chain reach a bone of another
	// character (TargetBone indexes HumanoidBones) plus TargetOffset in that
	// bone's frame. The renderer resolves it from the other character's pose
	// in the same frame, so both must go in one Dispatch.
	BoneTarget   *Instance
	TargetBone   int
	TargetOffset [3]float64
	Pole         [3]float64
	HasPole      bool
	GroundHeight float64
	GroundNormal [3]float64
	HasGround    bool
	// EndNormal is the unit world direction the End bone's palm should face,
	// EndWeight in [0, 1] how far to turn it, and HasEnd whether the aim is
	// on. Only chains that declare a PalmAxis take it.
	EndNormal [3]float64
	EndWeight float64
	HasEnd    bool
	// CapsuleFrom and CapsuleTo are canonical humanoid bone indices. The
	// capsule ends at CapsuleFraction along the segment from From to To.
	// CapsuleRadius is in world units; zero disables the capsule.
	CapsuleFrom     int
	CapsuleTo       int
	CapsuleFraction float64
	CapsuleRadius   float64
}

// LookInput is the per-frame input for one look-at chain.
type LookInput struct {
	Weight float64
	Target [3]float64
}

type stateInst struct {
	state      int
	phase      float64
	prev       float64
	from       float64
	weight     float64
	speedScale float64
	fresh      bool
	w          []float64
}

type layerState struct {
	stack         [maxActiveStates]stateInst
	n             int
	fading        bool
	fadeElapsed   float64
	fadeDuration  float64
	interruptible bool
	samples       [MaxLayerSamples]Sample
	sampleCount   int
	weight        float64
	playing       float64
	runtimeWeight float64
	// sampled is true while SetLayerSamples owns this layer's samples.
	sampled bool
}

type morphState struct {
	weights []float64
	has     bool
}

// Instance is one character's animation state. Public methods, FrameEncoder,
// and FK evaluation synchronize via mu so concurrent evaluation and stepping
// are race-free. Step does not allocate once the event buffer has grown to its
// peak size.
type Instance struct {
	mu        sync.RWMutex
	prog      *Program
	id        string
	params    []float64
	layers    []layerState
	events    []FiredEvent
	curves    []float64
	curveAcc  []float64
	curveHas  []bool
	morphs    []morphState
	morphAcc  []float64
	morphHas  []bool
	morphTmp  []float64
	ik        []IKInput
	look      []LookInput
	dt        float64
	steps     uint64
	feedback  Feedback
	rigOnPage bool
	actions   []actionState
	lod       lodState
	// sinceEncode is the time stepped since this instance was last encoded:
	// the frame dt the renderer uses for smoothing, also across frames that
	// LOD skips.
	sinceEncode float64
	// root is the model placement sent with each frame while hasRoot is set.
	root            Pose
	hasRoot         bool
	rootDelta       [4]float32
	poseOverrides   []BonePoseOverride
	springEpoch     uint32
	sentSpringEpoch uint32
}

// New creates an Instance for the Scene3D model with the given ID. The model
// must be declared with scene.Model.ClipSampled set.
func (p *Program) New(modelID string) *Instance {
	in := &Instance{
		prog:     p,
		id:       modelID,
		params:   make([]float64, len(p.params)),
		layers:   make([]layerState, len(p.layers)),
		events:   make([]FiredEvent, 0, 16),
		curves:   make([]float64, len(p.curveNames)),
		curveAcc: make([]float64, len(p.curveNames)),
		curveHas: make([]bool, len(p.curveNames)),
		ik:       make([]IKInput, len(p.ik)),
		look:     make([]LookInput, len(p.look)),
		actions:  make([]actionState, len(p.layers)),
	}
	if len(p.morphNodes) > 0 {
		totalTargets := 0
		maxTargets := 0
		for i := range p.morphNodes {
			c := p.morphNodes[i].targetCount
			totalTargets += c
			if c > maxTargets {
				maxTargets = c
			}
		}
		in.morphs = make([]morphState, len(p.morphNodes))
		backing := make([]float64, totalTargets)
		off := 0
		for i := range p.morphNodes {
			c := p.morphNodes[i].targetCount
			in.morphs[i].weights = backing[off : off+c : off+c]
			off += c
		}
		in.morphAcc = make([]float64, totalTargets)
		in.morphHas = make([]bool, len(p.morphNodes))
		in.morphTmp = make([]float64, maxTargets)
	}
	in.lod = newLODState(len(p.layers))
	points := p.maxPoints
	if points < 1 {
		points = 1
	}
	for li := range in.layers {
		backing := make([]float64, maxActiveStates*points)
		in.layers[li].runtimeWeight = 1
		for k := range in.layers[li].stack {
			in.layers[li].stack[k].w = backing[k*points : (k+1)*points : (k+1)*points]
		}
	}
	for i := range in.ik {
		in.ik[i].GroundNormal = [3]float64{0, 1, 0}
	}
	in.Reset()
	return in
}

// ID returns the model ID this instance poses.
func (in *Instance) ID() string { return in.id }

// Program returns the compiled graph this instance runs.
func (in *Instance) Program() *Program { return in.prog }

// Reset restores parameter defaults, enters each layer's entry state at time
// zero, and clears events. Sampled layers return to their state machines. IK
// inputs, layer weights and the root placement are kept.
func (in *Instance) Reset() {
	in.mu.Lock()
	defer in.mu.Unlock()
	for i, param := range in.prog.params {
		in.params[i] = param.Default
		if param.Kind != Float && param.Default != 0 {
			in.params[i] = 1
		}
	}
	for li := range in.layers {
		ls := &in.layers[li]
		ls.n = 0
		ls.fading = false
		ls.sampleCount = 0
		ls.sampled = false
		in.actions[li] = actionState{}
		in.push(li, in.prog.layers[li].machine.entry, 0)
		ls.stack[0].weight = 1
		in.buildSamples(li)
	}
	in.events = in.events[:0]
	in.rootDelta = [4]float32{}
	in.updateCurves()
	in.updateMorphs()
}

// SetFloat sets a parameter by name. Unknown names are ignored.
func (in *Instance) SetFloat(name string, v float64) { in.SetFloatID(in.prog.ParamID(name), v) }

// SetBool sets a Bool or Trigger parameter by name.
func (in *Instance) SetBool(name string, v bool) { in.SetBoolID(in.prog.ParamID(name), v) }

// SetTrigger sets a Trigger parameter. The first transition that tests it
// resets it.
func (in *Instance) SetTrigger(name string) { in.SetBoolID(in.prog.ParamID(name), true) }

// ResetTrigger clears a Trigger parameter that no transition consumed.
func (in *Instance) ResetTrigger(name string) { in.SetBoolID(in.prog.ParamID(name), false) }

// SetFloatID sets a parameter by ParamID. Non-finite values are ignored.
func (in *Instance) SetFloatID(id int, v float64) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if id < 0 || id >= len(in.params) || !finite(v) {
		return
	}
	if in.prog.params[id].Kind != Float {
		if v != 0 {
			v = 1
		}
	}
	in.params[id] = v
}

// SetBoolID sets a Bool or Trigger parameter by ParamID.
func (in *Instance) SetBoolID(id int, v bool) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if id < 0 || id >= len(in.params) {
		return
	}
	if v {
		in.params[id] = 1
	} else {
		in.params[id] = 0
	}
}

// Float returns a parameter value by name (Bool and Trigger read 0 or 1).
func (in *Instance) Float(name string) float64 {
	in.mu.RLock()
	defer in.mu.RUnlock()
	if id := in.prog.ParamID(name); id >= 0 {
		return in.params[id]
	}
	return 0
}

// SetLayerWeight scales a layer at run time, clamped to [0, 1].
func (in *Instance) SetLayerWeight(layer int, w float64) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if layer < 0 || layer >= len(in.layers) || !finite(w) {
		return
	}
	in.layers[layer].runtimeWeight = clamp01(w)
}

// LayerWeight returns the effective weight the renderer applies to a layer
// after the last Step: run-time weight, weight parameter, and the share of
// states that play a motion.
func (in *Instance) LayerWeight(layer int) float64 {
	in.mu.RLock()
	defer in.mu.RUnlock()
	if layer < 0 || layer >= len(in.layers) {
		return 0
	}
	return in.layers[layer].weight
}

// SetLayerSamples makes layer a sampled layer: the renderer samples exactly
// these clips at these times, blended by their relative weights, and the
// layer's state machine, actions and clip events stop. Use it when your
// simulation owns time (a replay you can scrub, rollback netcode): the pose
// is then a function of the samples you pass and nothing else.
//
// Sample.Clip is a Program.ClipID. Times must be finite and not negative; a
// time past the clip's end wraps when Sample.Loop is set and holds the last
// key otherwise. Weights must be finite and not negative. A layer takes at
// most MaxLayerSamples samples. It reports false and changes nothing when an
// argument is out of range. The samples are copied, and they stay in effect
// until the next call, ReleaseLayerSamples or Reset. Curves and IK weight
// curves follow the samples. SetLayerWeight and the layer's WeightParam still
// scale the layer.
func (in *Instance) SetLayerSamples(layer int, samples ...Sample) bool {
	in.mu.Lock()
	defer in.mu.Unlock()
	if layer < 0 || layer >= len(in.layers) || len(samples) > MaxLayerSamples {
		return false
	}
	for i := range samples {
		s := &samples[i]
		if s.Clip < 0 || s.Clip >= len(in.prog.clips) || !finite(s.Time) || s.Time < 0 || !finite(s.Weight) || s.Weight < 0 {
			return false
		}
	}
	ls := &in.layers[layer]
	ls.sampled = true
	ls.sampleCount = copy(ls.samples[:], samples)
	in.actions[layer] = actionState{}
	ls.weight = in.sampledWeight(layer)
	in.updateCurves()
	in.updateMorphs()
	return true
}

// ReleaseLayerSamples returns a sampled layer to its state machine, which
// resumes from the state it held before SetLayerSamples. It does nothing for
// a layer that is not sampled.
func (in *Instance) ReleaseLayerSamples(layer int) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if layer < 0 || layer >= len(in.layers) || !in.layers[layer].sampled {
		return
	}
	in.layers[layer].sampled = false
	in.buildSamples(layer)
	in.updateCurves()
	in.updateMorphs()
}

// LayerSampled reports whether SetLayerSamples owns a layer.
func (in *Instance) LayerSampled(layer int) bool {
	in.mu.RLock()
	defer in.mu.RUnlock()
	return layer >= 0 && layer < len(in.layers) && in.layers[layer].sampled
}

// sampledWeight is a sampled layer's weight: its run-time weight and weight
// parameter, or zero while it has no weighted sample.
func (in *Instance) sampledWeight(li int) float64 {
	ls := &in.layers[li]
	total := 0.0
	for i := 0; i < ls.sampleCount; i++ {
		total += ls.samples[i].Weight
	}
	if total <= 0 {
		ls.playing = 0
		return 0
	}
	ls.playing = 1
	return clamp01(in.layerScale(li))
}

// SetRoot places the model in the scene: every frame sent while a root is set
// carries this position and yaw, and the renderer moves the model and poses
// it in the same frame. It replaces the model's declared position and its
// rotation about +Y; rotation about the other axes and scale stay as
// declared. Non-finite values are ignored.
//
// Without a root the frame leaves the model where the scene put it, and you
// move it with scene commands. A level-of-detail schedule does not delay a
// root: pass every instance to Dispatch and the ones whose pose is not due
// send their placement alone.
func (in *Instance) SetRoot(p Pose) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if !finite(p.X) || !finite(p.Y) || !finite(p.Z) || !finite(p.Yaw) {
		return
	}
	in.root, in.hasRoot = p, true
}

// ClearRoot stops sending a placement. The model stays where the last frame
// put it.
func (in *Instance) ClearRoot() {
	in.mu.Lock()
	in.hasRoot = false
	in.mu.Unlock()
}

// Root returns the placement SetRoot stored, and whether one is set.
func (in *Instance) Root() (Pose, bool) {
	in.mu.RLock()
	defer in.mu.RUnlock()
	return in.root, in.hasRoot
}

// RootMotionDelta returns the blended model-space root motion delta (dx, dy,
// dz, dyaw) extracted during the most recent Step, handling clip loop
// wraparound cleanly.
func (in *Instance) RootMotionDelta() (dx, dy, dz, dyaw float32) {
	in.mu.RLock()
	defer in.mu.RUnlock()
	return in.rootDelta[0], in.rootDelta[1], in.rootDelta[2], in.rootDelta[3]
}

// Step advances every layer by dt seconds: crossfades, clip times, events,
// then at most one transition per layer. Negative or non-finite dt counts as
// zero.
func (in *Instance) Step(dt float64) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if !finite(dt) || dt < 0 {
		dt = 0
	}
	in.dt = dt
	in.sinceEncode += dt
	in.steps++
	in.events = in.events[:0]
	var rootAcc [4]float64
	for li := range in.layers {
		delta, hasDelta := in.stepLayer(li, dt)
		if hasDelta {
			lw := clamp01(in.layerScale(li))
			if in.prog.layers[li].additive {
				rootAcc[0] += float64(delta[0] * lw)
				rootAcc[1] += float64(delta[1] * lw)
				rootAcc[2] += float64(delta[2] * lw)
				rootAcc[3] += float64(delta[3] * lw)
			} else {
				rootAcc[0] += float64((delta[0] - rootAcc[0]) * lw)
				rootAcc[1] += float64((delta[1] - rootAcc[1]) * lw)
				rootAcc[2] += float64((delta[2] - rootAcc[2]) * lw)
				rootAcc[3] += float64((delta[3] - rootAcc[3]) * lw)
			}
		}
	}
	in.rootDelta = [4]float32{float32(rootAcc[0]), float32(rootAcc[1]), float32(rootAcc[2]), float32(rootAcc[3])}
	in.updateCurves()
	in.updateMorphs()
	in.advanceLOD(dt)
}

// Events returns a defensive copy of the events raised by the last Step.
func (in *Instance) Events() []FiredEvent {
	in.mu.RLock()
	defer in.mu.RUnlock()
	if len(in.events) == 0 {
		return nil
	}
	out := make([]FiredEvent, len(in.events))
	copy(out, in.events)
	return out
}

// State reports the newest state of a layer.
func (in *Instance) State(layer int) StateInfo {
	in.mu.RLock()
	defer in.mu.RUnlock()
	if layer < 0 || layer >= len(in.layers) {
		return StateInfo{}
	}
	ls := &in.layers[layer]
	top := &ls.stack[ls.n-1]
	info := StateInfo{
		Name:       in.prog.layers[layer].machine.states[top.state].name,
		Normalized: top.phase,
		Progress:   1,
	}
	if ls.fading {
		info.InTransition = true
		info.Progress = clamp01(ls.fadeElapsed / ls.fadeDuration)
	}
	return info
}

// Curve returns a blended curve value after the last Step, or 0.
func (in *Instance) Curve(name string) float64 {
	in.mu.RLock()
	defer in.mu.RUnlock()
	if index, ok := in.prog.curveIndex[name]; ok {
		return in.curves[index]
	}
	return 0
}

// MorphNodeCount returns the number of morphed nodes declared across the
// program's clips.
func (in *Instance) MorphNodeCount() int {
	in.mu.RLock()
	defer in.mu.RUnlock()
	return len(in.morphs)
}

// MorphWeights returns a newly allocated slice of the blended morph target
// weights for node after the last Step (or nil if node has no morph tracks).
// An empty node name returns the first morphed node when present.
func (in *Instance) MorphWeights(node string) []float64 {
	return in.MorphWeightsInto(node, nil)
}

// MorphWeightsInto writes the blended morph target weights for node into dst
// (reusing dst's backing array when large enough) and returns the slice.
func (in *Instance) MorphWeightsInto(node string, dst []float64) []float64 {
	in.mu.RLock()
	defer in.mu.RUnlock()
	idx := in.morphNodeSlot(node)
	if idx < 0 {
		return nil
	}
	src := in.morphs[idx].weights
	if cap(dst) < len(src) {
		dst = make([]float64, len(src))
	} else {
		dst = dst[:len(src)]
	}
	copy(dst, src)
	return dst
}

// MorphWeight returns the blended morph weight for node at target index, or 0.
func (in *Instance) MorphWeight(node string, target int) float64 {
	in.mu.RLock()
	defer in.mu.RUnlock()
	idx := in.morphNodeSlot(node)
	if idx < 0 || target < 0 || target >= len(in.morphs[idx].weights) {
		return 0
	}
	return in.morphs[idx].weights[target]
}

// MorphWeightByName returns the blended morph weight for a named morph target,
// or 0 if not declared.
func (in *Instance) MorphWeightByName(name string) float64 {
	in.mu.RLock()
	defer in.mu.RUnlock()
	ref, ok := in.prog.morphTargetName[name]
	if !ok || ref.nodeIndex < 0 || ref.nodeIndex >= len(in.morphs) {
		return 0
	}
	w := in.morphs[ref.nodeIndex].weights
	if ref.targetIndex < 0 || ref.targetIndex >= len(w) {
		return 0
	}
	return w[ref.targetIndex]
}

func (in *Instance) morphNodeSlot(node string) int {
	if len(in.morphs) == 0 {
		return -1
	}
	if idx, ok := in.prog.morphNodeIndex[node]; ok {
		return idx
	}
	if node == "" {
		return 0
	}
	return -1
}

// Samples returns a defensive copy of the clips the renderer will sample for
// a layer.
func (in *Instance) Samples(layer int) []Sample {
	in.mu.RLock()
	defer in.mu.RUnlock()
	if layer < 0 || layer >= len(in.layers) {
		return nil
	}
	ls := &in.layers[layer]
	if ls.sampleCount <= 0 {
		return nil
	}
	out := make([]Sample, ls.sampleCount)
	copy(out, ls.samples[:ls.sampleCount])
	return out
}

// SetIKWeight sets a chain's weight in [0, 1]; zero disables the chain.
func (in *Instance) SetIKWeight(chain int, w float64) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain >= 0 && chain < len(in.ik) && finite(w) {
		in.ik[chain].Weight = clamp01(w)
	}
}

// SetIKAfterOverrides makes a point target or a bone target on another
// character solve after bone overrides instead of before them. It has an effect
// only when the frame has bone overrides and the chain has no ground target.
func (in *Instance) SetIKAfterOverrides(chain int, on bool) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain >= 0 && chain < len(in.ik) {
		in.ik[chain].AfterOverrides = on
	}
}

// SetIKBoneCapsule configures a reach-clearance capsule on the current
// BoneTarget model. It runs from the canonical from bone to fraction along
// the segment toward the to bone; radius is in world units. A zero radius
// clears the option. Setting the reach weight to zero still excludes the capsule while IK LOD is enabled.
// It reports false for an invalid chain, bone, or value.
func (in *Instance) SetIKBoneCapsule(chain int, from, to string, fraction, radius float64) bool {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain < 0 || chain >= len(in.ik) || !finite(fraction) || fraction < 0 || fraction > 1 || !finite(radius) || radius < 0 {
		return false
	}
	ik := &in.ik[chain]
	if radius == 0 {
		ik.CapsuleFrom, ik.CapsuleTo = 0, 0
		ik.CapsuleFraction, ik.CapsuleRadius = 0, 0
		return true
	}
	radius32 := float32(radius)
	if !finite(float64(radius32)) || radius32 == 0 {
		return false
	}
	fromID, toID := HumanoidBoneID(from), HumanoidBoneID(to)
	if fromID < 0 || toID < 0 {
		return false
	}
	ik.CapsuleFrom, ik.CapsuleTo = fromID, toID
	ik.CapsuleFraction, ik.CapsuleRadius = fraction, radius
	return true
}

// SetIKTarget moves a chain's end bone toward a world position.
func (in *Instance) SetIKTarget(chain int, pos [3]float64) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain >= 0 && chain < len(in.ik) && finite3(pos) {
		in.ik[chain].Target, in.ik[chain].HasTarget = pos, true
	}
}

// ClearIKTarget stops target reaching for a chain, for a position or a
// bone target.
func (in *Instance) ClearIKTarget(chain int) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain >= 0 && chain < len(in.ik) {
		in.ik[chain].HasTarget = false
		in.ik[chain].BoneTarget = nil
	}
}

// SetIKTargetBone makes a chain reach a canonical bone of another character
// (for example a hand to the other's shoulder), offset in that bone's frame.
// Send both instances in the same Dispatch. It reports false for an unknown
// bone or chain.
func (in *Instance) SetIKTargetBone(chain int, other *Instance, bone string, offset [3]float64) bool {
	in.mu.Lock()
	defer in.mu.Unlock()
	index := HumanoidBoneID(bone)
	if chain < 0 || chain >= len(in.ik) || other == nil || other == in || index < 0 || !finite3(offset) {
		return false
	}
	ik := &in.ik[chain]
	ik.BoneTarget, ik.TargetBone, ik.TargetOffset = other, index, offset
	ik.HasTarget = false
	return true
}

// HumanoidBoneID returns a canonical bone's index in HumanoidBones, or -1.
func HumanoidBoneID(name string) int {
	for i, bone := range HumanoidBones {
		if bone == name {
			return i
		}
	}
	return -1
}

// SetIKPole sets the world position the knee or elbow bends toward. Without
// a pole the chain bends toward its animated mid bone.
func (in *Instance) SetIKPole(chain int, pos [3]float64) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain >= 0 && chain < len(in.ik) && finite3(pos) {
		in.ik[chain].Pole, in.ik[chain].HasPole = pos, true
	}
}

// ClearIKPole returns a chain to its animated bend direction.
func (in *Instance) ClearIKPole(chain int) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain >= 0 && chain < len(in.ik) {
		in.ik[chain].HasPole = false
	}
}

// SetIKEndNormal aims the End bone's palm at a world direction after the
// reach, with weight in [0, 1]. The direction need not be a unit vector; a
// zero-length one, or one that is not finite, is ignored. The chain must
// declare a PalmAxis and have a target (or ground or bone target) to reach,
// and the aim fades with the chain's own weight. Inside the limits the chain
// declares, the palm turns by the weight's share of the angle to the normal.
func (in *Instance) SetIKEndNormal(chain int, n [3]float64, w float64) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain < 0 || chain >= len(in.ik) || !in.prog.ik[chain].palm || !finite3(n) || !finite(w) {
		return
	}
	length := math.Sqrt(float64(n[0]*n[0]) + float64(n[1]*n[1]) + float64(n[2]*n[2]))
	if length < 1e-6 {
		return
	}
	ik := &in.ik[chain]
	ik.EndNormal = [3]float64{n[0] / length, n[1] / length, n[2] / length}
	ik.EndWeight, ik.HasEnd = clamp01(w), true
}

// ClearIKEnd stops the palm aim of a chain.
func (in *Instance) ClearIKEnd(chain int) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain >= 0 && chain < len(in.ik) {
		in.ik[chain].HasEnd = false
	}
}

// SetGround gives a foot chain the ground under its foot: a world height and
// a normal, typically from a downward raycast at Feedback().Animated(chain).
func (in *Instance) SetGround(chain int, height float64, normal [3]float64) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain < 0 || chain >= len(in.ik) || !finite(height) || !finite3(normal) {
		return
	}
	length := math.Sqrt(float64(normal[0]*normal[0]) + float64(normal[1]*normal[1]) + float64(normal[2]*normal[2]))
	if length < 1e-9 {
		normal, length = [3]float64{0, 1, 0}, 1
	}
	in.ik[chain].GroundHeight = height
	in.ik[chain].GroundNormal = [3]float64{normal[0] / length, normal[1] / length, normal[2] / length}
	in.ik[chain].HasGround = true
}

// ClearGround stops ground placement for a foot chain.
func (in *Instance) ClearGround(chain int) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain >= 0 && chain < len(in.ik) {
		in.ik[chain].HasGround = false
	}
}

// IK returns a chain's current input.
func (in *Instance) IK(chain int) IKInput {
	in.mu.RLock()
	defer in.mu.RUnlock()
	if chain >= 0 && chain < len(in.ik) {
		return in.ik[chain]
	}
	return IKInput{}
}

// IKWeight returns the weight sent for a chain: SetIKWeight times its weight
// curve, if it has one, times the level-of-detail IK fade.
func (in *Instance) IKWeight(chain int) float64 {
	in.mu.RLock()
	defer in.mu.RUnlock()
	return in.ikWeightLocked(chain)
}

func (in *Instance) ikWeightLocked(chain int) float64 {
	if chain < 0 || chain >= len(in.ik) {
		return 0
	}
	w := float64(in.ik[chain].Weight * in.lod.ik)
	if curve := in.prog.ik[chain].weightCurve; curve >= 0 {
		w = float64(w * clamp01(in.curves[curve]))
	}
	return w
}

// SetLookAt aims a look-at chain at a world position with weight in [0, 1].
func (in *Instance) SetLookAt(chain int, target [3]float64, weight float64) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if chain >= 0 && chain < len(in.look) && finite3(target) && finite(weight) {
		in.look[chain] = LookInput{Weight: clamp01(weight), Target: target}
	}
}

func (in *Instance) stepLayer(li int, dt float64) ([4]float64, bool) {
	ls := &in.layers[li]
	if ls.sampled {
		// The caller owns the samples; only the layer weight follows Step.
		ls.weight = in.sampledWeight(li)
		return [4]float64{}, false
	}
	machine := &in.prog.layers[li].machine
	if ls.fading {
		ls.fadeElapsed += dt
		if ls.fadeElapsed >= ls.fadeDuration-timeEpsilon {
			in.finishFade(li)
		}
	}
	for k := 0; k < ls.n; k++ {
		si := &ls.stack[k]
		sd := &machine.states[si.state]
		in.motionWeights(sd, si)
		si.prev = si.phase
		if d := in.effectiveDuration(sd, si); d > 0 {
			si.phase += float64(dt*in.stateSpeed(sd, si)) / d
		}
	}
	if leader := in.prog.layers[li].syncLayer; leader >= 0 {
		in.syncToLayer(li, leader)
	}
	in.updateStackWeights(ls)
	machineDelta, hasMachineRoot := in.layerMachineRootDelta(li)
	in.fireEvents(li)
	for k := 0; k < ls.n; k++ {
		ls.stack[k].fresh = false
	}
	if t := in.pickTransition(li); t != nil {
		in.startTransition(li, t)
		in.updateStackWeights(ls)
	}
	in.buildSamples(li)
	actDelta, actWeight, hasActRoot := in.advanceAction(li, dt)
	in.mergeAction(li)
	if !hasMachineRoot && !hasActRoot {
		return [4]float64{}, false
	}
	var out [4]float64
	invAct := 1.0 - actWeight
	for k := 0; k < 4; k++ {
		out[k] = float64(machineDelta[k]*invAct) + float64(actDelta[k]*actWeight)
	}
	return out, true
}

// syncToLayer gives this layer's playing states the normalized time of the
// leader layer's dominant state, so follower clips stay in phase with it.
func (in *Instance) syncToLayer(li, leader int) {
	ll := &in.layers[leader]
	lm := &in.prog.layers[leader].machine
	best := -1
	for k := 0; k < ll.n; k++ {
		if lm.states[ll.stack[k].state].kind == motionNone {
			continue
		}
		if best < 0 || ll.stack[k].weight >= ll.stack[best].weight {
			best = k
		}
	}
	if best < 0 {
		return
	}
	lead := &ll.stack[best]
	ls := &in.layers[li]
	for k := 0; k < ls.n; k++ {
		si := &ls.stack[k]
		if in.prog.layers[li].machine.states[si.state].kind == motionNone {
			continue
		}
		si.prev, si.phase = lead.prev, lead.phase
	}
}

// layerScale is a layer's run-time weight times its weight parameter.
func (in *Instance) layerScale(li int) float64 {
	w := in.layers[li].runtimeWeight
	if param := in.prog.layers[li].weightParam; param >= 0 {
		w = float64(w * clamp01(in.params[param]))
	}
	return w
}

func (in *Instance) push(li, state int, offset float64) *stateInst {
	ls := &in.layers[li]
	si := &ls.stack[ls.n]
	ls.n++
	si.state = state
	si.phase, si.prev = offset, offset
	si.from, si.weight = 0, 0
	si.speedScale = 1
	si.fresh = true
	for i := range si.w {
		si.w[i] = 0
	}
	in.motionWeights(&in.prog.layers[li].machine.states[state], si)
	return si
}

// remove drops stack entry k, keeping order. Entries are swapped, never
// copied, so each keeps its own weight buffer.
func (ls *layerState) remove(k int) {
	for i := k; i < ls.n-1; i++ {
		ls.stack[i], ls.stack[i+1] = ls.stack[i+1], ls.stack[i]
	}
	ls.n--
}

func (in *Instance) finishFade(li int) {
	ls := &in.layers[li]
	for ls.n > 1 {
		in.emitState(li, Exit, &ls.stack[0])
		ls.remove(0)
	}
	ls.fading = false
	ls.fadeElapsed, ls.fadeDuration = 0, 0
}

func (in *Instance) updateStackWeights(ls *layerState) {
	if ls.n == 0 {
		return
	}
	if !ls.fading {
		ls.stack[ls.n-1].weight = 1
		return
	}
	a := clamp01(ls.fadeElapsed / ls.fadeDuration)
	ls.stack[ls.n-1].weight = a
	for k := 0; k < ls.n-1; k++ {
		ls.stack[k].weight = float64(ls.stack[k].from * (1 - a))
	}
}

func (in *Instance) motionWeights(sd *stateDef, si *stateInst) {
	si.speedScale = 1
	switch sd.kind {
	case motionClip:
		si.w[0] = 1
	case motion1D:
		v := in.params[sd.param]
		n := len(sd.at)
		for i := 0; i < n; i++ {
			si.w[i] = 0
		}
		switch {
		case v <= sd.at[0]:
			si.w[0] = 1
		case v >= sd.at[n-1]:
			si.w[n-1] = 1
			if sd.scaleSpeed && sd.at[n-1] > 0 {
				si.speedScale = v / sd.at[n-1]
			}
		default:
			for i := 0; i < n-1; i++ {
				if v < sd.at[i+1] {
					t := (v - sd.at[i]) / (sd.at[i+1] - sd.at[i])
					si.w[i], si.w[i+1] = 1-t, t
					break
				}
			}
		}
	case motion2D:
		gradientBand(sd.px, sd.py, in.params[sd.param], in.params[sd.paramY], si.w[:len(sd.px)])
	}
}

// gradientBand writes gradient band interpolation weights (Johansen 2009,
// the cartesian form): for each point i, h_i = min over j != i of
// 1 - ((p - p_i) . (p_j - p_i)) / |p_j - p_i|^2, clamped at zero, then
// normalized. Weights are exact at every point and change smoothly between
// them.
func gradientBand(px, py []float64, x, y float64, out []float64) {
	n := len(px)
	if n == 1 {
		out[0] = 1
		return
	}
	sum := 0.0
	for i := 0; i < n; i++ {
		h := math.Inf(1)
		ax, ay := x-px[i], y-py[i]
		for j := 0; j < n; j++ {
			if i == j {
				continue
			}
			bx, by := px[j]-px[i], py[j]-py[i]
			v := 1 - (float64(ax*bx)+float64(ay*by))/(float64(bx*bx)+float64(by*by))
			if v < h {
				h = v
			}
		}
		if h < 0 {
			h = 0
		}
		out[i] = h
		sum += h
	}
	if sum <= 0 {
		best, bestDist := 0, math.Inf(1)
		for i := 0; i < n; i++ {
			out[i] = 0
			if d := float64((x-px[i])*(x-px[i])) + float64((y-py[i])*(y-py[i])); d < bestDist {
				best, bestDist = i, d
			}
		}
		out[best] = 1
		return
	}
	for i := 0; i < n; i++ {
		out[i] /= sum
	}
}

// effectiveDuration is the weight-averaged clip duration: the length of one
// normalized cycle of the state. A state without motion counts one second so
// exit times still read as seconds.
func (in *Instance) effectiveDuration(sd *stateDef, si *stateInst) float64 {
	if sd.kind == motionNone {
		return 1
	}
	d := 0.0
	for j, clip := range sd.clips {
		d += float64(si.w[j] * in.prog.clips[clip].duration)
	}
	return d
}

func (in *Instance) stateSpeed(sd *stateDef, si *stateInst) float64 {
	speed := float64(sd.speed * si.speedScale)
	if sd.speedParam >= 0 {
		speed = float64(speed * in.params[sd.speedParam])
	}
	if !(speed > 0) {
		return 0
	}
	return speed
}

func (in *Instance) pickTransition(li int) *transDef {
	ls := &in.layers[li]
	machine := &in.prog.layers[li].machine
	top := &ls.stack[ls.n-1]
	sd := &machine.states[top.state]
	for i := range machine.any {
		t := &machine.any[i]
		if t.to == top.state && !t.canSelf {
			continue
		}
		if in.transitionReady(t, top, sd) {
			return t
		}
	}
	if ls.fading && !ls.interruptible {
		return nil
	}
	for i := range sd.trans {
		if t := &sd.trans[i]; in.transitionReady(t, top, sd) {
			return t
		}
	}
	return nil
}

func (in *Instance) transitionReady(t *transDef, si *stateInst, sd *stateDef) bool {
	for i := range t.conds {
		if !in.condHolds(&t.conds[i]) {
			return false
		}
	}
	return t.exitTime <= 0 || exitReached(si.prev, si.phase, t.exitTime, sd.loop)
}

// timeEpsilon absorbs float drift from summing frame times, so a boundary
// that a run of 1/60 s steps reaches exactly is crossed on that step.
const timeEpsilon = 1e-9

func exitReached(prev, phase, exit float64, loop bool) bool {
	if loop && exit <= 1 {
		frac := phase - math.Floor(phase+timeEpsilon)
		return frac >= exit-timeEpsilon || math.Floor(prev-exit+timeEpsilon) < math.Floor(phase-exit+timeEpsilon)
	}
	return phase >= exit-timeEpsilon
}

func (in *Instance) condHolds(c *condDef) bool {
	v := in.params[c.param]
	switch c.op {
	case Greater:
		return v > c.value
	case Less:
		return v < c.value
	case GreaterOrEqual:
		return v >= c.value
	case LessOrEqual:
		return v <= c.value
	case Equal:
		return v == c.value
	case NotEqual:
		return v != c.value
	case IsTrue, Triggered:
		return v != 0
	case IsFalse:
		return v == 0
	}
	return false
}

func (in *Instance) startTransition(li int, t *transDef) {
	for i := range t.conds {
		c := &t.conds[i]
		if in.prog.params[c.param].Kind == Trigger && (c.op == Triggered || c.op == IsTrue) {
			in.params[c.param] = 0
		}
	}
	ls := &in.layers[li]
	if t.duration <= 0 {
		for k := 0; k < ls.n; k++ {
			in.emitState(li, Exit, &ls.stack[k])
		}
		ls.n = 0
		ls.fading = false
		ls.fadeElapsed, ls.fadeDuration = 0, 0
	} else {
		for k := 0; k < ls.n; k++ {
			ls.stack[k].from = ls.stack[k].weight
		}
		if ls.n == maxActiveStates {
			smallest := 0
			for k := 1; k < ls.n; k++ {
				if ls.stack[k].from < ls.stack[smallest].from {
					smallest = k
				}
			}
			in.emitState(li, Exit, &ls.stack[smallest])
			ls.remove(smallest)
		}
		ls.fading = true
		ls.fadeElapsed = 0
		ls.fadeDuration = t.duration
		ls.interruptible = t.interruptible
	}
	si := in.push(li, t.to, t.offset)
	in.emitState(li, Enter, si)
}

func (in *Instance) emitState(li int, kind EventKind, si *stateInst) {
	name := in.prog.layers[li].machine.states[si.state].name
	in.events = append(in.events, FiredEvent{Kind: kind, Name: name, Layer: li, State: name, Weight: si.weight})
}

func (in *Instance) fireEvents(li int) {
	ls := &in.layers[li]
	machine := &in.prog.layers[li].machine
	if in.prog.eventMode == EventsAll {
		for k := 0; k < ls.n; k++ {
			si := &ls.stack[k]
			sd := &machine.states[si.state]
			for j, clip := range sd.clips {
				w := float64(si.weight * si.w[j])
				if w > 0 && w >= in.prog.eventMin {
					in.clipEvents(li, si, sd, clip, w)
				}
			}
		}
		return
	}
	best := -1
	for k := 0; k < ls.n; k++ {
		si := &ls.stack[k]
		if machine.states[si.state].kind == motionNone || si.weight <= 0 {
			continue
		}
		if best < 0 || si.weight >= ls.stack[best].weight {
			best = k
		}
	}
	if best < 0 {
		return
	}
	si := &ls.stack[best]
	sd := &machine.states[si.state]
	clipSlot := 0
	for j := range sd.clips {
		if si.w[j] > si.w[clipSlot] {
			clipSlot = j
		}
	}
	if w := float64(si.weight * si.w[clipSlot]); w > 0 && w >= in.prog.eventMin {
		in.clipEvents(li, si, sd, sd.clips[clipSlot], w)
	}
}

func (in *Instance) clipEvents(li int, si *stateInst, sd *stateDef, clip int, weight float64) {
	def := &in.prog.clips[clip]
	for i := range def.events {
		e := def.events[i].normalized
		if crossed(si.prev, si.phase, e, sd.loop, si.fresh) {
			in.events = append(in.events, FiredEvent{
				Kind: Notify, Name: def.events[i].name, Layer: li, State: sd.name, Clip: def.name, Weight: weight,
			})
		}
	}
}

// crossed reports whether normalized playback moved over event time e
// between prev and phase. The interval is (prev, phase], or [prev, phase] on
// the first step of a state so an event at time zero fires.
func crossed(prev, phase, e float64, loop, inclusive bool) bool {
	if phase < prev {
		return false
	}
	phase += timeEpsilon
	prev += timeEpsilon
	if !loop {
		if inclusive {
			return prev-2*timeEpsilon <= e && e <= phase
		}
		return prev < e && e <= phase
	}
	if inclusive {
		return math.Floor(phase-e) >= math.Ceil(prev-2*timeEpsilon-e)
	}
	return math.Floor(phase-e) > math.Floor(prev-e)
}

func (in *Instance) buildSamples(li int) {
	ls := &in.layers[li]
	machine := &in.prog.layers[li].machine
	ls.sampleCount = 0
	playing := 0.0
	for k := 0; k < ls.n; k++ {
		si := &ls.stack[k]
		sd := &machine.states[si.state]
		if sd.kind == motionNone || si.weight <= 0 {
			continue
		}
		playing += si.weight
		for j, clip := range sd.clips {
			w := float64(si.weight * si.w[j])
			if w < minSampleWeight {
				continue
			}
			s := Sample{Clip: clip, Time: clipTime(si.phase, in.prog.clips[clip].duration, sd.loop), Weight: w, Loop: sd.loop}
			if ls.sampleCount < MaxLayerSamples {
				ls.samples[ls.sampleCount] = s
				ls.sampleCount++
				continue
			}
			smallest := 0
			for i := 1; i < MaxLayerSamples; i++ {
				if ls.samples[i].Weight < ls.samples[smallest].Weight {
					smallest = i
				}
			}
			if w > ls.samples[smallest].Weight {
				ls.samples[smallest] = s
			}
		}
	}
	ls.playing = playing
	ls.weight = clamp01(float64(in.layerScale(li) * playing))
}

// resolvedSampleTime maps a sample's raw time into its clip's key range:
// looping samples wrap at the clip duration (matching how the renderer
// evaluates the pose), other samples hold their time for the curve and
// morph evaluators to clamp.
func resolvedSampleTime(s *Sample, duration float64) float64 {
	if s.Loop && duration > 0 && s.Time >= 0 {
		return s.Time - float64(math.Floor(s.Time/duration)*duration)
	}
	return s.Time
}

func clipTime(phase, duration float64, loop bool) float64 {
	if loop {
		return float64((phase - math.Floor(phase)) * duration)
	}
	return float64(clamp01(phase) * duration)
}

func (in *Instance) updateCurves() {
	if len(in.curves) == 0 {
		return
	}
	for c := range in.curves {
		in.curves[c] = 0
	}
	for li := range in.layers {
		ls := &in.layers[li]
		if ls.weight <= 0 || ls.sampleCount == 0 {
			continue
		}
		total := 0.0
		for c := range in.curveAcc {
			in.curveAcc[c], in.curveHas[c] = 0, false
		}
		for i := 0; i < ls.sampleCount; i++ {
			s := &ls.samples[i]
			total += s.Weight
			t := resolvedSampleTime(s, in.prog.clips[s.Clip].duration)
			for _, cd := range in.prog.clips[s.Clip].curves {
				in.curveAcc[cd.curve] += float64(s.Weight * evalCurve(cd.keys, t))
				in.curveHas[cd.curve] = true
			}
		}
		additive := in.prog.layers[li].additive
		for c := range in.curves {
			if !in.curveHas[c] || total <= 0 {
				continue
			}
			v := in.curveAcc[c] / total
			if additive {
				in.curves[c] += float64(v * ls.weight)
			} else {
				in.curves[c] += float64((v - in.curves[c]) * ls.weight)
			}
		}
	}
}

func evalCurve(keys []CurveKey, t float64) float64 {
	if t <= keys[0].T {
		return keys[0].V
	}
	last := len(keys) - 1
	if t >= keys[last].T {
		return keys[last].V
	}
	lo, hi := 0, last
	for hi-lo > 1 {
		mid := (lo + hi) / 2
		if keys[mid].T <= t {
			lo = mid
		} else {
			hi = mid
		}
	}
	span := keys[hi].T - keys[lo].T
	if span <= 0 {
		return keys[hi].V
	}
	return keys[lo].V + float64((keys[hi].V-keys[lo].V)*(t-keys[lo].T))/span
}

func (in *Instance) updateMorphs() {
	if len(in.morphs) == 0 {
		return
	}
	for i := range in.morphs {
		in.morphs[i].has = false
		w := in.morphs[i].weights
		for k := range w {
			w[k] = 0
		}
	}
	for li := range in.layers {
		ls := &in.layers[li]
		if ls.weight <= 0 || ls.sampleCount == 0 {
			continue
		}
		for i := range in.morphHas {
			in.morphHas[i] = false
		}
		for i := range in.morphAcc {
			in.morphAcc[i] = 0
		}
		total := 0.0
		layerDef := &in.prog.layers[li]
		additive := layerDef.additive
		for i := 0; i < ls.sampleCount; i++ {
			s := &ls.samples[i]
			total += s.Weight
			clip := &in.prog.clips[s.Clip]
			for mi := range clip.morphs {
				mt := &clip.morphs[mi]
				nIdx := mt.morphNode
				evalMorphTrack(mt, resolvedSampleTime(s, clip.duration), in.morphTmp[:mt.targetCount])
				if additive {
					in.subtractMorphRef(layerDef, mt, in.morphTmp[:mt.targetCount])
				}
				off := in.morphNodeOffset(nIdx)
				for k := 0; k < mt.targetCount; k++ {
					in.morphAcc[off+k] += float64(s.Weight * in.morphTmp[k])
				}
				in.morphHas[nIdx] = true
			}
		}
		if total <= 0 {
			continue
		}
		off := 0
		for nIdx := range in.morphs {
			c := len(in.morphs[nIdx].weights)
			if in.morphHas[nIdx] {
				dst := in.morphs[nIdx].weights
				in.morphs[nIdx].has = true
				for k := 0; k < c; k++ {
					v := in.morphAcc[off+k] / total
					if additive {
						dst[k] += float64(v * ls.weight)
					} else {
						dst[k] += float64((v - dst[k]) * ls.weight)
					}
				}
			}
			off += c
		}
	}
}

func (in *Instance) morphNodeOffset(nodeIdx int) int {
	off := 0
	for i := 0; i < nodeIdx; i++ {
		off += len(in.morphs[i].weights)
	}
	return off
}

func (in *Instance) subtractMorphRef(layer *layerDef, mt *morphClipDef, vals []float64) {
	if layer.refClip >= 0 {
		refClip := &in.prog.clips[layer.refClip]
		for i := range refClip.morphs {
			rmt := &refClip.morphs[i]
			if rmt.morphNode == mt.morphNode {
				t := clipTime(layer.refTime/refClip.duration, refClip.duration, false)
				// Evaluate into tail or stack buffer; copy only overlapping targets.
				n := mt.targetCount
				if rmt.targetCount < n {
					n = rmt.targetCount
				}
				for k := 0; k < n; k++ {
					vals[k] -= evalMorphComponent(rmt, t, k)
				}
				return
			}
		}
		return
	}
	// Default additive reference is the clip's own first frame.
	off := 0
	if mt.interp == morphCubicSpline {
		off = mt.targetCount
	}
	for k := 0; k < len(vals); k++ {
		vals[k] -= mt.values[off+k]
	}
}

func evalMorphTrack(mt *morphClipDef, t float64, out []float64) {
	times := mt.times
	values := mt.values
	width := mt.targetCount
	cubic := mt.interp == morphCubicSpline
	stride, off := width, 0
	if cubic {
		stride, off = width*3, width
	}
	last := len(times) - 1
	if last < 1 || t <= times[0] {
		copy(out, values[off:off+width])
		return
	}
	if t >= times[last] {
		start := last*stride + off
		copy(out, values[start:start+width])
		return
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
	if mt.interp == morphStep {
		start := lo*stride + off
		copy(out, values[start:start+width])
		return
	}
	dt := times[hi] - times[lo]
	u := 0.0
	if dt > 0 {
		u = (t - times[lo]) / dt
	}
	s0 := lo*stride + off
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
		return
	}
	for k := 0; k < width; k++ {
		out[k] = values[s0+k] + float64((values[s1+k]-values[s0+k])*u)
	}
}

func evalMorphComponent(mt *morphClipDef, t float64, k int) float64 {
	times := mt.times
	values := mt.values
	width := mt.targetCount
	cubic := mt.interp == morphCubicSpline
	stride, off := width, 0
	if cubic {
		stride, off = width*3, width
	}
	last := len(times) - 1
	if last < 1 || t <= times[0] {
		return values[off+k]
	}
	if t >= times[last] {
		return values[last*stride+off+k]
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
	if mt.interp == morphStep {
		return values[s0+k]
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
		t0 := float64(values[m0+k] * dt)
		t1 := float64(values[m1+k] * dt)
		return float64(h00*values[s0+k]) + float64(h10*t0) + float64(h01*values[s1+k]) + float64(h11*t1)
	}
	return values[s0+k] + float64((values[s1+k]-values[s0+k])*u)
}

func (in *Instance) layerMachineRootDelta(li int) ([4]float64, bool) {
	ls := &in.layers[li]
	machine := &in.prog.layers[li].machine
	var acc [4]float64
	has := false
	for k := 0; k < ls.n; k++ {
		si := &ls.stack[k]
		sd := &machine.states[si.state]
		if sd.kind == motionNone || si.weight <= 0 {
			continue
		}
		for j, clipIdx := range sd.clips {
			w := float64(si.weight * si.w[j])
			if w <= 0 {
				continue
			}
			cdef := &in.prog.clips[clipIdx]
			if len(cdef.rootMotion) == 0 {
				continue
			}
			dx, dy, dz, dyaw := clipRootDelta(cdef.rootMotion, cdef.duration, si.prev, si.phase, sd.loop)
			acc[0] += float64(w * dx)
			acc[1] += float64(w * dy)
			acc[2] += float64(w * dz)
			acc[3] += float64(w * dyaw)
			has = true
		}
	}
	return acc, has
}

func clipRootDelta(keys []RootMotionKey, duration, prevPhase, phase float64, loop bool) (dx, dy, dz, dyaw float64) {
	if len(keys) == 0 || duration <= 0 || phase <= prevPhase {
		return 0, 0, 0, 0
	}
	if !loop {
		t0 := float64(clamp01(prevPhase) * duration)
		t1 := float64(clamp01(phase) * duration)
		if t1 <= t0 {
			return 0, 0, 0, 0
		}
		k0 := evalRootMotion(keys, t0)
		k1 := evalRootMotion(keys, t1)
		return k1.X - k0.X, k1.Y - k0.Y, k1.Z - k0.Z, k1.Yaw - k0.Yaw
	}
	f0 := math.Floor(prevPhase)
	f1 := math.Floor(phase)
	wraps := int(f1 - f0)
	t0 := float64((prevPhase - f0) * duration)
	t1 := float64((phase - f1) * duration)
	if wraps <= 0 {
		k0 := evalRootMotion(keys, t0)
		k1 := evalRootMotion(keys, t1)
		return k1.X - k0.X, k1.Y - k0.Y, k1.Z - k0.Z, k1.Yaw - k0.Yaw
	}
	kStart := evalRootMotion(keys, 0)
	kEnd := evalRootMotion(keys, duration)
	k0 := evalRootMotion(keys, t0)
	k1 := evalRootMotion(keys, t1)
	cycles := float64(wraps - 1)
	dx = (kEnd.X - k0.X) + float64(cycles*(kEnd.X-kStart.X)) + (k1.X - kStart.X)
	dy = (kEnd.Y - k0.Y) + float64(cycles*(kEnd.Y-kStart.Y)) + (k1.Y - kStart.Y)
	dz = (kEnd.Z - k0.Z) + float64(cycles*(kEnd.Z-kStart.Z)) + (k1.Z - kStart.Z)
	dyaw = (kEnd.Yaw - k0.Yaw) + float64(cycles*(kEnd.Yaw-kStart.Yaw)) + (k1.Yaw - kStart.Yaw)
	return dx, dy, dz, dyaw
}

func evalRootMotion(keys []RootMotionKey, t float64) RootMotionKey {
	if t <= keys[0].T {
		return keys[0]
	}
	last := len(keys) - 1
	if t >= keys[last].T {
		return keys[last]
	}
	lo, hi := 0, last
	for hi-lo > 1 {
		mid := (lo + hi) / 2
		if keys[mid].T <= t {
			lo = mid
		} else {
			hi = mid
		}
	}
	span := keys[hi].T - keys[lo].T
	if span <= 0 {
		return keys[hi]
	}
	f := (t - keys[lo].T) / span
	a, b := keys[lo], keys[hi]
	return RootMotionKey{
		T:   t,
		X:   a.X + float64((b.X-a.X)*f),
		Y:   a.Y + float64((b.Y-a.Y)*f),
		Z:   a.Z + float64((b.Z-a.Z)*f),
		Yaw: a.Yaw + float64((b.Yaw-a.Yaw)*f),
	}
}

func clamp01(v float64) float64 {
	if !(v > 0) {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}
