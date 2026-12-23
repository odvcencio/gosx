package webgpulimits

// An AllowedFinding is a known violation that the lint tolerates for now.
//
// The list can only shrink. TestRuntimeStaysWithinWebGPUCoreLimits fails when:
//
//   - the scan reports a finding that is not here (fix the code, do not add);
//   - an entry here matches no finding (the violation is fixed, so delete the
//     entry);
//   - the list is longer than allowlistCeiling.
//
// Lower allowlistCeiling to the new length whenever you delete an entry.
type AllowedFinding struct {
	// Key is Finding.Key: rule|file|unit|entry.
	Key string
	// Added is the date the entry went on the list, as YYYY-MM-DD.
	Added string
	// Reason says why the code breaks the rule and what fixes it.
	Reason string
}

// allowlistCeiling is the most entries the allowlist may hold.
const allowlistCeiling = 5

// Allowlist holds the violations that existed when the lint landed.
var Allowlist = []AllowedFinding{
	{
		Key:   "storage-buffers|client/runtime/scene3d/pathtracer-wgpu.ts|WGSL_PT_RESTIR_DI_TEMPORAL|ptRestirDITemporal",
		Added: "2026-12-05",
		Reason: "The ReSTIR DI temporal pass declares 10 storage buffers: the 5 BVH buffers plus gbuffer, ptLights, curRes, prevRes and outRes. " +
			"The default limit is 8. Fix: move the BVH buffers behind one packed buffer, or split the pass.",
	},
	{
		Key:   "storage-buffers|client/runtime/scene3d/pathtracer-wgpu.ts|WGSL_PT_RESTIR_DI_SPATIAL|ptRestirDISpatial",
		Added: "2026-12-05",
		Reason: "The ReSTIR DI spatial pass declares 9 storage buffers: the 5 BVH buffers plus gbuffer, ptLights, inRes and outRes. " +
			"The default limit is 8. Fix: same as the temporal pass.",
	},
	{
		Key:   "storage-buffers|client/runtime/scene3d/pathtracer-wgpu.ts|WGSL_PT_WAVEFRONT_EXTEND|ptWavefrontExtend",
		Added: "2026-12-05",
		Reason: "The wavefront extend pass declares 10 storage buffers: the 5 BVH buffers plus gbuffer, pathQueueIn, pathQueueOut, counters and giRes. " +
			"The default limit is 8. Fix: pack the queue state, or request a higher maxStorageBuffersPerShaderStage and fall back when the adapter lacks it.",
	},
	{
		Key:   "indirect-first-instance|client/runtime/scene3d/gpu-scene-wgpu.ts|drawArgsAndVis|writes",
		Added: "2026-12-05",
		Reason: "The cluster cull shader writes (instId << 14) | localMeshlet into the first-instance word of each indirect draw argument. " +
			"That needs the \"indirect-first-instance\" feature, but negotiateSupport reports supported: true without it. " +
			"Fix (visbuffer lane): return supported: false when the feature is missing, or carry the id in a storage buffer indexed by draw id.",
	},
	{
		Key:   "indirect-first-instance|client/runtime/scene3d/visbuffer-wgpu.ts|bufs.drawArgsAndVis|draws",
		Added: "2026-12-05",
		Reason: "drawIndexedIndirect reads the arguments that the cluster cull writes with a nonzero first instance, and this file copies indirectFirstInstance into its negotiation result without ending the path when it is false. " +
			"Fix (visbuffer lane): same as the gpu-scene entry.",
	},
}
