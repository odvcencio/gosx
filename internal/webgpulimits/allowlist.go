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
const allowlistCeiling = 2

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
}
