package bundle

import _ "embed"

// litWGSL is the R2 physically-based lit + shadowed shader.
//
// Lighting model:
//   - Direct: one Cook-Torrance lobe per scene light. The loop reads the light
//     array in group 0 binding 5 and shades five kinds: ambient, directional,
//     point, spot and hemisphere.
//   - Indirect: three independent RenderEnvironment terms, ambient plus sky
//     plus ground, summed and then scaled by baseColor.
//   - Shadow: comparison-sampled directional shadow map with a conservative
//     constant bias. Receiver-plane depth bias arrives with CSM in R3.
//
// Material inputs come from a per-mesh-entry MaterialUniforms (group 1):
// baseColor, metalness, roughness, emissive, and texture flags. When no
// material is supplied the renderer defaults to baseColor=vertex-color,
// metal=0, roughness=0.6.
//
// The shading terms here must match the browser copy in
// client/js/bootstrap-src/16a-scene-webgpu.js WGSL_PBR_FRAGMENT. Nothing
// regenerates one copy from the other, so lit_drift_test.go pins the terms both
// copies share and records the terms they still compute differently. Change a
// term in client/runtime/scene3d/lit/ and update that ledger together.
// Regenerate the native artifacts with cmd/buildbootstrap.
//
//go:embed lit.wgsl
var litWGSL string

//go:embed lit-skinned.wgsl
var litSkinnedWGSL string

func skinnedLitWGSL() string { return litSkinnedWGSL }

// shadowWGSL is the depth-only shader that populates the directional-light
// shadow map. It takes only positions and per-instance transforms — no
// colors, no normals — and writes only depth.
//
//go:embed shadow.wgsl
var shadowWGSL string
