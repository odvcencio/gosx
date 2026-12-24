package scene

import "log"

// GPUDriven opts a scene into GPU-driven instancing on the WebGPU backend.
//
// When set, the WebGPU renderer culls every eligible InstancedMesh on the GPU
// with one compute dispatch per view: the camera, plus each shadow light when
// ShadowCulling is on. Survivors are drawn with indirect draws that read their
// instance records from a storage buffer, so per-instance colors survive the
// cull.
//
// Culling uses conservative bounds to keep instances that can affect the
// image. WebGL, Canvas and headless rendering ignore the field, as does a
// WebGPU device that cannot run it.
//
// An InstancedMesh is eligible when it writes depth in the opaque pass, has
// at least one instance, and has no authored CullKernelWGSL or material
// detail graph.
// Standard and Selena surface materials use the same shading as a classic
// instanced draw. A batch whose indirect pipeline is unavailable uses its
// classic pipeline.
//
// Crowd batches (InstancedGLBMesh agents that share one primitive) take part
// too. The WebGPU renderer culls each batch with one compute dispatch per view,
// from the agents' own records, so the CPU does no per-agent work. With
// Occlusion the crowd gets its own Hi-Z pyramid, built from the frame's depth
// after the early pass, so agents behind decks and walls are not drawn.
type GPUDriven struct {
	// SkinnedFrustum opts eligible skinned draws into camera-frustum culling.
	// Skinned positions must be world-space, use the scene camera projection,
	// and have no custom vertex displacement. Only opaque depth-writing main
	// color draws are culled; shadow passes are unchanged.
	SkinnedFrustum bool
	// Occlusion turns on two-phase hierarchical-Z occlusion culling for the camera. The main pass first draws what was visible last frame, builds a
	// depth pyramid from that depth, then culls again and draws only the
	// instances that just became visible. For ordinary instanced meshes, the
	// renderer builds up to four depth levels in each compute dispatch. The
	// extra work pays off when large occluders hide many instances.
	Occlusion bool
	// ShadowCulling culls shadow casters against each shadow light's frustum
	// before the shadow pass draws them. Nil means true.
	ShadowCulling *bool
	// Batches adds level of detail and depth order to named InstancedMesh
	// batches. Each Name is the ID of the InstancedMesh it applies to.
	//
	// A batch with two or more LODs, or with SortByDepth, is culled by the
	// subgroup controller instead of by the instancing culler, so occlusion
	// culling does not apply to it. MeshID names the batch's own mesh or
	// another InstancedMesh whose geometry draws that level. The browser uses
	// MinScreenRadius (in pixels) to pick a level, and FirstIndex and
	// IndexCount as the vertex range of the level's unindexed geometry. It does
	// not use MaxDistance or BaseVertex. HiZOcclusion on any batch turns on
	// Occlusion. SubgroupCulling needs a device with the subgroups feature. A
	// batch that its Validate method rejects is logged and left out.
	Batches []GPUDrivenBatch
}

// GPUDrivenIR is the wire form of GPUDriven. ShadowCulling is always resolved,
// so the client never has to know the default.
type GPUDrivenIR struct {
	Occlusion      bool `json:"occlusion,omitempty"`
	ShadowCulling  bool `json:"shadowCulling"`
	SkinnedFrustum bool `json:"skinnedFrustum,omitempty"`
}

// sceneIR lowers the authored mode. A nil receiver means the scene did not opt
// in, and lowers to nil so the wire carries nothing.
func (g *GPUDriven) sceneIR() *GPUDrivenIR {
	if g == nil {
		return nil
	}
	occlusion := g.Occlusion
	batches, _ := g.validBatches()
	for _, batch := range batches {
		occlusion = occlusion || batch.HiZOcclusion
	}
	shadowCulling := true
	if g.ShadowCulling != nil {
		shadowCulling = *g.ShadowCulling
	}
	return &GPUDrivenIR{Occlusion: occlusion, ShadowCulling: shadowCulling, SkinnedFrustum: g.SkinnedFrustum}
}

// controllerConfig is the environment setting that loads and configures the
// browser's controller. Without batches there is nothing for it to do.
func (g *GPUDriven) controllerConfig() *GPUDrivenConfig {
	if g == nil {
		return nil
	}
	batches, invalid := g.validBatches()
	for _, err := range invalid {
		log.Printf("gosx: scene leaves out a %v", err)
	}
	if len(batches) == 0 {
		return nil
	}
	return &GPUDrivenConfig{Enabled: true, Batches: batches}
}

// validBatches splits Batches into those the browser can draw and the errors of
// the rest. It fills in what a batch may leave out before checking it: the
// capacity, and the mesh of a level that draws the batch's own.
func (g *GPUDriven) validBatches() (valid []GPUDrivenBatch, invalid []error) {
	for _, batch := range g.Batches {
		checked := batch
		if checked.MaxInstances == 0 {
			checked.MaxInstances = defaultGPUDrivenMaxInstances
		}
		checked.LODs = append([]GPUDrivenLODLevel(nil), batch.LODs...)
		for i := range checked.LODs {
			if checked.LODs[i].MeshID == "" {
				checked.LODs[i].MeshID = checked.Name
			}
		}
		if err := checked.Validate(); err != nil {
			invalid = append(invalid, err)
			continue
		}
		valid = append(valid, batch)
	}
	return valid, invalid
}

// legacyProps mirrors the reflection marshal of GPUDrivenIR for the map-tree
// path. TestSceneIRDirectMarshalMatchesLegacy pins the two against each other.
func (g *GPUDrivenIR) legacyProps() map[string]any {
	out := map[string]any{"shadowCulling": g.ShadowCulling}
	if g.Occlusion {
		out["occlusion"] = true
	}
	if g.SkinnedFrustum {
		out["skinnedFrustum"] = true
	}
	return out
}
