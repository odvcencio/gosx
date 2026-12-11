package animgraph

import "fmt"

// Snapshot holds a deep, independent copy of an Instance's deterministic
// mutable animation state for rollback or replay seek. It contains no shared
// backing slices with the originating Instance.
type Snapshot struct {
	prog            *Program
	poseOverrides   []BonePoseOverride
	springEpoch     uint32
	sentSpringEpoch uint32
	rigHash         uint32
	params          []float64
	layers          []layerState
	curves          []float64
	curveAcc        []float64
	curveHas        []bool
	morphs          []morphState
	morphAcc        []float64
	morphHas        []bool
	ik              []IKInput
	look            []LookInput
	dt              float64
	steps           uint64
	actions         []actionState
	lod             lodState
	sinceEncode     float64
	root            Pose
	hasRoot         bool
	rootDelta       [4]float32
}

func cloneLayerState(src layerState) layerState {
	dst := src
	for k := range dst.stack {
		if len(src.stack[k].w) > 0 {
			cp := make([]float64, len(src.stack[k].w))
			copy(cp, src.stack[k].w)
			dst.stack[k].w = cp
		} else {
			dst.stack[k].w = nil
		}
	}
	return dst
}

// Snapshot returns a deterministic deep copy of the Instance's animation state.
// BoneTarget pointers inside IK inputs refer to external Instances and are
// preserved as identity references; call Restore on all participating Instances
// together for rollback.
func (in *Instance) Snapshot() Snapshot {
	if in == nil || in.prog == nil {
		return Snapshot{}
	}
	in.mu.RLock()
	defer in.mu.RUnlock()
	s := Snapshot{
		prog:            in.prog,
		poseOverrides:   append([]BonePoseOverride(nil), in.poseOverrides...),
		springEpoch:     in.springEpoch,
		sentSpringEpoch: in.sentSpringEpoch,
		rigHash:         in.prog.rigHash,
		params:          append([]float64(nil), in.params...),
		layers:          make([]layerState, len(in.layers)),
		curves:          append([]float64(nil), in.curves...),
		curveAcc:        append([]float64(nil), in.curveAcc...),
		curveHas:        append([]bool(nil), in.curveHas...),
		morphs:          cloneMorphStates(in.morphs),
		morphAcc:        append([]float64(nil), in.morphAcc...),
		morphHas:        append([]bool(nil), in.morphHas...),
		ik:              append([]IKInput(nil), in.ik...),
		look:            append([]LookInput(nil), in.look...),
		dt:              in.dt,
		steps:           in.steps,
		actions:         append([]actionState(nil), in.actions...),
		lod:             in.lod,
		sinceEncode:     in.sinceEncode,
		root:            in.root,
		hasRoot:         in.hasRoot,
		rootDelta:       in.rootDelta,
	}
	for i, ls := range in.layers {
		s.layers[i] = cloneLayerState(ls)
	}
	s.lod.layerScale = append([]float64(nil), in.lod.layerScale...)
	return s
}

func cloneMorphStates(src []morphState) []morphState {
	if len(src) == 0 {
		return nil
	}
	dst := make([]morphState, len(src))
	for i := range src {
		dst[i] = morphState{
			weights: append([]float64(nil), src[i].weights...),
			has:     src[i].has,
		}
	}
	return dst
}

// Restore overwrites the Instance's mutable state with a deep copy of snap and
// clears queued fired events. It rejects snapshots captured from a different
// compiled Program or incompatible layer/parameter layout.
func (in *Instance) Restore(snap Snapshot) error {
	if in == nil || in.prog == nil {
		return fmt.Errorf("animgraph: restore on nil instance")
	}
	in.mu.Lock()
	defer in.mu.Unlock()
	if snap.prog != in.prog || snap.rigHash != in.prog.rigHash ||
		len(snap.params) != len(in.params) ||
		len(snap.layers) != len(in.layers) ||
		len(snap.curves) != len(in.curves) ||
		len(snap.curveAcc) != len(in.curveAcc) ||
		len(snap.curveHas) != len(in.curveHas) ||
		len(snap.morphs) != len(in.morphs) ||
		len(snap.morphAcc) != len(in.morphAcc) ||
		len(snap.morphHas) != len(in.morphHas) ||
		len(snap.ik) != len(in.ik) ||
		len(snap.look) != len(in.look) ||
		len(snap.actions) != len(in.actions) {
		return fmt.Errorf("animgraph: snapshot incompatible with instance %q", in.id)
	}
	copy(in.params, snap.params)
	for i, src := range snap.layers {
		dst := &in.layers[i]
		// Preserve preallocated backing slices inside dst.stack[k].w while copying values.
		var kept [maxActiveStates][]float64
		for k := range kept {
			kept[k] = dst.stack[k].w
		}
		*dst = src
		for k := range dst.stack {
			buf := kept[k]
			srcW := src.stack[k].w
			if len(srcW) > 0 {
				if cap(buf) < len(srcW) {
					buf = make([]float64, len(srcW))
				}
				buf = buf[:len(srcW)]
				copy(buf, srcW)
			} else if buf != nil {
				buf = buf[:0]
			}
			dst.stack[k].w = buf
		}
	}
	copy(in.curves, snap.curves)
	copy(in.curveAcc, snap.curveAcc)
	copy(in.curveHas, snap.curveHas)
	for i := range in.morphs {
		copy(in.morphs[i].weights, snap.morphs[i].weights)
		in.morphs[i].has = snap.morphs[i].has
	}
	copy(in.morphAcc, snap.morphAcc)
	copy(in.morphHas, snap.morphHas)
	copy(in.ik, snap.ik)
	copy(in.look, snap.look)
	copy(in.actions, snap.actions)
	in.dt = snap.dt
	in.steps = snap.steps
	in.sinceEncode = snap.sinceEncode
	in.root = snap.root
	in.hasRoot = snap.hasRoot
	in.rootDelta = snap.rootDelta
	in.poseOverrides = append(in.poseOverrides[:0], snap.poseOverrides...)
	in.springEpoch = snap.springEpoch
	in.sentSpringEpoch = snap.sentSpringEpoch
	in.events = in.events[:0]

	keptScale := in.lod.layerScale
	in.lod = snap.lod
	if len(snap.lod.layerScale) > 0 {
		if cap(keptScale) < len(snap.lod.layerScale) {
			keptScale = make([]float64, len(snap.lod.layerScale))
		}
		keptScale = keptScale[:len(snap.lod.layerScale)]
		copy(keptScale, snap.lod.layerScale)
		in.lod.layerScale = keptScale
	} else {
		in.lod.layerScale = nil
	}
	return nil
}
