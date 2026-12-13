package animgraph

import "m31labs.dev/gosx/det"

// MaxBonePoseOverrides caps how many per-bone pose overrides one Instance can
// carry in a GSA2 animation frame.
const MaxBonePoseOverrides = 64

// BonePoseOverride overrides or blends a single skeleton bone's rotation and/or
// translation after animation layers and IK have evaluated, before spring
// secondary motion and skinning. Both canonical HumanoidBones names and raw
// glTF node names are accepted.
type BonePoseOverride struct {
	Bone           string
	Translation    [3]float64
	HasTranslation bool
	Rotation       [4]float64
	HasRotation    bool
	// WorldSpace interprets Rotation as a world/model-space quaternion instead of
	// a parent-local bone rotation. The renderer converts it cleanly into parent
	// local space before propagating children, springs, and skin matrices.
	WorldSpace bool
	// Weight blends from the evaluated animation pose (0) to the override (1),
	// clamped to [0, 1]. A Weight <= 0 disables/removes the override.
	Weight float64
}

func sanitizeBoneOverride(o BonePoseOverride) (BonePoseOverride, bool) {
	if o.Bone == "" || (!o.HasTranslation && !o.HasRotation) || !finite(o.Weight) {
		return BonePoseOverride{}, false
	}
	w := clamp01(o.Weight)
	if w <= 0 {
		return BonePoseOverride{}, false
	}
	o.Weight = w
	if o.HasTranslation {
		if !finite(o.Translation[0]) || !finite(o.Translation[1]) || !finite(o.Translation[2]) {
			return BonePoseOverride{}, false
		}
	}
	if o.HasRotation {
		rx, ry, rz, rw := o.Rotation[0], o.Rotation[1], o.Rotation[2], o.Rotation[3]
		if !finite(rx) || !finite(ry) || !finite(rz) || !finite(rw) {
			return BonePoseOverride{}, false
		}
		norm := det.Sqrt(float64(rx*rx) + float64(ry*ry) + float64(rz*rz) + float64(rw*rw))
		if norm <= 1e-12 {
			return BonePoseOverride{}, false
		}
		o.Rotation = [4]float64{rx / norm, ry / norm, rz / norm, rw / norm}
	}
	return o, true
}

// SetBoneOverride sets or updates a local quaternion override for bone with
// blend weight in [0, 1]. Passing weight <= 0 removes the override. Zero-alloc
// in steady state.
func (in *Instance) SetBoneOverride(bone string, rot [4]float64, weight float64) {
	if in == nil {
		return
	}
	in.SetBonePoseOverride(BonePoseOverride{
		Bone:        bone,
		Rotation:    rot,
		HasRotation: true,
		Weight:      weight,
	})
}

// SetBonePoseOverride sets, updates, or clears (when Weight <= 0) one typed
// per-bone override without allocating in steady state.
func (in *Instance) SetBonePoseOverride(o BonePoseOverride) {
	if in == nil || o.Bone == "" {
		return
	}
	clean, ok := sanitizeBoneOverride(o)
	in.mu.Lock()
	defer in.mu.Unlock()
	for i := range in.poseOverrides {
		if in.poseOverrides[i].Bone == o.Bone {
			if !ok {
				in.poseOverrides = append(in.poseOverrides[:i], in.poseOverrides[i+1:]...)
			} else {
				in.poseOverrides[i] = clean
			}
			return
		}
	}
	if !ok || len(in.poseOverrides) >= MaxBonePoseOverrides {
		return
	}
	in.poseOverrides = append(in.poseOverrides, clean)
}

// SetBonePoseOverrides replaces the active per-bone overrides while reusing
// the instance's existing slice capacity (zero allocations once warmed).
func (in *Instance) SetBonePoseOverrides(overrides ...BonePoseOverride) {
	if in == nil {
		return
	}
	in.mu.Lock()
	defer in.mu.Unlock()
	in.poseOverrides = in.poseOverrides[:0]
	for _, o := range overrides {
		if len(in.poseOverrides) >= MaxBonePoseOverrides {
			break
		}
		if clean, ok := sanitizeBoneOverride(o); ok {
			in.poseOverrides = append(in.poseOverrides, clean)
		}
	}
}

// ClearBoneOverrides clears all per-bone pose overrides on this instance.
func (in *Instance) ClearBoneOverrides() {
	if in == nil {
		return
	}
	in.mu.Lock()
	defer in.mu.Unlock()
	in.poseOverrides = in.poseOverrides[:0]
}

// ClearBonePoseOverrides is an alias for ClearBoneOverrides.
func (in *Instance) ClearBonePoseOverrides() { in.ClearBoneOverrides() }

// BonePoseOverrides returns the currently staged per-bone overrides.
func (in *Instance) BonePoseOverrides() []BonePoseOverride {
	if in == nil {
		return nil
	}
	in.mu.RLock()
	defer in.mu.RUnlock()
	return append([]BonePoseOverride(nil), in.poseOverrides...)
}

// ResetSprings signals the renderer's spring-bone solver to re-initialize
// secondary-motion tails at rest+gravity equilibrium on the next Dispatch
// (preventing stale world-space inertia across camera cuts or replay seeks).
func (in *Instance) ResetSprings() {
	if in == nil {
		return
	}
	in.mu.Lock()
	defer in.mu.Unlock()
	in.springEpoch++
}
